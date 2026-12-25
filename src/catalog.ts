/**
 * Chat models the plan serves that pi's own catalog lacks.
 *
 * pi's list always wins. What is added comes from the plan's live /models route, never from a
 * frozen list: an earlier version shipped fixed rows and went on offering qwen4-max-preview after
 * the plan retired it. A live id gets its details from a row below, else from /qtools-probe, else
 * a conservative row that claims nothing. Imports only types, so it is tested without pi.
 */

import type { ModelProbe } from "./model-store.ts";

/** Shape pi's registerProvider/refreshModels expects for a chat model. */
export interface CatalogModel {
	id: string;
	name: string;
	type: "chat";
	api: string;
	reasoning: boolean;
	input: Array<"text" | "image">;
	contextWindow: number;
	maxTokens: number;
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
	compat: Record<string, unknown>;
	thinkingLevelMap: Record<string, string | null>;
}

/** Subscription plan: tokens are prepaid, so per-token cost is zero. */
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** Matches pi's own entries for this plan. */
const QWEN_COMPAT = {
	supportsStrictMode: true,
	thinkingFormat: "qwen",
	supportsDeveloperRole: false,
	supportsStore: false,
	supportsReasoningEffort: true,
};

const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** Only the listed effort levels are offered; null hides a level in pi. */
function levels(accepted: readonly string[]): Record<string, string | null> {
	return Object.fromEntries(EFFORTS.map((e) => [e, accepted.includes(e) ? e : null]));
}

function row(id: string, over: Partial<CatalogModel> = {}): CatalogModel {
	return {
		id,
		name: id,
		type: "chat",
		api: "openai-completions",
		reasoning: false,
		input: ["text"],
		contextWindow: 128_000,
		maxTokens: 16_384,
		cost: ZERO_COST,
		compat: QWEN_COMPAT,
		thinkingLevelMap: {},
		...over,
	};
}

/**
 * Details for ids pi may lack, depending on its version and on which plan is used. A row is only
 * offered when the live list contains its id.
 */
export const QTOOLS_MODELS: readonly CatalogModel[] = [
	// Router id: the plan picks the model per request. Chat, reasoning, image input and all six
	// effort levels were measured 2026-10-10; the token limits are the ones Alibaba documents.
	row("auto", {
		name: "Qwen Auto (plan router)",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_000_000,
		maxTokens: 65_536,
		thinkingLevelMap: { off: null, ...levels(EFFORTS) },
	}),
	// pi lists this for the Team plan only; the values are pi's.
	row("glm-5.4", {
		name: "GLM-5.4",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_048_576,
		maxTokens: 131_072,
		thinkingLevelMap: { off: null, ...levels(["low", "high", "max"]) },
	}),
];

/** Everything on the plan that is not a chat model would fail on every turn in pi's picker. */
const NOT_CHAT = /^(wan|happyhorse|cosyvoice|qwen-(audio|image|tts|asr))|(^|[-_.])(image|video|tts|asr|t2v|i2v|r2v|t2i|realtime|embedding|rerank|livetranslate|s2s)([-_.]|$)/i;

export function isChatModelId(id: string): boolean {
	return id.length > 0 && !NOT_CHAT.test(id);
}

function probedRow(id: string, probe: ModelProbe): CatalogModel {
	return row(id, {
		input: probe.vision ? ["text", "image"] : ["text"],
		...(probe.efforts?.length ? { reasoning: true, thinkingLevelMap: levels(probe.efforts) } : {}),
	});
}

/** Rows for the live ids pi may lack. No live list means no rows. */
export function liveRows(liveIds: readonly string[], probes: Readonly<Record<string, ModelProbe>> = {}): CatalogModel[] {
	return liveIds.filter(isChatModelId).map((id) => {
		const known = QTOOLS_MODELS.find((m) => m.id === id);
		if (known) return known;
		return probes[id] ? probedRow(id, probes[id]) : row(id, { name: `${id} (unmeasured)` });
	});
}

export interface MergeResult {
	/** The full list to hand back to pi: baseline first, additions appended. */
	models: unknown[];
	/** Ids actually added, for logging and for the /qtools-config report. */
	added: string[];
	/**
	 * True when there was no baseline to merge into. Registering then would REPLACE
	 * pi's catalog with only the additions, deleting every model pi knows about,
	 * so the caller must return nothing instead.
	 */
	unsafe: boolean;
}

/**
 * Merge extra rows into pi's existing catalog, adding only ids pi lacks.
 *
 * pi's `models`/refreshModels return value REPLACES the provider's whole list, so
 * the baseline must be carried through verbatim. pi's own metadata always wins for
 * an id it already knows: its catalog is refreshed from the vendor and may carry
 * corrections (context windows, compat flags) that our static rows do not.
 */
export function mergeCatalog(
	baseline: readonly unknown[] | undefined,
	rows: readonly CatalogModel[],
): MergeResult {
	if (!baseline || baseline.length === 0) {
		return { models: [], added: [], unsafe: true };
	}
	// Dedupe the baseline too, first occurrence wins: pi's catalog should not contain
	// repeats, but a duplicate id reaching registerProvider is worse than a dropped
	// copy, and keeping the first preserves pi's own metadata and ordering.
	const seen = new Set<string>();
	const models: unknown[] = [];
	for (const entry of baseline) {
		const id = (entry as { id?: unknown })?.id;
		if (typeof id === "string") {
			if (seen.has(id)) continue;
			seen.add(id);
		}
		models.push(entry);
	}
	const additions = rows.filter((m) => !seen.has(m.id));
	for (const m of additions) seen.add(m.id);
	return {
		models: [...models, ...additions],
		added: additions.map((m) => m.id),
		unsafe: false,
	};
}
