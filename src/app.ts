/** State shared by the tools, commands and settings of one loaded extension. */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createCaps, type Caps, type CapsReader } from "./capabilities.ts";
import { createConfigStore, type ConfigStore } from "./config.ts";
import { createJobStore, type Job, type JobStore } from "./jobs.ts";
import type { JobRunner } from "./job-runner.ts";
import { createModelStore, type ModelStore } from "./model-store.ts";
import type { SavedFile } from "./media.ts";
import { activePlanModel, pickModel, planModels, resolvePlan, type Plan } from "./plan.ts";

export interface App {
	pi: ExtensionAPI;
	config: ConfigStore;
	models: ModelStore;
	caps: CapsReader;
	jobs: JobStore;
	/** Present while a session is open. */
	runner?: JobRunner;
	/** What the live model list added to pi's, per provider. */
	added: Map<string, string[]>;
}

export function createApp(pi: ExtensionAPI, agentDir: string): App {
	const config = createConfigStore(agentDir);
	config.load();
	const models = createModelStore(agentDir);
	return {
		pi,
		config,
		models,
		caps: createCaps({
			blocklist: () => config.get().searchBlocklist,
			fallbackModel: () => config.get().fallbackModel,
			probed: (id) => models.probes()[id]?.caps,
		}),
		jobs: createJobStore(join(agentDir, "qtools-jobs.json")),
		added: new Map(),
	};
}

/** Ids known to be served: pi's catalog plus the live list. Empty when neither is known. */
export function servedModels(app: App, ctx: ExtensionContext, provider: string): string[] {
	return [...new Set([...planModels(ctx, provider), ...(app.models.live(provider)?.ids ?? [])])];
}

export interface Choice {
	plan: Plan;
	model: string;
}

async function choose(app: App, ctx: ExtensionContext, what: string, requested: string | undefined, eligible: (id: string) => boolean): Promise<Choice> {
	const plan = await resolvePlan(ctx);
	return {
		plan,
		model: pickModel({
			caps: app.caps,
			eligible,
			what,
			requested,
			active: activePlanModel(ctx),
			available: servedModels(app, ctx, plan.provider),
		}),
	};
}

export function chooseForTool(app: App, ctx: ExtensionContext, tool: keyof Caps["responses"], what: string, requested?: string): Promise<Choice> {
	return choose(app, ctx, what, requested, (id) => app.caps.capsFor(id).responses[tool]);
}

export function chooseForDeepSearch(app: App, ctx: ExtensionContext, requested?: string): Promise<Choice> {
	return choose(app, ctx, "deep search", requested, (id) => app.caps.capsFor(id).chat.agent);
}

/** Image input is a fact pi's catalog records; a probe on this plan overrides it. */
export function canSee(app: App, ctx: ExtensionContext, provider: string, id: string): boolean {
	const probed = app.models.probes()[id]?.vision;
	if (probed !== undefined) return probed;
	return ctx.modelRegistry.getAll().some((m) => m.provider === provider && m.id === id && m.input.includes("image"));
}

export async function chooseForVision(app: App, ctx: ExtensionContext, requested?: string): Promise<Choice> {
	const { provider } = await resolvePlan(ctx);
	return choose(app, ctx, "image understanding", requested, (id) => canSee(app, ctx, provider, id));
}

export function outputDir(cwd: string): string {
	return join(cwd, "out", "qtools");
}

/** For previews of results the user did not ask to keep. */
export function previewDir(): string {
	return mkdtempSync(join(tmpdir(), "qtools-"));
}

export function sizeOf(file: SavedFile): string {
	return file.bytes < 1024 * 1024 ? `${Math.ceil(file.bytes / 1024)} KB` : `${(file.bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function describeJob(job: Job): string {
	const prompt = job.prompt.length > 60 ? `${job.prompt.slice(0, 59)}…` : job.prompt;
	const age = Math.max(0, Math.round((Date.now() - job.submittedAt) / 60_000));
	const outcome = job.file ?? job.detail ?? (job.status === "running" ? `started ${age} min ago` : (job.url ?? ""));
	return `${job.status.padEnd(7)}  ${prompt}\n         ${outcome}\n         ${job.model}, task ${job.taskId}`;
}
