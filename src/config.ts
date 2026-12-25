/**
 * User settings, stored in <agentDir>/qtools.json. Only values that differ from the defaults are
 * written. Earlier versions wrote every value, which froze old defaults into the file: when the
 * fallback moved to a cheap model, anyone who had ever opened the settings stayed on the old one.
 */

import { existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import { IMAGE_MODELS, SPEECH_VOICE, VIDEO_MODELS } from "./constants.ts";
import { readJson, withLock, writeJson } from "./files.ts";

export type SearchMode = "off" | "turbo" | "max";
export const SEARCH_MODES: SearchMode[] = ["off", "turbo", "max"];

export interface QtoolsConfig {
	searchMode: SearchMode;
	/** Head of the chain the tools step onto when the active model cannot serve one. */
	fallbackModel: string;
	showReasoning: boolean;
	/** Output cap for qwen_deep_search. */
	deepSearchMaxTokens: number;
	imageModel: string;
	videoModel: string;
	/** Voice id; free text, because people can clone their own. */
	speechVoice: string;
	/** Unmeasured models that rejected an injected enable_search. */
	searchBlocklist: string[];
}

export const DEFAULTS: Readonly<QtoolsConfig> = {
	searchMode: "turbo",
	fallbackModel: "qwen3.6-flash",
	showReasoning: false,
	deepSearchMaxTokens: 16384,
	imageModel: "wan2.7-image",
	videoModel: "happyhorse-1.1-t2v",
	speechVoice: SPEECH_VOICE,
	searchBlocklist: [],
};

const VERSION = 2;
/** The default fallback before versioned files; saved by any settings change, chosen or not. */
const OLD_DEFAULT_FALLBACK = "qwen3.7-max";
const FILE = "qtools.json";
const LEGACY_FILE = "qwen-tools.json";

const isText = (v: unknown): v is string => typeof v === "string" && v.length > 0;

const VALID: { [K in keyof QtoolsConfig]: (v: unknown) => boolean } = {
	searchMode: (v) => SEARCH_MODES.includes(v as SearchMode),
	fallbackModel: isText,
	showReasoning: (v) => typeof v === "boolean",
	deepSearchMaxTokens: (v) => typeof v === "number" && Number.isFinite(v) && v > 0,
	imageModel: (v) => IMAGE_MODELS.includes(v as string),
	videoModel: (v) => VIDEO_MODELS.includes(v as string),
	speechVoice: isText,
	searchBlocklist: (v) => Array.isArray(v) && v.every(isText),
};
const KEYS = Object.keys(VALID) as Array<keyof QtoolsConfig>;

function clean(raw: Record<string, unknown>): Partial<QtoolsConfig> {
	const out: Record<string, unknown> = {};
	for (const key of KEYS) if (VALID[key](raw[key])) out[key] = raw[key];
	if (raw.version === undefined && out.fallbackModel === OLD_DEFAULT_FALLBACK) delete out.fallbackModel;
	return out as Partial<QtoolsConfig>;
}

export interface ConfigStore {
	readonly path: string;
	get(): Readonly<QtoolsConfig>;
	/** Re-read the file. A missing or damaged file means defaults. */
	load(): void;
	/** Apply a change on top of what is on disk now, so two sessions do not undo each other. */
	update(change: Partial<QtoolsConfig> | ((current: QtoolsConfig) => Partial<QtoolsConfig>)): void;
	/** Why the last load or save did not work, if it did not. */
	error(): string | undefined;
}

export function createConfigStore(dir: string): ConfigStore {
	const path = join(dir, FILE);
	const legacy = join(dir, LEGACY_FILE);
	let config: QtoolsConfig = { ...DEFAULTS };
	let error: string | undefined;

	function read(): Partial<QtoolsConfig> {
		return clean(readJson<Record<string, unknown>>(existsSync(path) ? path : legacy) ?? {});
	}

	function load(): void {
		error = undefined;
		try {
			config = { ...DEFAULTS, ...read() };
		} catch (err) {
			config = { ...DEFAULTS };
			error = `${path} could not be read (${(err as Error).message}); using defaults`;
		}
	}

	return {
		path,
		get: () => config,
		load,
		error: () => error,
		update(change) {
			error = undefined;
			const apply = (base: QtoolsConfig): QtoolsConfig => ({
				...base,
				...(typeof change === "function" ? change(base) : change),
			});
			try {
				withLock(path, () => {
					let onDisk: Partial<QtoolsConfig> = {};
					try {
						onDisk = read();
					} catch {
						renameSync(path, `${path}.damaged`); // keep the user's file rather than overwrite it
					}
					config = apply({ ...DEFAULTS, ...onDisk });
					const changed = KEYS.filter((k) => JSON.stringify(config[k]) !== JSON.stringify(DEFAULTS[k]));
					writeJson(path, { version: VERSION, ...Object.fromEntries(changed.map((k) => [k, config[k]])) });
				});
			} catch (err) {
				config = apply(config); // still honoured for this session
				error = `Could not save ${path}: ${(err as Error).message}`;
			}
		},
	};
}
