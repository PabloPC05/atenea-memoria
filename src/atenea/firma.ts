import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { unauthorized } from "./errors.js";

/**
 * The door's signature (common contract §4.4).
 *
 *   X-Atenea-Sujeto    sesion:<id> | dispositivo:<id> | agente:<id>
 *   X-Atenea-Permisos  leer,enviar,gestionar
 *   X-Atenea-Hora      epoch en milisegundos
 *   X-Atenea-Firma     HMAC-SHA256 en hexadecimal, con la clave compartida, de
 *                      <método>\n<ruta con consulta>\n<sujeto>\n<permisos>\n<hora>\n<sha256 del cuerpo>
 *
 * A request without a valid signature, or signed more than 30 s away from this server's clock, is refused with
 * 401 before anything is looked at. Permissions are decided by the door and only checked here: `gestionar`
 * includes `enviar` and `leer`, `enviar` includes `leer`, and a permission that does not exist grants nothing.
 *
 * Since v0.2 of the contract a signature that was already accepted is refused while the window is open, so a
 * captured request cannot be replayed (§4.4). The signatures seen are kept for twice the window.
 */

export const PERMISSIONS = ["leer", "enviar", "gestionar"] as const;
export type Permission = (typeof PERMISSIONS)[number];

/** What each permission includes. */
const INCLUDES: Record<Permission, Permission[]> = {
	leer: ["leer"],
	enviar: ["enviar", "leer"],
	gestionar: ["gestionar", "enviar", "leer"],
};

/** The most a signature may be away from this server's clock (§4.4: 30 s). */
export const WINDOW_MS = 30_000;

/** How long an accepted signature is remembered: twice the window, so one still replayable is still refused. */
export const SEEN_MS = 60_000;

export interface Caller {
	/** `sesion:<id>`, `dispositivo:<id>` or `agente:<id>`, as the door said. */
	sujeto: string;
	/** The header exactly as it was signed. */
	permisos: string;
	/** What that header grants, expanded. */
	granted: Set<Permission>;
	/** Epoch ms of the signature. */
	hora: number;
}

/** The permissions a header grants; anything that is not one of the three grants nothing. */
export function permissionsOf(header: string | undefined): Set<Permission> {
	const wanted = String(header ?? "")
		.split(",")
		.map((part) => part.trim().toLowerCase())
		.filter(Boolean);
	const granted = new Set<Permission>();
	for (const part of wanted) {
		for (const included of INCLUDES[part as Permission] ?? []) granted.add(included);
	}
	return granted;
}

/** Whether the caller may do what needs `permission`. */
export function can(caller: Caller, permission: Permission): boolean {
	return caller.granted.has(permission);
}

/** sha256 of the body, in hex: an empty body has its own hash, it is not the empty string. */
export function bodyHash(body: Buffer): string {
	return createHash("sha256").update(body).digest("hex");
}

export interface SignatureRequest {
	key: Buffer;
	method: string;
	/** Every acceptable form of «ruta con consulta» (the door may have signed it with the prefix or without). */
	routes: string[];
	subject: string;
	/** The header exactly as received. */
	permissions: string;
	time: string;
	signature: string;
	body: Buffer;
}

function sign(request: SignatureRequest, route: string): string {
	const message = [request.method.toUpperCase(), route, request.subject, request.permissions, request.time, bodyHash(request.body)].join("\n");
	return createHmac("sha256", request.key).update(message).digest("hex");
}

/** Two hexadecimal strings, compared without the time telling how alike they are. */
function sameText(a: string, b: string): boolean {
	const one = Buffer.from(a, "utf8");
	const other = Buffer.from(b, "utf8");
	if (one.length !== other.length) return false;
	return timingSafeEqual(one, other);
}

/**
 * The signatures already accepted, so that a captured request is not worth anything inside the window
 * (§4.4, v0.2). The key is the signature itself: two requests with the same one are the same request.
 */
export class SeenSignatures {
	private readonly seen = new Map<string, number>();
	private lastCleanup = 0;

	constructor(
		private readonly retentionMs: number = SEEN_MS,
		private readonly maximum: number = 2000,
	) {}

	/** Whether this signature was accepted less than `retentionMs` ago. */
	repeated(signature: string, now: number): boolean {
		const at = this.seen.get(signature);
		if (at === undefined) return false;
		if (now - at > this.retentionMs) {
			this.seen.delete(signature);
			return false;
		}
		return true;
	}

	/** Remembers an accepted signature; the oldest one goes when the memory is full. */
	remember(signature: string, now: number): void {
		this.clean(now);
		if (!this.seen.has(signature) && this.seen.size >= this.maximum) {
			const oldest = this.seen.keys().next();
			if (!oldest.done) this.seen.delete(oldest.value);
		}
		this.seen.set(signature, now);
	}

	get size(): number {
		return this.seen.size;
	}

	private clean(now: number): void {
		if (this.seen.size === 0) return;
		// Walking the whole map on every request is not needed: six times per window is plenty.
		if (now - this.lastCleanup < this.retentionMs / 6) return;
		this.lastCleanup = now;
		for (const [signature, at] of this.seen) {
			if (now - at > this.retentionMs) this.seen.delete(signature);
		}
	}
}

/**
 * Checks the door's signature and returns who is calling. Throws 401 with the reason when it does not add up,
 * when the clock is more than 30 s away, or when this very signature was already accepted.
 */
export function checkSignature(request: SignatureRequest, opts: { now: number; seen?: SeenSignatures; windowMs?: number }): Caller {
	const windowMs = opts.windowMs ?? WINDOW_MS;
	const { subject, permissions } = request;
	const time = request.time.trim();
	const signature = request.signature.trim().toLowerCase();

	// The permissions header is not required to be non-empty: it is signed as it came, and an empty one simply
	// grants nothing (the answer to that is 403, not 401).
	if (!subject || !time || !signature) throw unauthorized("Falta la firma de la puerta: esta petición no viene de ella.");
	if (!/^(sesion|dispositivo|agente):.+$/.test(subject) && subject !== "anonimo") throw unauthorized("El sujeto de la petición no tiene la forma del contrato.");
	if (!/^\d+$/.test(time)) throw unauthorized("La hora de la petición no son milisegundos.");
	const hora = Number(time);
	const offset = Math.abs(opts.now - hora);
	if (offset > windowMs) throw unauthorized(`La firma es de hace ${Math.round(offset / 1000)} s y solo vale ${Math.round(windowMs / 1000)} s: mira el reloj.`);
	if (!/^[0-9a-f]{64}$/.test(signature)) throw unauthorized("La firma no tiene la forma de un HMAC-SHA256 en hexadecimal.");
	if (!request.routes.some((route) => sameText(sign(request, route), signature))) throw unauthorized("La firma no cuadra con esta petición.");
	if (opts.seen) {
		if (opts.seen.repeated(signature, opts.now)) throw unauthorized("Esa firma ya se aceptó una vez: una petición capturada no vale dos veces.");
		opts.seen.remember(signature, opts.now);
	}
	return { sujeto: subject, permisos: permissions, granted: permissionsOf(permissions), hora };
}
