import { type ErrorCode, MemoryError } from "../errors.js";

/**
 * A failure the Atenea listener tells the caller about, in the shape the common contract asks for (§5):
 * `{ "error": { "codigo": "texto_corto", "mensaje": "frase en español" } }`.
 *
 * The short `codigo` is stable and the `mensaje` is the phrase a person reads; whatever else is worth knowing
 * (the note, the violations, the candidates…) travels beside them, never instead of them.
 */
export class AteneaError extends Error {
	constructor(
		readonly status: number,
		readonly codigo: string,
		mensaje: string,
		readonly extra: Record<string, unknown> = {},
	) {
		super(mensaje);
		this.name = "AteneaError";
	}

	toJSON(): { error: Record<string, unknown> } {
		return { error: { codigo: this.codigo, mensaje: this.message, ...this.extra } };
	}
}

export const badRequest = (mensaje: string, extra?: Record<string, unknown>) => new AteneaError(400, "peticion_invalida", mensaje, extra);
export const unauthorized = (mensaje: string, extra?: Record<string, unknown>) => new AteneaError(401, "sin_firma", mensaje, extra);
export const forbidden = (mensaje: string) => new AteneaError(403, "sin_permiso", mensaje);
export const notFound = (mensaje = "No existe esa nota.") => new AteneaError(404, "no_encontrado", mensaje);
export const conflict = (mensaje: string) => new AteneaError(409, "conflicto", mensaje);
export const tooLarge = (mensaje: string) => new AteneaError(413, "demasiado_grande", mensaje);
export const internal = (mensaje = "Algo ha fallado dentro del servidor.") => new AteneaError(500, "error_interno", mensaje);
export const unavailable = (mensaje: string) => new AteneaError(503, "demasiadas_conexiones", mensaje);

/** The HTTP status and the short code for each of the memory's own errors. */
const BY_CODE: Record<ErrorCode, { status: number; codigo: string; mensaje: string }> = {
	NOT_FOUND: { status: 404, codigo: "no_encontrado", mensaje: "No existe esa nota." },
	SECTION_NOT_FOUND: { status: 404, codigo: "no_encontrado", mensaje: "No existe esa sección en la nota." },
	INVALID_REVISION: { status: 400, codigo: "peticion_invalida", mensaje: "Esa revisión no existe." },
	INVALID_ARGUMENT: { status: 400, codigo: "peticion_invalida", mensaje: "A la petición le falta algo o lo trae mal." },
	INVALID_PATH: { status: 400, codigo: "peticion_invalida", mensaje: "Esa ruta no vale." },
	INVALID_FILENAME: { status: 400, codigo: "peticion_invalida", mensaje: "Ese nombre no sigue el formato de las notas de esta memoria." },
	INVALID_FRONTMATTER: { status: 400, codigo: "peticion_invalida", mensaje: "El frontmatter de la nota no vale." },
	RULES_VIOLATED: { status: 422, codigo: "reglas", mensaje: "La nota incumple las reglas de esta memoria." },
	ALREADY_EXISTS: { status: 409, codigo: "conflicto", mensaje: "Ya hay algo en esa ruta." },
	NAME_TAKEN: { status: 409, codigo: "conflicto", mensaje: "Ya hay una nota con ese nombre." },
	DUPLICATE_CANDIDATES: { status: 409, codigo: "conflicto", mensaje: "Parece que esa nota ya existe: lee las candidatas o confirma que es nueva." },
	EDIT_NO_MATCH: { status: 400, codigo: "peticion_invalida", mensaje: "El texto que se quiere cambiar no está en la nota." },
	EDIT_AMBIGUOUS: { status: 400, codigo: "peticion_invalida", mensaje: "El texto que se quiere cambiar aparece varias veces." },
	CONFLICT: { status: 409, codigo: "conflicto", mensaje: "La nota ha cambiado mientras se estaba editando." },
	HAS_BACKLINKS: { status: 409, codigo: "conflicto", mensaje: "Otras notas enlazan a esa: quita esos enlaces antes de borrarla." },
	REVERT_CONFLICT: { status: 409, codigo: "conflicto", mensaje: "No se puede deshacer eso sin pisar cambios posteriores." },
	NOT_RESTORABLE: { status: 409, codigo: "conflicto", mensaje: "Eso no se puede deshacer." },
	FORBIDDEN: { status: 403, codigo: "sin_permiso", mensaje: "Quien llama no puede escribir en la memoria." },
	INTERNAL: { status: 500, codigo: "error_interno", mensaje: "Algo ha fallado dentro del servidor." },
};

/**
 * Says a `MemoryError` the way the contract wants it: a Spanish phrase to show and the original message as
 * `detalle`, so whoever called can still read what the memory's own rules explain, plus its structured details.
 */
export function fromMemoryError(error: MemoryError): AteneaError {
	const mapped = BY_CODE[error.code] ?? BY_CODE.INTERNAL;
	// The whole note a stale write was refused with is not sent back: the caller has just read it, and an error is
	// not the place for it.
	const details = Object.fromEntries(Object.entries(error.details).filter(([key, value]) => key !== "content" && value !== undefined));
	return new AteneaError(mapped.status, mapped.codigo, mapped.mensaje, { detalle: error.message, ...details });
}
