/**
 * The two text surfaces. `/responses` runs the built-in tools alongside function tools and returns
 * structured traces. `/chat/completions` is used for deep search ("agent" strategy, which rejects a
 * `tools` array and so cannot run inside pi's own loop) and for questions about images.
 *
 * Both stream. A non-streaming web search shows nothing until it finishes and is cut by the gateway
 * at 300s with everything lost; a stream reports progress and leaves a usable partial result.
 */

import { isAbort, parseError, QwenError, readSse, request, TIMEOUT_CODE } from "./http.ts";
import type { Plan } from "./plan.ts";

/** Real searches on this plan have succeeded after 256s, so the limit sits just under the gateway's. */
export const TOTAL_MS = 285_000;
export const IDLE_MS = 150_000;

export type ResponsesContent = { type: "input_text"; text: string } | { type: "input_image"; image_url: string };
/** Image input must be wrapped in a user message; a bare content array is rejected. */
export type ResponsesInput = string | Array<{ role: string; content: ResponsesContent[] }>;

export interface ResponsesResult {
	text: string;
	reasoning: string;
	queries: string[];
	sources: string[];
	code: Array<{ code: string; container: string; logs: string }>;
	pages: Array<{ urls: string[]; goal: string; output: string }>;
	images: Array<{ url: string; title?: string }>;
	/** Which built-in tools fired; the model may decline to use them. */
	callTypes: string[];
	status: "completed" | "incomplete" | "partial";
	/** Set when the result was cut short. */
	note?: string;
	/** Raw usage object from the service. */
	usage?: unknown;
}

interface Limits {
	signal?: AbortSignal;
	idleMs?: number;
	totalMs?: number;
	onProgress?: (text: string) => void;
}

function auth(plan: Plan): Record<string, string> {
	return { Authorization: `Bearer ${plan.apiKey}` };
}

const asText = (v: unknown): string => (typeof v === "string" ? v : v == null ? "" : JSON.stringify(v));
const list = (v: unknown): any[] => (Array.isArray(v) ? v : []);

/** Image calls return `output` as a JSON string, a list of rows, or a list of URLs. */
function imageRows(output: unknown): Array<{ url: string; title?: string }> {
	let rows = output;
	if (typeof rows === "string") {
		try {
			rows = JSON.parse(rows);
		} catch {
			return [];
		}
	}
	return list(rows)
		.map((x) => (typeof x === "string" ? { url: x } : { url: x?.url, title: x?.title ? String(x.title) : undefined }))
		.filter((x): x is { url: string; title: string | undefined } => typeof x.url === "string" && /^https?:/i.test(x.url));
}

/** Fold output items into a result. Exported for tests. */
export function collectItems(items: readonly any[]): Omit<ResponsesResult, "status" | "note" | "usage"> {
	const r = {
		text: "",
		reasoning: "",
		queries: [] as string[],
		sources: [] as string[],
		code: [] as ResponsesResult["code"],
		pages: [] as ResponsesResult["pages"],
		images: [] as ResponsesResult["images"],
		callTypes: [] as string[],
	};
	for (const o of items) {
		const type = String(o?.type ?? "");
		if (type.endsWith("_call")) r.callTypes.push(type);
		if (type === "message") r.text += list(o.content).map((c) => c?.text ?? "").join("");
		else if (type === "reasoning") {
			const parts = list(o.summary).length ? list(o.summary) : list(o.content);
			r.reasoning += parts.map((s) => s?.text ?? "").join("");
		} else if (type === "web_search_call") {
			const queries = list(o.action?.queries).length ? list(o.action.queries) : [o.action?.query];
			r.queries.push(...queries.filter((q) => typeof q === "string" && q));
			r.sources.push(...list(o.action?.sources).map((s) => s?.url).filter((u) => typeof u === "string"));
		} else if (type === "code_interpreter_call") {
			const logs = list(o.outputs).map((x) => x?.logs ?? "").filter(Boolean).join("\n");
			r.code.push({ code: asText(o.code), container: asText(o.container_id) || "?", logs });
		} else if (type === "web_extractor_call") {
			r.pages.push({ urls: list(o.urls).map(String), goal: asText(o.goal), output: asText(o.output) });
		} else if (type === "web_search_image_call" || type === "image_search_call") r.images.push(...imageRows(o.output));
	}
	r.text = r.text.trim();
	r.reasoning = r.reasoning.trim();
	r.sources = [...new Set(r.sources)];
	r.queries = [...new Set(r.queries)];
	r.images = r.images.filter((img, i) => r.images.findIndex((x) => x.url === img.url) === i);
	return r;
}

function describeItem(item: any): string | undefined {
	switch (item?.type) {
		case "web_search_call":
			return item.action?.query ? `searched: ${item.action.query}` : "searching the web";
		case "web_extractor_call":
			return list(item.urls).length ? `reading ${list(item.urls).join(", ")}` : "reading pages";
		case "code_interpreter_call":
			return "running code";
		case "web_search_image_call":
		case "image_search_call":
			return "searching images";
	}
	return undefined;
}

export async function responsesCall(
	plan: Plan,
	o: { model: string; input: ResponsesInput; tools: string[]; maxTokens?: number; what: string } & Limits,
): Promise<ResponsesResult> {
	const started = Date.now();
	const totalMs = o.totalMs ?? TOTAL_MS;
	const res = await request(`${plan.baseUrl}/responses`, {
		method: "POST",
		headers: { ...auth(plan), Accept: "text/event-stream" },
		body: {
			model: o.model,
			input: o.input,
			max_output_tokens: o.maxTokens ?? 4096,
			tools: o.tools.map((type) => ({ type })),
			stream: true,
		},
		signal: o.signal,
		timeoutMs: totalMs,
		retry: "idempotent",
		what: o.what,
	});

	// An endpoint that ignores `stream` answers with one JSON document.
	if (!(res.headers.get("content-type") ?? "").includes("event-stream")) {
		const raw = await res.text();
		let body: any;
		try {
			body = JSON.parse(raw);
		} catch {
			throw new QwenError(`Qwen ${o.what} returned something that is not JSON: ${raw.slice(0, 200)}`);
		}
		return finish(body, [], o.what);
	}

	const items: any[] = [];
	let text = "";
	let reasoning = "";
	const partial = (note: string): ResponsesResult => {
		const got = collectItems(items);
		return {
			...got,
			text: got.text || text.trim(),
			reasoning: got.reasoning || reasoning.trim(),
			status: "partial",
			note,
		};
	};
	const hasContent = () => items.some((i) => i?.type !== "reasoning") || text.trim().length > 0;

	try {
		for await (const event of readSse(res.body!, {
			idleMs: o.idleMs ?? IDLE_MS,
			deadline: started + totalMs,
			signal: o.signal,
		})) {
			switch (event.type) {
				case "response.output_text.delta":
					text += event.delta ?? "";
					o.onProgress?.(text);
					break;
				case "response.reasoning_text.delta":
				case "response.reasoning_summary_text.delta":
					reasoning += event.delta ?? "";
					break;
				case "response.output_item.added":
				case "response.output_item.done": {
					if (event.type.endsWith("done")) items.push(event.item);
					const step = describeItem(event.item);
					if (step && !text) o.onProgress?.(step);
					break;
				}
				case "response.completed":
				case "response.incomplete":
					return finish(event.response, items, o.what);
				case "response.failed":
				case "error":
					throw serviceError(event.response?.error ?? event.error ?? event, o.what);
				default:
					if (!event.type && (event.error || event.code)) throw serviceError(event, o.what);
			}
		}
	} catch (err) {
		if (isAbort(err, o.signal)) throw err;
		const timedOut = err instanceof QwenError && (err.code === TIMEOUT_CODE || /timeout/i.test(err.code ?? ""));
		const dropped = !(err instanceof QwenError);
		if ((timedOut || dropped) && hasContent()) {
			const secs = Math.round((Date.now() - started) / 1000);
			return partial(`${timedOut ? "Qwen stopped responding" : "the connection dropped"} after ${secs}s; this is what had arrived`);
		}
		if (timedOut) {
			throw new QwenError(
				`Qwen ${o.what} produced nothing within ${Math.round((Date.now() - started) / 1000)}s. Try a narrower request.`,
				{ code: TIMEOUT_CODE },
			);
		}
		throw err;
	}
	if (hasContent()) return partial("the stream ended before Qwen marked the answer finished");
	throw new QwenError(`Qwen ${o.what} ended without an answer.`);
}

function serviceError(detail: unknown, what: string): QwenError {
	const { message, code } = parseError(JSON.stringify(detail ?? {}));
	return new QwenError(`Qwen ${what} failed: ${message}`, { code });
}

function finish(body: any, streamed: any[], what: string): ResponsesResult {
	if (body?.error) throw serviceError(body.error, what);
	const items = list(body?.output).length ? list(body.output) : streamed;
	return {
		...collectItems(items),
		status: body?.status === "incomplete" ? "incomplete" : "completed",
		usage: body?.usage,
	};
}

export type ChatContent = Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }>;

export interface ChatResult {
	text: string;
	reasoning: string;
	note?: string;
	usage?: unknown;
}

/** One streamed chat turn outside pi's loop, with extra Qwen parameters. */
export async function chatCall(
	plan: Plan,
	o: { model: string; content: string | ChatContent; extra?: Record<string, unknown>; maxTokens?: number; what: string } & Limits,
): Promise<ChatResult> {
	const started = Date.now();
	const totalMs = o.totalMs ?? TOTAL_MS;
	const res = await request(`${plan.baseUrl}/chat/completions`, {
		method: "POST",
		headers: auth(plan),
		body: {
			model: o.model,
			stream: true,
			stream_options: { include_usage: true },
			max_tokens: o.maxTokens ?? 8192,
			messages: [{ role: "user", content: o.content }],
			...o.extra,
		},
		signal: o.signal,
		timeoutMs: totalMs,
		retry: "throttled",
		what: o.what,
	});

	let text = "";
	let reasoning = "";
	let usage: unknown;
	const result = (note?: string): ChatResult => ({ text: text.trim(), reasoning: reasoning.trim(), usage, ...(note ? { note } : {}) });
	try {
		for await (const event of readSse(res.body!, { idleMs: o.idleMs ?? IDLE_MS, deadline: started + totalMs, signal: o.signal })) {
			if (event.error) throw serviceError(event.error, o.what);
			if (event.usage) usage = event.usage;
			for (const choice of list(event.choices)) {
				if (typeof choice?.delta?.reasoning_content === "string") reasoning += choice.delta.reasoning_content;
				if (typeof choice?.delta?.content === "string") {
					text += choice.delta.content;
					o.onProgress?.(text);
				}
			}
		}
	} catch (err) {
		if (isAbort(err, o.signal)) throw err;
		const cut = !(err instanceof QwenError) || err.code === TIMEOUT_CODE;
		if (cut && text.trim()) return result(`the answer was cut off after ${Math.round((Date.now() - started) / 1000)}s`);
		throw err;
	}
	if (!text.trim()) throw new QwenError(`Qwen ${o.what} returned an empty answer.`);
	return result();
}
