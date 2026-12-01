import { existsSync, readFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { CONVENTIONS_FILE, type Conventions, defaultConventions, parseConventions } from "./conventions.js";
import { MemoryError } from "./errors.js";
import { parseNote, splitFrontmatter } from "./frontmatter.js";
import { Git } from "./git.js";
import { type LintArgs, lint } from "./lint.js";
import { type Logger, silentLogger } from "./log.js";
import { firstH1, rewriteWikiLinks, sectionsMatching, splitSections, targetNameOf } from "./markdown.js";
import { deadlineKey, parsePendingLine, PENDING_SECTION } from "./pending.js";
import { parseTypedLinks } from "./relations.js";
import {
	appendOnlyAdded,
	batchBlockingMessage,
	blockingMessage,
	type CheckOptions,
	checkBatch,
	type RuleContext,
	typeOfText,
	checkWrite,
	describeRules,
	type NoteText,
	rulesApply,
	violationJson,
	type WriteCheck,
	warningTexts,
} from "./rules.js";
import { SETUP_GUIDE_URI, SETUP_GUIDE_URL } from "./setup-guide.js";
import { buildFtsQuery, type LinkRow, type NoteRow, type SearchHit, SearchIndex } from "./search-index.js";
import {
	blobHash,
	checkNewFilename,
	checkPath,
	type FileChange,
	levenshtein,
	lookAlikeLabels,
	looksLikeSame,
	Mutex,
	normalizeWords,
	noteLabels,
	noteName,
	parseNameStatus,
	parseSince,
	sha256,
	topFolder,
} from "./util.js";

export interface ClientIdentity {
	/** Stable id: the token id. Goes into the `Client:` trailer. */
	id: string;
	/** Commit author name. */
	name: string;
	scope: "read" | "write";
	session?: string | null;
}

export interface MemoryOptions {
	repoDir: string;
	indexPath: string;
	branch?: string;
	/** Domain of the author emails: `<client-id>@<domain>`. */
	authorDomain?: string;
	committer?: { name: string; email: string };
	log?: Logger;
	/**
	 * Called after a write is committed, with nothing to say back. The Atenea listener uses it to publish the
	 * events of §8 as they happen; without it, nothing changes.
	 */
	onWrite?: () => void;
}

/** Arguments of the `search` tool. A type alias, not an interface: it goes through the tools' generic wrapper. */
export type SearchArgs = {
	query: string;
	folder?: string;
	include_archive?: boolean;
	limit?: number;
	offset?: number;
	/** Only notes of these types (frontmatter «type»), one or several. */
	type?: string | string[];
	/** Only notes with one of these statuses (frontmatter «status»). */
	status?: string | string[];
	/** At most two sections per note (default true). */
	group_by_note?: boolean;
	/** Mark the matched words with «» in the snippet (default true). */
	highlight?: boolean;
};

export interface Warning {
	code: "BROKEN_LINKS" | "UNKNOWN_RELATIONS" | "NO_CHANGES" | "FRONTMATTER_PROBLEMS" | "RULES_WARNINGS" | "RULES_EXISTING";
	message: string;
	[key: string]: unknown;
}

export interface WriteResult {
	commit: string | null;
	path: string;
	hash: string | null;
	warnings: Warning[];
	[key: string]: unknown;
}

type NoteRef = { path?: string; name?: string };

/** One pending line, as `deadlines` returns it. */
export interface DeadlineItem {
	path: string;
	name: string;
	/** 1-based line of the file. */
	line: number;
	done: boolean;
	text: string;
	owner: string | null;
	date: string | null;
	date_precision: "day" | "month" | null;
	origin: string | null;
}

/** A note of a `publish` for the rules; `after` null for a note it deletes (it only gives what leaves it). */
type BatchEntry = { after: NoteText | null; before: NoteText | null; opts: CheckOptions & { quiet?: boolean } };

/** One change of a `publish`: create {path, content}, write {path, content, hash}, move {from, to, hash}, delete {path, hash}. */
export interface PublishChange {
	op: "create" | "write" | "move" | "delete";
	path?: string;
	from?: string;
	to?: string;
	content?: string;
	hash?: string;
}

/** Most changes one `publish` may carry. */
const MAX_PUBLISH_CHANGES = 500;

/** What one write did to the worktree, before its commit. */
type Applied = { paths: string[]; result: { path: string; [k: string]: unknown }; warnings?: Warning[]; contentPath?: string; trailers?: Record<string, string> };

const READ_ONLY = new MemoryError("FORBIDDEN", "This client has read-only access.");

/** git's empty tree: the "parent" of a root commit. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** One commit as `recent` returns it. */
export interface RecentCommit {
	commit: string;
	date: string;
	author: string;
	client: string | null;
	tool: string | null;
	session?: string;
	reverts?: string;
	reason: string;
	notes: { path: string; name?: string; change: "added" | "modified" | "deleted" | "moved" | "copied"; from?: string }[];
}

const CHANGE_NAMES: Record<string, RecentCommit["notes"][number]["change"]> = { A: "added", M: "modified", T: "modified", D: "deleted", R: "moved", C: "copied" };

/**
 * The memory: a git working clone of the notes repo plus its derived index.
 * Reads go straight to the files and the index; every write goes through one queue and ends as one commit.
 */
export class MemoryService {
	readonly git: Git;
	index!: SearchIndex;
	conventions: Conventions = defaultConventions();
	private conventionsHash = "";
	private readonly lock = new Mutex();
	private readonly log: Logger;
	private readonly branch: string;
	/** Cached MCP instructions, keyed by HEAD and the conventions hash. */
	private instructionsCache: { key: string; text: string } | null = null;
	/** While a `publish` runs: the notes it writes, judged together at the end instead of one by one. */
	private rulesBatch: BatchEntry[] | null = null;

	constructor(readonly opts: MemoryOptions) {
		this.log = opts.log ?? silentLogger;
		this.branch = opts.branch ?? "main";
		this.git = new Git(opts.repoDir);
	}

	// ── lifecycle ────────────────────────────────────────────────────────────

	async start(): Promise<void> {
		await mkdir(dirname(this.opts.repoDir), { recursive: true });
		await mkdir(dirname(this.opts.indexPath), { recursive: true });
		if (!existsSync(join(this.opts.repoDir, ".git"))) {
			await mkdir(this.opts.repoDir, { recursive: true });
			await this.git.run(["init", "-q", "-b", this.branch]);
		}
		const committer = this.opts.committer ?? { name: "cli-memoria", email: `cli-memoria@${this.authorDomain()}` };
		for (const [k, v] of [
			["core.autocrlf", "false"],
			["core.quotepath", "false"],
			["user.name", committer.name],
			["user.email", committer.email],
		] as const) {
			await this.git.run(["config", "--local", k, v]);
		}
		const head = await this.git.head();
		if (!(await this.git.isClean())) {
			const dirty = (await this.git.out(["status", "--porcelain", "--untracked-files=all"])).trim().split("\n");
			this.log("warn", "worktree.dirty_at_start", { paths: dirty.map((l) => l.slice(3)) });
			await this.restoreWorktree(head);
		}
		await this.loadConventions();
		this.index = new SearchIndex(this.opts.indexPath);
		await this.reconcileIndex();
	}

	async stop(): Promise<void> {
		await this.lock.run(async () => undefined);
		this.index?.close();
	}

	/** Waits until queued writes are done (tests and shutdown). */
	idle(): Promise<void> {
		return this.lock.run(async () => undefined);
	}

	private authorDomain(): string {
		return this.opts.authorDomain ?? "cli-memoria.invalid";
	}

	// ── conventions and index ───────────────────────────────────────────────

	private async loadConventions(): Promise<void> {
		const file = join(this.opts.repoDir, CONVENTIONS_FILE);
		let text = "";
		try {
			text = await readFile(file, "utf8");
		} catch {
			this.conventions = defaultConventions();
			this.conventionsHash = "";
			return;
		}
		try {
			this.conventions = parseConventions(text);
			this.conventionsHash = sha256(text);
		} catch (error) {
			// Keep the last valid conventions (or the defaults) and say why.
			this.log("error", "conventions.invalid", { error: (error as Error).message });
		}
	}

	private isRootFile(path: string): boolean {
		return !path.includes("/");
	}

	/** Reads and parses a file for the index. Async part only: the index itself is then updated synchronously. */
	private async prepareFile(path: string): Promise<() => void> {
		// A file that is not a note (a binary, which belongs in the archives of lisa) is only catalogued so links to it
		// still resolve and `lint` can point at it; its content is never read.
		if (!path.toLowerCase().endsWith(".md")) {
			const size = await lstat(this.abs(path)).then((info) => info.size).catch(() => null);
			return this.isRootFile(path) ? () => undefined : () => this.index.putAsset(path, size);
		}
		const content = await readFile(join(this.opts.repoDir, path), "utf8");
		const parsed = parseNote(content, this.conventions);
		const name = noteName(path);
		const folder = topFolder(path);
		const root = this.isRootFile(path);
		const archived = this.conventions.folders.archive !== null && folder === this.conventions.folders.archive;
		// Root files and the archive are not held to the note rules.
		const problems = root || archived ? [] : [...parsed.problems];
		const file = path.split("/").pop() as string;
		if (!root && !archived && !this.conventions.notes.filenamePattern.test(file)) problems.push("filename does not match the repo's pattern");
		if (!root && this.conventions.folders.allowed && !this.conventions.folders.allowed.includes(folder)) problems.push(`folder «${folder}» is not in the allowed list`);
		const title = parsed.meta.title ?? firstH1(parsed.body) ?? name;
		const asText = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
		const record = {
			path,
			name,
			folder,
			title,
			description: parsed.meta.description,
			aliases: parsed.meta.aliases,
			type: asText(parsed.meta.fields[this.conventions.rules?.type.field ?? "type"]),
			status: asText(parsed.meta.fields[this.conventions.rules?.status?.field ?? "status"]),
			archived,
			supersededBy: parsed.meta.superseded,
			blobHash: blobHash(content),
			size: Buffer.byteLength(content),
			problems,
		};
		const sections = splitSections(parsed.body, parsed.bodyLine, title);
		const links = parseTypedLinks(content);
		if (!root && !archived) for (const relation of this.unknownRelations(links)) problems.push(`relation «${relation}» is not in the allowed list`);
		return () => this.index.putNote(record, sections, links);
	}

	/** Commit dates and authors per path, newest first, for the given log range. */
	private async commitDates(range: string[], paths?: string[]): Promise<Map<string, { updatedAt: string; updatedBy: string; createdAt: string; createdBy: string }>> {
		const out = await this.git.out(["log", "--no-renames", "--format=%x1e%aI%x1f%an", "--name-only", ...range, ...(paths ? ["--", ...paths] : [])]);
		const dates = new Map<string, { updatedAt: string; updatedBy: string; createdAt: string; createdBy: string }>();
		for (const block of out.split("\x1e")) {
			if (!block.trim()) continue;
			const [header, ...files] = block.split("\n");
			const [at, by] = (header ?? "").split("\x1f") as [string, string];
			for (const f of files) {
				if (!f) continue;
				const d = dates.get(f);
				if (d) {
					d.createdAt = at;
					d.createdBy = by;
				} else dates.set(f, { updatedAt: at, updatedBy: by, createdAt: at, createdBy: by });
			}
		}
		return dates;
	}

	private async fullReindex(head: string | null): Promise<void> {
		const started = Date.now();
		const files = head ? (await this.git.out(["ls-files", "-z"])).split("\0").filter(Boolean) : [];
		const dates = head ? await this.commitDates([head]) : new Map();
		const prepared = await Promise.all(files.map((f) => this.prepareFile(f)));
		this.index.db.exec("BEGIN IMMEDIATE");
		try {
			this.index.clearContent();
			for (const apply of prepared) apply();
			for (const f of files) {
				const d = dates.get(f);
				if (d && f.toLowerCase().endsWith(".md")) this.index.setDates(f, d);
			}
			this.index.resolveLinks();
			this.index.setMeta("indexed_commit", head ?? "");
			this.index.setMeta("conventions_hash", this.conventionsHash);
			this.index.db.exec("COMMIT");
		} catch (error) {
			this.index.db.exec("ROLLBACK");
			throw error;
		}
		this.log("info", "index.full", { files: files.length, ms: Date.now() - started, ...this.index.counts() });
	}

	private async incrementalReindex(from: string, to: string): Promise<void> {
		const started = Date.now();
		const diff = await this.git.out(["diff", "--no-renames", "--name-status", "-z", from, to]);
		const parts = diff.split("\0").filter(Boolean);
		const changed: { status: string; path: string }[] = [];
		for (let i = 0; i + 1 < parts.length; i += 2) changed.push({ status: parts[i] as string, path: parts[i + 1] as string });
		if (changed.some((c) => c.path === CONVENTIONS_FILE)) {
			await this.loadConventions();
			if (this.conventionsHash !== (this.index.getMeta("conventions_hash") ?? "")) return this.fullReindex(to);
		}
		const present = changed.filter((c) => !c.status.startsWith("D")).map((c) => c.path);
		const dates = present.length ? await this.commitDates([`${from}..${to}`], present) : new Map();
		for (const p of present) if (!dates.has(p) && p.toLowerCase().endsWith(".md")) {
			const one = await this.commitDates(["-1", to], [p]);
			const d = one.get(p);
			if (d) dates.set(p, d);
		}
		const prepared = new Map<string, () => void>();
		for (const c of changed) if (!c.status.startsWith("D")) prepared.set(c.path, await this.prepareFile(c.path));
		this.index.db.exec("BEGIN IMMEDIATE");
		try {
			for (const c of changed) {
				if (c.status.startsWith("D")) {
					this.index.removeNote(c.path);
					this.index.removeAsset(c.path);
				} else prepared.get(c.path)?.();
			}
			for (const p of present) {
				const d = dates.get(p);
				if (!d || !p.toLowerCase().endsWith(".md")) continue;
				const existing = this.index.getNote(p);
				const isNew = changed.find((c) => c.path === p)?.status.startsWith("A") ?? false;
				this.index.setDates(p, isNew || !existing?.createdAt ? d : { updatedAt: d.updatedAt, updatedBy: d.updatedBy });
			}
			this.index.resolveLinks();
			this.index.setMeta("indexed_commit", to);
			this.index.db.exec("COMMIT");
		} catch (error) {
			this.index.db.exec("ROLLBACK");
			throw error;
		}
		this.log("info", "index.incremental", { changed: changed.length, ms: Date.now() - started });
	}

	/** Brings the index to HEAD: nothing, incremental, or a full rebuild if it cannot tell what changed. */
	private async reconcileIndex(): Promise<void> {
		const head = await this.git.head();
		const indexed = this.index.getMeta("indexed_commit");
		const sameConventions = (this.index.getMeta("conventions_hash") ?? "") === this.conventionsHash;
		if (indexed !== null && indexed === (head ?? "") && sameConventions) return;
		if (head && indexed && sameConventions && (await this.git.exists(indexed))) return this.incrementalReindex(indexed, head);
		return this.fullReindex(head);
	}

	/** Full rebuild on demand (`cli-memoria reindex`). */
	async rebuildIndex(): Promise<void> {
		await this.lock.run(async () => {
			await this.loadConventions();
			await this.fullReindex(await this.git.head());
		});
	}

	// ── worktree ─────────────────────────────────────────────────────────────

	/** Puts the worktree back to a commit: a crash mid-write left it dirty, or a write failed before its commit. */
	private async restoreWorktree(head: string | null): Promise<void> {
		if (head) await this.git.run(["reset", "-q", "--hard", head]);
		else await this.git.run(["read-tree", "--empty"], { allowFail: true });
		await this.git.run(["clean", "-fdq"]);
	}

	// ── helpers ──────────────────────────────────────────────────────────────

	private abs(path: string): string {
		return join(this.opts.repoDir, ...path.split("/"));
	}

	private async exists(path: string): Promise<boolean> {
		try {
			await lstat(this.abs(path));
			return true;
		} catch {
			return false;
		}
	}

	/** No component of the path may be a symlink: the repo is the only place tools can reach. */
	private async assertNoSymlink(path: string): Promise<void> {
		const parts = path.split("/");
		for (let i = 1; i <= parts.length; i++) {
			const info = await lstat(this.abs(parts.slice(0, i).join("/"))).catch(() => null);
			if (!info) return;
			if (info.isSymbolicLink()) throw new MemoryError("INVALID_PATH", `«${parts.slice(0, i).join("/")}» is a symlink.`, { path });
		}
	}

	private async readText(path: string): Promise<string> {
		return readFile(this.abs(path), "utf8");
	}

	private async writeText(path: string, content: string | Buffer): Promise<void> {
		const abs = this.abs(path);
		await mkdir(dirname(abs), { recursive: true });
		const tmp = `${abs}.${randomBytes(6).toString("hex")}.tmp`;
		await writeFile(tmp, content, "utf8");
		await rename(tmp, abs);
	}

	private suggestions(input: string): string[] {
		const target = normalizeWords(input);
		return this.index
			.allNotes()
			.map((n) => {
				const labels = [n.name, n.title ?? "", ...n.aliases].map(normalizeWords).filter(Boolean);
				const best = Math.min(...labels.map((l) => levenshtein(l, target) / Math.max(l.length, target.length, 1)));
				return { path: n.path, best, same: labels.some((l) => looksLikeSame(l, target)) };
			})
			.filter((x) => x.same || x.best <= 0.4)
			.sort((a, b) => a.best - b.best)
			.slice(0, 5)
			.map((x) => x.path);
	}

	/** Finds the note a client means, by path or by name (`x`, `[[x]]`, `x.md`). */
	resolveNote(ref: NoteRef): NoteRow {
		const hasPath = typeof ref.path === "string" && ref.path.trim() !== "";
		const hasName = typeof ref.name === "string" && ref.name.trim() !== "";
		if (hasPath === hasName) throw new MemoryError("INVALID_ARGUMENT", "Give either «path» or «name».");
		if (hasPath) {
			const path = checkPath(ref.path, this.conventions, "note");
			const row = this.index.getNote(path);
			if (!row) throw new MemoryError("NOT_FOUND", `No note at «${path}».`, { suggestions: this.suggestions(noteName(path)) });
			return row;
		}
		const name = (ref.name as string)
			.trim()
			.replace(/^!?\[\[|\]\]$/g, "")
			.replace(/[#|].*$/, "")
			.split("/")
			.pop()
			?.replace(/\.md$/i, "") as string;
		const rows = this.index.notesByName(name);
		if (rows.length === 0) throw new MemoryError("NOT_FOUND", `No note named «${name}».`, { suggestions: this.suggestions(name) });
		if (rows.length > 1) throw new MemoryError("INVALID_ARGUMENT", `Several notes are named «${name}»; use «path».`, { paths: rows.map((r) => r.path) });
		return rows[0] as NoteRow;
	}

	/**
	 * Frontmatter rules for a write. A note whose frontmatter was already broken (old notes, hand edits) can still
	 * be edited as long as the frontmatter itself is left untouched; the problem comes back as a warning.
	 */
	private validateNote(path: string, content: string, previous?: string): Warning[] {
		if (this.isRootFile(path)) return [];
		const parsed = parseNote(content, this.conventions);
		if (parsed.problems.length === 0) return [];
		if (previous !== undefined && splitFrontmatter(previous).yaml === parsed.yaml) {
			return [{ code: "FRONTMATTER_PROBLEMS", message: `The frontmatter was already invalid and was left as it was: ${parsed.problems.join("; ")}. Fix it when you can.`, problems: parsed.problems }];
		}
		throw new MemoryError("INVALID_FRONTMATTER", `Invalid frontmatter: ${parsed.problems.join("; ")}.`, { problems: parsed.problems, path });
	}

	/**
	 * The memory's `[rules]` for one note of a write: `after` is what will be saved, `before` what is there now (null for
	 * a new note). A new violation of a blocking rule refuses the whole write with RULES_VIOLATED, saying per problem
	 * the line and the fix; what the note already had comes back as a warning. `quiet` drops the warnings (notes a write
	 * only touches on the side, like the links a move rewrites).
	 */
	private checkRules(after: NoteText, before: NoteText | null, opts: CheckOptions & { quiet?: boolean } = {}): Warning[] {
		const rules = this.conventions.rules;
		if (!rules || !rulesApply(this.conventions, after.path)) return [];
		// A version outside the rules (the archive, an excluded folder) is no baseline: coming in, everything counts as new.
		const previous = before && rulesApply(this.conventions, before.path) ? before : null;
		if (this.rulesBatch) {
			this.rulesBatch.push({ after, before: previous, opts });
			return [];
		}
		const check = checkWrite(rules, after, previous, { ...opts, context: opts.context ?? this.ruleContext() });
		if (check.blocking.length) {
			throw new MemoryError("RULES_VIOLATED", blockingMessage(after.path, check), {
				path: after.path,
				violations: check.blocking.map(violationJson),
				...(check.existing.length ? { existing: check.existing.length } : {}),
			});
		}
		return opts.quiet ? [] : warningTexts(check).map((w) => ({ ...w, path: after.path }));
	}

	/** What the rules may ask about other notes: their type, from `overrides` (a submission) or else the index. */
	private ruleContext(overrides?: Map<string, string | null>): RuleContext {
		return { typeOf: (path) => (overrides?.has(path) ? (overrides.get(path) ?? null) : (this.index.getNote(path)?.type ?? null)) };
	}

	/** The notes of a `publish`, judged together (see `checkBatch`): RULES_VIOLATED for all its problems at once. */
	private judgeBatch(entries: BatchEntry[]): Warning[] {
		const rules = this.conventions.rules;
		if (!rules || entries.length === 0) return [];
		// The notes of the submission count as they will be (a main note written in the same publish, for example).
		const pending = new Map<string, string | null>();
		for (const e of entries) {
			if (e.before && !e.after) pending.set(e.before.path, null);
			if (e.after) pending.set(e.after.path, typeOfText(rules, e.after.text));
		}
		const context = this.ruleContext(pending);
		const checks = checkBatch(rules, entries.map((e) => ({ ...e, opts: { ...e.opts, context: e.opts.context ?? context } })));
		const results = entries.flatMap((e, i) => (e.after ? [{ path: e.after.path, check: checks[i] as WriteCheck, quiet: e.opts.quiet ?? false }] : []));
		if (results.some((r) => r.check.blocking.length)) {
			throw new MemoryError("RULES_VIOLATED", batchBlockingMessage(results), { violations: results.flatMap((r) => r.check.blocking.map((v) => ({ path: r.path, ...violationJson(v) }))) });
		}
		return results.filter((r) => !r.quiet).flatMap((r) => warningTexts(r.check).map((w) => ({ ...w, path: r.path })));
	}

	/**
	 * Brings the index entries of some paths in line with the worktree without a commit, so the next change of a
	 * `publish` sees what the previous ones did; `datesAt` also restores their git dates (after a rollback). Links
	 * are resolved once for the whole submission (`resolveBatchLinks`): that is the expensive half.
	 */
	private async refreshIndex(paths: string[], datesAt: string | null = null): Promise<void> {
		const prepared: (() => void)[] = [];
		const gone: string[] = [];
		const present: string[] = [];
		for (const p of new Set(paths)) {
			if (await this.exists(p)) {
				prepared.push(await this.prepareFile(p));
				present.push(p);
			} else gone.push(p);
		}
		const dates = datesAt && present.length ? await this.commitDates([datesAt], present) : new Map();
		this.index.db.exec("BEGIN IMMEDIATE");
		try {
			for (const p of gone) {
				this.index.removeNote(p);
				this.index.removeAsset(p);
			}
			for (const apply of prepared) apply();
			for (const [p, d] of dates) if (p.toLowerCase().endsWith(".md")) this.index.setDates(p, d);
			this.index.db.exec("COMMIT");
		} catch (error) {
			this.index.db.exec("ROLLBACK");
			throw error;
		}
	}

	/** Re-resolves every link once, at the end of a `publish` (or after a rollback of one). */
	private resolveBatchLinks(): void {
		this.index.db.exec("BEGIN IMMEDIATE");
		try {
			this.index.resolveLinks();
			this.index.db.exec("COMMIT");
		} catch (error) {
			this.index.db.exec("ROLLBACK");
			throw error;
		}
	}

	/**
	 * Links that point at a note: the ones already resolved, plus those whose target is still unresolved but
	 * carries the note's name (a `publish` resolves links only at the end, so the changes inside it can see them).
	 */
	private linksTo(path: string): LinkRow[] {
		const pending = this.index.linksToName(noteName(path));
		return pending.length === 0 ? this.index.linksIn(path) : [...this.index.linksIn(path), ...pending];
	}

	/** Relation keys used in the links that `memory.toml` does not allow, in order of appearance. */
	private unknownRelations(links: { relation: string | null }[]): string[] {
		const allowed = this.conventions.relations.allowed;
		if (!allowed) return [];
		return [...new Set(links.map((l) => l.relation).filter((r): r is string => r !== null && !allowed.includes(r)))];
	}

	/** Warnings about a note's links on write: targets that do not exist, and relation keys outside the allowed list. */
	private linkWarnings(content: string, selfPath: string): Warning[] {
		const self = noteName(selfPath).toLowerCase();
		const links = parseTypedLinks(content);
		const missing = new Set<string>();
		for (const link of links) {
			if (link.targetName === self) continue;
			if (this.index.notesByName(link.targetName).length > 0) continue;
			if (this.index.assetsByName(link.targetName).length > 0) continue;
			missing.add(link.rawTarget);
		}
		const warnings: Warning[] = [];
		if (missing.size) warnings.push({ code: "BROKEN_LINKS", message: `Links to notes that do not exist yet: ${[...missing].join(", ")}.`, targets: [...missing] });
		const unknown = this.isRootFile(selfPath) ? [] : this.unknownRelations(links);
		if (unknown.length) {
			warnings.push({
				code: "UNKNOWN_RELATIONS",
				message: `Relation keys not in this memory's list: ${unknown.join(", ")}. Use one of: ${this.conventions.relations.allowed?.join(", ")}.`,
				relations: unknown,
			});
		}
		return warnings;
	}

	private duplicateCandidates(labels: string[], exclude?: string): { path: string; name: string; description: string | null }[] {
		const wanted = labels.filter((l) => normalizeWords(l));
		return this.index
			.allNotes()
			.filter((n) => n.path !== exclude)
			.filter((n) => lookAlikeLabels(noteLabels(n), wanted) !== null)
			.slice(0, 10)
			.map((n) => ({ path: n.path, name: n.name, description: n.description }));
	}

	private checkReason(reason: unknown): string {
		if (typeof reason !== "string" || reason.trim() === "") throw new MemoryError("INVALID_ARGUMENT", "«reason» is required: one line saying why this change is made.");
		const line = reason.replace(/\s+/g, " ").trim();
		if (line.length > 300) throw new MemoryError("INVALID_ARGUMENT", "«reason» must be at most 300 characters.");
		return line;
	}

	private checkHash(path: string, current: string, hash: unknown, required: boolean): void {
		if (hash === undefined || hash === null || hash === "") {
			if (required) throw new MemoryError("INVALID_ARGUMENT", "«hash» is required: read the note first and pass the hash you got.");
			return;
		}
		const now = blobHash(current);
		if (hash !== now) throw new MemoryError("CONFLICT", `«${path}» changed since you read it.`, { path, hash: now, content: current });
	}

	private commitMessage(client: ClientIdentity, tool: string, reason: string, extra: Record<string, string> = {}): string {
		const trailers = [`Client: ${client.id}`, `Tool: ${tool}`];
		if (client.session) trailers.push(`Session: ${client.session.replace(/\s+/g, " ").slice(0, 200)}`);
		for (const [key, value] of Object.entries(extra)) trailers.push(`${key}: ${value}`);
		return `${reason}\n\n${trailers.join("\n")}\n`;
	}

	private authorEnv(client: ClientIdentity): Record<string, string> {
		const local = client.id.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "client";
		return { GIT_AUTHOR_NAME: client.name, GIT_AUTHOR_EMAIL: `${local}@${this.authorDomain()}` };
	}

	/**
	 * Runs one write: apply the change to the worktree, commit it, reindex, push.
	 * Everything happens under the write lock; if anything fails before the commit, the worktree goes back to HEAD.
	 */
	private mutate(
		client: ClientIdentity,
		tool: string,
		rawReason: unknown,
		apply: () => Promise<Applied>,
	): Promise<WriteResult> {
		if (client.scope !== "write") return Promise.reject(READ_ONLY);
		let reason: string;
		try {
			reason = this.checkReason(rawReason);
		} catch (error) {
			return Promise.reject(error);
		}
		return this.lock.run(async () => {
			const before = await this.git.head();
			let applied: Awaited<ReturnType<typeof apply>>;
			try {
				applied = await apply();
				const paths = [...new Set(applied.paths)];
				await this.git.run(["add", "-A", "--", ...paths]);
				const staged = await this.git.run(["diff", "--cached", "--quiet"], { allowFail: true });
				if (staged.code === 0) {
					const contentPath = applied.contentPath ?? applied.result.path;
					const hash = (await this.exists(contentPath)) ? blobHash(await this.readText(contentPath)) : null;
					return { commit: before, hash, ...applied.result, warnings: [...(applied.warnings ?? []), { code: "NO_CHANGES" as const, message: "Nothing changed; no commit was made." }] };
				}
				await this.git.run(["commit", "-q", "--no-verify", "-F", "-"], { input: this.commitMessage(client, tool, reason, applied.trailers), env: this.authorEnv(client) });
			} catch (error) {
				await this.restoreWorktree(before).catch((e) => this.log("error", "worktree.restore_failed", { error: String(e) }));
				throw error;
			}
			const commit = (await this.git.head()) as string;
			if (before) await this.incrementalReindex(before, commit);
			else await this.fullReindex(commit);
			const warnings = [...(applied.warnings ?? [])];
			const contentPath = applied.contentPath ?? applied.result.path;
			const hash = (await this.exists(contentPath)) && contentPath.endsWith(".md") ? blobHash(await this.readText(contentPath)) : null;
			const finalCommit = (await this.git.head()) as string;
			this.log("info", "memory.write", { client: client.id, tool, path: applied.result.path, commit: finalCommit.slice(0, 12), warnings: warnings.map((w) => w.code) });
			try {
				this.opts.onWrite?.();
			} catch (error) {
				this.log("warn", "memory.on_write_failed", { error: String(error) });
			}
			return { commit: finalCommit, hash, ...applied.result, warnings };
		});
	}

	// ── read tools ───────────────────────────────────────────────────────────

	shortIndex(includeArchive = false): {
		full: { folder: string; notes: { path: string; name: string; title: string | null; description: string | null; aliases: string[] }[] }[];
		folders: { folder: string; count: number; names: string[]; more: number }[];
	} {
		const counts = this.index.folderCounts(includeArchive).filter((c) => c.folder !== "");
		const full = this.conventions.folders.indexFull
			.filter((f) => counts.some((c) => c.folder === f))
			.map((folder) => ({
				folder,
				notes: this.index.listNotes({ folder, includeArchive, limit: 10_000, offset: 0 }).map((n) => ({ path: n.path, name: n.name, title: n.title, description: n.description, aliases: n.aliases })),
			}));
		const folders = counts
			.filter((c) => !this.conventions.folders.indexFull.includes(c.folder))
			.map((c) => {
				const names = this.index.listNotes({ folder: c.folder, includeArchive, limit: 8, offset: 0 }).map((n) => n.name);
				return { folder: c.folder, count: c.count, names, more: Math.max(0, c.count - names.length) };
			});
		return { full, folders };
	}

	renderShortIndex(): string {
		const { full, folders } = this.shortIndex();
		const lines: string[] = [];
		for (const f of full) {
			lines.push(`${f.folder}/ (${f.notes.length})`);
			for (const n of f.notes) {
				const aliases = n.aliases.length ? ` [aliases: ${n.aliases.join(", ")}]` : "";
				lines.push(`- [[${n.name}]] — ${n.title ?? n.name}: ${n.description ?? ""}${aliases}`);
			}
		}
		for (const f of folders) lines.push(`${f.folder}/ (${f.count}): ${f.names.join(", ")}${f.more ? `, and ${f.more} more` : ""}`);
		if (this.conventions.folders.archive) lines.push(`(${this.conventions.folders.archive}/ is archived: excluded from list and search unless include_archive is set)`);
		return lines.join("\n");
	}

	/**
	 * What the server sends as MCP `instructions`: the repo's rules file plus the short index. It depends on HEAD
	 * (the index) and on `memory.toml`, so it is cached under both and only computed when a client initializes.
	 */
	async instructions(): Promise<string> {
		const key = `${(await this.git.head()) ?? ""}|${this.conventionsHash}`;
		if (this.instructionsCache?.key === key) return this.instructionsCache.text;
		const parts = [
			"This server is a shared, git-versioned memory of Markdown notes. Every write is a commit attributed to you; give a one-line `reason` in the user's language. Search before creating notes; read a note before rewriting it and pass back its `hash`. Link notes with [[name]]. To say how two notes relate, write the link as a field, `key:: [[name]]` on its own line or `[key:: [[name]]]` inside a sentence; `links` can then filter by that key.",
			`If this host is not set up to use this memory yet, follow the \`setup\` prompt or the \`${SETUP_GUIDE_URI}\` resource (or ${SETUP_GUIDE_URL}).`,
		];
		const allowed = this.conventions.relations.allowed;
		const inUse = this.index.relations().map((r) => r.relation);
		if (allowed) parts.push(`Relation keys of this memory: ${allowed.join(", ")}.`);
		else if (inUse.length) parts.push(`Relation keys already in use (reuse them rather than inventing synonyms): ${inUse.join(", ")}.`);
		const rules = describeRules(this.conventions.rules);
		if (rules) parts.push(rules);
		const file = this.conventions.instructions.file;
		if (file) {
			const text = await readFile(this.abs(file), "utf8").catch(() => null);
			if (text) parts.push(`## Rules of this memory (${file})\n\n${text.trim()}`);
		}
		parts.push(`## Index\n\n${this.renderShortIndex()}`);
		const text = parts.join("\n\n");
		this.instructionsCache = { key, text };
		return text;
	}

	list(args: { folder?: string; include_archive?: boolean; limit?: number; cursor?: string }) {
		if (!args.folder) return { index: this.shortIndex(args.include_archive ?? false) };
		const folder = args.folder.replace(/\/+$/, "");
		const includeArchive = args.include_archive ?? folder === this.conventions.folders.archive;
		const counts = this.index.folderCounts(true);
		if (!counts.some((c) => c.folder === folder)) {
			throw new MemoryError("NOT_FOUND", `No folder «${folder}».`, { folders: counts.map((c) => c.folder).filter(Boolean) });
		}
		const limit = Math.min(Math.max(args.limit ?? 200, 1), 1000);
		const offset = args.cursor ? Number.parseInt(args.cursor, 10) || 0 : 0;
		const rows = this.index.listNotes({ folder, includeArchive, limit: limit + 1, offset });
		return {
			folder,
			notes: rows.slice(0, limit).map((n) => ({
				path: n.path,
				name: n.name,
				title: n.title,
				description: n.description,
				aliases: n.aliases,
				updated_at: n.updatedAt,
				updated_by: n.updatedBy,
				...(n.supersededBy ? { superseded_by: n.supersededBy } : {}),
				...(n.problems.length ? { problems: n.problems } : {}),
			})),
			...(rows.length > limit ? { next_cursor: String(offset + limit) } : {}),
		};
	}

	private searchOpts(args: SearchArgs) {
		const list = (v: string | string[] | undefined) => (v === undefined ? null : (Array.isArray(v) ? v : [v]).map((s) => s.trim().toLowerCase()).filter(Boolean) || null);
		return {
			folder: args.folder ? args.folder.replace(/\/+$/, "") : null,
			includeArchive: args.include_archive ?? false,
			limit: Math.min(Math.max(args.limit ?? 10, 1), 50),
			offset: Math.max(Math.trunc(args.offset ?? 0), 0),
			types: list(args.type),
			statuses: list(args.status),
			groupByNote: args.group_by_note ?? true,
			highlight: args.highlight ?? true,
		};
	}

	private ftsQuery(args: SearchArgs) {
		const q = buildFtsQuery(args.query ?? "");
		if (!q) throw new MemoryError("INVALID_ARGUMENT", "The query has no words to search for.");
		return q;
	}

	private textHits(args: SearchArgs, limit?: number): { mode: "all" | "any"; hits: SearchHit[]; total: number } {
		const q = this.ftsQuery(args);
		const opts = { ...this.searchOpts(args), ...(limit ? { limit } : {}) };
		let mode: "all" | "any" = "all";
		let page = this.index.search(q.and, opts);
		// Only when «all words» has nothing at all: a page past the end is empty but not a reason to widen the search.
		if (page.total === 0 && q.or !== q.and) {
			page = this.index.search(q.or, opts);
			mode = "any";
		}
		return { mode, hits: page.hits, total: page.total };
	}

	private static hitsOut(hits: (SearchHit | null)[]) {
		return hits
			.filter((h): h is SearchHit => h !== null)
			.map((h) => ({
				path: h.path,
				name: h.name,
				description: h.description,
				...(h.updatedAt ? { updated_at: h.updatedAt } : {}),
				type: h.type,
				status: h.status,
				section: { heading: h.section.heading, level: h.section.level, line_start: h.section.lineStart, line_end: h.section.lineEnd },
				snippet: h.snippet,
				score: h.score,
			}));
	}

	/** Full-text search (FTS5 bm25): one page of hits, the total, and where the next page starts. */
	search(args: SearchArgs) {
		const offset = Math.max(Math.trunc(args.offset ?? 0), 0);
		const limit = this.searchOpts(args).limit;
		const { mode, hits, total } = this.textHits({ ...args, offset });
		const next = offset + hits.length;
		return { mode, hits: MemoryService.hitsOut(hits), total, ...(next < total ? { next_offset: next } : {}) };
	}

	/** The pending lines of the memory (sections named «Pendiente» by default), soonest first. */
	deadlines(args: { folder?: string; include_undated?: boolean; include_done?: boolean; limit?: number }) {
		const folder = args.folder ? args.folder.trim().replace(/^\.\/|\/+$/g, "") : null;
		const limit = Math.min(Math.max(args.limit ?? 200, 1), 1000);
		// The validation rule is off by default (no sections); the deadlines are still read from «Pendiente».
		const configured = this.conventions.rules?.pending.sections;
		const sectionNames = configured?.length ? configured : [PENDING_SECTION];
		const notes = new Map(this.index.allNotes().map((n) => [n.path, n]));
		const byNote = new Map<string, ReturnType<SearchIndex["sectionTexts"]>>();
		for (const section of this.index.sectionTexts()) {
			const note = notes.get(section.path);
			if (!note || note.archived || (folder !== null && note.folder !== folder)) continue;
			let list = byNote.get(section.path);
			if (!list) {
				list = [];
				byNote.set(section.path, list);
			}
			list.push(section);
		}
		const items: DeadlineItem[] = [];
		for (const [path, noteSections] of byNote) {
			const note = notes.get(path) as NoteRow;
			for (const section of sectionsMatching(noteSections, sectionNames).matched) {
				section.text.split("\n").forEach((line, i) => {
					const pending = parsePendingLine(line);
					if (!pending) return;
					if (pending.done && !args.include_done) return;
					if (pending.date === null && !args.include_undated) return;
					items.push({
						path: note.path,
						name: note.name,
						line: section.lineStart + i,
						done: pending.done,
						text: pending.text,
						owner: pending.owner,
						date: pending.date,
						date_precision: pending.precision,
						origin: pending.origin,
					});
				});
			}
		}
		items.sort((a, b) => deadlineKey(a).localeCompare(deadlineKey(b)) || a.path.localeCompare(b.path) || a.line - b.line);
		return { items: items.slice(0, limit), total: items.length, ...(items.length > limit ? { truncated: true } : {}) };
	}

	async read(args: NoteRef & { section?: string; revision?: string }) {
		let path: string;
		let content: string;
		let row: NoteRow | null = null;
		if (args.revision) {
			const rev = args.revision.trim();
			if (!/^[\w./~^@{}-]+$/.test(rev) || rev.startsWith("-") || !(await this.git.exists(rev))) throw new MemoryError("INVALID_REVISION", `Unknown revision «${args.revision}».`);
			path = args.path ? checkPath(args.path, this.conventions, "note") : this.resolveNote(args).path;
			const shown = await this.git.run(["show", `${rev}:${path}`], { allowFail: true });
			if (shown.code !== 0) throw new MemoryError("NOT_FOUND", `«${path}» does not exist at ${rev}.`);
			content = shown.stdout;
		} else {
			row = this.resolveNote(args);
			path = row.path;
			content = await this.readText(path);
		}
		const parsed = parseNote(content, this.conventions);
		const title = parsed.meta.title ?? firstH1(parsed.body) ?? noteName(path);
		const sections = splitSections(parsed.body, parsed.bodyLine, title);
		let body = content;
		if (args.section) {
			const want = normalizeWords(args.section.replace(/^#+\s*/, ""));
			const found = sections.find((s) => normalizeWords(s.heading) === want);
			if (!found) throw new MemoryError("SECTION_NOT_FOUND", `No section «${args.section}» in «${path}».`, { headings: sections.map((s) => s.heading) });
			body = found.text;
		}
		const dupes = row ? this.index.notesByName(row.name).filter((n) => n.path !== path).map((n) => n.path) : [];
		const problems = [...(row?.problems ?? []), ...dupes.map((p) => `duplicate name: also at ${p}`)];
		return {
			path,
			name: noteName(path),
			hash: blobHash(content),
			frontmatter: parsed.meta.fields,
			content: body,
			sections: sections.map((s) => ({ heading: s.heading, level: s.level, line_start: s.lineStart })),
			...(row
				? {
						updated_at: row.updatedAt,
						updated_by: row.updatedBy,
						links_out: this.index.linksOut(path).length,
						links_in: this.index.linksIn(path).filter((l) => l.srcPath !== path).length,
					}
				: { revision: args.revision }),
			...(problems.length ? { problems } : {}),
		};
	}

	async links(args: NoteRef & { direction?: "in" | "out" | "both"; relation?: string }) {
		const row = this.resolveNote(args);
		const direction = args.direction ?? "both";
		const relation = args.relation?.trim().replace(/::?$/, "").toLowerCase() || undefined;
		const result: Record<string, unknown> = { path: row.path, ...(relation ? { relation } : {}) };
		if (direction !== "in") {
			result.out = this.index.linksOut(row.path, relation).map((l) => ({
				target_name: l.targetName,
				target_path: l.targetPath,
				...(l.heading ? { heading: l.heading } : {}),
				...(l.embed ? { embed: true } : {}),
				...(l.relation ? { relation: l.relation } : {}),
				line: l.line,
			}));
		}
		if (direction !== "out") {
			const incoming = [...this.index.linksIn(row.path, relation)];
			const texts = new Map<string, string[]>();
			const inList = [];
			for (const l of incoming) {
				if (l.srcPath === row.path) continue;
				if (!texts.has(l.srcPath)) texts.set(l.srcPath, (await this.readText(l.srcPath).catch(() => "")).split("\n"));
				const context = (texts.get(l.srcPath)?.[l.line - 1] ?? "").trim();
				inList.push({ src_path: l.srcPath, ...(l.relation ? { relation: l.relation } : {}), line: l.line, context: context.length > 240 ? `${context.slice(0, 237)}…` : context });
			}
			result.in = inList;
		}
		return result;
	}

	async history(args: NoteRef & { limit?: number }) {
		let path: string;
		if (args.path) {
			path = checkPath(args.path, this.conventions, "note");
		} else path = this.resolveNote(args).path;
		const limit = Math.min(Math.max(args.limit ?? 20, 1), 200);
		const out = await this.git.out(["log", "--follow", `-n${limit}`, "--format=%x1e%H%x1f%aI%x1f%an%x1f%ae%x1f%s%x1f%(trailers:only=true,unfold=true)", "--", path]);
		const commits = out
			.split("\x1e")
			.filter((b) => b.trim())
			.map((b) => {
				const [commit, date, author, email, message, trailerText] = b.split("\x1f") as string[];
				const trailers: Record<string, string> = {};
				for (const line of (trailerText ?? "").split("\n")) {
					const m = /^([\w-]+):\s*(.*)$/.exec(line.trim());
					if (m) trailers[m[1] as string] = m[2] as string;
				}
				return { commit, date, author, email, message, trailers };
			});
		if (commits.length === 0) throw new MemoryError("NOT_FOUND", `No history for «${path}».`);
		return { path, commits };
	}

	/**
	 * The latest commits on the branch, newest first, with the files each one touched.
	 * Files only in the archive are left out (and commits that touched nothing else) unless include_archive.
	 */
	async recent(args: { limit?: number; since?: string; folder?: string; client?: string; include_archive?: boolean }): Promise<{ commits: RecentCommit[]; since?: string }> {
		const limit = Math.min(Math.max(args.limit ?? 20, 1), 200);
		const since = args.since?.trim() ? parseSince(args.since) : null;
		const folder = args.folder ? args.folder.trim().replace(/^\.\/|\/+$/g, "") : null;
		if (folder !== null && (folder === "" || folder.startsWith("-") || folder.split("/").some((p) => p === "" || p.startsWith(".")))) {
			throw new MemoryError("INVALID_ARGUMENT", `Invalid folder «${args.folder}».`);
		}
		const archive = this.conventions.folders.archive;
		const includeArchive = args.include_archive ?? (folder !== null && folder === archive);
		const hidden = (p: string) => !includeArchive && archive !== null && topFolder(p) === archive;
		const client = args.client?.trim().toLowerCase() || null;
		if (!(await this.git.head())) return { commits: [] };
		const commits: RecentCommit[] = [];
		// Filters that drop commits after git has listed them read the log in pages.
		const page = client || since || !includeArchive ? Math.max(limit * 4, 100) : limit;
		for (let skip = 0; commits.length < limit; skip += page) {
			const out = await this.git.out([
				"log",
				`-n${page}`,
				`--skip=${skip}`,
				"-M",
				"--name-status",
				"--format=%x1e%H%x1f%aI%x1f%an%x1f%s%x1f%(trailers:only=true,unfold=true)%x1f",
				...(since ? [`--since=${since}`] : []),
				...(folder ? ["--full-diff", "--", `${folder}/`] : []),
			]);
			const blocks = out.split("\x1e").filter((b) => b.trim());
			for (const block of blocks) {
				const [commit, date, author, reason, trailerText, files] = block.split("\x1f") as string[];
				const trailers: Record<string, string> = {};
				for (const line of (trailerText ?? "").split("\n")) {
					const m = /^([\w-]+):\s*(.*)$/.exec(line.trim());
					if (m) trailers[m[1] as string] = m[2] as string;
				}
				if (client && trailers.Client?.toLowerCase() !== client && author?.toLowerCase() !== client) continue;
				if (since && Date.parse(date as string) < Date.parse(since)) continue; // git's --since is a hint, not exact
				const changes = parseNameStatus(files ?? "");
				const visible = changes.filter((c) => !hidden(c.path) || (c.from !== undefined && !hidden(c.from)));
				if (changes.length > 0 && visible.length === 0) continue;
				commits.push({
					commit: commit as string,
					date: date as string,
					author: author as string,
					client: trailers.Client ?? null,
					tool: trailers.Tool ?? null,
					...(trailers.Session ? { session: trailers.Session } : {}),
					...(trailers.Reverts ? { reverts: trailers.Reverts } : {}),
					reason: reason as string,
					notes: visible.map((c) => ({
						path: c.path,
						...(/\.md$/i.test(c.path) ? { name: noteName(c.path) } : {}),
						change: CHANGE_NAMES[c.status] ?? "modified",
						...(c.from ? { from: c.from } : {}),
					})),
				});
				if (commits.length === limit) break;
			}
			if (blocks.length < page) break;
		}
		return { commits, ...(since ? { since } : {}) };
	}

	/** Maintenance worklist from the index (see lint.ts). `nowMs` is for tests. */
	lint(args: LintArgs = {}, nowMs: number = Date.now()) {
		return lint(this.index, this.conventions, args, nowMs, (path) => {
			try {
				return readFileSync(this.abs(path), "utf8");
			} catch {
				return null;
			}
		});
	}

	// ── write tools ──────────────────────────────────────────────────────────

	create(client: ClientIdentity, args: { path: string; content: string; reason: string; confirm_new?: boolean }): Promise<WriteResult> {
		return this.mutate(client, "create", args.reason, () => this.applyCreate(args));
	}

	private async applyCreate(args: { path: string; content: string; confirm_new?: boolean }): Promise<Applied> {
		const path = checkPath(args.path, this.conventions, "note");
		if (!this.isRootFile(path)) checkNewFilename(path, this.conventions);
		await this.assertNoSymlink(path);
		if (typeof args.content !== "string") throw new MemoryError("INVALID_ARGUMENT", "«content» is required.");
		if (await this.exists(path)) throw new MemoryError("ALREADY_EXISTS", `«${path}» already exists; use edit or write.`, { path });
		const name = noteName(path);
		const taken = this.index.notesByName(name);
		if (taken.length) throw new MemoryError("NAME_TAKEN", `A note named «${name}» already exists at ${taken[0]?.path}; names must be unique across folders.`, { existing: taken.map((t) => t.path) });
		this.validateNote(path, args.content);
		const ruleWarnings = this.checkRules({ path, text: args.content }, null);
		if (!args.confirm_new) {
			const meta = parseNote(args.content, this.conventions).meta;
			const candidates = this.duplicateCandidates([name.replace(/-/g, " "), meta.title ?? "", ...meta.aliases]);
			if (candidates.length) {
				throw new MemoryError("DUPLICATE_CANDIDATES", "Some existing notes look like the same thing. Read them; if this really is new, call create again with confirm_new: true.", { candidates });
			}
		}
		await this.writeText(path, args.content);
		return { paths: [path], result: { path }, warnings: [...ruleWarnings, ...this.linkWarnings(args.content, path)] };
	}

	edit(client: ClientIdentity, args: NoteRef & { edits: { old_string: string; new_string: string; replace_all?: boolean }[]; reason: string; hash?: string }): Promise<WriteResult> {
		return this.mutate(client, "edit", args.reason, () => this.applyEdit(args));
	}

	private async applyEdit(args: NoteRef & { edits: { old_string: string; new_string: string; replace_all?: boolean }[]; hash?: string }): Promise<Applied> {
		const row = this.resolveNote(args);
		await this.assertNoSymlink(row.path);
		const current = await this.readText(row.path);
		this.checkHash(row.path, current, args.hash, false);
		if (!Array.isArray(args.edits) || args.edits.length === 0) throw new MemoryError("INVALID_ARGUMENT", "«edits» must be a non-empty list.");
		const crlf = current.includes("\r\n");
		let text = current;
		args.edits.forEach((e, i) => {
			if (typeof e.old_string !== "string" || e.old_string === "" || typeof e.new_string !== "string") throw new MemoryError("INVALID_ARGUMENT", `Edit ${i}: old_string must be non-empty and new_string a string.`, { edit: i });
			let oldS = e.old_string;
			let newS = e.new_string;
			let count = text.split(oldS).length - 1;
			if (count === 0 && crlf && oldS.includes("\n") && !oldS.includes("\r\n")) {
				oldS = oldS.replace(/\n/g, "\r\n");
				newS = newS.replace(/\r?\n/g, "\r\n");
				count = text.split(oldS).length - 1;
			}
			if (count === 0) throw new MemoryError("EDIT_NO_MATCH", `Edit ${i}: old_string was not found${i > 0 ? " (after applying the previous edits)" : ""}.`, { edit: i });
			if (count > 1 && !e.replace_all) throw new MemoryError("EDIT_AMBIGUOUS", `Edit ${i}: old_string appears ${count} times; add context or set replace_all.`, { edit: i, occurrences: count });
			if (e.replace_all) text = text.split(oldS).join(newS);
			else {
				const at = text.indexOf(oldS);
				text = text.slice(0, at) + newS + text.slice(at + oldS.length);
			}
		});
		const fmWarnings = this.validateNote(row.path, text, current);
		const ruleWarnings = this.checkRules({ path: row.path, text }, { path: row.path, text: current });
		await this.writeText(row.path, text);
		return { paths: [row.path], result: { path: row.path }, warnings: [...fmWarnings, ...ruleWarnings, ...this.linkWarnings(text, row.path)] };
	}

	write(client: ClientIdentity, args: NoteRef & { content: string; hash: string; reason: string }): Promise<WriteResult> {
		return this.mutate(client, "write", args.reason, () => this.applyWrite(args));
	}

	private async applyWrite(args: NoteRef & { content: string; hash: string }): Promise<Applied> {
		const row = this.resolveNote(args);
		await this.assertNoSymlink(row.path);
		const current = await this.readText(row.path);
		this.checkHash(row.path, current, args.hash, true);
		if (typeof args.content !== "string") throw new MemoryError("INVALID_ARGUMENT", "«content» is required.");
		const fmWarnings = this.validateNote(row.path, args.content, current);
		const ruleWarnings = this.checkRules({ path: row.path, text: args.content }, { path: row.path, text: current });
		await this.writeText(row.path, args.content);
		return { paths: [row.path], result: { path: row.path }, warnings: [...fmWarnings, ...ruleWarnings, ...this.linkWarnings(args.content, row.path)] };
	}

	move(client: ClientIdentity, args: { from: string; to: string; hash: string; reason: string }): Promise<WriteResult> {
		return this.mutate(client, "move", args.reason, () => this.applyMove(args));
	}

	private async applyMove(args: { from: string; to: string; hash: string }): Promise<Applied> {
		if (typeof args.from !== "string" || !args.from.trim()) throw new MemoryError("INVALID_ARGUMENT", "«from» is required: a path or a name.");
		const row = this.resolveNote(args.from.includes("/") || /\.md$/i.test(args.from.trim()) ? { path: args.from } : { name: args.from });
		if (this.isRootFile(row.path)) throw new MemoryError("INVALID_PATH", `«${row.path}» is a root file and cannot be moved.`);
		const to = checkPath(args.to, this.conventions, "note");
		if (this.isRootFile(to)) throw new MemoryError("INVALID_PATH", "Notes cannot be moved to the repo root.");
		checkNewFilename(to, this.conventions);
		if (to === row.path) throw new MemoryError("INVALID_ARGUMENT", "«to» is the same as the current path.");
		await this.assertNoSymlink(row.path);
		await this.assertNoSymlink(to);
		const current = await this.readText(row.path);
		this.checkHash(row.path, current, args.hash, true);
		const caseOnly = to.toLowerCase() === row.path.toLowerCase();
		if (!caseOnly && (await this.exists(to))) throw new MemoryError("ALREADY_EXISTS", `«${to}» already exists.`, { path: to });
		const oldName = row.name;
		const newName = noteName(to);
		const renamed = oldName.toLowerCase() !== newName.toLowerCase() || oldName !== newName;
		if (oldName.toLowerCase() !== newName.toLowerCase()) {
			const taken = this.index.notesByName(newName).filter((n) => n.path !== row.path);
			if (taken.length) throw new MemoryError("NAME_TAKEN", `A note named «${newName}» already exists at ${taken[0]?.path}.`, { existing: taken.map((t) => t.path) });
		}
		const paths = [row.path, to];
		await mkdir(dirname(this.abs(to)), { recursive: true });
		if (caseOnly) {
			const tmp = `${this.abs(row.path)}.${randomBytes(4).toString("hex")}.mv`;
			await rename(this.abs(row.path), tmp);
			await rename(tmp, this.abs(to));
		} else await rename(this.abs(row.path), this.abs(to));
		let rewritten = 0;
		let movedText = current;
		if (renamed) {
			const oldKey = oldName.toLowerCase();
			const referrers = new Set(this.linksTo(row.path).map((l) => l.srcPath));
			referrers.add(row.path);
			for (const src of referrers) {
				const file = src === row.path ? to : src;
				const text = await this.readText(file);
				const out = rewriteWikiLinks(text, (l) => (l.targetName === oldKey ? newName : null));
				if (out.count > 0) {
					if (src === row.path) movedText = out.text;
					else this.checkRules({ path: file, text: out.text }, { path: file, text }, { quiet: true });
					await this.writeText(file, out.text);
					paths.push(file);
					rewritten += out.count;
				}
			}
		}
		// The note is judged where it goes against what it was where it was: out of the archive, or out of a folder
		// without types, its problems count as new.
		const warnings = this.checkRules({ path: to, text: movedText }, { path: row.path, text: current });
		return { paths, result: { path: to, from: row.path, links_rewritten: rewritten }, warnings };
	}

	delete(client: ClientIdentity, args: NoteRef & { hash: string; reason: string }): Promise<WriteResult> {
		return this.mutate(client, "delete", args.reason, () => this.applyDelete(args));
	}

	private async applyDelete(args: NoteRef & { hash: string }): Promise<Applied> {
		const row = this.resolveNote(args);
		if (this.isRootFile(row.path)) throw new MemoryError("INVALID_PATH", `«${row.path}» is a root file and cannot be deleted.`);
		await this.assertNoSymlink(row.path);
		const current = await this.readText(row.path);
		this.checkHash(row.path, current, args.hash, true);
		// In a publish, what this note had may go to another note of it (merging notes).
		if (this.rulesBatch && rulesApply(this.conventions, row.path)) this.rulesBatch.push({ after: null, before: { path: row.path, text: current }, opts: {} });
		const backlinks = this.linksTo(row.path).filter((l) => l.srcPath !== row.path);
		if (backlinks.length) {
			throw new MemoryError("HAS_BACKLINKS", `Other notes link to «${row.name}»; fix or remove those links first.`, { backlinks: backlinks.map((l) => ({ src_path: l.srcPath, line: l.line })) });
		}
		await rm(this.abs(row.path));
		return { paths: [row.path], result: { path: row.path } };
	}

	/**
	 * Several commits of changes as one submission, the way `memoria publicar` sends the commits of a working copy:
	 * each commit becomes one commit here with its reason, the changes run in order (each sees what the previous ones
	 * did), and the rules are judged over the whole submission at the end, so a line may leave the «Fuentes» of one
	 * note if it enters, unchanged, those of another (splitting a note). All or nothing: if any change or rule fails,
	 * the worktree, the branch and the index go back to where they were. Links are resolved once, at the end.
	 */
	publish(
		client: ClientIdentity,
		args: { commits: { reason: string; changes: PublishChange[] }[]; confirm_new?: boolean },
	): Promise<{ commit: string | null; commits: { commit: string; reason: string; changes: Record<string, unknown>[] }[]; hashes: Record<string, string | null>; warnings: Warning[] }> {
		if (client.scope !== "write") return Promise.reject(READ_ONLY);
		let reasons: string[];
		try {
			if (!Array.isArray(args.commits) || args.commits.length === 0) throw new MemoryError("INVALID_ARGUMENT", "«commits» must be a non-empty list.");
			reasons = args.commits.map((c, i) => {
				if (!c || !Array.isArray(c.changes) || c.changes.length === 0) throw new MemoryError("INVALID_ARGUMENT", `Commit ${i + 1}: «changes» must be a non-empty list.`, { commit: i });
				return this.checkReason(c.reason);
			});
			const total = args.commits.reduce((n, c) => n + c.changes.length, 0);
			if (total > MAX_PUBLISH_CHANGES) throw new MemoryError("INVALID_ARGUMENT", `At most ${MAX_PUBLISH_CHANGES} changes per submission (got ${total}); split it.`);
		} catch (error) {
			return Promise.reject(error);
		}
		return this.lock.run(async () => {
			const before = await this.git.head();
			const touched = new Set<string>();
			const made: { commit: string; reason: string; changes: Record<string, unknown>[] }[] = [];
			const warnings: Warning[] = [];
			this.rulesBatch = [];
			try {
				for (const [ci, c] of args.commits.entries()) {
					const reason = reasons[ci] as string;
					const paths: string[] = [];
					const done: Record<string, unknown>[] = [];
					for (const [i, change] of c.changes.entries()) {
						let applied: Applied;
						try {
							applied = await this.applyChange(change, args.confirm_new);
						} catch (error) {
							if (!(error instanceof MemoryError)) throw error;
							const what = change?.op === "move" ? `move ${change.from} → ${change.to}` : `${change?.op} ${change?.path}`;
							throw new MemoryError(error.code, `Nothing was saved. Commit ${ci + 1}, change ${i + 1} (${what}): ${error.message}`, { ...error.details, commit: ci, change: i });
						}
						paths.push(...applied.paths);
						for (const p of applied.paths) touched.add(p);
						await this.refreshIndex(applied.paths);
						done.push({ op: change.op, ...applied.result });
						for (const w of applied.warnings ?? []) warnings.push({ ...w, commit: ci, change: i });
					}
					await this.git.run(["add", "-A", "--", ...new Set(paths)]);
					if ((await this.git.run(["diff", "--cached", "--quiet"], { allowFail: true })).code === 0) {
						warnings.push({ code: "NO_CHANGES", message: `Commit ${ci + 1} («${reason}») changed nothing; no commit was made for it.`, commit: ci });
						continue;
					}
					await this.git.run(["commit", "-q", "--no-verify", "-F", "-"], { input: this.commitMessage(client, "publish", reason), env: this.authorEnv(client) });
					made.push({ commit: (await this.git.head()) as string, reason, changes: done });
				}
				warnings.push(...this.judgeBatch(this.rulesBatch));
			} catch (error) {
				await this.restoreWorktree(before).catch((e) => this.log("error", "worktree.restore_failed", { error: String(e) }));
				await this.refreshIndex([...touched], before).catch((e) => this.log("error", "index.restore_failed", { error: String(e) }));
				throw error;
			} finally {
				this.rulesBatch = null;
			}
			if (made.length === 0) return { commit: before, commits: [], hashes: {}, warnings };
			// Every change above left the worktree in its place: the links of the whole submission are resolved once.
			this.resolveBatchLinks();
			const head = (await this.git.head()) as string;
			if (before) await this.incrementalReindex(before, head);
			else await this.fullReindex(head);
			const final = (await this.git.out(["rev-list", "--reverse", `-n${made.length}`, "HEAD"])).trim().split("\n");
			made.forEach((m, i) => {
				m.commit = final[i] ?? m.commit;
			});
			const hashes: Record<string, string | null> = {};
			for (const p of touched) if (/\.md$/i.test(p)) hashes[p] = (await this.exists(p)) ? blobHash(await this.readText(p)) : null;
			this.log("info", "memory.write", { client: client.id, tool: "publish", commits: made.length, paths: touched.size, warnings: warnings.map((w) => w.code) });
			return { commit: final.at(-1) ?? head, commits: made, hashes, warnings };
		});
	}

	private applyChange(change: PublishChange, confirmNew?: boolean): Promise<Applied> {
		switch (change?.op) {
			case "create":
				return this.applyCreate({ path: change.path as string, content: change.content as string, confirm_new: confirmNew });
			case "write":
				return this.applyWrite({ path: change.path, content: change.content as string, hash: change.hash as string });
			case "move":
				return this.applyMove({ from: change.from as string, to: change.to as string, hash: change.hash as string });
			case "delete":
				return this.applyDelete({ path: change.path, hash: change.hash as string });
			default:
				return Promise.reject(new MemoryError("INVALID_ARGUMENT", `Unknown op «${String(change?.op)}»: use create, write, move or delete.`));
		}
	}

	/** Full hash of a commit given by a client, which must be on the current branch. */
	private async branchCommit(input: unknown): Promise<string> {
		const rev = typeof input === "string" ? input.trim() : "";
		if (!rev) throw new MemoryError("INVALID_ARGUMENT", "«commit» is required: a hash from `recent` or `history`.");
		if (!/^[\w./~^@{}-]+$/.test(rev) || rev.startsWith("-") || !(await this.git.exists(rev))) throw new MemoryError("INVALID_REVISION", `Unknown commit «${rev}».`);
		const full = (await this.git.out(["rev-parse", "--verify", `${rev}^{commit}`])).trim();
		const onBranch = (await this.git.run(["merge-base", "--is-ancestor", full, "HEAD"], { allowFail: true })).code === 0;
		if (!onBranch) throw new MemoryError("INVALID_REVISION", `Commit «${rev}» is not part of the memory's history (branch ${this.branch}).`);
		return full;
	}

	/** Blob id of a file at a revision, or null when it does not exist there. */
	private async blobAt(rev: string, path: string): Promise<string | null> {
		const r = await this.git.run(["rev-parse", "-q", "--verify", `${rev}:${path}`], { allowFail: true });
		return r.code === 0 ? r.stdout.trim() : null;
	}

	private async blobText(id: string): Promise<string> {
		return this.git.out(["cat-file", "blob", id]);
	}

	/** A blob as raw bytes, for files copied from history unchanged (no round trip through UTF-8). */
	private async blobBytes(id: string): Promise<Buffer> {
		return this.git.bytes(["cat-file", "blob", id]);
	}

	/** Three-way merge of text (`git merge-file`): the result, or null when the changes overlap. */
	private async mergeText(ours: string, base: string, theirs: string): Promise<string | null> {
		const dir = await mkdtemp(join(tmpdir(), "mm-merge-"));
		try {
			const files = ["ours", "base", "theirs"].map((f) => join(dir, f));
			await Promise.all([ours, base, theirs].map((text, i) => writeFile(files[i] as string, text, "utf8")));
			const r = await this.git.run(["merge-file", "-p", "-q", ...files], { allowFail: true });
			return r.code === 0 ? r.stdout : null;
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	}

	/**
	 * Undoes a commit, or only what it did to one note: every file it touched goes back to its state before it,
	 * as one new commit. Later changes to the same files are kept when they do not overlap (three-way merge);
	 * otherwise nothing is changed and it fails with REVERT_CONFLICT. A file that is not a note (a binary, which belongs
	 * in the archives of lisa, not here) is never rewritten from history: it can be removed or moved back, but not
	 * restored. `.gitattributes` is left alone.
	 */
	revert(client: ClientIdentity, args: NoteRef & { commit: string; reason: string }): Promise<WriteResult> {
		return this.mutate(
			client,
			"revert",
			args.reason,
			async () => {
				const target = await this.branchCommit(args.commit);
				const short = target.slice(0, 12);
				const parents = (await this.git.out(["rev-list", "--parents", "-n1", target])).trim().split(" ").slice(1);
				if (parents.length > 1) throw new MemoryError("INVALID_REVISION", `«${short}» is a merge commit; revert the commits it brought in instead.`);
				const base = parents[0] ?? EMPTY_TREE;
				let changes: FileChange[] = parseNameStatus(await this.git.out(["diff", "-M", "--name-status", base, target])).filter((c) => c.path !== ".gitattributes" && c.from !== ".gitattributes");
				let only: string | null = null;
				if ((args.path ?? "").trim() || (args.name ?? "").trim()) {
					if ((args.path ?? "").trim() && (args.name ?? "").trim()) throw new MemoryError("INVALID_ARGUMENT", "Give either «path» or «name», not both.");
					const wanted = args.path?.trim() ? checkPath(args.path, this.conventions, "note") : null;
					const key = wanted ? null : targetNameOf((args.name as string).trim().replace(/^!?\[\[|\]\]$/g, "").replace(/[#|].*$/, ""));
					const matches = (p: string | undefined) => p !== undefined && /\.md$/i.test(p) && (wanted ? p === wanted : targetNameOf(p) === key);
					changes = changes.filter((c) => matches(c.path) || matches(c.from));
					if (changes.length === 0) throw new MemoryError("NOT_FOUND", `Commit ${short} did not touch «${args.path ?? args.name}».`);
					if (changes.length > 1) throw new MemoryError("INVALID_ARGUMENT", `Several notes in ${short} match «${args.name}»; use «path».`, { paths: changes.map((c) => c.path) });
					only = changes[0]?.path ?? null;
				}
				if (changes.length === 0) throw new MemoryError("NOT_RESTORABLE", `Commit ${short} changed nothing that can be reverted.`);

				const isText = (p: string) => /\.md$/i.test(p) || !p.includes("/");
				const notRestorable = (p: string) =>
					new MemoryError("NOT_RESTORABLE", `«${p}» is not a note; revert cannot bring its old content back. Put the file back by hand${only ? "" : ", or revert only the note with «path»"}.`, { path: p });
				const conflict = async (p: string, why: string) => {
					const later = (await this.git.out(["log", "--format=%H %s", `${target}..HEAD`, "--", p])).trim().split("\n").filter(Boolean);
					return new MemoryError("REVERT_CONFLICT", `«${p}» ${why} since ${short}; nothing was reverted. Change it by hand instead.`, {
						path: p,
						later_commits: later.map((l) => ({ commit: l.slice(0, 40), message: l.slice(41) })),
					});
				};
				let renamedLater: FileChange[] | null = null;
				/** Whether a path was moved (renamed) by a later commit, as opposed to deleted. */
				const movedSince = async (p: string) => {
					renamedLater ??= parseNameStatus(await this.git.out(["log", "-M", "--diff-filter=R", "--name-status", "--format=", `${target}..HEAD`]));
					return renamedLater.some((r) => r.from === p);
				};
				const writes = new Map<string, string>(); // text, for the checks below
				const raw = new Map<string, Buffer>(); // exact bytes to write instead, for files copied from history unchanged
				/** Old text back on top of the current one, keeping later changes that do not overlap. */
				const restoreText = async (dest: string, p: string, now: string, was: string, old: string) => {
					if (now === was) {
						const bytes = await this.blobBytes(old);
						raw.set(dest, bytes);
						writes.set(dest, bytes.toString("utf8"));
						return;
					}
					const merged = await this.mergeText(await this.blobText(now), await this.blobText(was), await this.blobText(old));
					if (merged === null) throw await conflict(p, "was changed again where this commit changed it");
					writes.set(dest, merged);
				};

				const removes = new Set<string>();
				const renames: { from: string; to: string }[] = [];
				const created = new Set<string>(); // paths that do not exist now and the revert brings back
				const summary: { path: string; change: "restored" | "removed" | "reverted" | "moved_back"; from?: string }[] = [];
				for (const c of changes) {
					const now = await this.blobAt("HEAD", c.path);
					const was = await this.blobAt(target, c.path);
					if (c.status === "A" || c.status === "C") {
						if (now === null) {
							if (await movedSince(c.path)) throw await conflict(c.path, "was moved");
							continue; // already gone
						}
						if (now !== was) throw await conflict(c.path, "was changed");
						removes.add(c.path);
						summary.push({ path: c.path, change: "removed" });
					} else if (c.status === "D") {
						const old = (await this.blobAt(base, c.path)) as string;
						if (now === old) continue; // already back
						if (now !== null) throw await conflict(c.path, "was created again");
						if (!isText(c.path)) throw notRestorable(c.path);
						await restoreText(c.path, c.path, old, old, old);
						created.add(c.path);
						summary.push({ path: c.path, change: "restored" });
					} else if (c.status === "R" && c.from) {
						const old = (await this.blobAt(base, c.from)) as string;
						const nowOld = await this.blobAt("HEAD", c.from);
						if (now === null && nowOld === old) continue; // already moved back
						if (now === null) throw await conflict(c.path, "was moved or deleted");
						if (nowOld !== null) throw await conflict(c.from, "was created again");
						if (isText(c.path) && isText(c.from)) await restoreText(c.from, c.path, now, was as string, old);
						else if (now === was && was === old) renames.push({ from: c.path, to: c.from });
						else throw notRestorable(c.path);
						removes.add(c.path);
						created.add(c.from);
						summary.push({ path: c.from, change: "moved_back", from: c.path });
					} else {
						const old = await this.blobAt(base, c.path);
						if (now === old) continue; // already as it was
						if (now === null || old === null) throw await conflict(c.path, "was deleted");
						if (!isText(c.path)) throw notRestorable(c.path);
						await restoreText(c.path, c.path, now, was as string, old);
						summary.push({ path: c.path, change: "reverted" });
					}
				}

				// The same rules as the other writes: allowed paths (no hidden files, allowed folders), unique names,
				// valid frontmatter, no broken backlinks.
				const touched = [...writes.keys(), ...removes, ...renames.map((r) => r.to)];
				for (const p of new Set([...touched, ...renames.map((r) => r.from)])) checkPath(p, this.conventions, /\.md$/i.test(p) ? "note" : "asset");
				for (const p of touched) await this.assertNoSymlink(p);
				for (const p of created) {
					const key = targetNameOf(p);
					const taken = (/\.md$/i.test(p) ? this.index.notesByName(key).map((n) => n.path) : this.index.assetsByName(key)).filter((t) => t !== p && !removes.has(t));
					if (taken.length) throw new MemoryError("NAME_TAKEN", `A note or file named «${key}» exists now at ${taken[0]}; names must be unique across folders.`, { path: p, existing: taken });
				}
				const kept = new Set([...created].map(targetNameOf));
				const backlinks: { src_path: string; line: number; target: string }[] = [];
				for (const p of removes) {
					const key = targetNameOf(p);
					if (kept.has(key)) continue; // moved back under the same name
					for (const l of this.index.linksIn(p)) {
						if (l.srcPath === p || removes.has(l.srcPath)) continue;
						const after = writes.get(l.srcPath);
						if (after !== undefined && !parseTypedLinks(after).some((x) => x.targetName === key)) continue;
						backlinks.push({ src_path: l.srcPath, line: l.line, target: p });
					}
				}
				if (backlinks.length) {
					throw new MemoryError("HAS_BACKLINKS", `Reverting ${short} would remove notes that other notes link to; fix or remove those links first${only ? "" : ", or revert only one note with «path»"}.`, { backlinks });
				}
				const warnings: Warning[] = [];
				const moveSources = new Map(changes.filter((c) => c.status === "R" && c.from).map((c) => [c.from as string, c.path]));
				for (const [p, text] of writes) {
					if (!/\.md$/i.test(p)) continue;
					const exists = await this.exists(p);
					const previous = exists ? await this.readText(p) : text;
					warnings.push(...this.validateNote(p, text, previous));
					// Rules against the note as it is now (a note moved back, where it is now); a deleted note brought back is
					// compared with its own last version. Undoing a commit may take back the lines it added to an
					// append-only section, and no others.
					const rules = this.conventions.rules;
					if (rules) {
						const change = changes.find((c) => c.path === p || c.from === p);
						const movedTo = moveSources.get(p);
						let now: NoteText | null = null;
						if (exists) now = { path: p, text: previous };
						else if (movedTo && (await this.exists(movedTo))) now = { path: movedTo, text: await this.readText(movedTo) };
						else {
							const last = await this.blobAt(base, p);
							if (last) now = { path: p, text: await this.blobText(last) };
						}
						const was = change ? await this.blobAt(target, change.path) : null;
						const old = await this.blobAt(base, change?.from ?? p);
						const allowRemoved = was ? appendOnlyAdded(rules, old ? await this.blobText(old) : null, await this.blobText(was)) : [];
						warnings.push(...this.checkRules({ path: p, text }, now, { allowRemoved }));
					}
					for (const w of this.linkWarnings(text, p)) {
						if (w.code !== "BROKEN_LINKS") warnings.push({ ...w, path: p });
						else {
							// Links to notes this same revert brings back are not broken.
							const targets = (w.targets as string[]).filter((t) => !kept.has(targetNameOf(t)));
							if (targets.length) warnings.push({ code: "BROKEN_LINKS", message: `Links to notes that do not exist: ${targets.join(", ")}.`, targets, path: p });
						}
					}
				}

				for (const p of removes) await rm(this.abs(p), { force: true });
				for (const r of renames) {
					await mkdir(dirname(this.abs(r.to)), { recursive: true });
					await rename(this.abs(r.from), this.abs(r.to));
				}
				for (const [p, text] of writes) await this.writeText(p, raw.get(p) ?? text);
				const paths = [...new Set([...touched, ...renames.map((r) => r.from)])];
				const main = only ? (summary[0]?.path ?? only) : (summary.find((s) => /\.md$/i.test(s.path) && s.change !== "removed")?.path ?? summary[0]?.path ?? changes[0]?.path ?? "");
				return { paths, result: { path: main, reverted: target, changes: summary }, warnings, contentPath: main, trailers: { Reverts: target } };
			},
		);
	}
}
