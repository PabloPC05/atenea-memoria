import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import { MemoryError } from "../errors.js";
import { silentLogger, type Logger } from "../log.js";
import type { ClientIdentity, MemoryService } from "../memory.js";
import { buildFtsQuery } from "../search-index.js";
import { noteName } from "../util.js";
import { AteneaError, badRequest, forbidden, fromMemoryError, internal, notFound, unavailable } from "./errors.js";
import { bodyHash, can, checkSignature, type Caller, type Permission, SeenSignatures } from "./firma.js";
import { AteneaStore, MAX_BACKLOG, type MemoryEvent } from "./store.js";

/**
 * The Atenea listener: a second HTTP listener, off unless the configuration turns it on, that only answers
 * requests signed by the door (§3, §4.4). It speaks the common contract — search (§7), listing and reading with
 * the pagination of §5, writes with `Idempotency-Key`, the citations and usages of §6 and the events of §8 — and
 * reuses the memory's own operations, so a write here follows exactly the same rules as a write over MCP: the same
 * hash, the same reason, the same `[rules]`.
 *
 * The door removes `/api/v1/memoria`, so the routes below are what it sends; a request that still carries the
 * prefix is answered too (the signature is accepted in either form).
 */

/** The prefix the door strips; also accepted, for callers that go straight to this listener. */
export const ATENEA_PREFIX = "/api/v1/memoria";

/** The largest JSON body a write may carry (a note is text; this is room for a long one). */
export const MAX_ATENEA_BODY = "4mb";

/** This server's own version, for `/salud`, read from the `package.json` the image also copies, so it cannot go stale. */
const VERSION = (() => {
	try {
		const pkg = createRequire(import.meta.url)("../../package.json") as { version?: string };
		return pkg.version ?? "0.0.0";
	} catch {
		return "0.0.0";
	}
})();

/** The reason a write is committed with when the caller does not give one: it becomes the commit message. */
const DEFAULT_REASON = "Cambio desde Atenea";

/** The most event streams kept open at once: beyond it a 503, instead of running out of descriptors. */
export const MAX_EVENT_STREAMS = 100;

/** How often the commits are looked at while somebody is listening (a write of the memory's own does not wait). */
const CATCH_UP_MS = 15_000;

/**
 * The open event streams of the listener. One catch-up timer for all of them —not one per connection, which ran
 * `git` once per stream every 15 s— and a cap on how many may be open, so a handful of clients cannot exhaust the
 * process's descriptors and stop both listeners.
 */
export class EventStreams {
	private open = 0;
	private timer: ReturnType<typeof setInterval> | null = null;

	constructor(
		private readonly catchUp: () => Promise<void>,
		private readonly log: Logger,
		private readonly maximum = MAX_EVENT_STREAMS,
	) {}

	/** Takes a slot for a new stream; false when there is no room. */
	enter(): boolean {
		if (this.open >= this.maximum) return false;
		this.open += 1;
		if (this.timer === null) {
			this.timer = setInterval(() => {
				this.catchUp().catch((error: Error) => this.log("warn", "atenea.events.catch_up_failed", { error: error.message }));
			}, CATCH_UP_MS);
			this.timer.unref();
		}
		return true;
	}

	/** Frees the slot of a closed stream; the timer stops when the last one goes. */
	leave(): void {
		if (this.open === 0) return;
		this.open -= 1;
		if (this.open === 0 && this.timer !== null) {
			clearInterval(this.timer);
			this.timer = null;
		}
	}

	get size(): number {
		return this.open;
	}
}

export interface AteneaAppOptions {
	memory: MemoryService;
	store: AteneaStore;
	/** The shared key the door signs with, already read from its file. */
	key: Buffer;
	log?: Logger;
	now?: () => number;
	bodyLimit?: string;
	/** How many event streams may be open at once (the tests use a small one). */
	maxStreams?: number;
}

type Handler = (ctx: Ctx) => Promise<void> | void;
type Route = { permission: Permission; handler: Handler };

interface Ctx {
	req: Request;
	res: Response;
	caller: Caller;
	memory: MemoryService;
	store: AteneaStore;
	streams: EventStreams;
	log: Logger;
	now: () => number;
	/** The route as this listener sees it, without the door's prefix and without the query. */
	path: string;
	/** Everything after `/notas/`, `/resolver/` or `/usos/`, still encoded. */
	param: string;
}

function asyncRoute(fn: (req: Request, res: Response, next: NextFunction) => Promise<void>) {
	return (req: Request, res: Response, next: NextFunction) => {
		fn(req, res, next).catch(next);
	};
}

/** The path this listener routes on: the door's prefix, when present, is not part of it. */
export function routePath(originalUrl: string): string {
	const query = originalUrl.indexOf("?");
	const raw = query === -1 ? originalUrl : originalUrl.slice(0, query);
	if (raw === ATENEA_PREFIX) return "/";
	return raw.startsWith(`${ATENEA_PREFIX}/`) ? raw.slice(ATENEA_PREFIX.length) : raw;
}

/** The route a request is keyed by for `Idempotency-Key`: the same with or without the door's prefix. */
export function idempotencyRoute(originalUrl: string): string {
	const query = originalUrl.indexOf("?");
	const search = query === -1 ? "" : originalUrl.slice(query);
	return `${routePath(originalUrl)}${search}`;
}

/**
 * The forms of «ruta con consulta» the door may have signed: the route as this listener sees it, the same with the
 * prefix still on, and the URL exactly as it arrived (which is one of those two when the prefix was there).
 */
export function signedRoutes(originalUrl: string): string[] {
	const query = originalUrl.indexOf("?");
	const search = query === -1 ? "" : originalUrl.slice(query);
	const path = routePath(originalUrl);
	const withPrefix = path === "/" ? ATENEA_PREFIX : `${ATENEA_PREFIX}${path}`;
	return [...new Set([originalUrl, `${path}${search}`, `${withPrefix}${search}`])];
}

function bodyOf(req: Request): Buffer {
	if (Buffer.isBuffer(req.body)) return req.body;
	return Buffer.alloc(0);
}

function decode(value: string, what: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		throw badRequest(`«${what}» no está bien codificado en la ruta.`);
	}
}

function jsonBody(req: Request): Record<string, unknown> {
	const raw = bodyOf(req);
	if (raw.length === 0) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw.toString("utf8"));
	} catch {
		throw badRequest("El cuerpo de la petición no es JSON.");
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw badRequest("El cuerpo de la petición debe ser un objeto JSON.");
	return parsed as Record<string, unknown>;
}

function text(value: unknown, field: string, opts: { required?: boolean; max?: number } = {}): string | undefined {
	if (value === undefined || value === null) {
		if (opts.required) throw badRequest(`Falta «${field}».`);
		return undefined;
	}
	if (typeof value !== "string") throw badRequest(`«${field}» debe ser texto.`);
	if (opts.required && value.trim() === "") throw badRequest(`Falta «${field}».`);
	if (opts.max !== undefined && value.length > opts.max) throw badRequest(`«${field}» es demasiado largo (máximo ${opts.max} caracteres).`);
	return value;
}

function flag(value: unknown, field: string): boolean | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value === "boolean") return value;
	if (value === "1" || value === "true") return true;
	if (value === "0" || value === "false") return false;
	throw badRequest(`«${field}» debe ser true o false.`);
}

function queryText(query: Request["query"], field: string): string | undefined {
	const raw = query[field];
	if (typeof raw === "string") return raw;
	if (Array.isArray(raw)) return typeof raw[0] === "string" ? raw[0] : undefined;
	return undefined;
}

/** `?limite=` per §5: between 1 and 200 for a list, and what the caller asks for past the cap is refused. */
function limitOf(query: Request["query"], fallback = 50, max = 200): number {
	const raw = query.limite;
	if (raw === undefined) return fallback;
	const value = Array.isArray(raw) ? raw[0] : raw;
	const n = Number(value);
	if (!Number.isInteger(n) || n < 1 || n > max) throw badRequest(`«limite» va de 1 a ${max}.`);
	return n;
}

/** The opaque cursor of §5: base64url of the position, so nobody builds one by hand. */
function encodeCursor(offset: number): string {
	return Buffer.from(String(offset), "utf8").toString("base64url");
}

function decodeCursor(value: string | undefined): number {
	if (value === undefined || value === "") return 0;
	const text = Buffer.from(value, "base64url").toString("utf8");
	// A cursor is the base64url of a number: anything else (a garbage string that decodes to nothing, `..`, a
	// percentage) is a 400, not «start from the beginning».
	if (!/^\d+$/.test(text)) throw badRequest("«despues» no es un cursor de esta memoria.");
	const offset = Number(text);
	if (!Number.isSafeInteger(offset)) throw badRequest("«despues» no es un cursor de esta memoria.");
	return offset;
}

/** How a note is asked for: a path (it has slashes or ends in `.md`) or a name (`sara`, `[[sara]]`). */
export function noteRef(value: string): { path?: string; name?: string } {
	const bare = value.trim().replace(/^!?\[\[|\]\]$/g, "");
	if (bare === "") throw badRequest("Falta la nota.");
	return bare.includes("/") || /\.md$/i.test(bare) ? { path: bare } : { name: bare };
}

/** The identity a write is committed with: who the door said was calling. */
export function writeClient(caller: Caller): ClientIdentity {
	return { id: `atenea:${caller.sujeto}`, name: `Atenea · ${caller.sujeto}`, scope: can(caller, "gestionar") ? "write" : "read", session: null };
}

/** A date as the contract writes them (§5): ISO 8601 in UTC, `2026-12-01T14:05:00Z`. Git gives the author's offset. */
export function atUtc(value: string | null | undefined): string | null {
	if (!value) return null;
	const at = Date.parse(value);
	return Number.isNaN(at) ? null : new Date(at).toISOString();
}

/** One note, in the shape of §7, for both `/buscar` and `/notas`. */
function noteOut(memory: MemoryService, path: string, snippet: string | null = null) {
	const row = memory.index.getNote(path);
	return {
		id: path,
		tipo: "nota",
		titulo: row?.title ?? noteName(path),
		resumen: snippet === null ? (row?.description ?? null) : snippet.replace(/\s+/g, " ").trim(),
		fecha: atUtc(row?.updatedAt),
		// The memory has no web of its own: there is no page to send anyone to (§7).
		ruta_web: null,
	};
}

/** What a write answers: the commit, the note and its new hash, and what the memory warned about. */
function writeOut(result: { commit: string | null; path: string; hash: string | null; warnings: unknown[] }) {
	return { commit: result.commit, ruta: result.path, hash: result.hash, avisos: result.warnings };
}

/** Whether this line takes the id in a citation of §6 (`[doc: f_… · …]`, `[correo: c_… · …]`) or on its own. */
export function lineCites(line: string, id: string): boolean {
	if (!line.includes(id)) return false;
	if (line.includes(`[doc: ${id}`) || line.includes(`[correo: ${id}`)) return true;
	const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`(^|[^a-z0-9_])${escaped}($|[^a-z0-9_])`).test(line);
}

/**
 * The citation of §6 on a line that carries `id`. It has to be the one that contains the id, not the first one on
 * the line (a line may cite a document and an email). If the id goes loose, the citation is still text, built from
 * its prefix, because whoever consumes this (Correo) always gets a `cita` string.
 */
export function citationOn(line: string, id: string): string {
	const citations = line.match(/\[(?:doc|correo):[^\]]*\]/g) ?? [];
	const own = citations.find((citation) => citation.includes(id));
	if (own !== undefined) return own;
	return id.startsWith("c_") ? `[correo: ${id}]` : `[doc: ${id}]`;
}

/**
 * Builds the listener's app. Every request but `GET /salud` has to come signed by the door; then the route's
 * permission is checked and, only after that, the memory is touched.
 */
export function createAteneaApp(opts: AteneaAppOptions): express.Express {
	const log = opts.log ?? silentLogger;
	const now = opts.now ?? (() => Date.now());
	const seen = new SeenSignatures();
	const streams = new EventStreams(async () => {
		await opts.store.catchUp(opts.memory.git);
	}, log, opts.maxStreams);
	const app = express();
	app.disable("x-powered-by");

	// The raw body, not the parsed one: the signature covers its sha256, so it has to be the bytes as they came.
	app.use(express.raw({ type: () => true, limit: opts.bodyLimit ?? MAX_ATENEA_BODY }));

	app.use(
		asyncRoute(async (req, res) => {
			const path = routePath(req.originalUrl);

			// §4.4: everything is signed; the health check is the one thing that has to answer without a signature,
			// because it is what the system watching the service asks.
			if (path === "/salud" && (req.method === "GET" || req.method === "HEAD")) {
				res.status(200).json({ estado: "bien", app: "memoria", version: VERSION });
				return;
			}

			const caller = checkSignature(
				{
					key: opts.key,
					method: req.method,
					routes: signedRoutes(req.originalUrl),
					subject: req.header("x-atenea-sujeto") ?? "",
					permissions: req.header("x-atenea-permisos") ?? "",
					time: req.header("x-atenea-hora") ?? "",
					signature: req.header("x-atenea-firma") ?? "",
					body: bodyOf(req),
				},
				{ now: now(), seen },
			);

			const matched = matchRoute(req.method, path);
			if (!matched) throw notFound("No hay ninguna ruta así en la memoria.");
			if (!can(caller, matched.route.permission)) {
				throw forbidden(`Esta acción necesita el permiso «${matched.route.permission}» y la petición no lo trae.`);
			}

			await matched.route.handler({ req, res, caller, memory: opts.memory, store: opts.store, streams, log, now, path, param: matched.param });
		}),
	);

	app.use(errorHandler(log));
	return app;
}

function matchRoute(method: string, path: string): { route: Route; param: string } | null {
	if (method === "GET" && path === "/buscar") return { route: { permission: "leer", handler: search }, param: "" };
	if (method === "GET" && path === "/eventos") return { route: { permission: "leer", handler: events }, param: "" };
	if (method === "GET" && path === "/notas") return { route: { permission: "leer", handler: listNotes }, param: "" };
	if (method === "POST" && path === "/notas") return { route: { permission: "gestionar", handler: createNote }, param: "" };
	if (method === "POST" && path === "/notas/mover") return { route: { permission: "gestionar", handler: moveNote }, param: "" };

	const edit = /^\/notas\/(.+)\/editar$/.exec(path);
	if (method === "POST" && edit) return { route: { permission: "gestionar", handler: editNote }, param: edit[1] as string };

	if (method === "GET" && path.startsWith("/resolver/")) return { route: { permission: "leer", handler: resolve }, param: path.slice("/resolver/".length) };
	if (method === "GET" && path.startsWith("/usos/")) return { route: { permission: "leer", handler: usages }, param: path.slice("/usos/".length) };

	const note = /^\/notas\/(.+)$/.exec(path);
	if (note) {
		const param = note[1] as string;
		if (method === "GET") return { route: { permission: "leer", handler: readNote }, param };
		if (method === "PUT") return { route: { permission: "gestionar", handler: writeNote }, param };
		if (method === "DELETE") return { route: { permission: "gestionar", handler: deleteNote }, param };
	}
	return null;
}

// ── read handlers ────────────────────────────────────────────────────────────

/** `GET /buscar?q=&limite=` (§7): the shape the door joins with the other apps. */
function search(ctx: Ctx): void {
	const q = (queryText(ctx.req.query, "q") ?? "").trim();
	if (q === "") {
		ctx.res.status(200).json({ total: 0, resultados: [] });
		return;
	}
	// §5 allows `limite` up to 200; the memory's own full-text page gives at most 50 sections at a time, and
	// `total` plus `siguiente` say how many there are and where the next page starts.
	const limit = limitOf(ctx.req.query, 50, 200);
	// A query with nothing to look for (only punctuation, for instance) is an empty page, not a mistake.
	if (buildFtsQuery(q) === null) {
		ctx.res.status(200).json({ total: 0, resultados: [] });
		return;
	}
	const folder = queryText(ctx.req.query, "carpeta");
	const offset = decodeCursor(queryText(ctx.req.query, "despues"));
	const page = ctx.memory.search({
		query: q,
		limit: Math.min(limit, 50),
		offset,
		highlight: false,
		...(folder ? { folder } : {}),
		...(flag(queryText(ctx.req.query, "archivo"), "archivo") ? { include_archive: true } : {}),
	});
	ctx.res.status(200).json({
		total: page.total,
		resultados: page.hits.map((hit) => noteOut(ctx.memory, hit.path, hit.snippet)),
		...(page.next_offset !== undefined ? { siguiente: encodeCursor(page.next_offset) } : {}),
	});
}

/** `GET /notas?carpeta=&limite=&despues=` (§5): the notes of a folder, or all of them. */
function listNotes(ctx: Ctx): void {
	const carpeta = queryText(ctx.req.query, "carpeta")?.replace(/\/+$/, "") ?? null;
	const folder = carpeta === "" ? null : carpeta;
	const limit = limitOf(ctx.req.query);
	const offset = decodeCursor(queryText(ctx.req.query, "despues"));
	const includeArchive = flag(queryText(ctx.req.query, "archivo"), "archivo") ?? (folder !== null && folder === ctx.memory.conventions.folders.archive);
	const counts = ctx.memory.index.folderCounts(includeArchive);
	if (folder !== null && !counts.some((c) => c.folder === folder)) throw notFound(`No hay ninguna carpeta «${folder}».`);
	const total = folder === null ? counts.reduce((sum, c) => sum + c.count, 0) : (counts.find((c) => c.folder === folder)?.count ?? 0);
	const rows = ctx.memory.index.listNotes({ folder, includeArchive, limit: limit + 1, offset });
	ctx.res.status(200).json({
		carpeta: folder,
		total,
		notas: rows.slice(0, limit).map((row) => noteOut(ctx.memory, row.path)),
		siguiente: rows.length > limit ? encodeCursor(offset + limit) : null,
	});
}

/** `GET /notas/<ruta>`: the note as it is, with the `hash` a write needs. */
async function readNote(ctx: Ctx): Promise<void> {
	const note = await ctx.memory.read(noteRef(decode(ctx.param, "la ruta de la nota")));
	const row = ctx.memory.index.getNote(note.path);
	ctx.res.status(200).json({
		id: note.path,
		tipo: "nota",
		ruta: note.path,
		nombre: note.name,
		titulo: row?.title ?? note.name,
		resumen: row?.description ?? null,
		texto: note.content,
		hash: note.hash,
		fecha: atUtc(("updated_at" in note ? note.updated_at : null) ?? row?.updatedAt),
		secciones: note.sections,
		frontmatter: note.frontmatter,
		cita: `[[${note.name}]]`,
		ruta_web: null,
		...(note.problems?.length ? { problemas: note.problems } : {}),
	});
}

/** `GET /resolver/<nota>`: what a `[[nota]]` citation of §6 points at. */
function resolve(ctx: Ctx): void {
	const row = ctx.memory.resolveNote(noteRef(decode(ctx.param, "la nota")));
	ctx.res.status(200).json({
		id: row.path,
		tipo: "nota",
		ruta: row.path,
		nombre: row.name,
		titulo: row.title ?? row.name,
		resumen: row.description,
		fecha: atUtc(row.updatedAt),
		cita: `[[${row.name}]]`,
		ruta_web: null,
		en_archivo: row.archived,
		...(row.problems.length ? { problemas: row.problems } : {}),
	});
}

/**
 * `GET /usos/<id>`: which notes cite an `f_…` or a `c_…` of §6, and where. This is what Archivos and Correo ask
 * (`…/usos/<id>`): the same question, answered by the memory itself instead of each app reading the notes off disk.
 */
async function usages(ctx: Ctx): Promise<void> {
	const id = decode(ctx.param, "el id").trim();
	if (!/^[fc]_[0-9a-z]+$/.test(id)) throw badRequest("«usos» espera un id de un documento (f_…) o de un correo (c_…).");
	// git grep looks at the committed notes, which is every note of the memory, in one process instead of reading
	// the whole folder by hand.
	const found = await ctx.memory.git.run(["grep", "-l", "-I", "-F", "-e", id], { allowFail: true });
	const paths = found.code === 0 ? found.stdout.split("\n").filter(Boolean) : [];
	const usos: { id: string; nota: string; titulo: string; linea: number; texto: string; cita: string }[] = [];
	for (const path of paths.sort()) {
		const row = ctx.memory.index.getNote(path);
		if (!row) continue; // a file that is not a note cites nothing
		const source = await readFile(join(ctx.memory.opts.repoDir, path), "utf8").catch(() => null);
		if (source === null) continue;
		source.split("\n").forEach((line, index) => {
			if (!lineCites(line, id)) return;
			// `id` is the path of the note (§6). `nota` repeats it so what already reads `nota` keeps working for now.
			usos.push({ id: path, nota: path, titulo: row.title ?? row.name, linea: index + 1, texto: line.trim().slice(0, 500), cita: citationOn(line, id) });
		});
	}
	ctx.res.status(200).json({ id, total: usos.length, usos });
}

/** `GET /eventos` (§8): Server-Sent Events, with `Last-Event-ID` so a reconnect does not lose anything. */
async function events(ctx: Ctx): Promise<void> {
	const { req, res } = ctx;
	// The cap is the only defence once `leer` is enough to open a stream: without it, enough streams exhaust the
	// descriptors and both listeners stop accepting connections.
	if (!ctx.streams.enter()) throw unavailable("Hay demasiados flujos de eventos abiertos: vuelve a intentarlo en un momento.");

	const header = Number.parseInt(req.header("last-event-id") ?? "", 10);
	const from = Number.isFinite(header) ? header : null;

	// The stream stays open on purpose: the socket timeout is turned off here and nowhere else, so a write with a
	// body that trickles in keeps the server's own deadline.
	req.setTimeout(0);

	let written = 0;
	let replaying = true;
	const pending: MemoryEvent[] = [];
	const emit = (event: MemoryEvent): void => {
		if (event.seq <= written) return;
		written = event.seq;
		const datos = { nombre: noteName(event.path), commit: event.commit };
		res.write(`id: ${event.seq}\ndata: ${JSON.stringify({ tipo: event.kind, id: event.path, fecha: atUtc(event.at), datos })}\n\n`);
	};
	// A live event that arrives while the backlog is being replayed waits its turn: if it were written first, the
	// older ones would look already written and be dropped.
	const write = (event: MemoryEvent): void => {
		if (replaying) pending.push(event);
		else emit(event);
	};

	res.status(200);
	res.setHeader("content-type", "text/event-stream; charset=utf-8");
	res.setHeader("cache-control", "no-cache, no-transform");
	res.setHeader("connection", "keep-alive");
	res.setHeader("x-accel-buffering", "no");
	res.flushHeaders();
	res.write(": conectado\n\n");

	// Subscribed before catching up, so no event appended meanwhile is lost; `written` drops the duplicates.
	const unsubscribe = ctx.store.subscribe(write);
	const heartbeat = setInterval(() => res.write(": latido\n\n"), 25_000).unref();
	// A write of the memory's own knows when it commits; a `publish`, a `revert` or a hand-made commit does not, so
	// while somebody is listening the commits are looked at once in a while. That timer belongs to the listener, not
	// to each stream (see `EventStreams`).
	let closed = false;
	const close = (): void => {
		if (closed) return;
		closed = true;
		clearInterval(heartbeat);
		unsubscribe();
		ctx.streams.leave();
	};
	req.on("close", close);
	res.on("close", close);

	try {
		await ctx.store.catchUp(ctx.memory.git);
	} catch (error) {
		ctx.log("warn", "atenea.events.catch_up_failed", { error: String((error as Error).message) });
	}

	if (from !== null) {
		const newest = ctx.store.lastSeq();
		const oldest = ctx.store.firstSeq();
		const expected = Math.max(from + 1, 1);
		let cursor = from;
		// §8: when what the client asks for is no longer kept, say so with an explicit event and let it reload the
		// state; going quiet would leave it thinking it is up to date.
		if (from > newest || (oldest > 0 && oldest > expected)) {
			const id = from > newest ? newest : oldest - 1;
			written = Math.max(written, id);
			cursor = id;
			const datos = { motivo: "eventos_perdidos", desde: from, disponible_desde: oldest > 0 ? oldest : null };
			res.write(`id: ${id}\ndata: ${JSON.stringify({ tipo: "recarga", id: null, fecha: new Date(ctx.now()).toISOString(), datos })}\n\n`);
		}
		// Everything after `from`, not just the first 500: a client that was away a while is not left behind.
		for (;;) {
			const batch = ctx.store.since(cursor, MAX_BACKLOG);
			if (batch.length === 0) break;
			for (const event of batch) emit(event);
			cursor = batch[batch.length - 1]!.seq;
			if (batch.length < MAX_BACKLOG) break;
		}
	}
	replaying = false;
	for (const event of pending.sort((a, b) => a.seq - b.seq)) emit(event);
	pending.length = 0;

	if (res.writableEnded) close();
	else ctx.log("info", "atenea.events.open", { sujeto: ctx.caller.sujeto, from });
}

// ── write handlers (§5: `Idempotency-Key` on every one of them) ──────────────

/** Runs a write once per `Idempotency-Key`: a retry gets the same answer and no second commit. */
async function idempotent(ctx: Ctx, run: () => Promise<{ status: number; body: unknown }>): Promise<void> {
	const key = ctx.req.header("idempotency-key")?.trim() || null;
	// The key belongs to the caller: two agents that pick the same one are not each other's retry. And the route is
	// the one this listener sees, so `/notas` and `/api/v1/memoria/notas` are the same logical request.
	const scopedKey = key === null ? null : `${ctx.caller.sujeto}\u0000${key}`;
	const fingerprint = ctx.store.fingerprint(ctx.req.method, idempotencyRoute(ctx.req.originalUrl), bodyHash(bodyOf(ctx.req)));
	const before = ctx.store.replay(scopedKey, fingerprint, ctx.now());
	if (before) {
		ctx.res.setHeader("Idempotent-Replayed", "true");
		ctx.res.status(before.status).json(before.body);
		return;
	}
	const answer = await run();
	ctx.store.remember(scopedKey, fingerprint, answer.status, answer.body, ctx.now());
	ctx.res.status(answer.status).json(answer.body);
}

/** `POST /notas {ruta, contenido, motivo?}`: a new note, with the memory's own rules. */
async function createNote(ctx: Ctx): Promise<void> {
	const body = jsonBody(ctx.req);
	const path = text(body.ruta, "ruta", { required: true, max: 400 }) as string;
	const content = text(body.contenido, "contenido", { required: true }) as string;
	const reason = text(body.motivo, "motivo", { max: 300 }) ?? DEFAULT_REASON;
	const confirm = flag(body.confirmar_nueva, "confirmar_nueva");
	await idempotent(ctx, async () => {
		const result = await ctx.memory.create(writeClient(ctx.caller), { path, content, reason, ...(confirm === undefined ? {} : { confirm_new: confirm }) });
		return { status: 201, body: writeOut(result) };
	});
}

/** `PUT /notas/<ruta> {contenido, hash, motivo?}`: the whole note, over the version the caller read. */
async function writeNote(ctx: Ctx): Promise<void> {
	const body = jsonBody(ctx.req);
	const ref = noteRef(decode(ctx.param, "la ruta de la nota"));
	const content = text(body.contenido, "contenido", { required: true }) as string;
	const hash = text(body.hash, "hash", { required: true }) as string;
	const reason = text(body.motivo, "motivo", { max: 300 }) ?? DEFAULT_REASON;
	await idempotent(ctx, async () => {
		const result = await ctx.memory.write(writeClient(ctx.caller), { ...ref, content, hash, reason });
		return { status: 200, body: writeOut(result) };
	});
}

/** `POST /notas/<ruta>/editar {ediciones: [{de, a, todas?}], hash?, motivo?}`: exact replacements. */
async function editNote(ctx: Ctx): Promise<void> {
	const body = jsonBody(ctx.req);
	const ref = noteRef(decode(ctx.param, "la ruta de la nota"));
	const raw = body.ediciones;
	if (!Array.isArray(raw) || raw.length === 0) throw badRequest("«ediciones» debe ser una lista con al menos una.");
	const edits = raw.map((entry, index) => {
		if (typeof entry !== "object" || entry === null) throw badRequest(`La edición ${index + 1} debe ser un objeto {de, a}.`);
		const e = entry as Record<string, unknown>;
		const from = text(e.de, `ediciones[${index}].de`, { required: true }) as string;
		const to = text(e.a, `ediciones[${index}].a`, { required: true }) as string;
		const all = flag(e.todas, `ediciones[${index}].todas`);
		return { old_string: from, new_string: to, ...(all === undefined ? {} : { replace_all: all }) };
	});
	const hash = text(body.hash, "hash");
	const reason = text(body.motivo, "motivo", { max: 300 }) ?? DEFAULT_REASON;
	await idempotent(ctx, async () => {
		const result = await ctx.memory.edit(writeClient(ctx.caller), { ...ref, edits, reason, ...(hash === undefined ? {} : { hash }) });
		return { status: 200, body: writeOut(result) };
	});
}

/** `POST /notas/mover {de, a, hash, motivo?}`: a move; the name changes, the links to it are rewritten. */
async function moveNote(ctx: Ctx): Promise<void> {
	const body = jsonBody(ctx.req);
	const from = text(body.de, "de", { required: true }) as string;
	const to = text(body.a, "a", { required: true }) as string;
	const hash = text(body.hash, "hash", { required: true }) as string;
	const reason = text(body.motivo, "motivo", { max: 300 }) ?? DEFAULT_REASON;
	await idempotent(ctx, async () => {
		const result = await ctx.memory.move(writeClient(ctx.caller), { from, to, hash, reason });
		return { status: 200, body: writeOut(result) };
	});
}

/** `DELETE /notas/<ruta>?hash=&motivo=`: a delete, and only when nothing else links to the note. */
async function deleteNote(ctx: Ctx): Promise<void> {
	const ref = noteRef(decode(ctx.param, "la ruta de la nota"));
	const hash = queryText(ctx.req.query, "hash") ?? (text(jsonBody(ctx.req).hash, "hash", { required: true }) as string);
	const motivo = queryText(ctx.req.query, "motivo") ?? text(jsonBody(ctx.req).motivo, "motivo", { max: 300 });
	await idempotent(ctx, async () => {
		const result = await ctx.memory.delete(writeClient(ctx.caller), { ...ref, hash, reason: motivo ?? DEFAULT_REASON });
		return { status: 200, body: writeOut(result) };
	});
}

// ── errors ───────────────────────────────────────────────────────────────────

function errorHandler(log: Logger) {
	return (error: unknown, req: Request, res: Response, _next: NextFunction) => {
		if (res.headersSent) {
			res.end();
			return;
		}
		if (error instanceof AteneaError) {
			if (error.status >= 500) log("error", "atenea.error", { path: req.path, error: error.message });
			res.status(error.status).json(error.toJSON());
			return;
		}
		if (error instanceof MemoryError) {
			log("info", "atenea.memory_error", { path: req.path, code: error.code });
			const mapped = fromMemoryError(error);
			res.status(mapped.status).json(mapped.toJSON());
			return;
		}
		// A body over the limit is the caller's mistake, not ours.
		if ((error as { type?: string })?.type === "entity.too.large") {
			res.status(413).json({ error: { codigo: "demasiado_grande", mensaje: "El cuerpo pasa de lo que se admite: manda una nota más corta." } });
			return;
		}
		log("error", "atenea.error", { path: req.path, error: String((error as Error)?.stack ?? error) });
		res.status(500).json(internal().toJSON());
	};
}
