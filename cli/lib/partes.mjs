// Las tres partes de Atenea y cómo se lanzan. `notas` es el programa de este mismo paquete (cli/memoria.mjs, con el Node que
// corre atenea); `archivos` y `correo` son los del PATH (en la terminal de lisa, los del kit). Sin dependencias.

import { spawn } from "node:child_process";
import { constants } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Fallo } from "./nativa.mjs";

export const PARTES = ["notas", "archivos", "correo"];

const MEMORIA_MJS = join(dirname(fileURLToPath(import.meta.url)), "..", "memoria.mjs");

/** Lo que se ejecuta para una parte: { programa, argv }. */
function ordenDe(parte, args) {
  if (parte === "notas") return { programa: process.execPath, argv: [MEMORIA_MJS, ...args] };
  return { programa: parte, argv: args };
}

/** El entorno de una parte: el nuestro tal cual, más ATENEA_SIN_AVISO=1 (su atajo no avisa cuando lo llama atenea). */
const entornoDeParte = () => ({ ...process.env, ATENEA_SIN_AVISO: "1" });

export const mensajeAusente = parte => `la parte de ${parte} no está en esta terminal`;

const codigoDeSenal = senal => 128 + (constants.signals[senal] ?? 0);

/**
 * Ejecuta una parte con nuestra entrada, salida y error tal cual (heredados) y devuelve su código de salida. Si no está
 * instalada: una línea clara por stderr y 127. Las señales que reciba atenea se las pasa a la parte.
 */
export function pasar(parte, args) {
  return new Promise(resolver => {
    const { programa, argv } = ordenDe(parte, args);
    const hijo = spawn(programa, argv, { stdio: "inherit", env: entornoDeParte() });
    const senales = ["SIGINT", "SIGTERM", "SIGHUP"];
    const reenviar = senal => { try { hijo.kill(senal); } catch { /* ya terminó */ } };
    for (const s of senales) process.on(s, reenviar);
    let hecho = false;
    const acabar = codigo => {
      if (hecho) return;
      hecho = true;
      for (const s of senales) process.off(s, reenviar);
      resolver(codigo);
    };
    hijo.on("error", error => {
      process.stderr.write(`atenea: ${error.code === "ENOENT" ? mensajeAusente(parte) : `no pude ejecutar ${parte}: ${error.code ?? error.message}`}\n`);
      acabar(error.code === "ENOENT" ? 127 : 126);
    });
    hijo.on("close", (codigo, senal) => acabar(codigo ?? codigoDeSenal(senal)));
  });
}

/**
 * Ejecuta una parte recogiendo su salida (sin entrada estándar). Nunca rechaza:
 * { codigo, salida, error, ausente }; `ausente` si la parte no está instalada (codigo 127).
 */
export function capturar(parte, args) {
  return new Promise(resolver => {
    const { programa, argv } = ordenDe(parte, args);
    const hijo = spawn(programa, argv, { stdio: ["ignore", "pipe", "pipe"], env: entornoDeParte() });
    const trozos = { salida: [], error: [] };
    let hecho = false;
    const acabar = r => {
      if (hecho) return;
      hecho = true;
      resolver({ salida: Buffer.concat(trozos.salida).toString("utf8"), error: Buffer.concat(trozos.error).toString("utf8"), ausente: false, ...r });
    };
    hijo.stdout.on("data", d => trozos.salida.push(d));
    hijo.stderr.on("data", d => trozos.error.push(d));
    hijo.on("error", error => {
      const falta = error.code === "ENOENT";
      acabar({ codigo: falta ? 127 : 126, ausente: falta, error: falta ? mensajeAusente(parte) : `no pude ejecutar ${parte}: ${error.code ?? error.message}` });
    });
    hijo.on("close", (codigo, senal) => acabar({ codigo: codigo ?? codigoDeSenal(senal) }));
  });
}

/** Una línea con lo que dijo una parte al fallar (su stderr, o su stdout si no dijo nada). */
export function motivoDe(r) {
  const texto = (r.error.trim() || r.salida.trim()).split("\n")[0] ?? "";
  return texto.trim();
}

/** Como `capturar`, pero si la parte falla o no está, lanza un Fallo con su mismo código. */
export async function capturarOFallar(parte, args) {
  const r = await capturar(parte, args);
  if (r.ausente) throw new Fallo(mensajeAusente(parte), 127);
  if (r.codigo !== 0) throw new Fallo(`${parte} ${args[0] ?? ""} falló (código ${r.codigo})${motivoDe(r) ? `: ${motivoDe(r)}` : ""}`, r.codigo);
  return r;
}
