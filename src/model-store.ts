/** What has been learned about this user's plan: the live model list, and probe results. */

import { join } from "node:path";
import type { ProbedCaps } from "./capabilities.ts";
import { readJson, withLock, writeJson } from "./files.ts";

export interface ModelProbe {
	/** ISO date of the measurement. */
	at: string;
	/** False when the model refused a plain chat request, so it is never offered in pi. */
	chat?: boolean;
	caps: ProbedCaps;
	vision?: boolean;
	/** Accepted reasoning_effort values. Absent when the probe could not tell. */
	efforts?: string[];
}

export interface LiveList {
	at: number;
	ids: string[];
}

interface State {
	live: Record<string, LiveList>;
	probes: Record<string, ModelProbe>;
}

export interface ModelStore {
	live(provider: string): LiveList | undefined;
	probes(): Readonly<Record<string, ModelProbe>>;
	setLive(provider: string, ids: string[]): void;
	setProbe(id: string, probe: ModelProbe): void;
}

export function createModelStore(dir: string): ModelStore {
	const path = join(dir, "qtools-models.json");
	const read = (): State => {
		try {
			const raw = readJson<Partial<State>>(path);
			return { live: raw?.live ?? {}, probes: raw?.probes ?? {} };
		} catch {
			return { live: {}, probes: {} }; // a cache: rebuilt from the plan
		}
	};
	let state = read();
	const edit = (change: (s: State) => void) => {
		change(state); // in effect for this session even if the write fails
		withLock(path, () => {
			const disk = read();
			change(disk);
			writeJson(path, disk);
			state = disk;
		});
	};
	return {
		live: (provider) => {
			const entry = state.live[provider];
			return Array.isArray(entry?.ids) ? entry : undefined;
		},
		probes: () => state.probes,
		setLive: (provider, ids) => edit((s) => void (s.live[provider] = { at: Date.now(), ids })),
		setProbe: (id, probe) => edit((s) => void (s.probes[id] = probe)),
	};
}
