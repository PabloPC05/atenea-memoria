// El aviso de los atajos: `memoria` (y, en su kit, `archivos` y `correo`) siguen funcionando, pero pasan a ser `atenea <parte>`.
// Una sola línea por stderr, nunca por stdout, y solo si stderr es una terminal o con ATENEA_AVISO=1. Ni la salida ni los códigos
// cambian. `atenea` marca con ATENEA_SIN_AVISO=1 el entorno de las partes que lanza, para que su aviso no salga cuando las llama él.

/** Escribe «aviso: <comando> pasa a ser «atenea <parte>»» si toca. Devuelve true si lo escribió. */
export function avisarAtajo(comando, parte, { env = process.env, stderr = process.stderr } = {}) {
  const sinAviso = env.ATENEA_SIN_AVISO ?? "";
  if (sinAviso !== "" && sinAviso !== "0") return false;
  if (!stderr.isTTY && env.ATENEA_AVISO !== "1") return false;
  stderr.write(`aviso: ${comando} pasa a ser «atenea ${parte}»\n`);
  return true;
}
