// Qué es cada cosa por su forma (contrato de Atenea, fase 1). Sin dependencias.
//
//   f_ + minúsculas y dígitos                     un documento: el ID del índice de archivos
//   <10 hex>.g.<hex>                              un correo de Gmail
//   <10 hex>.<10 hex>.<uid>                       un correo de IMAP
//   cualquier otra cosa                           una nota (nombre o ruta, como en `memoria leer`)
//
// En la fase 2 llegarán los IDs fijos de correo `c_…`: se añaden a RECONOCEDORES, y nada más cambia.

/** [tipo, expresión]: el primero que encaja gana. Para un tipo nuevo, una línea aquí. */
const RECONOCEDORES = [
  ["documento", /^f_[a-z0-9]+$/],
  ["correo", /^[0-9a-f]{10}\.g\.[0-9a-f]+$/],
  ["correo", /^[0-9a-f]{10}\.[0-9a-f]{10}\.\d+$/]
];

/** "documento", "correo" o "nota". */
export function tipoDeId(texto) {
  const t = String(texto ?? "").trim();
  for (const [tipo, expresion] of RECONOCEDORES) if (expresion.test(t)) return tipo;
  return "nota";
}

/** ¿Tiene pinta de ruta de un archivo (una extensión que no es .md)? Solo lo usa `citar`; `leer` sigue el contrato al pie de la letra. */
export function pareceRutaDeArchivo(texto) {
  const t = String(texto ?? "").trim();
  return /\.[A-Za-z0-9]{1,8}$/.test(t) && !/\.md$/i.test(t);
}
