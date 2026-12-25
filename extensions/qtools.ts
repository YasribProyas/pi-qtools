/**
 * pi-qtools: the Qwen Token Plan's search, extraction, code, image, video and speech services as
 * pi tools and commands. This file only connects the modules in ../src to pi's events.
 *
 * TWO text surfaces with different rules:
 *  - /chat/completions, which pi itself uses. enable_search with "turbo" or "max" coexists with
 *    pi's tools and is injected here. The "agent" strategy and enable_code_interpreter reject any
 *    `tools` array, so they can never run in pi's loop.
 *  - /responses, where built-in tools and structured traces are available. The tools use this.
 */

import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { type App, createApp, outputDir } from "../src/app.ts";
import { CAPS } from "../src/capabilities.ts";
import { liveRows, mergeCatalog } from "../src/catalog.ts";
import { registerCommands } from "../src/commands.ts";
import { createJobRunner } from "../src/job-runner.ts";
import { HEARTBEAT_STALE_MS, type Job } from "../src/jobs.ts";
import { isPlanProvider, PLAN_PROVIDERS, planFor, planModels, resolvePlan } from "../src/plan.ts";
import { fetchLiveModels } from "../src/probe.ts";
import { registerTools } from "../src/tools.ts";

const VIDEO_MESSAGE = "qtools-video";
/** How long a stored live model list is trusted before a session start checks again. */
const LIVE_LIST_MAX_AGE_MS = 6 * 60 * 60_000;

export default function (pi: ExtensionAPI): void {
	const app = createApp(pi, getAgentDir());
	registerCatalog(app);
	registerSearchInjection(app);
	registerTools(app);
	registerCommands(app);
	registerSession(app);
}

/** Add live plan models that pi's own catalog lacks and that are known to chat. */
function registerCatalog(app: App): void {
	for (const provider of PLAN_PROVIDERS) {
		try {
			app.pi.registerProvider(provider, {
				async refreshModels(context) {
					const hadAdditions = app.added.delete(provider);
					const rows = liveRows(app.models.live(provider)?.ids ?? [], app.models.probes());
					const merged = mergeCatalog(context.stored?.models, rows);
					// The returned list REPLACES pi's. With no baseline to merge into, or nothing to
					// change, returning undefined leaves pi's list alone; [] would delete it.
					if (merged.unsafe || (!merged.added.length && !hadAdditions)) return undefined as never;
					if (merged.added.length) app.added.set(provider, merged.added);
					return merged.models as never[];
				},
			});
		} catch {
			// A provider this pi version does not know must not take the extension down.
		}
	}
}

/** Learn the plan's current model list, then let pi pick up anything new. */
async function refreshLiveModels(app: App, ctx: ExtensionContext, signal: AbortSignal): Promise<void> {
	const plan = await resolvePlan(ctx);
	const known = app.models.live(plan.provider);
	if (known && Date.now() - known.at < LIVE_LIST_MAX_AGE_MS) return;
	const ids = await fetchLiveModels(plan, signal);
	app.models.setLive(plan.provider, ids);
	const listed = planModels(ctx, plan.provider);
	if (liveRows(ids, app.models.probes()).some((m) => !listed.includes(m.id)) || app.added.get(plan.provider)?.some((id) => !ids.includes(id))) {
		await ctx.modelRegistry.refresh({ providers: [plan.provider], allowNetwork: false, signal });
	}
}

function registerSearchInjection(app: App): void {
	const { pi, caps, config } = app;

	pi.on("before_provider_request", (event, ctx) => {
		const { searchMode } = config.get();
		if (searchMode === "off" || !isPlanProvider(ctx.model?.provider)) return undefined;
		const body = event.payload as Record<string, unknown> | null | undefined;
		if (!body || typeof body !== "object" || typeof body.model !== "string" || !caps.searchCapable(body.model)) return undefined;
		return {
			...body,
			enable_search: true,
			search_options: { search_strategy: searchMode, enable_source: true, enable_citation: searchMode === "max" },
		};
	});

	/**
	 * A family guess can be wrong, and then every turn fails. pi reports the rejection on the final
	 * assistant message, whose text names enable_search, so an unrelated 400 cannot be mistaken
	 * for it. Measured models never learn: if one starts refusing, that should be seen.
	 */
	pi.on("message_end", (event, ctx) => {
		const message = event.message;
		if (message.role !== "assistant" || message.stopReason !== "error" || !isPlanProvider(message.provider)) return;
		const id = message.model;
		if (!/enable_search/i.test(message.errorMessage ?? "") || !id || CAPS[id] || config.get().searchBlocklist.includes(id)) return;
		config.update((c) => ({ searchBlocklist: [...new Set([...c.searchBlocklist, id])] }));
		ctx.ui.notify(
			`qtools: ${id} rejected built-in search, so it is now skipped for that model. Send your message again. ` +
				`qwen_web_search still works; undo this in /qtools-config under Learned skips.`,
			"warning",
		);
	});
}

function registerSession(app: App): void {
	const { pi } = app;
	let closing = new AbortController();
	let retry: ReturnType<typeof setTimeout> | undefined;

	pi.registerMessageRenderer(VIDEO_MESSAGE, (message, _options, theme) => {
		const text = typeof message.content === "string" ? message.content : "";
		return new Text(theme.fg((message.details as { ok?: boolean })?.ok ? "success" : "error", text), 1, 0);
	});

	function announce(job: Job): void {
		const text =
			job.status === "done"
				? `Video ready: ${job.file ?? job.url}${job.detail ? ` (${job.detail})` : ""}\nPrompt: ${job.prompt}`
				: `Video failed: ${job.detail ?? "no reason given"}\nPrompt: ${job.prompt}`;
		// The agent learns of it on its next turn; a finished render should not start one.
		pi.sendMessage({ customType: VIDEO_MESSAGE, content: text, display: true, details: { ok: job.status === "done" } }, { triggerTurn: false });
	}

	pi.on("session_start", (_event, ctx) => {
		closing = new AbortController();
		const { signal } = closing;
		app.config.load();
		if (!ctx.hasUI) return;
		if (app.config.error()) ctx.ui.notify(`qtools: ${app.config.error()}`, "warning");

		const runner = createJobRunner({
			store: app.jobs,
			owner: randomUUID(),
			planFor: (provider) => planFor(ctx, provider),
			outDir: (job) => outputDir(job.cwd),
			onDone: announce,
			onChange: (n) => ctx.ui.setStatus("qtools-video", n ? `${n} video${n === 1 ? "" : "s"} rendering` : undefined),
		});
		app.runner = runner;
		const resume = () => {
			try {
				runner.resume(ctx.cwd);
			} catch {
				/* the job file is busy; /qtools-jobs tries again */
			}
		};
		resume();
		// A session that crashed moments ago still looks alive, so look once more after that.
		if (app.jobs.list().some((j) => j.status === "running" && j.cwd === ctx.cwd)) {
			retry = setTimeout(resume, HEARTBEAT_STALE_MS + 5_000);
			retry.unref();
		}

		if (!process.env.PI_OFFLINE) {
			// Not awaited, and silent: no login or no network only means pi's own list is used.
			refreshLiveModels(app, ctx, signal).catch(() => {});
		}
	});

	pi.on("session_shutdown", () => {
		closing.abort();
		clearTimeout(retry);
		app.runner?.stop();
		app.runner = undefined;
	});
}
