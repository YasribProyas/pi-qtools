/** Slash commands. They call the same functions as the tools and keep their results out of the model's context. */

import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
import { type App, describeJob, outputDir, sizeOf } from "./app.ts";
import { completions, helpText, type Kind, parseArgs, type ParsedArgs } from "./args.ts";
import { CAPS } from "./capabilities.ts";
import { isChatModelId } from "./catalog.ts";
import { SPEECH_MODEL } from "./constants.ts";
import { generateImage, generateSpeech, type SavedFile, submitVideo, waitForTask } from "./media.ts";
import { toUsage } from "./output.ts";
import { resolvePlan } from "./plan.ts";
import { fetchLiveModels, PROBE_REQUESTS, probeModel } from "./probe.ts";
import { preview } from "./render.ts";
import { openSettings } from "./settings.ts";
import { saveAll } from "./tools.ts";
import { chooseVoice } from "./voice-picker.ts";
import { voiceName } from "./voices.ts";

const ENTRY = "qtools-media";

export function registerCommands(app: App): void {
	const { pi } = app;

	// Shown in the transcript, kept with the session, never sent to the model.
	pi.registerEntryRenderer<{ title: string; files: SavedFile[] }>(ENTRY, (entry, _options, theme) => mediaCard(entry.data, theme));

	const recordUsage = (provider: string, model: string, raw: unknown) => {
		const usage = toUsage(raw);
		if (usage) pi.appendUsage?.({ kind: "qtools", provider, model, usage });
	};

	function mediaCommand(kind: Kind, name: string, description: string, run: (args: ParsedArgs, ctx: ExtensionCommandContext) => Promise<void>): void {
		pi.registerCommand(name, {
			description,
			getArgumentCompletions: (prefix) => completions(kind, prefix),
			handler: async (raw, ctx) => {
				try {
					const args = parseArgs(kind, raw);
					if (args.help || !args.prompt) {
						ctx.ui.notify(helpText(kind, outputDir(ctx.cwd), app.config.get()), args.help ? "info" : "warning");
						return;
					}
					await run(args, ctx);
				} catch (err) {
					ctx.ui.notify((err as Error).message, "error");
				}
			},
		});
	}

	mediaCommand("image", "qimage", "Generate or edit an image: /qimage <prompt> [-i img] [-m model] [-s size]", async (args, ctx) => {
		const model = args.model ?? app.config.get().imageModel;
		const plan = await resolvePlan(ctx);
		await withStatus(ctx, `${args.image ? "editing" : "drawing"} with ${model}…`, async () => {
			const r = await generateImage(plan, { prompt: args.prompt, model, size: args.size, image: args.image, cwd: ctx.cwd });
			recordUsage(plan.provider, model, r.usage);
			const { files, failed } = await saveAll(r.urls, outputDir(ctx.cwd), model);
			if (files.length) pi.appendEntry(ENTRY, { title: `${model}: ${args.prompt}`, files });
			if (failed) ctx.ui.notify(`Could not download every image (${failed}). Hosted copies, for a limited time:\n${r.urls.join("\n")}`, "warning");
		});
	});

	mediaCommand("video", "qvideo", "Generate a video in the background: /qvideo <prompt> [-i img] [-m model] [-s res] [-r ratio] [-d seconds]", async (args, ctx) => {
		const plan = await resolvePlan(ctx);
		const { taskId, model } = await submitVideo(plan, {
			prompt: args.prompt,
			model: args.model ?? app.config.get().videoModel,
			image: args.image,
			size: args.size,
			ratio: args.ratio,
			duration: args.duration === undefined ? undefined : Number(args.duration),
			cwd: ctx.cwd,
		});
		if (app.runner && ctx.hasUI) {
			app.runner.start({ taskId, provider: plan.provider, model, prompt: args.prompt, cwd: ctx.cwd });
			ctx.ui.notify(`Rendering with ${model} in the background, usually a few minutes. /qtools-jobs shows progress.`, "info");
			return;
		}
		const state = await waitForTask(plan, taskId);
		if (!state.url) throw new Error(`Video ${taskId} ended as ${state.status}${state.detail ? `: ${state.detail}` : ""}`);
		const { files, failed } = await saveAll([state.url], outputDir(ctx.cwd), model);
		ctx.ui.notify(files[0] ? `Video saved: ${files[0].path}` : `Video ready but not saved (${failed}): ${state.url}`, files[0] ? "info" : "warning");
	});

	mediaCommand("speech", "qspeak", "Turn text into speech: /qspeak <text> [-v voice] [-f mp3|wav]", async (args, ctx) => {
		let voice = app.config.get().speechVoice;
		if (args.voice !== undefined) {
			const chosen = await chooseVoice(ctx, voice, args.voice);
			if (!chosen && ctx.mode !== "tui") throw new Error("-v needs a voice name here: the list needs the terminal UI.");
			if (!chosen) return;
			voice = chosen;
		}
		const plan = await resolvePlan(ctx);
		await withStatus(ctx, `speaking as ${voiceName(voice)}…`, async () => {
			const r = await generateSpeech(plan, { text: args.prompt, voice, format: args.format, dir: outputDir(ctx.cwd) });
			recordUsage(plan.provider, SPEECH_MODEL, r.usage);
			pi.appendEntry(ENTRY, { title: `${voiceName(voice)}: ${args.prompt}`, files: [r.file] });
		});
	});

	pi.registerCommand("qvoice", {
		description: "Choose the default voice for speech: /qvoice [search words or a voice name]",
		handler: async (raw, ctx) => {
			try {
				const text = raw.trim();
				const current = app.config.get().speechVoice;
				const picked = await chooseVoice(ctx, current, text);
				if (!picked) {
					if (ctx.mode !== "tui") ctx.ui.notify(`Voice: ${voiceName(current)}. Change it with /qvoice <name>.`, "info");
					return;
				}
				app.config.update({ speechVoice: picked });
				const error = app.config.error();
				ctx.ui.notify(error ?? `Voice set to ${voiceName(picked)}. Try it: /qspeak hello`, error ? "error" : "info");
			} catch (err) {
				ctx.ui.notify((err as Error).message, "error");
			}
		},
	});

	pi.registerCommand("qtools-jobs", {
		description: "List background videos started in this directory",
		handler: async (_args, ctx) => {
			app.runner?.resume(ctx.cwd);
			const jobs = app.jobs.list().filter((j) => j.cwd === ctx.cwd);
			ctx.ui.notify(jobs.map(describeJob).join("\n") || "No videos have been started in this directory.", "info");
		},
	});

	pi.registerCommand("qtools-probe", {
		description: "Measure what new plan models support: /qtools-probe [model…]. Uses a little quota.",
		getArgumentCompletions: (prefix) => {
			const words = prefix.split(/\s+/);
			const typed = words.pop() ?? "";
			const ids = [...new Set(Object.keys(CAPS))].filter((id) => isChatModelId(id) && id.startsWith(typed));
			return ids.length ? ids.map((id) => ({ value: `${[...words, id].join(" ")} `, label: id })) : null;
		},
		handler: async (args, ctx) => {
			try {
				await probe(app, args.split(/\s+/).filter(Boolean), ctx);
			} catch (err) {
				ctx.ui.notify((err as Error).message, "error");
			}
		},
	});

	pi.registerCommand("qtools-config", {
		description: "Configure Qwen web search, built-in tools, and model fallback",
		handler: (_args, ctx) => openSettings(app, ctx),
	});
}

function mediaCard(data: { title: string; files: SavedFile[] } | undefined, theme: Theme): Container {
	const card = new Container();
	card.addChild(new Text(theme.fg("accent", data?.title ?? "qtools"), 1, 0));
	for (const file of data?.files ?? []) {
		card.addChild(new Text(theme.fg("muted", `${file.path} (${sizeOf(file)})`), 1, 0));
		const image = preview(file, theme);
		if (image) card.addChild(image);
	}
	return card;
}

async function withStatus(ctx: ExtensionCommandContext, text: string, work: () => Promise<void>): Promise<void> {
	ctx.ui.setStatus("qtools", text);
	try {
		await work();
	} finally {
		ctx.ui.setStatus("qtools", undefined);
	}
}

async function probe(app: App, requested: string[], ctx: ExtensionCommandContext): Promise<void> {
	const plan = await resolvePlan(ctx);
	const live = await fetchLiveModels(plan);
	app.models.setLive(plan.provider, live);
	const missing = requested.filter((id) => !live.includes(id));
	if (missing.length) throw new Error(`The plan does not serve: ${missing.join(", ")}. It serves: ${live.filter(isChatModelId).join(", ")}.`);
	const media = requested.filter((id) => !isChatModelId(id));
	if (media.length) throw new Error(`Not chat models, so there is nothing to probe: ${media.join(", ")}.`);
	const targets = requested.length ? requested : live.filter((id) => isChatModelId(id) && !CAPS[id] && !app.models.probes()[id]);
	if (!targets.length) {
		ctx.ui.notify(`Every chat model on ${plan.provider} is already measured. Name one to measure it again.`, "info");
		return;
	}
	if (!ctx.hasUI) throw new Error("/qtools-probe asks before using quota, so it needs an interactive session.");
	const go = await ctx.ui.confirm(
		`Probe ${targets.length} model${targets.length === 1 ? "" : "s"}?`,
		`${targets.join(", ")}\n\nThis sends about ${targets.length * PROBE_REQUESTS} short requests on ${plan.provider}. Some may run a real web search.`,
	);
	if (!go) return;
	const lines: string[] = [];
	for (const id of targets) {
		try {
			await withStatus(ctx, `probing ${id}…`, async () => {
				const result = await probeModel(plan, id, { onStep: (step) => ctx.ui.setStatus("qtools", `probing ${id}: ${step}`) });
				app.models.setProbe(id, result);
				if (result.chat === false) {
					lines.push(`${id}: not a chat model, so it is not offered in pi`);
					return;
				}
				if (result.caps.chat_search) app.config.update((c) => ({ searchBlocklist: c.searchBlocklist.filter((x) => x !== id) }));
				const yes = Object.entries(result.caps).filter(([, v]) => v).map(([k]) => k);
				const no = Object.entries(result.caps).filter(([, v]) => !v).map(([k]) => k);
				lines.push(`${id}: yes ${yes.join(", ") || "none"}; no ${no.join(", ") || "none"}; images ${result.vision ?? "unclear"}`);
			});
		} catch (err) {
			lines.push(`${id}: ${(err as Error).message}`);
		}
	}
	await ctx.modelRegistry.refresh({ providers: [plan.provider], allowNetwork: false });
	ctx.ui.notify(`Probe results:\n${lines.join("\n")}`, "info");
}
