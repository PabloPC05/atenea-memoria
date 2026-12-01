import { DatabaseSync } from "node:sqlite";
import type { Git } from "../git.js";
import { Mutex } from "../util.js";
import { conflict } from "./errors.js";

/**
 * What the Atenea listener needs to remember between requests: the events it has already published (§8) and the
 * `Idempotency-Key`s it has already answered (§5).
 *
 * It lives in its own small SQLite file in the data dir, beside `index.sqlite` and `activity.sqlite`, so nothing
 * of the search index changes and an index rebuild does not lose it.
 */

/** The kinds of event a note can produce (§8: created, changed, deleted). */
export type EventKind = "nota_creada" | "nota_cambiada" | "nota_borrada";

export interface MemoryEvent {
	/** Increasing, stable: it is the SSE `id:` and what comes back as `Last-Event-ID`. */
	seq: number;
	kind: EventKind;
	/** Repo-relative path of the note: its ID in the contract (§6). */
	path: string;
	/** ISO 8601 with zone. */
	at: string;
	/** Commit that caused it. */
	commit: string;
}

type Row = Record<string, unknown>;

/** The most events one `since` hands over at once; a client that is far behind reconnects and asks again. */
export const MAX_BACKLOG = 500;

const SCHEMA = `
	CREATE TABLE IF NOT EXISTS events (
		seq INTEGER PRIMARY KEY AUTOINCREMENT,
		kind TEXT NOT NULL,
		path TEXT NOT NULL,
		at TEXT NOT NULL,
		commit_hash TEXT NOT NULL
	);
	CREATE INDEX IF NOT EXISTS events_at ON events (at);
	CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
	CREATE TABLE IF NOT EXISTS idempotency (
		key TEXT PRIMARY KEY,
		fingerprint TEXT NOT NULL,
		status INTEGER NOT NULL,
		body TEXT NOT NULL,
		created INTEGER NOT NULL
	);
`;

const KIND_OF: Record<string, EventKind> = { A: "nota_creada", M: "nota_cambiada", T: "nota_cambiada", D: "nota_borrada" };

export interface StoreOptions {
	/** How long an `Idempotency-Key` is honoured (§5: 24 h). */
	idempotencyMs?: number;
	/** How many days of events are kept for `Last-Event-ID`. */
	eventsDays?: number;
	now?: () => number;
}

/**
 * Events come from git, not from the write path: every change of the notes —through the MCP server, through this
 * listener or by hand followed by a commit— is a commit, so `catchUp` turns the commits it has not seen yet into
 * events. The first time it runs it only writes down where the history starts, so a fresh install does not replay
 * years of notes.
 */
export class AteneaStore {
	readonly db: DatabaseSync;
	private readonly lock = new Mutex();
	private readonly listeners = new Set<(event: MemoryEvent) => void>();

	constructor(
		path: string,
		private readonly opts: StoreOptions = {},
	) {
		this.db = new DatabaseSync(path);
		this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
		this.db.exec(SCHEMA);
		this.prune(this.now());
	}

	close(): void {
		if (this.db.isOpen) this.db.close();
	}

	private now(): number {
		return this.opts.now ? this.opts.now() : Date.now();
	}

	private getState(key: string): string | null {
		const row = this.db.prepare("SELECT value FROM state WHERE key = ?").get(key) as Row | undefined;
		return (row?.value as string | undefined) ?? null;
	}

	private setState(key: string, value: string): void {
		this.db.prepare("INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, value);
	}

	// ── events ───────────────────────────────────────────────────────────────

	/**
	 * Turns the commits made since the last catch-up into events and tells the subscribers. Safe to call as often
	 * as wanted: without a new commit it does nothing (one `git rev-parse`).
	 */
	catchUp(git: Git): Promise<MemoryEvent[]> {
		return this.lock.run(async () => {
			const head = await git.head();
			if (head === null) return [];
			const seen = this.getState("last_commit");
			if (head === seen) return [];
			// First time: the history that is already there is not news.
			if (seen === null) {
				this.setState("last_commit", head);
				return [];
			}
			const diff = await git.run(["diff", "--no-renames", "--name-status", "-z", seen, head], { allowFail: true });
			if (diff.code !== 0) {
				this.setState("last_commit", head);
				return [];
			}
			const at = (await git.run(["log", "-1", "--format=%aI", head], { allowFail: true })).stdout.trim();
			const parts = diff.stdout.split("\0").filter(Boolean);
			const changes: { status: string; path: string }[] = [];
			for (let i = 0; i + 1 < parts.length; i += 2) changes.push({ status: parts[i] as string, path: parts[i + 1] as string });
			const events = this.append(changes, at, head);
			this.setState("last_commit", head);
			this.prune(this.now());
			for (const event of events) for (const listener of this.listeners) listener(event);
			return events;
		});
	}

	private append(changes: { status: string; path: string }[], at: string, commit: string): MemoryEvent[] {
		const events: MemoryEvent[] = [];
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const insert = this.db.prepare("INSERT INTO events (kind, path, at, commit_hash) VALUES (?, ?, ?, ?)");
			for (const change of changes) {
				const kind = KIND_OF[change.status.slice(0, 1)];
				if (!kind || !change.path.toLowerCase().endsWith(".md")) continue;
				const result = insert.run(kind, change.path, at, commit);
				events.push({ seq: Number(result.lastInsertRowid), kind, path: change.path, at, commit });
			}
			this.db.exec("COMMIT");
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
		return events;
	}

	/** The events after `seq`, oldest first, at most `limit`. */
	since(seq: number, limit = MAX_BACKLOG): MemoryEvent[] {
		const rows = this.db.prepare("SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?").all(seq, limit) as Row[];
		return rows.map((row) => ({
			seq: Number(row.seq),
			kind: row.kind as EventKind,
			path: row.path as string,
			at: row.at as string,
			commit: row.commit_hash as string,
		}));
	}

	/** The newest event number, 0 when there is none. */
	lastSeq(): number {
		const row = this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM events").get() as Row | undefined;
		return Number(row?.seq ?? 0);
	}

	/** The oldest event number still kept, 0 when there is none. What was pruned before it is gone. */
	firstSeq(): number {
		const row = this.db.prepare("SELECT COALESCE(MIN(seq), 0) AS seq FROM events").get() as Row | undefined;
		return Number(row?.seq ?? 0);
	}

	/** Calls `listener` for every event appended from now on; the returned function stops it. */
	subscribe(listener: (event: MemoryEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private prune(now: number): void {
		const days = this.opts.eventsDays ?? 30;
		const before = new Date(now - days * 86_400_000).toISOString();
		this.db.prepare("DELETE FROM events WHERE at < ?").run(before);
	}

	// ── idempotency (§5) ─────────────────────────────────────────────────────

	/** The fingerprint of a request: method, route with query, and the sha256 of its body. */
	fingerprint(method: string, route: string, hash: string): string {
		return `${method.toUpperCase()} ${route} ${hash}`;
	}

	/**
	 * The answer this key already got, or null to do the work. The same key with another request is a 409: it is
	 * never given somebody else's answer.
	 */
	replay(key: string | null, fingerprint: string, now = this.now()): { status: number; body: unknown } | null {
		if (!key) return null;
		const row = this.db.prepare("SELECT * FROM idempotency WHERE key = ?").get(key) as Row | undefined;
		if (!row) return null;
		const created = Number(row.created);
		if (now - created > (this.opts.idempotencyMs ?? 86_400_000)) {
			this.db.prepare("DELETE FROM idempotency WHERE key = ?").run(key);
			return null;
		}
		if (row.fingerprint !== fingerprint) throw conflict("Esa Idempotency-Key ya se usó para otra petición: usa una clave nueva para esta.");
		try {
			return { status: Number(row.status), body: JSON.parse(row.body as string) as unknown };
		} catch {
			return null;
		}
	}

	/** Writes down what this key answered, so a retry gets the same answer without repeating the effect. */
	remember(key: string | null, fingerprint: string, status: number, body: unknown, now = this.now()): void {
		if (!key) return;
		const text = JSON.stringify(body);
		if (text.length > 256 * 1024) return; // a huge answer is not worth a lie: better to repeat the effect
		this.db
			.prepare("INSERT INTO idempotency (key, fingerprint, status, body, created) VALUES (?, ?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET fingerprint = excluded.fingerprint, status = excluded.status, body = excluded.body, created = excluded.created")
			.run(key, fingerprint, status, text, now);
	}
}
