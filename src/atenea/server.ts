import { readFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AteneaConfig } from "../config.js";
import type { Logger } from "../log.js";
import type { MemoryService } from "../memory.js";
import { createAteneaApp } from "./api.js";
import { AteneaStore } from "./store.js";

/**
 * The Atenea listener (common contract §3): a second, separate listener that answers only the door, on
 * `127.0.0.1` and port 8781 by default. It is not the MCP listener and does not touch it: the MCP server keeps its
 * address, its port, its tokens and its routes exactly as they were, and this one is off unless `[atenea]` is in
 * the configuration.
 */

/** The shared key, read the way the door reads it: spaces and line breaks at the ends trimmed, at least 16 bytes. */
export function readKey(text: string): Buffer {
	const key = text.trim();
	if (Buffer.byteLength(key, "utf8") < 16) throw new Error("the Atenea key is too short: at least 16 bytes are needed");
	return Buffer.from(key, "utf8");
}

export interface RunningAtenea {
	server: Server;
	store: AteneaStore;
	/** The port it ended up on (0 in the configuration means «any», which is what the tests use). */
	port: number;
	/** Catches up the events from git; called after every write so the stream stays current. */
	catchUp: () => Promise<void>;
	close: () => Promise<void>;
}

export interface AteneaServerOptions {
	memory: MemoryService;
	log: Logger;
	/** Where the events and the idempotency keys are kept: `atenea.sqlite` in the data dir. */
	storePath: string;
}

function listen(app: ReturnType<typeof createAteneaApp>, address: string, port: number): Promise<Server> {
	return new Promise((resolve, reject) => {
		const server = app.listen(port, address, () => resolve(server));
		server.once("error", reject);
		// The request deadline stays as Node sets it: only the events stream turns its own socket timeout off, so a
		// write whose body trickles in cannot hold a connection open forever.
		server.headersTimeout = 60_000;
	});
}

export async function startAtenea(config: AteneaConfig, opts: AteneaServerOptions): Promise<RunningAtenea> {
	const raw = await readFile(config.keyFile, "utf8").catch((error: Error) => {
		throw new Error(`cannot read the Atenea key file ${config.keyFile}: ${error.message}`);
	});
	const key = readKey(raw);
	const store = new AteneaStore(opts.storePath, {
		idempotencyMs: config.idempotencyHours * 3_600_000,
		eventsDays: config.eventsDays,
	});
	const app = createAteneaApp({ memory: opts.memory, store, key, log: opts.log });
	const catchUp = async (): Promise<void> => {
		try {
			await store.catchUp(opts.memory.git);
		} catch (error) {
			opts.log("warn", "atenea.events.catch_up_failed", { error: (error as Error).message });
		}
	};
	// Where the history starts: the events of the notes that are already there are not news for whoever connects now.
	await catchUp();
	const server = await listen(app, config.listen.address, config.listen.port);
	const address = server.address();
	const port = typeof address === "object" && address !== null ? address.port : config.listen.port;
	opts.log("info", "atenea.started", { listen: `${config.listen.address}:${port}` });
	return {
		server,
		store,
		port,
		catchUp,
		close: async () => {
			// The events stream stays open on purpose; closing the listener has to cut it rather than wait for it.
			const done = new Promise<void>((resolve) => server.close(() => resolve()));
			server.closeAllConnections();
			await done;
			store.close();
		},
	};
}
