// Atenea, fase 1: el comando `atenea` y los avisos de `memoria`, probados como caja negra (se lanzan los programas de verdad).
// - notas, buscar y citar: el servidor real de cli-memoria, en el propio proceso, con una memoria de juguete (makeMemory).
// - archivos y correo: FALSOS, scripts de Node en un PATH temporal que registran lo que reciben (argumentos, entrada,
//   entorno) y devuelven la salida y el código que dice FALSO_RESPUESTAS. Nada toca servicios ni memorias reales.
import { spawn } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addToken, TokenStore } from "../src/auth/tokens.js";
import { createApp } from "../src/http.js";
import { silentLogger } from "../src/log.js";
import { makeMemory, note } from "./helpers.js";

const ATENEA = join(import.meta.dirname, "..", "cli", "atenea.mjs");
const MEMORIA = join(import.meta.dirname, "..", "cli", "memoria.mjs");

/** Lo que registra una parte falsa en cada llamada. */
interface Llamada { parte: string; argv: string[]; stdin: string; env: Record<string, string | null> }
type Respuesta = { salida?: string; error?: string; codigo?: number };

// Una parte falsa: sin dependencias, con el Node de la prueba. Se llama como su nombre (`archivos` o `correo`).
const FALSO = (node: string) => `#!${node}
const fs = require("fs");
const parte = require("path").basename(process.argv[1]);
const argv = process.argv.slice(2);
let stdin = "";
try { stdin = fs.readFileSync(0, "utf8"); } catch {}
const e = process.env;
fs.appendFileSync(e.FALSO_REGISTRO, JSON.stringify({ parte, argv, stdin, env: { ATENEA_SIN_AVISO: e.ATENEA_SIN_AVISO ?? null, MARCA: e.MARCA ?? null, PRESENTE: e.PRESENTE ?? null } }) + "\\n");
const respuestas = JSON.parse(e.FALSO_RESPUESTAS || "{}");
const r = respuestas[parte + ":" + argv[0]] ?? respuestas[parte] ?? {};
process.stdout.write(r.salida ?? "");
process.stderr.write(r.error ?? "");
process.exit(r.codigo ?? 0);
`;

let env: Awaited<ReturnType<typeof makeMemory>>;
let srv: { server: Server; url: string };
let token: string;
let tmp: string;
let conPartes: string; // PATH con archivos y correo falsos
let soloArchivos: string; // PATH con solo archivos falso
let sinPartes: string; // PATH sin ninguna
let registro: string;

beforeAll(async () => {
	env = await makeMemory({
		"proyectos/alfa.md": note("Alfa", "Proyecto alfa de juguete", "## Pendiente\n\nComprar pan.\n"),
		"temas/cafe.md": note("Café", "Notas sobre el café", "Espresso, filtrado y moka. Alfa lo bebe.\n"),
	});
	const tokensFile = join(env.root, "tokens.toml");
	token = await addToken(tokensFile, "atenea-prueba", "Atenea (prueba)", "write");
	const app = createApp({ memory: env.memory, tokens: new TokenStore(tokensFile), log: silentLogger });
	srv = await new Promise((resolve) => {
		const server = app.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }));
	});
	tmp = await mkdtemp(join(tmpdir(), "atenea-prueba-"));
	conPartes = join(tmp, "con");
	soloArchivos = join(tmp, "solo-archivos");
	sinPartes = join(tmp, "sin");
	for (const dir of [conPartes, soloArchivos, sinPartes]) await import("node:fs/promises").then((fs) => fs.mkdir(dir, { recursive: true }));
	for (const [dir, partes] of [[conPartes, ["archivos", "correo"]], [soloArchivos, ["archivos"]]] as const) {
		for (const parte of partes) {
			await writeFile(join(dir, parte), FALSO(process.execPath));
			await chmod(join(dir, parte), 0o755);
		}
	}
	registro = join(tmp, "registro.jsonl");
});

afterAll(async () => {
	await new Promise((r) => srv?.server.close(r));
	await env?.cleanup();
	if (tmp) await rm(tmp, { recursive: true, force: true });
});

beforeEach(async () => {
	await writeFile(registro, "");
});

interface Resultado { codigo: number | null; salida: string; error: string }

/** Lanza un programa con un entorno MÍNIMO y explícito (nunca el real: ni MEMORIA_URL ni PATH de quien prueba). */
function lanzar(programa: string, args: string[], opciones: { path?: string; entrada?: string; respuestas?: Record<string, Respuesta>; extra?: Record<string, string>; sinServidor?: boolean } = {}): Promise<Resultado> {
	const entorno: Record<string, string> = {
		PATH: opciones.path ?? conPartes,
		HOME: tmp,
		FALSO_REGISTRO: registro,
		FALSO_RESPUESTAS: JSON.stringify(opciones.respuestas ?? {}),
		...(opciones.sinServidor ? {} : { MEMORIA_URL: `${srv.url}/mcp`, MEMORIA_TOKEN: token, MEMORIA_DIR: join(env.root, "data", "repo") }),
		...opciones.extra,
	};
	return new Promise((resolve, reject) => {
		const hijo = spawn(process.execPath, [programa, ...args], { env: entorno, stdio: ["pipe", "pipe", "pipe"] });
		const trozos: Buffer[][] = [[], []];
		hijo.stdout.on("data", (d) => trozos[0]?.push(d));
		hijo.stderr.on("data", (d) => trozos[1]?.push(d));
		hijo.on("error", reject);
		hijo.on("close", (codigo) => resolve({ codigo, salida: Buffer.concat(trozos[0] ?? []).toString("utf8"), error: Buffer.concat(trozos[1] ?? []).toString("utf8") }));
		hijo.stdin.on("error", () => {});
		hijo.stdin.end(opciones.entrada ?? "");
	});
}
const atenea = (args: string[], opciones = {}) => lanzar(ATENEA, args, opciones);

async function llamadas(): Promise<Llamada[]> {
	return (await readFile(registro, "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l) as Llamada);
}

describe("atenea --help", () => {
	it("da la ayuda con las tres partes y sale con 0", async () => {
		for (const args of [["--help"], [], ["-h"]]) {
			const r = await atenea(args);
			expect(r.codigo).toBe(0);
			expect(r.salida).toContain("atenea buscar <texto…>");
			expect(r.salida).toContain("atenea notas");
			expect(r.salida).toContain("ATENEA_SIN_AVISO");
		}
		expect((await atenea(["--version"])).salida).toMatch(/^atenea \d+\.\d+\.\d+\n$/);
	});

	it("un comando que no existe es un error de uso (2) y propone notas si se dice memoria", async () => {
		const r = await atenea(["memoria"]);
		expect(r.codigo).toBe(2);
		expect(r.error).toContain("«notas»");
		expect((await atenea(["nada"])).codigo).toBe(2);
	});
});

describe("atenea notas = memoria", () => {
	it("da la misma salida, el mismo error y el mismo código que memoria", async () => {
		for (const args of [["leer", "alfa"], ["leer", "alfa", "--seccion", "pendiente"], ["lista", "proyectos"], ["leer", "nadie-existe"], ["leer"], ["--help"], ["borrar", "alfa"]]) {
			const por = await atenea(["notas", ...args]);
			const directo = await lanzar(MEMORIA, args);
			expect(por, args.join(" ")).toEqual(directo);
		}
		const buena = await atenea(["notas", "leer", "alfa"]);
		expect(buena.codigo).toBe(0);
		expect(buena.salida).toContain("Comprar pan.");
		expect((await atenea(["notas", "leer", "nadie-existe"])).codigo).not.toBe(0);
		expect((await atenea(["notas", "borrar", "alfa"])).codigo).toBe(2);
	});

	it("pasa la entrada estándar (crear -) y escribe de verdad con --simular", async () => {
		const r = await atenea(["notas", "crear", "temas/nueva.md", "--razon", "prueba", "-", "--simular"], { entrada: note("Nueva", "Una nota nueva", "hola") });
		expect(r.codigo).toBe(0);
		expect(r.salida + r.error).toContain("temas/nueva.md");
		expect((await atenea(["notas", "leer", "temas/nueva.md"])).codigo).not.toBe(0); // --simular no la creó
	});
});

describe("atenea archivos y atenea correo pasan todo tal cual", () => {
	const raros = ["buscar", "dos palabras", 'comilla"doble', "it's", "$HOME `x` ; &&", "--limite=3", "", "ñandú 📎", "-"];

	for (const parte of ["archivos", "correo"] as const) {
		it(`${parte}: argumentos con espacios y comillas, entrada, entorno, salida y código`, async () => {
			const entrada = "línea 1\nñandú\n\ttabulada\nsin salto final";
			const r = await atenea([parte, ...raros], {
				entrada,
				extra: { MARCA: "hola mundo", PRESENTE: "sí" },
				respuestas: { [parte]: { salida: "SALIDA uno\ndos\n", error: "ERROR tres\n", codigo: 7 } },
			});
			expect(r.codigo).toBe(7);
			expect(r.salida).toBe("SALIDA uno\ndos\n");
			expect(r.error).toBe("ERROR tres\n");
			const [llamada, ...mas] = await llamadas();
			expect(mas).toEqual([]);
			expect(llamada).toEqual({ parte, argv: raros, stdin: entrada, env: { ATENEA_SIN_AVISO: "1", MARCA: "hola mundo", PRESENTE: "sí" } });
		});

		it(`${parte}: el código 0 y --help de la parte llegan sin tocar`, async () => {
			const r = await atenea([parte, "--help"], { respuestas: { [parte]: { salida: `ayuda de ${parte}\n` } } });
			expect(r).toEqual({ codigo: 0, salida: `ayuda de ${parte}\n`, error: "" });
			expect((await llamadas())[0]?.argv).toEqual(["--help"]);
		});

		it(`${parte}: si no está instalada, 127 y una línea clara`, async () => {
			const r = await atenea([parte, "buscar", "x"], { path: sinPartes });
			expect(r.codigo).toBe(127);
			expect(r.salida).toBe("");
			expect(r.error).toBe(`atenea: la parte de ${parte} no está en esta terminal\n`);
		});
	}

	it("un código de salida 1, 2 y 3 de la parte se conserva", async () => {
		for (const codigo of [1, 2, 3, 130]) {
			expect((await atenea(["archivos", "leer", "x"], { respuestas: { archivos: { codigo } } })).codigo).toBe(codigo);
		}
	});
});

describe("atenea buscar", () => {
	const respuestas = {
		archivos: { salida: "2026-01-02 · 3 KB · Universidad/Apuntes/alfa.pdf\n1 resultado\n" },
		correo: { salida: "2 correos (mostrando 2) · cuenta: gmail 2\n2026-03-01 · de ana · Alfa · 331da2e3c4.g.18c2ab\n2026-03-02 · de beto · Re: Alfa · 331da2e3c5.g.18c2ac\n" },
	};

	it("junta las tres partes con una cabecera y su total cada una", async () => {
		const r = await atenea(["buscar", "alfa"], { respuestas });
		expect(r.codigo).toBe(0);
		expect(r.error).toBe("");
		const cabeceras = r.salida.split("\n").filter((l) => l.startsWith("## "));
		expect(cabeceras).toHaveLength(3);
		expect(cabeceras[0]).toMatch(/^## notas · \d+ resultados?$/);
		expect(cabeceras[1]).toBe("## archivos · 1 resultado");
		expect(cabeceras[2]).toBe("## correo · 2 correos");
		expect(r.salida).toContain("proyectos/alfa.md");
		expect(r.salida).toContain("Universidad/Apuntes/alfa.pdf");
		expect(r.salida).toContain("331da2e3c5.g.18c2ac");
		// el límite por parte (5 por defecto) y el texto llegan a cada CLI
		const l = await llamadas();
		expect(l.map((x) => x.parte).sort()).toEqual(["archivos", "correo"]);
		for (const x of l) expect(x).toMatchObject({ argv: ["buscar", "--limite", "5", "alfa"], stdin: "" });
	});

	it("--limite, --en y varias palabras: se pasan a cada parte; solo corren las pedidas", async () => {
		const r = await atenea(["buscar", "dos palabras", "y más", "--limite", "2", "--en", "archivos,correo"], { respuestas });
		expect(r.codigo).toBe(0);
		expect(r.salida).not.toContain("## notas");
		const l = await llamadas();
		for (const x of l) expect(x.argv).toEqual(["buscar", "--limite", "2", "dos palabras", "y más"]);
		await writeFile(registro, "");
		await atenea(["buscar", "alfa", "--en=notas"], { respuestas });
		expect(await llamadas()).toEqual([]);
	});

	it("un texto que empieza por guion llega detrás de --", async () => {
		await atenea(["buscar", "--en", "archivos", "--", "-raro"], { respuestas });
		expect((await llamadas())[0]?.argv).toEqual(["buscar", "--limite", "5", "--", "-raro"]);
	});

	it("una parte que falla se dice en una línea y siguen las demás (código 0)", async () => {
		const r = await atenea(["buscar", "alfa"], { respuestas: { ...respuestas, correo: { codigo: 3, error: "correo: sin red\notra línea\n" } } });
		expect(r.codigo).toBe(0);
		expect(r.salida).toContain("## notas · ");
		expect(r.salida).toContain("## archivos · 1 resultado");
		expect(r.salida).toContain("## correo · falló (código 3): correo: sin red\n");
		expect(r.salida).not.toContain("otra línea");
	});

	it("una parte que falta se dice en una línea y siguen las demás", async () => {
		const r = await atenea(["buscar", "alfa"], { path: soloArchivos, respuestas });
		expect(r.codigo).toBe(0);
		expect(r.salida).toContain("## correo · la parte de correo no está en esta terminal\n");
		expect(r.salida).toContain("## archivos · 1 resultado");
		expect(r.salida).toContain("proyectos/alfa.md");
	});

	it("sin ninguna parte que conteste: 1, o 127 si todas faltan", async () => {
		expect((await atenea(["buscar", "x", "--en", "correo"], { respuestas: { correo: { codigo: 3 } } })).codigo).toBe(1);
		expect((await atenea(["buscar", "x", "--en", "archivos,correo"], { path: sinPartes })).codigo).toBe(127);
		// notas sin servidor: falla; archivos y correo faltan; sale distinto de 0
		expect((await atenea(["buscar", "x"], { path: sinPartes, sinServidor: true })).codigo).not.toBe(0);
	});

	it("errores de uso: sin texto, parte desconocida, límite malo, opción desconocida (2)", async () => {
		for (const args of [["buscar"], ["buscar", "x", "--en", "calendario"], ["buscar", "x", "--limite", "0"], ["buscar", "x", "--limite", "mucho"], ["buscar", "x", "--zeta"]]) {
			const r = await atenea(args);
			expect(r.codigo, args.join(" ")).toBe(2);
		}
		expect(await llamadas()).toEqual([]);
	});

	it("--json es JSON válido con una clave por parte", async () => {
		const r = await atenea(["buscar", "alfa", "--json"], {
			respuestas: { archivos: { salida: '[{"ruta":"Universidad/a.pdf"}]\n', error: "1 resultado\n" }, correo: { salida: '[{"id":"331da2e3c4.g.18c2ab"}]\n' } },
		});
		expect(r.codigo).toBe(0);
		const j = JSON.parse(r.salida);
		expect(Object.keys(j)).toEqual(["notas", "archivos", "correo"]);
		expect(j.notas.ok).toBe(true);
		expect(j.archivos).toEqual({ ok: true, resultados: [{ ruta: "Universidad/a.pdf" }], aviso: "1 resultado" });
		expect(j.correo).toEqual({ ok: true, resultados: [{ id: "331da2e3c4.g.18c2ab" }] });
		for (const x of await llamadas()) expect(x.argv).toEqual(["buscar", "--limite", "5", "--json", "alfa"]);
	});

	it("--json con una parte que falla o falta sigue siendo JSON válido", async () => {
		const r = await atenea(["buscar", "alfa", "--json"], { path: soloArchivos, respuestas: { archivos: { codigo: 1, error: "roto\nmás\n" } } });
		expect(r.codigo).toBe(0); // notas contestó
		const j = JSON.parse(r.salida);
		expect(j.archivos).toEqual({ ok: false, codigo: 1, error: "roto" });
		expect(j.correo).toEqual({ ok: false, codigo: 127, error: "la parte de correo no está en esta terminal" });
		expect(j.notas.ok).toBe(true);
		const todas = await atenea(["buscar", "alfa", "--json", "--en", "correo"], { path: sinPartes });
		expect(todas.codigo).toBe(127);
		expect(JSON.parse(todas.salida)).toEqual({ correo: { ok: false, codigo: 127, error: "la parte de correo no está en esta terminal" } });
	});

	it("--json con una parte que no da JSON lo deja como texto, sin romper", async () => {
		const r = await atenea(["buscar", "alfa", "--json", "--en", "archivos"], { respuestas: { archivos: { salida: "esto no es JSON\n" } } });
		expect(JSON.parse(r.salida)).toEqual({ archivos: { ok: true, resultados: "esto no es JSON" } });
	});
});

describe("el reconocimiento de IDs en leer", () => {
	const rutaFalsa = { "archivos:ruta": { salida: "Universidad/Apuntes/tema 1.pdf\n" }, "archivos:leer": { salida: "TEXTO DEL PDF\n" }, "correo:leer": { salida: "CORREO LEÍDO\n" } };

	it("f_ + minúsculas y dígitos = un documento: archivos ruta y luego archivos leer con la ruta y las opciones", async () => {
		const r = await atenea(["leer", "f_a1b2c3", "--pagina", "2"], { respuestas: rutaFalsa });
		expect(r).toEqual({ codigo: 0, salida: "TEXTO DEL PDF\n", error: "" });
		expect((await llamadas()).map((l) => [l.parte, ...l.argv])).toEqual([["archivos", "ruta", "f_a1b2c3"], ["archivos", "leer", "Universidad/Apuntes/tema 1.pdf", "--pagina", "2"]]);
	});

	it("los dos formatos de ID de correo van a correo leer, con sus opciones y su código", async () => {
		for (const id of ["331da2e3c4.g.18c2ab9f", "a1b2c3d4e5.f6a7b8c9d0.1234"]) {
			await writeFile(registro, "");
			const r = await atenea(["leer", id, "--max", "500", "--json"], { respuestas: { "correo:leer": { salida: "CORREO\n", codigo: 4 } } });
			expect(r).toMatchObject({ codigo: 4, salida: "CORREO\n" });
			expect((await llamadas()).map((l) => [l.parte, ...l.argv])).toEqual([["correo", "leer", id, "--max", "500", "--json"]]);
		}
	});

	it("cualquier otra cosa es una nota: va a memoria leer, sin llamar a archivos ni a correo", async () => {
		const a = await atenea(["leer", "alfa", "--seccion", "pendiente"], { respuestas: rutaFalsa });
		expect(a.codigo).toBe(0);
		expect(a.salida).toContain("Comprar pan.");
		expect(a.salida).toBe((await lanzar(MEMORIA, ["leer", "alfa", "--seccion", "pendiente"])).salida);
		expect((await atenea(["leer", "proyectos/alfa.md"])).salida).toContain("Proyecto alfa de juguete");
		// parecidos que NO son IDs: mayúsculas, sin nada detrás, hex corto o con letras fuera de hex, el futuro c_…
		for (const falso of ["f_ABC", "f_", "f-abc", "fabc", "f_ab c", "331da2e3c.g.18c2ab", "331da2e3c4.g.xyz", "331da2e3c4.f6a7b8c9d0.12a", "c_a1b2c3", "a1b2c3d4e5.g"]) {
			const r = await atenea(["leer", falso], { respuestas: rutaFalsa });
			expect(r.codigo, falso).not.toBe(0); // no existe como nota…
			expect(r.error, falso).not.toBe("");
		}
		expect(await llamadas()).toEqual([]); // …y nunca se tomó por documento ni por correo
	});

	it("sin objetivo, o con una opción en su lugar: error de uso (2)", async () => {
		expect((await atenea(["leer"])).codigo).toBe(2);
		expect((await atenea(["leer", "--pagina", "2"])).codigo).toBe(2);
		expect((await atenea(["leer", "ayuda"])).error).not.toContain("uso: atenea leer"); // «ayuda» es una nota, no la ayuda
	});

	it("un documento con la parte archivos ausente o con una ruta que falla: su código", async () => {
		expect((await atenea(["leer", "f_abc"], { path: sinPartes })).codigo).toBe(127);
		const r = await atenea(["leer", "f_abc"], { respuestas: { "archivos:ruta": { codigo: 2, error: "no existe ese ID\n" } } });
		expect(r.codigo).toBe(2);
		expect(r.error).toContain("no existe ese ID");
		expect((await llamadas()).map((l) => l.argv[0])).toEqual(["ruta"]); // y no llegó a leer nada
	});
});

describe("atenea usos", () => {
	it("un documento va a archivos usos, con su salida y su código", async () => {
		const r = await atenea(["usos", "f_a1b2c3", "--json"], { respuestas: { "archivos:usos": { salida: "proyectos/alfa.md:12\n", codigo: 0 } } });
		expect(r).toEqual({ codigo: 0, salida: "proyectos/alfa.md:12\n", error: "" });
		expect((await llamadas())[0]).toMatchObject({ parte: "archivos", argv: ["usos", "f_a1b2c3", "--json"] });
	});

	it("un correo: «llega en la fase 2» y 2; una nota o nada: uso (2)", async () => {
		const r = await atenea(["usos", "331da2e3c4.g.18c2ab9f"]);
		expect(r.codigo).toBe(2);
		expect(r.error).toContain("fase 2");
		expect((await atenea(["usos", "alfa"])).codigo).toBe(2);
		expect((await atenea(["usos"])).codigo).toBe(2);
		expect(await llamadas()).toEqual([]);
	});
});

describe("atenea citar", () => {
	it("un documento por su ID: [doc: f_… · ruta]", async () => {
		const r = await atenea(["citar", "f_a1b2c3"], { respuestas: { "archivos:ruta": { salida: "Universidad/Apuntes/tema 1.pdf\n" } } });
		expect(r).toEqual({ codigo: 0, salida: "[doc: f_a1b2c3 · Universidad/Apuntes/tema 1.pdf]\n", error: "" });
	});

	it("la ruta de un archivo (con archivos id): [doc: f_… · ruta]", async () => {
		const r = await atenea(["citar", "Universidad/Apuntes/tema 1.pdf"], { respuestas: { "archivos:id": { salida: "f_z9y8x7\n" } } });
		expect(r).toEqual({ codigo: 0, salida: "[doc: f_z9y8x7 · Universidad/Apuntes/tema 1.pdf]\n", error: "" });
		expect((await llamadas()).map((l) => l.argv)).toEqual([["id", "Universidad/Apuntes/tema 1.pdf"]]);
	});

	it("un correo: [correo: cuenta, fecha, «asunto»], sacado de correo leer --json", async () => {
		const correo = { id: "331da2e3c4.g.18c2ab9f", cuenta: "gmail", fecha: "2026-03-02T10:15:00+01:00", asunto: "Re:  Reunión\nde alfa", texto: "…" };
		const r = await atenea(["citar", "331da2e3c4.g.18c2ab9f"], { respuestas: { "correo:leer": { salida: JSON.stringify(correo) } } });
		expect(r).toEqual({ codigo: 0, salida: "[correo: gmail, 2026-03-02, «Re: Reunión de alfa»]\n", error: "" });
		expect((await llamadas())[0]?.argv).toEqual(["leer", "331da2e3c4.g.18c2ab9f", "--json"]);
		// una fecha que no es ISO también vale
		const otra = await atenea(["citar", "a1b2c3d4e5.f6a7b8c9d0.77"], { respuestas: { "correo:leer": { salida: JSON.stringify({ ...correo, cuenta: "usc", fecha: "Tue, 03 Mar 2026 09:00:00 +0000" }) } } });
		expect(otra.salida).toBe("[correo: usc, 2026-03-03, «Re: Reunión de alfa»]\n");
		// un correo que no existe (el error de correo leer) no da cita
		const mal = await atenea(["citar", "331da2e3c4.g.18c2ab9f"], { respuestas: { "correo:leer": { salida: JSON.stringify({ id: "331da2e3c4.g.18c2ab9f", error: "no existe" }) } } });
		expect(mal.codigo).toBe(1);
		expect(mal.salida).toBe("");
	});

	it("una nota, por su nombre o su ruta: [[nombre]]; si no existe, no hay cita", async () => {
		for (const nombre of ["alfa", "proyectos/alfa.md", "proyectos/alfa"]) {
			expect(await atenea(["citar", nombre]), nombre).toEqual({ codigo: 0, salida: "[[alfa]]\n", error: "" });
		}
		const mala = await atenea(["citar", "nadie-existe"]);
		expect(mala.codigo).not.toBe(0);
		expect(mala.salida).toBe("");
		expect(await llamadas()).toEqual([]);
	});

	it("fallos de las partes: su código; sin argumento o con sobrantes, uso (2)", async () => {
		expect((await atenea(["citar", "f_abc"], { path: sinPartes })).codigo).toBe(127);
		expect((await atenea(["citar", "a.pdf"], { path: sinPartes })).codigo).toBe(127);
		expect((await atenea(["citar", "331da2e3c4.g.18c2ab9f"], { path: sinPartes })).codigo).toBe(127);
		const sinId = await atenea(["citar", "x.pdf"], { respuestas: { "archivos:id": { codigo: 2, error: "no existe x.pdf\n" } } });
		expect(sinId.codigo).toBe(2);
		expect(sinId.salida).toBe("");
		const raro = await atenea(["citar", "x.pdf"], { respuestas: { "archivos:id": { salida: "esto no es un id\n" } } });
		expect(raro.codigo).toBe(1);
		expect((await atenea(["citar"])).codigo).toBe(2);
		expect((await atenea(["citar", "a", "b"])).codigo).toBe(2);
	});
});

describe("el aviso de los atajos", () => {
	it("memoria avisa con una sola línea por stderr con ATENEA_AVISO=1, sin tocar stdout ni el código", async () => {
		const con = await lanzar(MEMORIA, ["leer", "alfa"], { extra: { ATENEA_AVISO: "1" } });
		const sin = await lanzar(MEMORIA, ["leer", "alfa"]);
		expect(con.error).toBe("aviso: memoria pasa a ser «atenea notas»\n");
		expect(sin.error).toBe("");
		expect(con.salida).toBe(sin.salida);
		expect(con.codigo).toBe(sin.codigo);
		const mala = await lanzar(MEMORIA, ["leer", "nadie-existe"], { extra: { ATENEA_AVISO: "1" } });
		expect(mala.error.split("\n")[0]).toBe("aviso: memoria pasa a ser «atenea notas»");
		expect(mala.codigo).not.toBe(0);
	});

	it("atenea notas no avisa (ni sus partes), aunque ATENEA_AVISO=1", async () => {
		const r = await atenea(["notas", "leer", "alfa"], { extra: { ATENEA_AVISO: "1" } });
		expect(r.error).toBe("");
		const p = await atenea(["archivos", "buscar", "x"], { extra: { ATENEA_AVISO: "1" } });
		expect(p.error).toBe("");
		expect((await llamadas())[0]?.env.ATENEA_SIN_AVISO).toBe("1");
	});

	it("avisarAtajo: solo con terminal o ATENEA_AVISO=1, y nunca con ATENEA_SIN_AVISO", async () => {
		const { avisarAtajo } = (await import(pathToFileURL(join(import.meta.dirname, "..", "cli", "lib", "aviso.mjs")).href)) as {
			avisarAtajo: (c: string, p: string, o: { env: Record<string, string>; stderr: { isTTY: boolean; write: (t: string) => void } }) => boolean;
		};
		const probar = (env: Record<string, string>, isTTY: boolean) => {
			const escrito: string[] = [];
			const hecho = avisarAtajo("correo", "correo", { env, stderr: { isTTY, write: (t) => void escrito.push(t) } });
			return { hecho, escrito };
		};
		expect(probar({}, true)).toEqual({ hecho: true, escrito: ["aviso: correo pasa a ser «atenea correo»\n"] });
		expect(probar({}, false)).toEqual({ hecho: false, escrito: [] });
		expect(probar({ ATENEA_AVISO: "1" }, false).hecho).toBe(true);
		expect(probar({ ATENEA_AVISO: "0" }, false).hecho).toBe(false);
		expect(probar({ ATENEA_AVISO: "1", ATENEA_SIN_AVISO: "1" }, true).hecho).toBe(false);
		expect(probar({ ATENEA_SIN_AVISO: "0" }, true).hecho).toBe(true);
	});
});
