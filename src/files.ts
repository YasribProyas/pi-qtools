/** Small JSON state files: atomic writes, and a lock for read-modify-write across pi processes. */

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const LOCK_STALE_MS = 5_000;
const LOCK_WAIT_MS = 2_000;

/** undefined when the file is absent; throws when it exists but cannot be parsed. */
export function readJson<T>(path: string): T | undefined {
	if (!existsSync(path)) return undefined;
	return JSON.parse(readFileSync(path, "utf8")) as T;
}

/** Write to a sibling file and rename, so a reader never sees half a file. */
export function writeJson(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
	renameSync(tmp, path);
}

function pause(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Hold `<path>.lock` while `work` runs. A lock left by a crashed process expires. */
export function withLock<T>(path: string, work: () => T): T {
	const lock = `${path}.lock`;
	mkdirSync(dirname(path), { recursive: true });
	const giveUp = Date.now() + LOCK_WAIT_MS;
	while (true) {
		try {
			closeSync(openSync(lock, "wx"));
			break;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
			let age = Number.POSITIVE_INFINITY;
			try {
				age = Date.now() - statSync(lock).mtimeMs;
			} catch {
				continue; // released between the two calls
			}
			if (age > LOCK_STALE_MS) rmSync(lock, { force: true });
			else if (Date.now() > giveUp) throw new Error(`${path} is locked by another pi process`);
			else pause(20);
		}
	}
	try {
		return work();
	} finally {
		rmSync(lock, { force: true });
	}
}
