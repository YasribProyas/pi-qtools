/** Turning results into what the model reads: size cap, usage mapping and layout. */

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ResponsesResult } from "./responses.ts";

/** pi's documented limit for tool output. */
export const MAX_BYTES = 50 * 1024;
export const MAX_LINES = 2000;

function spillToTemp(text: string): string {
	const file = join(mkdtempSync(join(tmpdir(), "qtools-")), "output.txt");
	writeFileSync(file, text, "utf8");
	return file;
}

/** Keep the head of `text` within pi's limits and say where the rest went. */
export function capOutput(text: string, spill: (full: string) => string = spillToTemp): string {
	const total = Buffer.byteLength(text);
	const lines = text.split("\n");
	if (total <= MAX_BYTES && lines.length <= MAX_LINES) return text;
	let kept = lines.slice(0, MAX_LINES).join("\n");
	if (Buffer.byteLength(kept) > MAX_BYTES) {
		// Decoding may split the last character; drop the replacement mark it leaves behind.
		kept = Buffer.from(kept).subarray(0, MAX_BYTES).toString("utf8").replace(/\uFFFD$/, "");
	}
	let where = "";
	try {
		where = ` Full output: ${spill(text)}`;
	} catch {
		/* the notice still says it was cut */
	}
	const kb = (n: number) => `${Math.round(n / 1024)}KB`;
	return `${kept}\n\n[Output truncated: first ${kb(Buffer.byteLength(kept))} of ${kb(total)} shown.${where}]`;
}

export interface PiUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	reasoning?: number;
	totalTokens: number;
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
}

const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

/** Both API spellings to pi's Usage. Cost is zero because plan tokens are prepaid. */
export function toUsage(raw: any): PiUsage | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const prompt = count(raw.input_tokens ?? raw.prompt_tokens);
	const output = count(raw.output_tokens ?? raw.completion_tokens);
	if (!prompt && !output) return undefined;
	const cacheRead = Math.min(prompt, count((raw.input_tokens_details ?? raw.prompt_tokens_details)?.cached_tokens));
	const reasoning = count((raw.output_tokens_details ?? raw.completion_tokens_details)?.reasoning_tokens);
	return {
		input: prompt - cacheRead,
		output,
		cacheRead,
		cacheWrite: 0,
		...(reasoning ? { reasoning } : {}),
		totalTokens: prompt + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/** Answer first, evidence after, so the size cap can only ever cut evidence. */
export function formatResponses(r: ResponsesResult, options: { expectCall?: string; showReasoning?: boolean } = {}): string {
	const parts: string[] = [];
	if (r.note) parts.push(`[PARTIAL: ${r.note}]`);
	// Tool use is up to the model: it can answer from memory and sound just as sure.
	if (options.expectCall && !r.callTypes.includes(options.expectCall)) {
		parts.push(
			`[WARNING: ${options.expectCall} never fired. This answer may come from the model's memory, not from a real search or execution. Retry with a more explicit request or another model.]`,
		);
	}
	parts.push(r.text || "(no message content)");
	if (r.images.length) {
		const rows = r.images.map((img, i) => `${i + 1}. ${img.title ? `${img.title.slice(0, 100)}\n   ` : ""}${img.url}`);
		parts.push(`Images:\n${rows.join("\n")}`);
	}
	if (r.sources.length) parts.push(`Sources:\n${r.sources.map((s) => `- ${s}`).join("\n")}`);
	if (r.queries.length) parts.push(`Queries issued:\n${r.queries.map((q) => `- ${q}`).join("\n")}`);
	for (const run of r.code) {
		parts.push(`Code run (container ${run.container}):\n${run.code}\n\nOutput:\n${run.logs || "(none)"}`);
	}
	for (const page of r.pages) parts.push(`Extracted from ${page.urls.join(", ")}:\n${page.output || "(nothing)"}`);
	if (options.showReasoning && r.reasoning) parts.push(`Reasoning:\n${r.reasoning}`);
	if (r.status === "incomplete") parts.push("[The answer hit the output token limit; narrow the request to get the rest.]");
	return parts.join("\n\n");
}
