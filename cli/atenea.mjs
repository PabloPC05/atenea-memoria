#!/usr/bin/env node
// atenea: la memoria de Pablo con sus notas, sus archivos y su correo, en un solo comando.
//
// Fase 1: no se mueve código. `atenea` es la entrada única que llama por dentro a las tres CLIs de hoy:
//   notas     = memoria (cli/memoria.mjs, de este mismo paquete: misma salida, mismos códigos)
//   archivos  = `archivos` del PATH      correo = `correo` del PATH     (con la entrada, el entorno, la salida y el código tal cual)
// y combina las tres en buscar, leer, usos y citar. Las tres CLIs siguen funcionando como atajos, con un aviso.
//
// Uso: atenea --help. Sin dependencias (sus módulos van en cli/lib/). Ver cli/README.md.

import { Fallo, analizar, ejecutarCli, esAyuda, imprimirJson } from "./lib/nativa.mjs";
import { pareceRutaDeArchivo, tipoDeId } from "./lib/ids.mjs";
import { PARTES, capturar, capturarOFallar, mensajeAusente, motivoDe, pasar } from "./lib/partes.mjs";

const VERSION = "0.1.0";
/** Resultados por parte en `atenea buscar` si no se dice otra cosa: tres listas juntas tienen que caber. */
const LIMITE_BUSCAR = 5;

const AYUDA = `atenea: la memoria de Pablo, con sus notas, sus archivos y su correo, en un solo comando (versión ${VERSION}, fase 1).

  atenea buscar <texto…> [--en notas,archivos,correo] [--limite N] [--json]
      Busca en las tres partes a la vez (memoria buscar, archivos buscar, correo buscar) y las saca agrupadas, con una
      cabecera por parte y su total. --limite es por parte (${LIMITE_BUSCAR} por defecto); --en elige partes. Si una parte no está o falla,
      lo dice en una línea y siguen las demás: sale con 0 si al menos una contestó. --json: un objeto con una clave por parte
      ({ ok, resultados } o { ok: false, codigo, error }).
  atenea leer <nota | f_… | id de correo> [opciones]
      Abre lo que sea por su nombre, su ruta o su ID; las opciones pasan tal cual a memoria leer, archivos leer o correo leer.
  atenea usos <f_…>
      Qué notas citan ese documento (archivos usos).
  atenea citar <nota | f_… | ruta de archivo | id de correo>
      La cita lista para pegar en la memoria: [[nota]], [doc: f_… · ruta] o [correo: cuenta, AAAA-MM-DD, «asunto»].

  atenea notas    <lo que hoy es memoria>      crear, editar, mover, borrar, buscar, leer, plazos, historial…
  atenea archivos <lo que hoy es archivos>     subir, mover, copiar, papelera, enlace, buscar, leer, id, ruta, usos…
  atenea correo   <lo que hoy es correo>       buscar, leer, hilo, adjuntos, enviar, responder, marcar, mover…
  atenea <parte> --help                        la ayuda de esa parte, tal cual
  atenea --version

Qué es cada cosa por su forma: f_ + minúsculas y dígitos = un documento; <10 hex>.g.<hex> o <10 hex>.<10 hex>.<uid> = un correo;
cualquier otra cosa = una nota (en citar, un nombre con extensión que no es .md = la ruta de un archivo).

Las partes: notas es este mismo paquete; archivos y correo son los del PATH (con la entrada, el entorno, la salida y el código
tal cual; si no están: «la parte de … no está en esta terminal» y código 127). A las partes se les añade al entorno
ATENEA_SIN_AVISO=1.
Transición: memoria, archivos y correo siguen funcionando igual y avisan en una línea por stderr («aviso: memoria pasa a ser
«atenea notas»»), solo si stderr es una terminal o con ATENEA_AVISO=1.
Códigos de salida: los de cada parte; 2 uso, 127 parte que falta.
`;

const USO_BUSCAR = "uso: atenea buscar <texto…> [--en notas,archivos,correo] [--limite N] [--json]";
const USO_LEER = "uso: atenea leer <nota | f_… | id de correo> [opciones]";
const USO_USOS = "uso: atenea usos <f_…>";
const USO_CITAR = "uso: atenea citar <nota | f_… | ruta de archivo | id de correo>";

const pideAyuda = t => t === "--help" || t === "-h";
/** La primera línea no vacía de un texto, recortada. */
const primeraLinea = texto => String(texto).split("\n").map(l => l.trim()).find(Boolean) ?? "";

// --- buscar ------------------------------------------------------------------------------

/** El total que una parte da en su salida compacta («12 resultados; …», «(2 resultados)», «3 correos (mostrando 3) · …»), o null. */
function totalDe(texto) {
  const totales = texto.split("\n").map(l => /^\(?(\d+\+? (?:resultados?|correos?|archivos?))\b/.exec(l.trim())).filter(Boolean);
  return totales.at(-1)?.[1] ?? null;
}

async function buscar(tokens) {
  const { pos, op } = analizar(tokens, { en: "lista", limite: "entero", json: "bool" }, USO_BUSCAR);
  if (!pos.length) throw new Fallo(USO_BUSCAR, 2);
  const elegidas = op.en ?? PARTES;
  const raras = elegidas.filter(p => !PARTES.includes(p));
  if (raras.length) throw new Fallo(`--en no conoce «${raras.join("», «")}»: las partes son ${PARTES.join(", ")}`, 2);
  if (op.limite !== undefined && op.limite < 1) throw new Fallo("--limite tiene que ser 1 o más", 2);
  const partes = PARTES.filter(p => elegidas.includes(p));
  const limite = op.limite ?? LIMITE_BUSCAR;
  // Un texto que empieza por «-» solo llega a la parte detrás de `--`.
  const texto = pos.some(p => p.startsWith("-")) ? ["--", ...pos] : pos;
  const args = ["buscar", "--limite", String(limite), ...(op.json ? ["--json"] : []), ...texto];

  const respuestas = await Promise.all(partes.map(async parte => [parte, await capturar(parte, args)]));
  const contestaron = respuestas.filter(([, r]) => r.codigo === 0).length;

  if (op.json) {
    const objeto = {};
    for (const [parte, r] of respuestas) {
      if (r.codigo !== 0) {
        objeto[parte] = { ok: false, codigo: r.codigo, error: r.ausente ? mensajeAusente(parte) : motivoDe(r) };
        continue;
      }
      let resultados;
      try { resultados = JSON.parse(r.salida); } catch { resultados = r.salida.trim(); }
      objeto[parte] = { ok: true, resultados, ...(r.error.trim() ? { aviso: r.error.trim() } : {}) };
    }
    imprimirJson(objeto);
  } else {
    for (const [parte, r] of respuestas) {
      if (r.codigo !== 0) {
        console.log(`## ${parte} · ${r.ausente ? mensajeAusente(parte) : `falló (código ${r.codigo})${motivoDe(r) ? `: ${motivoDe(r)}` : ""}`}`);
        continue;
      }
      const total = totalDe(r.salida);
      console.log(`## ${parte}${total ? ` · ${total}` : ""}`);
      console.log(r.salida.trim() ? r.salida.replace(/\n+$/, "") : "(sin resultados)");
      if (r.error.trim()) process.stderr.write(`${r.error.replace(/\n*$/, "\n")}`);
    }
  }
  if (contestaron) return 0;
  return respuestas.every(([, r]) => r.codigo === 127) ? 127 : 1;
}

// --- leer, usos y citar ------------------------------------------------------------------

/** La ruta de un documento por su ID (archivos ruta). */
async function rutaDeDocumento(id) {
  const r = await capturarOFallar("archivos", ["ruta", id]);
  const ruta = primeraLinea(r.salida);
  if (!ruta) throw new Fallo(`archivos ruta no dio la ruta de ${id}`, 1);
  return ruta;
}

/** El ID de un archivo por su ruta (archivos id); lo registra si no lo estaba. */
async function idDeArchivo(ruta) {
  const r = await capturarOFallar("archivos", ["id", ruta]);
  const id = primeraLinea(r.salida);
  if (tipoDeId(id) !== "documento") throw new Fallo(`archivos id no dio un ID de documento para ${ruta}`, 1);
  return id;
}

async function leer(tokens) {
  const [objetivo, ...resto] = tokens;
  if (pideAyuda(objetivo)) {
    process.stdout.write(AYUDA);
    return 0;
  }
  if (objetivo === undefined || objetivo.startsWith("-")) throw new Fallo(USO_LEER, 2);
  switch (tipoDeId(objetivo)) {
    case "documento": return pasar("archivos", ["leer", await rutaDeDocumento(objetivo), ...resto]);
    case "correo": return pasar("correo", ["leer", objetivo, ...resto]);
    default: return pasar("notas", ["leer", objetivo, ...resto]);
  }
}

async function usos(tokens) {
  const [objetivo, ...resto] = tokens;
  if (pideAyuda(objetivo)) {
    process.stdout.write(AYUDA);
    return 0;
  }
  if (objetivo === undefined || objetivo.startsWith("-")) throw new Fallo(USO_USOS, 2);
  const tipo = tipoDeId(objetivo);
  if (tipo === "correo") throw new Fallo("los usos de un correo llegan en la fase 2 (con los IDs fijos de correo)", 2);
  if (tipo === "nota" && !pareceRutaDeArchivo(objetivo)) throw new Fallo(`«${objetivo}» no es un documento: usos dice qué notas citan un documento (f_…). ${USO_USOS}`, 2);
  return pasar("archivos", ["usos", objetivo, ...resto]);
}

const FECHA_ISO = /^\d{4}-\d{2}-\d{2}/;

/** AAAA-MM-DD de la fecha de un correo (ISO, o cualquiera que Date entienda, en hora de Madrid). */
function fechaDeCorreo(fecha) {
  const texto = String(fecha ?? "");
  if (FECHA_ISO.test(texto)) return texto.slice(0, 10);
  const d = new Date(texto);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Madrid", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

async function citaDeCorreo(id) {
  const r = await capturarOFallar("correo", ["leer", id, "--json"]);
  let correo;
  try { correo = JSON.parse(r.salida); } catch { throw new Fallo(`correo leer --json no dio JSON para ${id}`, 1); }
  if (Array.isArray(correo)) correo = correo[0];
  if (!correo || typeof correo !== "object") throw new Fallo(`no encuentro el correo ${id}`, 1);
  if (correo.error) throw new Fallo(`correo ${id}: ${primeraLinea(correo.error)}`, 1);
  const cuenta = String(correo.cuenta ?? "").trim();
  const fecha = fechaDeCorreo(correo.fecha);
  const asunto = String(correo.asunto ?? "").replace(/\s+/g, " ").trim();
  if (!cuenta || !fecha) throw new Fallo(`correo leer no dio la cuenta o la fecha de ${id}`, 1);
  return `[correo: ${cuenta}, ${fecha}, «${asunto}»]`;
}

/** [[nombre]] de una nota, tras comprobar que existe (memoria leer; sale con su error si no). */
async function citaDeNota(objetivo) {
  await capturarOFallar("notas", ["leer", objetivo, "--lineas", "1-1"]);
  const nombre = objetivo.replace(/\/+$/, "").split("/").pop().replace(/\.md$/i, "");
  return `[[${nombre}]]`;
}

async function citar(tokens) {
  const [objetivo, ...resto] = tokens;
  if (pideAyuda(objetivo)) {
    process.stdout.write(AYUDA);
    return 0;
  }
  if (objetivo === undefined || objetivo.startsWith("-") || resto.length) throw new Fallo(USO_CITAR, 2);
  const tipo = tipoDeId(objetivo);
  let cita;
  if (tipo === "documento") {
    cita = `[doc: ${objetivo} · ${await rutaDeDocumento(objetivo)}]`;
  } else if (tipo === "correo") {
    cita = await citaDeCorreo(objetivo);
  } else if (pareceRutaDeArchivo(objetivo)) {
    try {
      cita = `[doc: ${await idDeArchivo(objetivo)} · ${objetivo}]`;
    } catch (error) {
      // ¿Y si era una nota con un punto en el nombre (v1.2)? Si lo es, vale; si no, vale el error del archivo.
      if (error.codigo === 127) throw error;
      try { cita = await citaDeNota(objetivo); } catch { throw error; }
    }
  } else {
    cita = await citaDeNota(objetivo);
  }
  console.log(cita);
  return 0;
}

// --- entrada -----------------------------------------------------------------------------

async function principal(argv) {
  const [dado, ...resto] = argv;
  if (dado === undefined || esAyuda(dado)) {
    process.stdout.write(AYUDA);
    return 0;
  }
  if (dado === "--version") {
    console.log(`atenea ${VERSION}`);
    return 0;
  }
  switch (dado) {
    case "buscar": return resto.includes("--help") || resto.includes("-h") ? (process.stdout.write(AYUDA), 0) : buscar(resto);
    case "leer": return leer(resto);
    case "usos": return usos(resto);
    case "citar": return citar(resto);
    case "notas": case "archivos": case "correo": return pasar(dado, resto);
  }
  const pista = dado === "memoria" ? " ¿Quisiste decir «notas»?" : "";
  throw new Fallo(`no existe «${dado}».${pista} Hay: buscar, leer, usos, citar, notas, archivos, correo. Mira atenea --help`, 2);
}

await ejecutarCli("atenea", principal);
