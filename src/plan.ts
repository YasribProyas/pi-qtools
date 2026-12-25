/**
 * Which plan pays for a side call, and which model runs it. The active pi model may belong to any
 * provider, so its id is only ever a candidate when that provider is a Qwen Token Plan.
 */

import type { CapsReader } from "./capabilities.ts";
import { QwenError } from "./http.ts";

export const PROVIDER_PREFIX = "qwen-token-plan";

/** Used only when pi does not report a base URL. Order is the preference between logged-in plans. */
const BASE_URLS: Record<string, string> = {
	"qwen-token-plan-individual": "https://token-plan.maas.qwencloudapi.com/compatible-mode/v1",
	"qwen-token-plan": "https://token-plan.maas.qwencloudapi.com/compatible-mode/v1",
	"qwen-token-plan-individual-cn": "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1",
	"qwen-token-plan-cn": "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1",
};
export const PLAN_PROVIDERS: readonly string[] = Object.keys(BASE_URLS);

export interface Plan {
	provider: string;
	/** Ends in /compatible-mode/v1. */
	baseUrl: string;
	/** Host root, for the native /api/v1 endpoints. */
	origin: string;
	apiKey: string;
}

/** The parts of pi's context this module reads, so tests need no pi. */
export interface PlanContext {
	model?: { id: string; provider: string } | undefined;
	modelRegistry: {
		getAll(): ReadonlyArray<{ id: string; provider: string; input?: readonly string[] }>;
		getProvider(id: string): { baseUrl?: string } | undefined;
		getApiKeyForProvider(id: string): Promise<string | undefined>;
		getProviderAuthStatus(id: string): { source?: string };
	};
}

export function isPlanProvider(provider: string | undefined): boolean {
	return (provider ?? "").startsWith(PROVIDER_PREFIX);
}

export function activePlanModel(ctx: PlanContext): string | undefined {
	return isPlanProvider(ctx.model?.provider) ? ctx.model?.id : undefined;
}

/** Chat model ids pi lists for a plan. Empty when pi has no catalog for it. */
export function planModels(ctx: PlanContext, provider: string): string[] {
	return ctx.modelRegistry
		.getAll()
		.filter((m) => m.provider === provider)
		.map((m) => m.id);
}

function toPlan(ctx: PlanContext, provider: string, apiKey: string): Plan {
	const configured = ctx.modelRegistry.getProvider(provider)?.baseUrl;
	const baseUrl = (configured || BASE_URLS[provider] || BASE_URLS["qwen-token-plan-individual"]!).replace(/\/+$/, "");
	return { provider, baseUrl, origin: new URL(baseUrl).origin, apiKey };
}

/** A specific plan, for work that must return to the account that started it. */
export async function planFor(ctx: PlanContext, provider: string): Promise<Plan> {
	const key = await ctx.modelRegistry.getApiKeyForProvider(provider);
	if (!key) throw new QwenError(`No API key for ${provider}. Run /login and choose it.`);
	return toPlan(ctx, provider, key);
}

/**
 * The active plan, else a plan with a stored login, else any plan with a key. A stored login goes
 * first because one shared environment variable makes several plans look configured.
 */
export async function resolvePlan(ctx: PlanContext): Promise<Plan> {
	if (isPlanProvider(ctx.model?.provider)) return planFor(ctx, ctx.model!.provider);
	const custom = ctx.modelRegistry.getAll().map((m) => m.provider).filter(isPlanProvider);
	let fallback: Plan | undefined;
	for (const provider of new Set([...PLAN_PROVIDERS, ...custom])) {
		const key = await ctx.modelRegistry.getApiKeyForProvider(provider).catch(() => undefined);
		if (!key) continue;
		if (ctx.modelRegistry.getProviderAuthStatus(provider).source === "stored") return toPlan(ctx, provider, key);
		fallback ??= toPlan(ctx, provider, key);
	}
	if (fallback) return fallback;
	throw new QwenError("The qwen_* tools need a Qwen Token Plan login. Run /login and choose a Qwen Token Plan.");
}

export interface PickOptions {
	caps: CapsReader;
	/** Whether a model can do the job. */
	eligible: (id: string) => boolean;
	/** Names the job in errors, e.g. "image search". */
	what: string;
	active?: string;
	requested?: string;
	/** Ids the plan is known to serve; empty means unknown, and nothing is filtered. */
	available: readonly string[];
}

/**
 * requested, then active, then the cheap-first chain. A requested model that cannot do the job is
 * an error: quietly billing a different one hides the mistake.
 */
export function pickModel(o: PickOptions): string {
	const served = (id: string) => o.available.length === 0 || o.available.includes(id);
	const requested = o.requested?.trim();
	const able = () => o.available.filter(o.eligible).join(", ") || o.caps.fallbackChain().filter(o.eligible).join(", ");
	if (requested) {
		if (!served(requested)) {
			throw new QwenError(`The plan does not list a model called "${requested}". For ${o.what} use one of: ${able()}.`);
		}
		if (!o.eligible(requested)) {
			throw new QwenError(
				`${requested} is not known to support ${o.what} (${o.caps.capsSource(requested)}). Use one of: ${able()}.` +
					` If you think it does, measure it with /qtools-probe ${requested}.`,
			);
		}
		return requested;
	}
	if (o.active && o.eligible(o.active)) return o.active;
	const chosen = o.caps.fallbackChain().find((id) => served(id) && o.eligible(id)) ?? o.available.find(o.eligible);
	if (chosen) return chosen;
	throw new QwenError(`No model on this plan is known to support ${o.what}.`);
}
