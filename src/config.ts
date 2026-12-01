import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import type { Level } from "./log.js";

export interface Listen {
	address: string;
	port: number;
}

/**
 * The Atenea listener (common contract §3): off unless `[atenea]` is in the configuration. It is a second listener,
 * so the MCP one keeps its address, its port, its tokens and its routes as they were.
 */
export interface AteneaConfig {
	listen: Listen;
	/** File with the key shared with the door: a secret, read from a file, never from this file nor the environment. */
	keyFile: string;
	/** How long an `Idempotency-Key` is honoured, in hours (§5: 24 by default). */
	idempotencyHours: number;
	/** How many days of events are kept, to replay them on `Last-Event-ID`. */
	eventsDays: number;
}

export interface ServerConfig {
	dataDir: string;
	branch: string;
	authorDomain: string;
	listen: Listen;
	tokensFile: string | null;
	logLevel: Level;
	/** The Atenea listener, or null when it is off (which is the default). */
	atenea: AteneaConfig | null;
	/** Keys of the file this version no longer uses (a git remote, the push webhook, file extraction…): ignored, but said in the log. */
	ignoredKeys: string[];
}

/** The port the memory answers the door on by default (§3: memoria 8781). */
export const ATENEA_PORT = 8781;

function str(v: unknown, key: string, fallback?: string): string {
	if (v === undefined && fallback !== undefined) return fallback;
	if (typeof v !== "string" || !v) throw new Error(`${key} must be a non-empty string`);
	return v;
}

function parseListen(v: unknown, key: string): Listen {
	if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error(`${key} must be a table with port`);
	const t = v as Record<string, unknown>;
	if (typeof t.port !== "number" || !Number.isInteger(t.port)) throw new Error(`${key}.port must be an integer`);
	return { address: str(t.address, `${key}.address`, "127.0.0.1"), port: t.port };
}

/**
 * Keys of the configuration that this server no longer uses: the git remote it cloned and fetched, the webhook that
 * told it to, and the extraction of attached files (pdftotext and OCR of scans and images). They are left in place in
 * existing files and only mentioned in the log: removing them from a working configuration must never make the
 * server refuse to start.
 */
const IGNORED_KEYS = ["remote", "fetch_interval_seconds", "webhook_secret_file", "pdftotext", "ocr"] as const;

function hours(v: unknown, key: string, fallback: number): number {
	if (v === undefined) return fallback;
	if (typeof v !== "number" || !Number.isInteger(v) || v < 1) throw new Error(`${key} must be a whole number of hours, 1 or more`);
	return v;
}

/**
 * `[atenea]` is the Atenea listener of §3. Leaving the table out keeps it off, which is what every installation
 * has today; `enabled = false` also turns it off, so a configuration can keep the rest of the table at hand.
 * `key_file` is required: without the shared key there is no way to tell a request from the door.
 */
function parseAtenea(doc: Record<string, unknown>, base: string): AteneaConfig | null {
	const raw = doc.atenea;
	if (raw === undefined) return null;
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("atenea must be a table");
	const t = raw as Record<string, unknown>;
	if (t.enabled === false) return null;
	if (t.key_file === undefined) throw new Error("atenea.key_file is required: the file with the key shared with the door");
	const port = t.port ?? ATENEA_PORT;
	if (typeof port !== "number" || !Number.isInteger(port) || port < 0 || port > 65_535) throw new Error("atenea.port must be a port number");
	return {
		listen: { address: str(t.address, "atenea.address", "127.0.0.1"), port },
		keyFile: resolve(base, str(t.key_file, "atenea.key_file")),
		idempotencyHours: hours(t.idempotency_hours, "atenea.idempotency_hours", 24),
		eventsDays: hours(t.events_days, "atenea.events_days", 30),
	};
}

export function loadConfig(file: string): ServerConfig {
	const base = resolve(file, "..");
	const doc = parseToml(readFileSync(file, "utf8")) as Record<string, unknown>;
	const listenRaw = doc.listen as Record<string, unknown> | undefined;
	if (!listenRaw) throw new Error("configure [listen] with address and port");
	// Accept legacy [listen.private] so existing config files keep working during migration.
	const listen = listenRaw.port !== undefined ? parseListen(listenRaw, "listen") : listenRaw.private !== undefined ? parseListen(listenRaw.private, "listen.private") : parseListen(listenRaw, "listen");
	const dataDir = resolve(base, str(doc.data_dir, "data_dir", "/var/lib/cli-memoria"));
	return {
		dataDir,
		branch: str(doc.branch, "branch", "main"),
		authorDomain: str(doc.author_domain, "author_domain", "cli-memoria.invalid"),
		listen,
		tokensFile: doc.tokens_file === undefined ? null : resolve(base, str(doc.tokens_file, "tokens_file")),
		logLevel: (["debug", "info", "warn", "error"].includes(doc.log_level as string) ? doc.log_level : "info") as Level,
		atenea: parseAtenea(doc, base),
		ignoredKeys: IGNORED_KEYS.filter((key) => doc[key] !== undefined),
	};
}
