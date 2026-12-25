/** The agent-callable tools. Names and existing parameters are a public interface: do not rename. */

import type { AgentToolResult, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Static, type TSchema, Type } from "typebox";
import { type App, chooseForDeepSearch, chooseForTool, chooseForVision, describeJob, outputDir, previewDir, sizeOf } from "./app.ts";
import type { Caps } from "./capabilities.ts";
import { DECISION_LIMITS, DECISION_MODEL, IMAGE_MODELS, SPEECH_FORMATS, SPEECH_MODEL, VIDEO_DURATION, VIDEO_MODELS, VIDEO_RATIOS, VIDEO_RESOLUTIONS } from "./constants.ts";
import { decide, formatAnswer, percent, type QuestionType } from "./decide.ts";
import { isAbort, QwenError } from "./http.ts";
import { checkTask, generateImage, generateSpeech, isFinal, type SavedFile, saveMedia, submitVideo, toImageUrl, waitForTask } from "./media.ts";
import { capOutput, formatResponses, toUsage } from "./output.ts";
import { planFor, resolvePlan } from "./plan.ts";
import { renderCall, renderResult, type ToolDetails } from "./render.ts";
import { resolveVoice, voiceName, VOICES } from "./voices.ts";
import { chatCall, responsesCall, type ResponsesInput, type ResponsesResult } from "./responses.ts";

type Progress = (text: string) => void;
interface Run {
	signal: AbortSignal | undefined;
	progress: Progress;
	ctx: ExtensionContext;
}

function ok(text: string, details: ToolDetails, rawUsage?: unknown): AgentToolResult<ToolDetails> {
	const usage = toUsage(rawUsage);
	return {
		content: [{ type: "text", text: capOutput(text) }],
		details: { ...details, ...(usage ? { tokens: usage.totalTokens } : {}) },
		...(usage ? { usage } : {}),
	};
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const modelParam = Type.Optional(Type.String({ description: "Override the model id. Leave out unless the user names one." }));

export function registerTools(app: App): void {
	const { pi } = app;

	function tool<P extends TSchema>(def: {
		name: string;
		label: string;
		description: string;
		snippet: string;
		guidelines: string[];
		parameters: P;
		subject: (args: any) => unknown;
		run: (params: Static<P>, run: Run) => Promise<AgentToolResult<ToolDetails>>;
	}): void {
		const definition: ToolDefinition<P, ToolDetails> = {
			name: def.name,
			label: def.label,
			description: def.description,
			promptSnippet: def.snippet,
			promptGuidelines: def.guidelines,
			parameters: def.parameters,
			execute: (_id, params, signal, onUpdate, ctx) =>
				def.run(params, {
					signal,
					ctx,
					progress: (text) => onUpdate?.({ content: [{ type: "text", text: text.slice(-2000) }], details: { summary: "" } }),
				}),
			renderCall: renderCall(def.label, def.subject),
			renderResult: (result, options, theme, context) => renderResult(result, options, theme, context),
		};
		pi.registerTool(definition);
	}

	/** One built-in `/responses` tool, from model choice to formatted result. */
	async function builtin(
		run: Run,
		o: {
			tool: keyof Caps["responses"];
			with?: string[];
			what: string;
			input: ResponsesInput;
			model?: string;
			maxTokens?: number;
			summary: (r: ResponsesResult) => string;
		},
	): Promise<AgentToolResult<ToolDetails>> {
		const { plan, model } = await chooseForTool(app, run.ctx, o.tool, o.what, o.model);
		run.progress(`${o.what} with ${model}…`);
		const r = await responsesCall(plan, {
			model,
			input: o.input,
			tools: [...(o.with ?? []), o.tool],
			maxTokens: o.maxTokens,
			what: o.what,
			signal: run.signal,
			onProgress: run.progress,
		});
		const expectCall = `${o.tool}_call`;
		const fired = r.callTypes.includes(expectCall);
		return ok(
			formatResponses(r, { expectCall, showReasoning: app.config.get().showReasoning }),
			{
				summary: o.summary(r),
				model,
				status: r.status,
				callTypes: r.callTypes,
				sources: r.sources,
				imageUrls: r.images.map((i) => i.url),
				...(r.note ? { warning: `partial: ${r.note}` } : fired ? {} : { warning: `${o.what} did not run; this may be from memory` }),
			},
			r.usage,
		);
	}

	tool({
		name: "qwen_web_search",
		label: "Qwen Web Search",
		description:
			"Server-side web search. Returns an answer, the source URLs and the queries issued. Use for current facts that need citations. Output is capped at 50KB.",
		snippet: "Search the web and get back answers with source URLs",
		guidelines: [
			"Use qwen_web_search when you need current or verifiable facts with source URLs, and want the search performed server-side rather than via curl.",
			"If a qwen_* result starts with [PARTIAL], use what is there or ask a narrower question; do not repeat the same call.",
		],
		parameters: Type.Object({ query: Type.String({ description: "The search question or query." }), model: modelParam }),
		subject: (a) => a.query,
		run: (p, run) =>
			builtin(run, { tool: "web_search", what: "web search", input: p.query, model: p.model, summary: (r) => plural(r.sources.length, "source") }),
	});

	tool({
		name: "qwen_web_extractor",
		label: "Qwen Web Extractor",
		description: "Read specific web pages and pull out what matters for a stated goal. Output is capped at 50KB; the full text is saved to a file.",
		snippet: "Extract content from specific URLs toward a stated goal",
		guidelines: [
			"Use qwen_web_extractor to read the content of a known URL when local curl is blocked or the page needs rendering/extraction, stating a clear goal. Prefer one or two URLs per call.",
		],
		parameters: Type.Object({
			urls: Type.Array(Type.String(), { description: "One or more URLs to extract from.", minItems: 1 }),
			goal: Type.String({ description: "What information to pull out of those pages." }),
			model: modelParam,
		}),
		subject: (a) => (Array.isArray(a.urls) ? a.urls.join(", ") : ""),
		run: (p, run) =>
			builtin(run, {
				tool: "web_extractor",
				with: ["web_search"], // the service rejects web_extractor on its own
				what: "page extraction",
				input: `Extract from these URLs: ${p.urls.join(", ")}\nGoal: ${p.goal}`,
				model: p.model,
				maxTokens: 6144,
				summary: (r) => plural(r.pages.length, "page") + " read",
			}),
	});

	tool({
		name: "qwen_code_interpreter",
		label: "Qwen Code Interpreter",
		description: "Run Python in Alibaba's server-side sandbox. Returns the code it ran and the real output. Use for exact numeric, hash or math results.",
		snippet: "Run Python in Alibaba's sandboxed server-side code interpreter",
		guidelines: [
			"Use qwen_code_interpreter when an answer needs real code execution rather than recall, such as SHA/MD5 digests, big-integer math, statistics over a pasted dataset, or confirming an algorithm's exact output.",
			"qwen_code_interpreter runs in an isolated Alibaba sandbox with no access to the local filesystem or network, so use bash for local work.",
		],
		parameters: Type.Object({
			task: Type.String({ description: "Self-contained instruction, including any input data inline." }),
			model: modelParam,
		}),
		subject: (a) => a.task,
		run: (p, run) =>
			builtin(run, { tool: "code_interpreter", what: "code interpreter", input: p.task, model: p.model, maxTokens: 6144, summary: (r) => plural(r.code.length, "run") }),
	});

	tool({
		name: "qwen_image_search",
		label: "Qwen Image Search",
		description: "Find pictures on the web from a text description. Returns real image URLs.",
		snippet: "Find images on the web from a text description",
		guidelines: [
			"Use qwen_image_search when the user wants pictures of something found on the web, as opposed to qwen_web_search which retrieves text sources. Report the results as links.",
		],
		parameters: Type.Object({
			query: Type.String({ description: "What to find images of, as a short descriptive phrase." }),
			model: modelParam,
		}),
		subject: (a) => a.query,
		run: (p, run) =>
			builtin(run, { tool: "web_search_image", what: "image search", input: p.query, model: p.model, summary: (r) => plural(r.images.length, "image") }),
	});

	tool({
		name: "qwen_reverse_image_search",
		label: "Qwen Reverse Image Search",
		description: "Find visually similar pictures on the web for a given image: a URL or a local file up to 8 MB.",
		snippet: "Reverse image search: find similar images from a URL or local file",
		guidelines: [
			"Use qwen_reverse_image_search when the user supplies an image and asks where it is from or wants similar images. To ask what an image shows, use qwen_look_at_image.",
		],
		parameters: Type.Object({
			image: Type.String({ description: "Image to search by: http(s) URL, data: URL, or local file path." }),
			question: Type.Optional(Type.String({ description: "Optional instruction shaping the search, e.g. 'find the original photo'." })),
			model: modelParam,
		}),
		subject: (a) => String(a.image ?? "").slice(0, 200),
		run: (p, run) =>
			builtin(run, {
				tool: "image_search",
				what: "reverse image search",
				input: [
					{
						role: "user",
						content: [
							{ type: "input_image", image_url: toImageUrl(p.image, run.ctx.cwd) },
							{ type: "input_text", text: p.question?.trim() || "Find visually similar images and list their URLs." },
						],
					},
				],
				model: p.model,
				summary: (r) => plural(r.images.length, "similar image"),
			}),
	});

	tool({
		name: "qwen_look_at_image",
		label: "Qwen Look at Image",
		description:
			"Ask a vision model a question about one or more images (local files or URLs). Gives text-only models a way to read screenshots, diagrams and photos.",
		snippet: "Ask a question about an image file or URL",
		guidelines: ["Use qwen_look_at_image when you cannot see an image yourself and need to know what it shows. Ask a specific question."],
		parameters: Type.Object({
			images: Type.Array(Type.String(), { description: "Image files or URLs.", minItems: 1, maxItems: 8 }),
			question: Type.String({ description: "What you want to know about them." }),
			model: modelParam,
		}),
		subject: (a) => a.question,
		run: async (p, run) => {
			const { plan, model } = await chooseForVision(app, run.ctx, p.model);
			run.progress(`looking with ${model}…`);
			const r = await chatCall(plan, {
				model,
				what: "image understanding",
				content: [
					...p.images.map((image) => ({ type: "image_url" as const, image_url: { url: toImageUrl(image, run.ctx.cwd) } })),
					{ type: "text" as const, text: p.question },
				],
				signal: run.signal,
				onProgress: run.progress,
			});
			return ok(
				r.note ? `[PARTIAL: ${r.note}]\n\n${r.text}` : r.text,
				{ summary: plural(p.images.length, "image"), model, ...(r.note ? { warning: r.note } : {}) },
				r.usage,
			);
		},
	});

	tool({
		name: "qwen_decide",
		label: "Qwen Decide",
		description:
			`Judge text or images with ${DECISION_MODEL}, a fast classifier: pick one of several options, answer yes or no, or score on a scale. ` +
			`Returns each answer with its probability, and no explanation. Up to ${DECISION_LIMITS.questions} questions per call, answered separately.`,
		snippet: "Classify, score or answer yes/no with probabilities",
		guidelines: [
			"Use qwen_decide when the user wants labels, scores or probabilities from a classifier, for example to sort many messages or tickets the same way. For an ordinary judgement, decide yourself.",
			"For several items, number them in the input of qwen_decide and ask one question per item. Give choices an 'other' option, and put the exact rule in each option's meaning.",
			"A qwen_decide answer below about 90% is unsure: tell the user to check it rather than acting on it.",
		],
		parameters: Type.Object({
			input: Type.String({ description: "What to judge. Include everything needed; the model sees nothing else.", minLength: 1 }),
			questions: Type.Array(
				Type.Object({
					id: Type.String({ description: "Short name for the answer, e.g. 'team' or 'item_3'.", minLength: 1 }),
					type: Type.Unsafe<QuestionType>({ type: "string", enum: ["choice", "yes_no", "score"] }),
					question: Type.String({ description: "One clear question.", minLength: 1 }),
					options: Type.Optional(
						Type.Array(Type.String(), {
							description:
								"choice: each option as 'name: what it means'. score: the levels from lowest to highest, 3 to 7 work best. Omit for yes_no.",
						}),
					),
				}),
				{ minItems: 1, maxItems: DECISION_LIMITS.questions },
			),
			images: Type.Optional(
				Type.Array(Type.String(), {
					description: "PNG, JPEG or WebP files or URLs. Every question sees all of them.",
					maxItems: DECISION_LIMITS.images,
				}),
			),
		}),
		subject: (a) => (Array.isArray(a.questions) ? a.questions.map((q: any) => q?.question).join(" ") : ""),
		run: async (p, run) => {
			const plan = await resolvePlan(run.ctx);
			run.progress(`deciding with ${DECISION_MODEL}…`);
			const r = await decide(plan, { ...p, images: p.images?.map((i) => toImageUrl(i, run.ctx.cwd)), signal: run.signal });
			const only = r.answers.length === 1 ? r.answers[0] : undefined;
			const missing = r.missing.length ? `no answer for: ${r.missing.join(", ")}` : undefined;
			return ok(
				[...r.answers.map(formatAnswer), ...(missing ? [missing] : [])].join("\n"),
				{
					summary: only ? `${only.answer} ${percent(only.probability)}` : plural(r.answers.length, "answer"),
					model: DECISION_MODEL,
					answers: r.answers,
					...(missing ? { warning: missing } : {}),
				},
				r.usage,
			);
		},
	});

	tool({
		name: "qwen_deep_search",
		label: "Qwen Deep Search",
		description:
			"Multi-step web research: plans, issues several queries and writes a sourced answer. Far more expensive than qwen_web_search (about 300k prompt tokens observed) and takes minutes.",
		snippet: "Multi-step agentic web research with sources (expensive)",
		guidelines: [
			"Use qwen_deep_search only for research needing several searches or cross-checking sources, such as tracing a breaking change or resolving conflicting documentation; prefer qwen_web_search for single-fact lookups because qwen_deep_search is very token-expensive.",
		],
		parameters: Type.Object({ query: Type.String({ description: "The research question." }), model: modelParam }),
		subject: (a) => a.query,
		run: async (p, run) => {
			const { plan, model } = await chooseForDeepSearch(app, run.ctx, p.model);
			run.progress(`researching with ${model}…`);
			const config = app.config.get();
			const r = await chatCall(plan, {
				model,
				what: "deep search",
				content: p.query,
				maxTokens: config.deepSearchMaxTokens,
				// "agent" is only possible here: it rejects the tools pi sends in its own requests.
				extra: {
					enable_thinking: true,
					enable_search: true,
					search_options: { search_strategy: "agent", enable_source: true, enable_citation: true },
				},
				// One real run took 341s, longer than a plain search is ever allowed.
				totalMs: 10 * 60_000,
				signal: run.signal,
				onProgress: run.progress,
			});
			const text = [r.note ? `[PARTIAL: ${r.note}]` : "", r.text, config.showReasoning && r.reasoning ? `Reasoning:\n${r.reasoning}` : ""];
			return ok(text.filter(Boolean).join("\n\n"), { summary: "research finished", model, ...(r.note ? { warning: r.note } : {}) }, r.usage);
		},
	});

	tool({
		name: "qwen_generate_image",
		label: "Qwen Image Generation",
		description:
			`Generate a picture, or edit one passed as \`image\`, with ${IMAGE_MODELS.join(", ")}. The user sees a preview in the terminal. ` +
			"Returns a file path and a temporary URL.",
		snippet: "Generate or edit images with Qwen/Wan image models",
		guidelines: [
			"Use qwen_generate_image when the user asks to create or draw an image, or with the image parameter to restyle, edit or build on an existing one. Set save to true when they want to keep the file in the project.",
			"The result of qwen_generate_image is not shown to you: give the user the path, and do not describe pixels you have not seen.",
		],
		parameters: Type.Object({
			prompt: Type.String({ description: "What to draw, or how to change the reference image." }),
			image: Type.Optional(Type.String({ description: "Image to edit: http(s) URL, data: URL, or local file path. Omit for text-to-image." })),
			model: Type.Optional(Type.String({ description: `One of: ${IMAGE_MODELS.join(", ")}.` })),
			negativePrompt: Type.Optional(Type.String({ description: "What to avoid." })),
			size: Type.Optional(Type.String({ description: "1K, 2K, 4K, or WIDTHxHEIGHT between 768x768 and 4096x4096 total pixels." })),
			save: Type.Optional(Type.Boolean({ description: "Keep the image in <cwd>/out/qtools/. Otherwise it goes to a temporary folder." })),
		}),
		subject: (a) => a.prompt,
		run: async (p, run) => {
			const plan = await resolvePlan(run.ctx);
			const model = p.model ?? app.config.get().imageModel;
			run.progress(`${p.image ? "editing" : "drawing"} with ${model}…`);
			const r = await generateImage(plan, { ...p, model, cwd: run.ctx.cwd, signal: run.signal });
			const dir = p.save ? outputDir(run.ctx.cwd) : previewDir();
			const { files, failed } = await saveAll(r.urls, dir, model, run.signal);
			const text = [
				`${plural(r.urls.length, "image")} from ${model}.`,
				...files.map((f) => `${p.save ? "Saved" : "Temporary file"}: ${f.path} (${sizeOf(f)})`),
				...(failed ? [`Could not download: ${failed}`] : []),
				`Hosted (expires):\n${r.urls.map((u) => `  ${u}`).join("\n")}`,
			].join("\n");
			return ok(text, { summary: plural(r.urls.length, "image"), model, urls: r.urls, files: files.map((f) => f.path), previews: files, ...(failed ? { warning: failed } : {}) }, r.usage);
		},
	});

	tool({
		name: "qwen_generate_video",
		label: "Qwen Video Generation",
		description:
			`Generate a ${VIDEO_DURATION.min}-${VIDEO_DURATION.max} second video from text, or from a picture passed as \`image\`. Takes about two minutes. ` +
			"In an interactive session it runs in the background and the clip's path is announced when ready.",
		snippet: "Generate a short video from text or a source image (slow)",
		guidelines: [
			"Use qwen_generate_video only when the user explicitly asks for generated video. It normally returns at once with a task id: tell the user it is rendering and carry on, without polling.",
			"For animating an existing picture, pass qwen_generate_video the image parameter; the source must be at least 300x300.",
		],
		parameters: Type.Object({
			prompt: Type.String({ description: "Scene and motion description." }),
			image: Type.Optional(Type.String({ description: "Source image: http(s) URL, data: URL, or local file path. Min 300x300." })),
			model: Type.Optional(Type.String({ description: `One of: ${VIDEO_MODELS.join(", ")}.` })),
			size: Type.Optional(Type.String({ description: `${VIDEO_RESOLUTIONS.join(", ")}. Default 720P.` })),
			ratio: Type.Optional(Type.String({ description: `${VIDEO_RATIOS.join(", ")}. Default 16:9. Ignored when an image is given.` })),
			duration: Type.Optional(Type.Integer({ description: "Seconds. Default 5.", minimum: VIDEO_DURATION.min, maximum: VIDEO_DURATION.max })),
			wait: Type.Optional(Type.Boolean({ description: "Block until the video is finished instead of running in the background." })),
			save: Type.Optional(Type.Boolean({ description: "Only with wait: keep the clip in <cwd>/out/qtools/. Background clips are always saved there." })),
		}),
		subject: (a) => a.prompt,
		run: async (p, run) => {
			const plan = await resolvePlan(run.ctx);
			run.progress("submitting video…");
			const { taskId, model } = await submitVideo(plan, {
				...p,
				model: p.model ?? app.config.get().videoModel,
				cwd: run.ctx.cwd,
				signal: run.signal,
			});
			// Without a UI the process exits after the reply, so there would be no one left to collect it.
			if (app.runner && run.ctx.hasUI && !p.wait) {
				app.runner.start({ taskId, provider: plan.provider, model, prompt: p.prompt, cwd: run.ctx.cwd });
				return ok(
					`Rendering in the background with ${model} (task ${taskId}). It will be saved in ${outputDir(run.ctx.cwd)} and announced here, usually within a few minutes.`,
					{ summary: "rendering in the background", model, taskId },
				);
			}
			const state = await waitForTask(plan, taskId, { signal: run.signal, onTick: (s, sec) => run.progress(`video ${s.toLowerCase()} (${sec}s)`) });
			if (state.status !== "SUCCEEDED" || !state.url) {
				throw new QwenError(`Video ${taskId} ended as ${state.status}${state.detail ? `: ${state.detail}` : ""}.`);
			}
			const { files, failed } = p.save ? await saveAll([state.url], outputDir(run.ctx.cwd), model, run.signal) : { files: [], failed: undefined };
			const text = [`Video from ${model} (task ${taskId}).`, ...files.map((f) => `Saved: ${f.path} (${sizeOf(f)})`), ...(failed ? [`Could not download: ${failed}`] : []), `Hosted (expires): ${state.url}`];
			return ok(text.join("\n"), { summary: "video ready", model, taskId, url: state.url, files: files.map((f) => f.path) }, state.usage);
		},
	});

	tool({
		name: "qwen_video_status",
		label: "Qwen Video Status",
		description: "Check background videos: all recent ones, or one task by id.",
		snippet: "Check on background video renders",
		guidelines: ["Use qwen_video_status only when the user asks how a video is going. Finished videos are announced on their own."],
		parameters: Type.Object({ taskId: Type.Optional(Type.String({ description: "A task id. Omit to list recent videos in this directory." })) }),
		subject: (a) => a.taskId,
		run: async (p, run) => {
			const jobs = app.jobs.list().filter((j) => (p.taskId ? j.taskId === p.taskId : j.cwd === run.ctx.cwd));
			if (p.taskId && jobs[0]?.status !== "done") {
				const plan = jobs[0] ? await planFor(run.ctx, jobs[0].provider) : await resolvePlan(run.ctx);
				const s = await checkTask(plan, p.taskId, run.signal);
				const lines = [`Task ${p.taskId}: ${s.status}`, s.detail, s.url && `Hosted (expires): ${s.url}`];
				return ok(lines.filter(Boolean).join("\n"), { summary: isFinal(s.status) ? s.status.toLowerCase() : "still rendering" });
			}
			return ok(jobs.map(describeJob).join("\n") || "No videos have been started in this directory.", { summary: plural(jobs.length, "video") });
		},
	});

	tool({
		name: "qwen_generate_speech",
		label: "Qwen Speech",
		description: `Turn text into spoken audio with ${SPEECH_MODEL}. Saves an audio file in <cwd>/out/qtools/.`,
		snippet: "Turn text into a spoken audio file",
		guidelines: ["Use qwen_generate_speech only when the user asks for audio or a voice-over. Give them the file path."],
		parameters: Type.Object({
			text: Type.String({ description: "What to say.", minLength: 1 }),
			voice: Type.Optional(Type.String({ description:
						`Voice name. Omit to use the user's default unless they ask for another. There are ${VOICES.length}; ` +
						"to find one, pass a description such as 'male news english' and you get matching names back instead of audio.",
 })),
			format: Type.Optional(Type.String({ description: `${SPEECH_FORMATS.join(" or ")}. Default mp3.` })),
		}),
		subject: (a) => a.text,
		run: async (p, run) => {
			const voice = p.voice ? resolveVoice(p.voice) : app.config.get().speechVoice;
			const plan = await resolvePlan(run.ctx);
			run.progress(`speaking as ${voiceName(voice)}…`);
			const r = await generateSpeech(plan, { ...p, voice, dir: outputDir(run.ctx.cwd), signal: run.signal });
			return ok(`Saved: ${r.file.path} (${sizeOf(r.file)}), voice ${voiceName(voice)}`, { summary: `${voiceName(voice)} · ${sizeOf(r.file)}`, model: SPEECH_MODEL, files: [r.file.path] }, r.usage);
		},
	});
}

/** Download what can be downloaded: one failure must not hide results that were paid for. */
export async function saveAll(urls: string[], dir: string, model: string, signal?: AbortSignal): Promise<{ files: SavedFile[]; failed?: string }> {
	const results = await Promise.allSettled(urls.map((u) => saveMedia(u, dir, model, signal)));
	const files: SavedFile[] = [];
	let failed: string | undefined;
	for (const r of results) {
		if (r.status === "fulfilled") files.push(r.value);
		else if (isAbort(r.reason, signal)) throw r.reason;
		else failed = (r.reason as Error).message;
	}
	return { files, failed };
}

