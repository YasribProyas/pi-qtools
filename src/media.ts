/** Image, video and speech generation on the native /api/v1 endpoints, plus local file handling. */

import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { IMAGE_MODELS, SPEECH_FORMATS, SPEECH_MODEL, SPEECH_VOICE, VIDEO_DURATION, VIDEO_MODEL_INFO, VIDEO_RATIOS, VIDEO_RESOLUTIONS } from "./constants.ts";
import { isAbort, QwenError, request, requestJson, sleep } from "./http.ts";
import type { Plan } from "./plan.ts";

const IMAGE_PATH = "/api/v1/services/aigc/multimodal-generation/generation";
const VIDEO_PATH = "/api/v1/services/aigc/video-generation/video-synthesis";
const SPEECH_PATH = "/api/v1/services/audio/tts/SpeechSynthesizer";

const auth = (plan: Plan) => ({ Authorization: `Bearer ${plan.apiKey}` });

// ---------------------------------------------------------------- local files

/** A guard rail with headroom: a 5.0 MB PNG was accepted, the real ceiling is unknown. */
export const MAX_INLINE_BYTES = 8 * 1024 * 1024;

const IMAGE_MIME: Record<string, string> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	webp: "image/webp",
	gif: "image/gif",
	bmp: "image/bmp",
	tif: "image/tiff",
	tiff: "image/tiff",
};

/** URLs pass through; a local path becomes a data URL. */
export function toImageUrl(ref: string, cwd: string): string {
	const image = ref.trim();
	if (/^(https?:|data:)/i.test(image)) return image;
	// pi's own file tools accept a leading @, and models copy it.
	let path = image.startsWith("file://") ? fileURLToPath(image) : image.replace(/^@/, "");
	if (path.startsWith("~/")) path = join(homedir(), path.slice(2));
	path = isAbsolute(path) ? path : resolve(cwd, path);
	const stat = statSync(path, { throwIfNoEntry: false });
	if (!stat?.isFile()) {
		throw new QwenError(`Image not found: ${path}. Give a file path or an http(s) URL; quote a path that contains spaces.`);
	}
	const mime = IMAGE_MIME[path.split(".").pop()?.toLowerCase() ?? ""];
	if (!mime) throw new QwenError(`${path} is not a supported image type (${Object.keys(IMAGE_MIME).join(", ")}).`);
	if (stat.size > MAX_INLINE_BYTES) {
		const mb = (n: number) => (n / 1024 / 1024).toFixed(1);
		throw new QwenError(`${path} is ${mb(stat.size)} MB; the limit for local files is ${mb(MAX_INLINE_BYTES)} MB. Host it and pass the URL.`);
	}
	return `data:${mime};base64,${readFileSync(path).toString("base64")}`;
}

export interface SavedFile {
	path: string;
	bytes: number;
	mime: string;
}

const EXT_BY_MIME: Record<string, string> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/webp": "webp",
	"video/mp4": "mp4",
	"audio/mpeg": "mp3",
	"audio/mp3": "mp3",
	"audio/wav": "wav",
	"audio/x-wav": "wav",
};
const MIME_BY_EXT: Record<string, string> = { ...IMAGE_MIME, mp4: "video/mp4", mp3: "audio/mpeg", wav: "audio/wav" };

/** Write without ever replacing an existing file: several results can finish in the same second. */
export function writeUnique(dir: string, base: string, ext: string, data: Uint8Array): string {
	mkdirSync(dir, { recursive: true });
	for (let n = 1; ; n++) {
		const path = join(dir, `${base}${n === 1 ? "" : `-${n}`}.${ext}`);
		try {
			writeFileSync(path, data, { flag: "wx" });
			return path;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
		}
	}
}

function baseName(model: string): string {
	const stamp = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
	return `${model.replace(/[^\w.-]/g, "_")}-${stamp}`;
}

/** Hosted results expire, and their signed URLs wrap in a terminal, so they are kept as files. */
export async function saveMedia(url: string, dir: string, model: string, signal?: AbortSignal): Promise<SavedFile> {
	const res = await request(url, { signal, retry: "idempotent", timeoutMs: 120_000, what: "download" });
	const data = new Uint8Array(await res.arrayBuffer());
	const type = (res.headers.get("content-type") ?? "").split(";")[0]!.trim();
	const fromUrl = /\.(png|jpe?g|webp|mp4|wav|mp3)$/i.exec(url.split("?")[0]!)?.[1]?.toLowerCase();
	const ext = fromUrl ?? EXT_BY_MIME[type] ?? "bin";
	return { path: writeUnique(dir, baseName(model), ext, data), bytes: data.length, mime: MIME_BY_EXT[ext] ?? type };
}

// --------------------------------------------------------------------- images

const MIN_PIXELS = 768 * 768;
const MAX_PIXELS = 4096 * 4096;

export function imageSize(size: string): string {
	const value = size.trim().toUpperCase();
	if (/^[124]K$/.test(value)) return value;
	const match = /^(\d+)\s*[X*×]\s*(\d+)$/.exec(value);
	const pixels = match ? Number(match[1]) * Number(match[2]) : 0;
	if (!match || pixels < MIN_PIXELS || pixels > MAX_PIXELS) {
		throw new QwenError(`"${size}" is not a valid image size. Use 1K, 2K, 4K, or WIDTHxHEIGHT between 768x768 and 4096x4096 total pixels.`);
	}
	return `${match[1]}*${match[2]}`;
}

export interface ImageRequest {
	prompt: string;
	model: string;
	size?: string;
	negativePrompt?: string;
	image?: string;
	cwd: string;
	signal?: AbortSignal;
}

export async function generateImage(plan: Plan, o: ImageRequest): Promise<{ urls: string[]; usage?: unknown }> {
	if (!IMAGE_MODELS.includes(o.model)) {
		throw new QwenError(`"${o.model}" is not an image model on this plan. Choose one of: ${IMAGE_MODELS.join(", ")}.`);
	}
	// An extra {image} part turns the same endpoint into image editing. Measured: a wrong shape
	// still returns a picture, drawn from the text alone, so do not "simplify" this.
	const content: Array<Record<string, string>> = [];
	if (o.image?.trim()) content.push({ image: toImageUrl(o.image, o.cwd) });
	content.push({ text: o.prompt });
	const body = await requestJson(`${plan.origin}${IMAGE_PATH}`, {
		method: "POST",
		headers: auth(plan),
		body: {
			model: o.model,
			input: { messages: [{ role: "user", content }] },
			parameters: {
				result_format: "message",
				...(o.size ? { size: imageSize(o.size) } : {}),
				...(o.negativePrompt ? { negative_prompt: o.negativePrompt } : {}),
			},
		},
		signal: o.signal,
		timeoutMs: 300_000,
		retry: "throttled",
		what: "image generation",
	});
	const urls: string[] = [];
	for (const choice of body?.output?.choices ?? []) {
		for (const part of choice?.message?.content ?? []) if (typeof part?.image === "string") urls.push(part.image);
	}
	if (!urls.length) throw new QwenError(`${o.model} returned no image: ${JSON.stringify(body).slice(0, 300)}`);
	return { urls: [...new Set(urls)], usage: body.usage };
}

// ---------------------------------------------------------------------- video

/** "720p", "1280x720" and "1280*720" all mean 720P; pixel sizes also imply a ratio. */
export function videoSize(size: string): { resolution: string; ratio?: string } {
	const value = size.trim().toUpperCase();
	if (VIDEO_RESOLUTIONS.includes(value)) return { resolution: value };
	const match = /^(\d+)\s*[X*×]\s*(\d+)$/.exec(value);
	const [w, h] = [Number(match?.[1]), Number(match?.[2])];
	if (!match || !w || !h) {
		throw new QwenError(`"${size}" is not a valid video size. Use ${VIDEO_RESOLUTIONS.join(", ")} or WIDTHxHEIGHT.`);
	}
	const short = Math.min(w, h);
	const distance = (ratio: string) => {
		const [a, b] = ratio.split(":").map(Number) as [number, number];
		return Math.abs(Math.log(w / h / (a / b)));
	};
	return {
		resolution: short <= 480 ? "480P" : short <= 720 ? "720P" : "1080P",
		ratio: [...VIDEO_RATIOS].sort((a, b) => distance(a) - distance(b))[0],
	};
}

export interface VideoRequest {
	prompt: string;
	model: string;
	image?: string;
	size?: string;
	ratio?: string;
	duration?: number;
	cwd: string;
	signal?: AbortSignal;
}

/** The request body, checked first because the service accepts bad requests and fails them later. */
export function videoBody(o: VideoRequest): { model: string; input: Record<string, unknown>; parameters: Record<string, unknown> } {
	const hasImage = Boolean(o.image?.trim());
	let info = VIDEO_MODEL_INFO.find((m) => m.id === o.model);
	if (!info) {
		throw new QwenError(`"${o.model}" is not a video model on this plan. Choose one of: ${VIDEO_MODEL_INFO.map((m) => m.id).join(", ")}.`);
	}
	if (hasImage && !info.media) info = VIDEO_MODEL_INFO.find((m) => m.media === "first_frame")!;
	if (!hasImage && info.needsImage) throw new QwenError(`${info.id} needs an image. For text only, use happyhorse-1.1-t2v.`);
	if (o.ratio && !VIDEO_RATIOS.includes(o.ratio)) {
		throw new QwenError(`"${o.ratio}" is not a valid ratio. Choose one of: ${VIDEO_RATIOS.join(", ")}.`);
	}
	const duration = o.duration ?? VIDEO_DURATION.default;
	if (!Number.isInteger(duration) || duration < VIDEO_DURATION.min || duration > VIDEO_DURATION.max) {
		throw new QwenError(`Video duration must be a whole number of seconds from ${VIDEO_DURATION.min} to ${VIDEO_DURATION.max}.`);
	}
	const size = videoSize(o.size ?? "720P");
	return {
		model: info.id,
		input: {
			prompt: o.prompt,
			...(hasImage ? { media: [{ type: info.media, url: toImageUrl(o.image!, o.cwd) }] } : {}),
		},
		parameters: {
			resolution: size.resolution,
			// With a source image the clip follows the image's own shape.
			...(hasImage ? {} : { ratio: o.ratio ?? size.ratio ?? "16:9" }),
			duration,
		},
	};
}

export async function submitVideo(plan: Plan, o: VideoRequest): Promise<{ taskId: string; model: string }> {
	const body = videoBody(o);
	const res = await requestJson(`${plan.origin}${VIDEO_PATH}`, {
		method: "POST",
		headers: { ...auth(plan), "X-DashScope-Async": "enable" },
		body,
		signal: o.signal,
		retry: "throttled",
		what: "video submit",
	});
	const taskId = res?.output?.task_id;
	if (typeof taskId !== "string") throw new QwenError(`Qwen accepted the video but returned no task id: ${JSON.stringify(res).slice(0, 300)}`);
	return { taskId, model: body.model };
}

export interface TaskState {
	status: "PENDING" | "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELED" | "UNKNOWN" | string;
	url?: string;
	/** The only place a malformed video request is ever explained. */
	detail?: string;
	usage?: unknown;
}

export const isFinal = (status: string): boolean => ["SUCCEEDED", "FAILED", "CANCELED", "UNKNOWN"].includes(status);

export async function checkTask(plan: Plan, taskId: string, signal?: AbortSignal): Promise<TaskState> {
	const body = await requestJson(`${plan.origin}/api/v1/tasks/${encodeURIComponent(taskId)}`, {
		headers: auth(plan),
		signal,
		timeoutMs: 30_000,
		what: "task check",
	});
	const out = body?.output;
	if (typeof out?.task_status !== "string") throw new QwenError(`Qwen task check returned no status: ${JSON.stringify(body).slice(0, 200)}`);
	return { status: out.task_status, url: out.video_url, detail: out.message ?? out.code, usage: body.usage };
}

/** Roughly ten minutes of failed checks at the usual pace, after which the network is really down. */
const MAX_FAILED_CHECKS = 40;

export async function waitForTask(
	plan: Plan,
	taskId: string,
	o: { signal?: AbortSignal; onTick?: (status: string, seconds: number) => void; intervalMs?: (n: number) => number; timeoutMs?: number } = {},
): Promise<TaskState> {
	const started = Date.now();
	const interval = o.intervalMs ?? ((n: number) => Math.min(3000 + n * 1500, 15_000));
	const timeoutMs = o.timeoutMs ?? 30 * 60_000;
	let failures = 0;
	for (let n = 0; Date.now() - started < timeoutMs; n++) {
		await sleep(interval(n), o.signal);
		let state: TaskState;
		try {
			state = await checkTask(plan, taskId, o.signal);
			failures = 0;
		} catch (err) {
			// The video is already paid for: a throttled or dropped check must not abandon it.
			const status = err instanceof QwenError ? err.status : undefined;
			const permanent = status !== undefined && status >= 400 && status < 500 && status !== 429 && status !== 408;
			if (isAbort(err, o.signal) || permanent || ++failures >= MAX_FAILED_CHECKS) throw err;
			continue;
		}
		o.onTick?.(state.status, Math.round((Date.now() - started) / 1000));
		if (isFinal(state.status)) return state;
	}
	throw new QwenError(`Video task ${taskId} is still running after ${Math.round(timeoutMs / 60_000)} minutes. Check it later with /qtools-jobs.`);
}

// --------------------------------------------------------------------- speech

export interface SpeechRequest {
	text: string;
	voice?: string;
	format?: string;
	dir: string;
	signal?: AbortSignal;
}

/** Follows Alibaba's Token Plan speech page. `voice` is required by the service. */
export async function generateSpeech(plan: Plan, o: SpeechRequest): Promise<{ file: SavedFile; usage?: unknown }> {
	const format = o.format ?? "mp3";
	if (!SPEECH_FORMATS.includes(format)) throw new QwenError(`"${format}" is not a valid format. Choose one of: ${SPEECH_FORMATS.join(", ")}.`);
	const voice = o.voice || SPEECH_VOICE;
	const body = await requestJson(`${plan.origin}${SPEECH_PATH}`, {
		method: "POST",
		headers: auth(plan),
		body: { model: SPEECH_MODEL, input: { text: o.text, voice, format, sample_rate: 24000 } },
		signal: o.signal,
		timeoutMs: 180_000,
		retry: "throttled",
		what: "speech",
	}).catch((err) => {
		// The service answers a voice of another model with this, which says nothing about voices.
		if (err instanceof QwenError && /engine error \[?411/i.test(err.message)) {
			throw new QwenError(`${err.message}\nThe voice "${voice}" probably does not belong to ${SPEECH_MODEL}. Choose another with /qvoice.`, { status: err.status, code: err.code });
		}
		throw err;
	});
	const audio = body?.output?.audio;
	if (typeof audio?.url === "string" && audio.url) {
		return { file: await saveMedia(audio.url, o.dir, SPEECH_MODEL, o.signal), usage: body.usage };
	}
	if (typeof audio?.data === "string" && audio.data) {
		const data = Buffer.from(audio.data, "base64");
		const path = writeUnique(o.dir, baseName(SPEECH_MODEL), format, data);
		return { file: { path, bytes: data.length, mime: MIME_BY_EXT[format]! }, usage: body.usage };
	}
	throw new QwenError(`Qwen speech returned no audio: ${JSON.stringify(body).slice(0, 300)}`);
}
