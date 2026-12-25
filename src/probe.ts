/**
 * /qtools-probe: measure what a model accepts, with small real requests. Only clear answers are
 * kept. A throttle, timeout or server error means "unknown", never "unsupported".
 */

import { deflateSync } from "node:zlib";
import type { ProbedCaps } from "./capabilities.ts";
import { isAbort, QwenError, readSse, request, requestJson } from "./http.ts";
import type { ModelProbe } from "./model-store.ts";
import type { Plan } from "./plan.ts";

const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"];
const TOOLS = ["web_search", "web_extractor", "code_interpreter", "web_search_image", "image_search"] as const;

/** Requests per model: plain chat, search, vision, each effort level and each built-in tool. */
export const PROBE_REQUESTS = 3 + EFFORTS.length + TOOLS.length;

/** Ids the plan serves right now. */
export async function fetchLiveModels(plan: Plan, signal?: AbortSignal): Promise<string[]> {
	const body = await requestJson(`${plan.baseUrl}/models`, {
		headers: { Authorization: `Bearer ${plan.apiKey}` },
		signal,
		timeoutMs: 15_000,
		what: "model list",
	});
	const ids = (Array.isArray(body?.data) ? body.data : []).map((m: any) => m?.id).filter((id: unknown) => typeof id === "string" && id);
	if (!ids.length) throw new QwenError("Qwen model list came back empty.");
	return [...new Set<string>(ids)];
}

function crc32(data: Buffer): number {
	let crc = ~0;
	for (const byte of data) {
		crc ^= byte;
		for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
	}
	return ~crc >>> 0;
}

/** A plain grey PNG, large enough to pass minimum-size checks. */
export function testImage(size = 320): string {
	const chunk = (type: string, data: Buffer) => {
		const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
		const out = Buffer.alloc(body.length + 8);
		out.writeUInt32BE(data.length, 0);
		body.copy(out, 4);
		out.writeUInt32BE(crc32(body), body.length + 4);
		return out;
	};
	const header = Buffer.alloc(13);
	header.writeUInt32BE(size, 0);
	header.writeUInt32BE(size, 4);
	header[8] = 8; // bit depth; colour type 0 is greyscale
	const rows = Buffer.alloc((size + 1) * size, 0x80);
	for (let y = 0; y < size; y++) rows[y * (size + 1)] = 0; // filter byte
	const png = Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", header),
		chunk("IDAT", deflateSync(rows)),
		chunk("IEND", Buffer.alloc(0)),
	]);
	return `data:image/png;base64,${png.toString("base64")}`;
}

/** true: accepted. false: rejected as a bad request. undefined: no clear answer. */
async function accepts(plan: Plan, path: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<boolean | undefined> {
	try {
		const res = await request(`${plan.baseUrl}${path}`, {
			method: "POST",
			headers: { Authorization: `Bearer ${plan.apiKey}` },
			body: { ...body, stream: true },
			signal,
			timeoutMs: 60_000,
			retry: "throttled",
			what: "probe",
		});
		return await firstEventOk(res, signal);
	} catch (err) {
		if (isAbort(err, signal)) throw err;
		return err instanceof QwenError && err.status === 400 ? false : undefined;
	}
}

/** A 200 can still carry an error as its first event. Reading stops there, to save quota. */
async function firstEventOk(res: Response, signal?: AbortSignal): Promise<boolean | undefined> {
	for await (const event of readSse(res.body!, { idleMs: 60_000, deadline: Date.now() + 90_000, signal })) {
		if (event.type === "response.created" || event.type === "response.in_progress") continue;
		const error = event.error ?? event.response?.error;
		if (!error && event.type !== "error") return true;
		return /invalid|not support|unsupported/i.test(JSON.stringify(event)) ? false : undefined;
	}
	return undefined;
}

export async function probeModel(
	plan: Plan,
	model: string,
	o: { signal?: AbortSignal; onStep?: (step: string) => void; today?: string } = {},
): Promise<ModelProbe> {
	const chat = (extra: Record<string, unknown> = {}, content: unknown = "Reply with: ok") =>
		accepts(plan, "/chat/completions", { model, max_tokens: 16, messages: [{ role: "user", content }], ...extra }, o.signal);
	o.onStep?.("chat");
	// Without a working baseline, every later rejection would be blamed on the wrong thing.
	const chats = await chat();
	const at = o.today ?? new Date().toISOString().slice(0, 10);
	if (chats === false) return { at, chat: false, caps: {} };
	if (!chats) throw new QwenError(`${model} gave no clear answer to a plain chat request, so nothing was recorded. Try again later.`);

	const caps: ProbedCaps = {};
	o.onStep?.("search");
	const search = await chat({ enable_search: true, search_options: { search_strategy: "turbo" } });
	if (search !== undefined) caps.chat_search = search;

	o.onStep?.("vision");
	const image = testImage();
	const vision = await chat({}, [{ type: "image_url", image_url: { url: image } }, { type: "text", text: "Reply with: ok" }]);

	const efforts: string[] = [];
	let effortsKnown = true;
	for (const effort of EFFORTS) {
		o.onStep?.(`reasoning ${effort}`);
		const ok = await chat({ reasoning_effort: effort });
		if (ok === undefined) effortsKnown = false;
		if (ok) efforts.push(effort);
	}

	for (const tool of TOOLS) {
		o.onStep?.(tool);
		const input =
			tool === "image_search"
				? [{ role: "user", content: [{ type: "input_image", image_url: image }, { type: "input_text", text: "Reply with: ok" }] }]
				: "Reply with: ok";
		// The service insists on web_search next to web_extractor.
		const tools = (tool === "web_extractor" ? ["web_search", tool] : [tool]).map((type) => ({ type }));
		const ok = await accepts(plan, "/responses", { model, input, tools, max_output_tokens: 64 }, o.signal);
		if (ok !== undefined) caps[tool] = ok;
	}
	return {
		at,
		chat: true,
		caps,
		...(vision === undefined ? {} : { vision }),
		...(effortsKnown ? { efforts } : {}),
	};
}
