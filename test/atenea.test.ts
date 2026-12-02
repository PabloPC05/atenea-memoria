import { createHash, createHmac } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAteneaApp, EventStreams } from "../src/atenea/api.js";
import { AteneaStore } from "../src/atenea/store.js";
import { loadConfig } from "../src/config.js";
import { silentLogger } from "../src/log.js";
import type { MemoryService } from "../src/memory.js";
import { startServer } from "../src/server.js";
import { commitByHand, makeMemory, note, reader, tempDir, writer } from "./helpers.js";

/**
 * The Atenea listener, from outside: the door's signature (valid, expired, altered, missing, repeated), the
 * permissions, every route of the contract and the events. The signature is built here on its own, as the door
 * builds it, so this checks that the two agree instead of checking the code against itself.
 */

/** The shared key of the test installation: a toy, in a file, the way a real one is. */
const KEY = Buffer.from("clave-de-juguete-para-las-pruebas-0001", "utf8");

let env: Awaited<ReturnType<typeof makeMemory>>;
let store: AteneaStore;
let server: Server;
let base: string;

function signature(key: Buffer, request: { method: string; route: string; subject: string; permissions: string; time: number; body: string }): Record<string, string> {
	const hash = createHash("sha256").update(request.body).digest("hex");
	const canonical = [request.method.toUpperCase(), request.route, request.subject, request.permissions, String(request.time), hash].join("\n");
	return {
		"x-atenea-sujeto": request.subject,
		"x-atenea-permisos": request.permissions,
		"x-atenea-hora": String(request.time),
		"x-atenea-firma": createHmac("sha256", key).update(canonical).digest("hex"),
	};
}

/** A clock that never repeats a millisecond, so two signed probes are two requests (a repeat is refused, §4.4). */
let clock = Date.now();
function tick(): number {
	clock = Math.max(Date.now(), clock + 1);
	return clock;
}

interface CallOptions {
	method?: string;
	body?: unknown;
	rawBody?: string;
	subject?: string;
	permissions?: string;
	time?: number;
	key?: Buffer;
	signature?: string;
	headers?: Record<string, string>;
}

interface Answer {
	status: number;
	headers: Headers;
	body: Record<string, unknown>;
	error?: { codigo: string; mensaje: string };
}

async function call(route: string, opts: CallOptions = {}): Promise<Answer> {
	const method = opts.method ?? "GET";
	const body = opts.rawBody ?? (opts.body === undefined ? "" : JSON.stringify(opts.body));
	const headers = signature(opts.key ?? KEY, {
		method,
		route,
		subject: opts.subject ?? "agente:pruebas",
		permissions: opts.permissions ?? "leer,enviar,gestionar",
		time: opts.time ?? tick(),
		body,
	});
	if (body !== "") headers["content-type"] = "application/json";
	if (opts.signature !== undefined) headers["x-atenea-firma"] = opts.signature;
	const response = await fetch(`${base}${route}`, {
		method,
		headers: { ...headers, ...(opts.headers ?? {}) },
		...(body === "" ? {} : { body }),
	});
	const text = await response.text();
	let parsed: Record<string, unknown> = {};
	try {
		parsed = JSON.parse(text) as Record<string, unknown>;
	} catch {
		parsed = { raw: text };
	}
	return { status: response.status, headers: response.headers, body: parsed, ...(parsed.error ? { error: parsed.error as { codigo: string; mensaje: string } } : {}) };
}

/** Reads SSE blocks from a stream until `count` arrived or `ms` went by. */
async function events(response: Response, opts: { count?: number; ms: number }): Promise<{ id: string | null; data: Record<string, unknown> | null }[]> {
	const reader = response.body?.getReader();
	if (!reader) return [];
	const decoder = new TextDecoder();
	const found: { id: string | null; data: Record<string, unknown> | null }[] = [];
	const deadline = Date.now() + opts.ms;
	let buffer = "";
	while (Date.now() < deadline) {
		const waited = new Promise<{ done: true }>((resolve) => setTimeout(() => resolve({ done: true }), Math.max(1, deadline - Date.now())));
		const chunk = (await Promise.race([reader.read(), waited])) as { done?: boolean; value?: Uint8Array };
		if (chunk.done || !chunk.value) break;
		buffer += decoder.decode(chunk.value, { stream: true });
		let cut = buffer.indexOf("\n\n");
		while (cut !== -1) {
			const block = buffer.slice(0, cut);
			buffer = buffer.slice(cut + 2);
			cut = buffer.indexOf("\n\n");
			if (block.startsWith(":")) continue;
			const id = /^id: (.+)$/m.exec(block)?.[1] ?? null;
			const data = /^data: (.+)$/m.exec(block)?.[1];
			found.push({ id, data: data ? (JSON.parse(data) as Record<string, unknown>) : null });
			if (opts.count !== undefined && found.length >= opts.count) {
				await reader.cancel().catch(() => undefined);
				return found;
			}
		}
	}
	await reader.cancel().catch(() => undefined);
	return found;
}

beforeAll(async () => {
	// The write hook is wired here the way `startServer` wires it, so the stream sees a write as it happens.
	let memory: MemoryService | undefined;
	env = await makeMemory(
		{
			"personas/sara.md": note("Sara", "Amiga", "Le gusta el té."),
			"temas/universidad.md": note("Universidad", "Carrera", "Cinco asignaturas.\n\nFuentes: [doc: f_7k2m9xqa · Universidad/tasa.pdf]\n"),
		},
		{
			onWrite: () => {
				if (store && memory) void store.catchUp(memory.git);
			},
		},
	);
	memory = env.memory;
	store = new AteneaStore(join(env.root, "atenea.sqlite"));
	const app = createAteneaApp({
		memory: env.memory,
		store,
		key: KEY,
		log: silentLogger,
	});
	server = await new Promise<Server>((resolve) => {
		const started = app.listen(0, "127.0.0.1", () => resolve(started));
		started.once("error", () => resolve(started));
	});
	base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
	if (server) await new Promise((r) => server.close(r));
	store?.close();
	await env?.cleanup();
});

describe("the door's signature", () => {
	it("answers /salud without a signature, and nothing else", async () => {
		const health = await fetch(`${base}/salud`);
		expect(health.status).toBe(200);
		const body = (await health.json()) as { estado: string; app: string; version: string };
		expect(body).toMatchObject({ estado: "bien", app: "memoria" });
		// The version is the one in package.json, not one written by hand that goes stale.
		const pkg = JSON.parse(await readFile(join(process.cwd(), "package.json"), "utf8")) as { version: string };
		expect(body.version).toBe(pkg.version);
		const unsigned = await fetch(`${base}/buscar?q=te`);
		expect(unsigned.status).toBe(401);
		expect(await unsigned.json()).toMatchObject({ error: { codigo: "sin_firma" } });
	});

	it("accepts a valid signature and refuses one from another key", async () => {
		const good = await call("/buscar?q=te");
		expect(good.status).toBe(200);
		const other = await call("/buscar?q=te", { key: Buffer.from("otra-clave-que-no-es-la-buena-01", "utf8") });
		expect(other.status).toBe(401);
	});

	it("refuses a signature older than 30 s", async () => {
		const old = await call("/buscar?q=te", { time: Date.now() - 60_000 });
		expect(old.status).toBe(401);
		expect(old.error?.codigo).toBe("sin_firma");
	});

	it("refuses a body that is not the one that was signed", async () => {
		const signed = JSON.stringify({ ruta: "personas/ana.md", contenido: note("Ana", "Otra", "Nada."), motivo: "Alta" });
		const tampered = JSON.stringify({ ruta: "personas/ana.md", contenido: note("Ana", "Otra", "Otra cosa."), motivo: "Alta" });
		// The same signature, but a different body: the sha256 of the body does not match.
		const headers = signature(KEY, { method: "POST", route: "/notas", subject: "agente:pruebas", permissions: "gestionar", time: tick(), body: signed });
		const response = await fetch(`${base}/notas`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: tampered });
		expect(response.status).toBe(401);
	});

	it("does not accept the same signature twice", async () => {
		const time = tick();
		const headers = signature(KEY, { method: "GET", route: "/buscar?q=repeticion", subject: "agente:pruebas", permissions: "leer", time, body: "" });
		const first = await fetch(`${base}/buscar?q=repeticion`, { headers });
		expect(first.status).toBe(200);
		const second = await fetch(`${base}/buscar?q=repeticion`, { headers });
		expect(second.status).toBe(401);
		expect(await second.json()).toMatchObject({ error: { codigo: "sin_firma" } });
	});

	it("accepts the route with the door's prefix as well as without it", async () => {
		const direct = await call("/api/v1/memoria/buscar?q=te");
		expect(direct.status).toBe(200);
		// The door strips the prefix, so this is the usual form; both are the same request.
		const stripped = await call("/buscar?q=te");
		expect(stripped.status).toBe(200);
	});

	it("decides with the permissions of the door, and 403 when they are not enough", async () => {
		const nothing = await call("/buscar?q=te", { permissions: "" });
		expect(nothing.status).toBe(403);
		expect(nothing.error?.codigo).toBe("sin_permiso");
		const readOnly = await call("/notas", { method: "POST", permissions: "leer", body: { ruta: "personas/no.md", contenido: note("No", "No", "") } });
		expect(readOnly.status).toBe(403);
		const reader = await call("/buscar?q=te", { permissions: "leer" });
		expect(reader.status).toBe(200);
		// `enviar` includes `leer`.
		const sending = await call("/notas", { permissions: "enviar" });
		expect(sending.status).toBe(200);
	});
});

describe("read routes", () => {
	it("searches with the shape of the contract", async () => {
		const found = await call("/buscar?q=asignaturas&limite=5");
		expect(found.status).toBe(200);
		expect(typeof found.body.total).toBe("number");
		const results = found.body.resultados as Record<string, unknown>[];
		expect(results.length).toBeGreaterThan(0);
		expect(results[0]).toMatchObject({ id: "temas/universidad.md", tipo: "nota", titulo: "Universidad", ruta_web: null });
		expect(typeof results[0]?.resumen).toBe("string");
		// Dates as §5 writes them: ISO 8601 in UTC, with the Z (git gives the author's offset).
		expect(String(results[0]?.fecha)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
		// Without a query there is nothing to look for, and that is not an error.
		const empty = await call("/buscar?q=");
		expect(empty.body).toEqual({ total: 0, resultados: [] });
		// Nor is a query with no words in it.
		const punctuation = await call("/buscar?q=%C2%BF%3F");
		expect(punctuation.status).toBe(200);
		expect(punctuation.body).toEqual({ total: 0, resultados: [] });
		// §5 allows up to 200; the memory gives at most 50 sections per page, with `total` and `siguiente`.
		expect((await call("/buscar?q=te&limite=100")).status).toBe(200);
		expect((await call("/buscar?q=te&limite=200")).status).toBe(200);
		expect((await call("/buscar?q=te&limite=201")).status).toBe(400);
	});

	it("paginates a search with despues, and refuses a cursor that is not one", async () => {
		for (const name of ["uno", "dos", "tres"]) {
			const made = await call("/notas", { method: "POST", body: { ruta: `temas/pagina-${name}.md`, contenido: note(name, "Pagina", `Contenido paginable ${name}.`), motivo: "Pagina" } });
			expect(made.status).toBe(201);
		}
		const first = await call("/buscar?q=paginable&limite=1");
		expect(first.status).toBe(200);
		expect(first.body.total).toBe(3);
		expect((first.body.resultados as unknown[]).length).toBe(1);
		const cursor = first.body.siguiente as string;
		expect(typeof cursor).toBe("string");
		const second = await call(`/buscar?q=paginable&limite=1&despues=${encodeURIComponent(cursor)}`);
		expect((second.body.resultados as unknown[]).length).toBe(1);
		const firstId = (first.body.resultados as { id: string }[])[0]?.id;
		const secondId = (second.body.resultados as { id: string }[])[0]?.id;
		expect(secondId).not.toBe(firstId);
		// A cursor that decodes to nothing is a 400, never a silent first page.
		expect((await call(`/buscar?q=paginable&despues=${encodeURIComponent("../..")}`)).status).toBe(400);
	});

	it("lists notes by folder, one page at a time", async () => {
		for (const name of ["ana", "luis", "marta"]) {
			const made = await call("/notas", { method: "POST", body: { ruta: `personas/${name}.md`, contenido: note(name, "Alguien", "Nada."), motivo: "Alta" } });
			expect(made.status).toBe(201);
		}
		const first = await call("/notas?carpeta=personas&limite=2");
		expect(first.status).toBe(200);
		expect(first.body.total).toBe(4);
		expect((first.body.notas as unknown[]).length).toBe(2);
		const cursor = first.body.siguiente as string;
		expect(typeof cursor).toBe("string");
		const second = await call(`/notas?carpeta=personas&limite=2&despues=${encodeURIComponent(cursor)}`);
		expect((second.body.notas as unknown[]).length).toBe(2);
		expect(second.body.siguiente).toBeNull();
		const all = await call("/notas");
		expect(all.body.carpeta).toBeNull();
		expect((all.body.notas as unknown[]).length).toBeGreaterThanOrEqual(5);
		expect((await call("/notas?limite=0")).status).toBe(400);
		expect((await call("/notas?carpeta=nadie")).status).toBe(404);
		expect((await call(`/notas?despues=${encodeURIComponent("no-es-un-cursor")}`)).status).toBe(400);
	});

	it("reads a note with its hash, its text and its citation", async () => {
		const read = await call("/notas/personas/sara.md");
		expect(read.status).toBe(200);
		expect(read.body).toMatchObject({ id: "personas/sara.md", nombre: "sara", cita: "[[sara]]", ruta_web: null });
		expect(read.body.texto as string).toContain("Le gusta el té.");
		expect(typeof read.body.hash).toBe("string");
		const missing = await call("/notas/personas/nadie.md");
		expect(missing.status).toBe(404);
		expect(missing.error?.codigo).toBe("no_encontrado");
	});

	it("resolves a [[nota]] citation by name, by brackets or by path", async () => {
		const byName = await call("/resolver/sara");
		expect(byName.status).toBe(200);
		expect(byName.body).toMatchObject({ id: "personas/sara.md", tipo: "nota", cita: "[[sara]]" });
		const byBrackets = await call("/resolver/%5B%5Bsara%5D%5D");
		expect(byBrackets.body.id).toBe("personas/sara.md");
		const byPath = await call("/resolver/personas/sara.md");
		expect(byPath.body.id).toBe("personas/sara.md");
		const missing = await call("/resolver/nadie");
		expect(missing.status).toBe(404);
		// An ID of another app is not a note: a 404, never a server error.
		expect((await call("/resolver/f_00000000")).status).toBe(404);
	});

	it("finds which notes cite a document or an email (§6), with the line", async () => {
		await call("/notas", {
			method: "POST",
			body: {
				ruta: "temas/correo.md",
				contenido: note("Correo", "Un hilo", "Visto en [correo: c_3hq8z0v2k1ma · 2026-11-26 · «Asunto»] y nada más.\n"),
				motivo: "Cita un correo",
			},
		});
		const doc = await call("/usos/f_7k2m9xqa");
		expect(doc.status).toBe(200);
		expect(doc.body.total).toBe(1);
		const [uso] = doc.body.usos as { nota: string; titulo: string; linea: number; texto: string; cita: string }[];
		expect(uso).toMatchObject({ nota: "temas/universidad.md", titulo: "Universidad", cita: "[doc: f_7k2m9xqa · Universidad/tasa.pdf]" });
		expect(uso?.linea).toBeGreaterThan(0);
		expect(uso?.texto).toContain("Universidad/tasa.pdf");
		const mail = await call("/usos/c_3hq8z0v2k1ma");
		expect(mail.body.total).toBe(1);
		expect((mail.body.usos as { nota: string }[])[0]?.nota).toBe("temas/correo.md");
		const unknown = await call("/usos/f_zzzzzzzz");
		expect(unknown.body).toMatchObject({ total: 0, usos: [] });
		expect((await call("/usos/no-es-un-id")).status).toBe(400);
	});

	it("gives the citation of the id that is asked for, never another app's or a null", async () => {
		await call("/notas", {
			method: "POST",
			body: {
				ruta: "temas/varias.md",
				contenido: note("Varias", "Citas", "Visto en [doc: f_7k2m9xqa · a.pdf] y [correo: c_3hq8z0v2k1ma · 2026-11-26 · «Asunto»].\n\nSolo el id suelto: f_abcd1234 y pegado xf_abcd1234x.\n"),
				motivo: "Citas",
			},
		});
		const mail = await call("/usos/c_3hq8z0v2k1ma");
		const fromVarias = (mail.body.usos as { nota: string; cita: string }[]).find((uso) => uso.nota === "temas/varias.md");
		// Not the document citation that comes first on the line.
		expect(fromVarias?.cita).toBe("[correo: c_3hq8z0v2k1ma · 2026-11-26 · «Asunto»]");
		const loose = await call("/usos/f_abcd1234");
		expect(loose.body.total).toBe(1);
		// The id goes loose: `cita` is still text, and the id glued to letters is not a second use.
		expect((loose.body.usos as { cita: string }[])[0]?.cita).toBe("[doc: f_abcd1234]");
	});
});

describe("usos: the id of a note is its path (§6)", () => {
	it("gives `id` as the path of the note and keeps `nota` with the same value", async () => {
		const doc = await call("/usos/f_7k2m9xqa");
		expect(doc.status).toBe(200);
		const usos = doc.body.usos as { id: string; nota: string }[];
		expect(usos.length).toBeGreaterThan(0);
		// Other tests of the file may cite the same document from more notes: this one is always there.
		expect(usos.map((uso) => uso.id)).toContain("temas/universidad.md");
		for (const uso of usos) {
			expect(uso.id).toMatch(/^temas\/[a-z-]+\.md$/);
			expect(uso.nota).toBe(uso.id);
		}
		// The same id that `buscar` and `resolver` give for that note.
		const resolved = await call("/resolver/temas/universidad.md");
		expect(resolved.status).toBe(200);
		expect(resolved.body.id).toBe("temas/universidad.md");
	});
});

describe("write routes", () => {
	it("creates a note through the memory's own rules, with the reason of the caller", async () => {
		const made = await call("/notas", { method: "POST", body: { ruta: "temas/plazos.md", contenido: note("Plazos", "Pendientes", "## Pendiente\n\n- [ ] Llamar · Sam · 2026-04-02 [web]\n"), motivo: "Plazos" } });
		expect(made.status).toBe(201);
		expect(made.body.commit).toBeTruthy();
		expect(made.body.ruta).toBe("temas/plazos.md");
		const author = (await env.memory.git.out(["log", "-1", "--format=%an|%s|%(trailers:key=Client,valueonly,unfold)"])).trim().split("|");
		expect(author[0]).toBe("Atenea · agente:pruebas");
		expect(author[1]).toBe("Plazos");
		expect(author[2]).toBe("atenea:agente:pruebas");
		// The memory's own rules still apply: a path outside the allowed folders is refused.
		const badPath = await call("/notas", { method: "POST", body: { ruta: "otra/x.md", contenido: note("X", "X", "") } });
		expect(badPath.status).toBe(400);
		const taken = await call("/notas", { method: "POST", body: { ruta: "temas/sara.md", contenido: note("Sara", "Otra", "") } });
		expect(taken.status).toBe(409);
	});

	it("writes, edits, moves and deletes over the version that was read", async () => {
		const read = await call("/notas/temas/plazos.md");
		const hash = read.body.hash as string;
		const written = await call("/notas/temas/plazos.md", { method: "PUT", body: { contenido: note("Plazos", "Pendientes", "## Pendiente\n\n- [ ] Pagar · Sam · 2026-05-01 [web]\n"), hash, motivo: "Cambio" } });
		expect(written.status).toBe(200);
		expect(written.body.hash).not.toBe(hash);
		// The hash of the version that is gone is a conflict, not a silent overwrite.
		const stale = await call("/notas/temas/plazos.md", { method: "PUT", body: { contenido: note("Plazos", "Pendientes", "Otra"), hash, motivo: "Viejo" } });
		expect(stale.status).toBe(409);
		expect(stale.error?.codigo).toBe("conflicto");
		const missingHash = await call("/notas/temas/plazos.md", { method: "PUT", body: { contenido: note("Plazos", "Pendientes", "Otra") } });
		expect(missingHash.status).toBe(400);

		const edited = await call("/notas/temas/plazos.md/editar", { method: "POST", body: { ediciones: [{ de: "Pagar", a: "Pagar la luz" }], motivo: "Mejor" } });
		expect(edited.status).toBe(200);
		const afterEdit = await call("/notas/temas/plazos.md");
		expect(afterEdit.body.texto as string).toContain("Pagar la luz");
		const noMatch = await call("/notas/temas/plazos.md/editar", { method: "POST", body: { ediciones: [{ de: "no está", a: "da igual" }] } });
		expect(noMatch.status).toBe(400);

		const moved = await call("/notas/mover", { method: "POST", body: { de: "temas/plazos.md", a: "proyectos/plazos.md", hash: afterEdit.body.hash, motivo: "Mover" } });
		expect(moved.status).toBe(200);
		expect(moved.body.ruta).toBe("proyectos/plazos.md");

		const removed = await call("/notas/proyectos/plazos.md?hash=", { method: "DELETE" });
		expect(removed.status).toBe(400);
		const readAgain = await call("/notas/proyectos/plazos.md");
		const deleted = await call(`/notas/proyectos/plazos.md?hash=${encodeURIComponent(readAgain.body.hash as string)}`, { method: "DELETE" });
		expect(deleted.status).toBe(200);
		expect((await call("/notas/proyectos/plazos.md")).status).toBe(404);
	});

	it("does a write once per Idempotency-Key, and answers the same on a retry", async () => {
		const commits = async () => Number((await env.memory.git.out(["rev-list", "--count", "HEAD"])).trim());
		const before = await commits();
		const body = { ruta: "personas/ida.md", contenido: note("Ida", "Una amiga", "Vino a cenar."), motivo: "Alta de Ida" };
		const first = await call("/notas", { method: "POST", body, headers: { "idempotency-key": "alta-de-ida-1" } });
		expect(first.status).toBe(201);
		const second = await call("/notas", { method: "POST", body, headers: { "idempotency-key": "alta-de-ida-1" } });
		expect(second.status).toBe(201);
		expect(second.body).toEqual(first.body);
		expect(second.headers.get("idempotent-replayed")).toBe("true");
		expect(await commits()).toBe(before + 1);
		// The same key with another request is a 409, never somebody else's answer.
		const other = await call("/notas", { method: "POST", body: { ...body, contenido: note("Ida", "Una amiga", "Otra cosa.") }, headers: { "idempotency-key": "alta-de-ida-1" } });
		expect(other.status).toBe(409);
	});

	it("keys idempotency by subject and by the route without the door's prefix", async () => {
		const body = { ruta: "personas/prefijo.md", contenido: note("Prefijo", "Una", "Igual."), motivo: "Prefijo" };
		const first = await call("/notas", { method: "POST", body, headers: { "idempotency-key": "clave-prefijo" } });
		expect(first.status).toBe(201);
		// The same logical request through the door's prefix is a retry, not a different request.
		const again = await call("/api/v1/memoria/notas", { method: "POST", body, headers: { "idempotency-key": "clave-prefijo" } });
		expect(again.status).toBe(201);
		expect(again.headers.get("idempotent-replayed")).toBe("true");
		expect(again.body).toEqual(first.body);
		// Another subject with the same key does its own write, not the first subject's answer.
		const other = await call("/notas", {
			method: "POST",
			subject: "agente:otro",
			body: { ruta: "personas/otro-sujeto.md", contenido: note("Otro", "Otra", "Distinta."), motivo: "Otra" },
			headers: { "idempotency-key": "clave-prefijo" },
		});
		expect(other.status).toBe(201);
		expect(other.body.ruta).toBe("personas/otro-sujeto.md");
	});

	it("refuses a body that is too big for a note, as a 413 of the contract", async () => {
		const huge = { ruta: "temas/enorme.md", contenido: "x".repeat(5 * 1024 * 1024), motivo: "Enorme" };
		const answer = await call("/notas", { method: "POST", body: huge });
		expect(answer.status).toBe(413);
		expect(answer.error?.codigo).toBe("demasiado_grande");
	});

	it("says the errors of the contract: a short code and a phrase in Spanish", async () => {
		const bad = await call("/notas", { method: "POST", body: { contenido: "sin ruta" } });
		expect(bad.status).toBe(400);
		expect(bad.error).toMatchObject({ codigo: "peticion_invalida" });
		expect(typeof bad.error?.mensaje).toBe("string");
		const nowhere = await call("/inventada");
		expect(nowhere.status).toBe(404);
		expect(nowhere.error?.codigo).toBe("no_encontrado");
		const notJson = await call("/notas", { method: "POST", rawBody: "esto no es json" });
		expect(notJson.status).toBe(400);
	});
});

describe("the open event streams", () => {
	it("shares one catch-up timer among all the streams", () => {
		vi.useFakeTimers();
		try {
			let calls = 0;
			const streams = new EventStreams(async () => {
				calls += 1;
			}, silentLogger, 10);
			expect(streams.enter()).toBe(true);
			expect(streams.enter()).toBe(true);
			vi.advanceTimersByTime(15_000);
			// One timer for the process, not one per connection.
			expect(calls).toBe(1);
			streams.leave();
			streams.leave();
			vi.advanceTimersByTime(15_000);
			expect(calls).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("refuses a new stream with 503 when there are too many open", async () => {
		const capped = createAteneaApp({ memory: env.memory, store, key: KEY, log: silentLogger, maxStreams: 1 });
		const srv = await new Promise<Server>((resolve) => {
			const started = capped.listen(0, "127.0.0.1", () => resolve(started));
		});
		const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
		const controller = new AbortController();
		try {
			const first = await fetch(`${url}/eventos`, {
				headers: signature(KEY, { method: "GET", route: "/eventos", subject: "agente:pruebas", permissions: "leer", time: tick(), body: "" }),
				signal: controller.signal,
			});
			expect(first.status).toBe(200);
			const second = await fetch(`${url}/eventos`, {
				headers: signature(KEY, { method: "GET", route: "/eventos", subject: "agente:pruebas", permissions: "leer", time: tick(), body: "" }),
			});
			expect(second.status).toBe(503);
			expect(await second.json()).toMatchObject({ error: { codigo: "demasiadas_conexiones" } });
		} finally {
			controller.abort();
			srv.closeAllConnections();
			await new Promise<void>((resolve) => srv.close(() => resolve()));
		}
	});
});

describe("events (§8)", () => {
	it("publishes a note created, changed or deleted, and replays them on Last-Event-ID", async () => {
		const controller = new AbortController();
		const opened = await fetch(`${base}/eventos`, {
			headers: signature(KEY, { method: "GET", route: "/eventos", subject: "agente:pruebas", permissions: "leer", time: tick(), body: "" }),
			signal: controller.signal,
		});
		expect(opened.status).toBe(200);
		expect(opened.headers.get("content-type")).toContain("text/event-stream");

		// A write through the listener, with the hook `startServer` wires: the stream sees it without waiting.
		const made = await call("/notas", { method: "POST", body: { ruta: "temas/evento.md", contenido: note("Evento", "Una nota", "Nace."), motivo: "Nota nueva" } });
		expect(made.status).toBe(201);
		// No catch-up here: the write hook is what has to make the event reach the stream.
		const live = await events(opened, { count: 1, ms: 5_000 });
		controller.abort();
		expect(live.length).toBe(1);
		expect(live[0]?.data).toMatchObject({ tipo: "nota_creada", id: "temas/evento.md" });
		expect(String(live[0]?.data?.fecha)).toMatch(/Z$/);
		expect(live[0]?.id).toBeTruthy();

		// A change and a commit made by hand while nobody was listening, and a reconnect from the last event that
		// arrived: what happened in between is still there, in order, and nothing else comes with it.
		await commitByHand(env.memory.git, env.memory.opts.repoDir, "temas/a-mano.md", note("A mano", "Editada a mano", "Sin el servidor."));
		await commitByHand(env.memory.git, env.memory.opts.repoDir, "temas/evento.md", note("Evento", "Una nota", "Ya no nace: cambia."));
		await store.catchUp(env.memory.git);
		const again = await fetch(`${base}/eventos`, {
			headers: { ...signature(KEY, { method: "GET", route: "/eventos", subject: "agente:pruebas", permissions: "leer", time: tick(), body: "" }), "last-event-id": live[0]?.id as string },
		});
		expect(again.status).toBe(200);
		const backlog = await events(again, { count: 2, ms: 5_000 });
		expect(backlog.map((event) => event.data?.tipo)).toEqual(["nota_creada", "nota_cambiada"]);
		expect(backlog.map((event) => event.data?.id)).toEqual(["temas/a-mano.md", "temas/evento.md"]);
		expect(Number(backlog[0]?.id)).toBeGreaterThan(Number(live[0]?.id));
		expect(Number(backlog[0]?.id)).toBeLessThan(Number(backlog[1]?.id));
	});

	it("replays everything after Last-Event-ID, not only the first 500", async () => {
		const startSeq = store.lastSeq();
		const insert = store.db.prepare("INSERT INTO events (kind, path, at, commit_hash) VALUES (?, ?, ?, ?)");
		const at = new Date().toISOString();
		for (let i = 0; i < 600; i += 1) insert.run("nota_cambiada", `temas/atraso-${i}.md`, at, "0".repeat(40));
		const controller = new AbortController();
		const opened = await fetch(`${base}/eventos`, {
			headers: { ...signature(KEY, { method: "GET", route: "/eventos", subject: "agente:pruebas", permissions: "leer", time: tick(), body: "" }), "last-event-id": String(startSeq) },
			signal: controller.signal,
		});
		expect(opened.status).toBe(200);
		const got = await events(opened, { count: 600, ms: 5_000 });
		controller.abort();
		// The 600 seeded ones and nothing older: the last one is the newest event, not the 500th.
		expect(got.length).toBe(600);
		expect(Number(got[0]?.id)).toBe(startSeq + 1);
		expect(Number(got[599]?.id)).toBe(startSeq + 600);
	});

	it("says it with a recarga event when the asked-for events are no longer kept", async () => {
		store.db.exec("DELETE FROM events");
		const insert = store.db.prepare("INSERT INTO events (kind, path, at, commit_hash) VALUES (?, ?, ?, ?)");
		const at = new Date().toISOString();
		for (let i = 0; i < 3; i += 1) insert.run("nota_cambiada", `temas/quedan-${i}.md`, at, "0".repeat(40));
		const oldest = store.firstSeq();
		expect(oldest).toBeGreaterThan(1);
		const controller = new AbortController();
		const opened = await fetch(`${base}/eventos`, {
			headers: { ...signature(KEY, { method: "GET", route: "/eventos", subject: "agente:pruebas", permissions: "leer", time: tick(), body: "" }), "last-event-id": "0" },
			signal: controller.signal,
		});
		expect(opened.status).toBe(200);
		const got = await events(opened, { count: 1, ms: 3_000 });
		controller.abort();
		expect(got[0]?.data).toMatchObject({ tipo: "recarga", datos: { motivo: "eventos_perdidos", desde: 0, disponible_desde: oldest } });
		expect(Number(got[0]?.id)).toBe(oldest - 1);
	});

	it("refuses the stream without a signature", async () => {
		const response = await fetch(`${base}/eventos`);
		expect(response.status).toBe(401);
	});
});

describe("the configuration", () => {
	it("keeps the listener off unless [atenea] is there", async () => {
		const root = await tempDir();
		const plain = join(root, "plain.toml");
		await writeFile(plain, `data_dir = "${root}/data"\n[listen]\nport = 8782\n`);
		expect(loadConfig(plain).atenea).toBeNull();

		const off = join(root, "off.toml");
		await writeFile(off, `data_dir = "${root}/data"\n[listen]\nport = 8782\n[atenea]\nenabled = false\nkey_file = "k.clave"\n`);
		expect(loadConfig(off).atenea).toBeNull();

		const on = join(root, "on.toml");
		await writeFile(on, `data_dir = "${root}/data"\n[listen]\nport = 8782\n[atenea]\nkey_file = "clave.txt"\n`);
		expect(loadConfig(on).atenea).toEqual({ listen: { address: "127.0.0.1", port: 8781 }, keyFile: join(root, "clave.txt"), idempotencyHours: 24, eventsDays: 30 });

		const custom = join(root, "custom.toml");
		await writeFile(custom, `data_dir = "${root}/data"\n[listen]\nport = 8782\n[atenea]\nkey_file = "clave.txt"\naddress = "127.0.0.1"\nport = 9000\nidempotency_hours = 2\nevents_days = 7\n`);
		expect(loadConfig(custom).atenea).toMatchObject({ listen: { port: 9000 }, idempotencyHours: 2, eventsDays: 7 });

		const noKey = join(root, "no-key.toml");
		await writeFile(noKey, `data_dir = "${root}/data"\n[listen]\nport = 8782\n[atenea]\nport = 8781\n`);
		expect(() => loadConfig(noKey)).toThrow(/key_file/);
	});
});

describe("the server as it starts", () => {
	it("opens the Atenea listener only when the configuration asks for it, next to the MCP one", async () => {
		const root = await tempDir();
		const data = join(root, "data");
		const keyFile = join(root, "memoria.clave");
		await writeFile(keyFile, `${KEY.toString("utf8")}\n`);
		const config = {
			dataDir: data,
			branch: "main",
			authorDomain: "cli-memoria.invalid",
			listen: { address: "127.0.0.1", port: 0 },
			tokensFile: null,
			logLevel: "error" as const,
			ignoredKeys: [],
			atenea: { listen: { address: "127.0.0.1", port: 0 }, keyFile, idempotencyHours: 24, eventsDays: 30 },
		};
		const running = await startServer(config, silentLogger);
		try {
			const mcpPort = (running.server.address() as AddressInfo).port;
			expect(mcpPort).toBeGreaterThan(0);
			expect(running.atenea?.port).toBeGreaterThan(0);
			expect(running.atenea?.port).not.toBe(mcpPort);
			// The write deadline is not switched off for the whole listener (only the events stream turns its own off).
			expect(running.atenea?.server.requestTimeout).toBeGreaterThan(0);
			const health = await fetch(`http://127.0.0.1:${running.atenea?.port}/salud`);
			expect(health.status).toBe(200);
			// The MCP listener is where it was: it still answers 401 without a token, and knows nothing of Atenea.
			expect((await fetch(`http://127.0.0.1:${mcpPort}/mcp`, { method: "POST", body: "{}" })).status).toBe(401);
			expect((await fetch(`http://127.0.0.1:${mcpPort}/salud`)).status).toBe(404);
		} finally {
			await running.stop();
		}
		const plain = await startServer({ ...config, atenea: null }, silentLogger);
		try {
			expect(plain.atenea).toBeNull();
		} finally {
			await plain.stop();
		}
	});

	it("does not start with a key that is too short", async () => {
		const root = await tempDir();
		const keyFile = join(root, "corta.clave");
		await writeFile(keyFile, "corta\n");
		await expect(startServer({ dataDir: join(root, "data"), branch: "main", authorDomain: "cli-memoria.invalid", listen: { address: "127.0.0.1", port: 0 }, tokensFile: null, logLevel: "error", ignoredKeys: [], atenea: { listen: { address: "127.0.0.1", port: 0 }, keyFile, idempotencyHours: 24, eventsDays: 30 } }, silentLogger)).rejects.toThrow(/16 bytes/);
	});
});

describe("the memory's own surface", () => {
	it("still writes the notes with the same identity and the same rules over MCP", async () => {
		// The MCP tools are untouched by the Atenea listener: the same writer, the same commit trailers.
		const made = await env.memory.create(writer, { path: "temas/mcp.md", content: note("Mcp", "Por MCP", "Como siempre."), reason: "Por MCP" });
		expect(made.commit).toBeTruthy();
		const author = (await env.memory.git.out(["log", "-1", "--format=%an|%(trailers:key=Tool,valueonly,unfold)"])).trim().split("|");
		expect(author).toEqual(["Test Writer", "create"]);
		// A read-only token still cannot write.
		await expect(env.memory.create(reader, { path: "temas/otro.md", content: note("Otro", "Otro", ""), reason: "No" })).rejects.toThrow(/read-only/);
	});
});

describe("the image", () => {
	it("starts with node, because the .mjs is not executable in git", async () => {
		// The audit found the image built but `docker run … --help` died with «permission denied»: the ENTRYPOINT
		// called the `.mjs` directly and git has it as 100644. This is the check that would have caught it.
		const dockerfile = await readFile(join(process.cwd(), "Dockerfile"), "utf8");
		expect(dockerfile).toMatch(/ENTRYPOINT\s*\[\s*"node"/);
		expect(dockerfile).not.toMatch(/ENTRYPOINT\s*\[\s*"\/app\/bin\/cli-memoria\.mjs"/);
	});
});
