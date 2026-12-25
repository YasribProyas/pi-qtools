/**
 * decision-model: a classifier that answers typed questions with probabilities and writes no text.
 * It has its own route and rejects chat requests. Follows Alibaba's docs; not yet measured here:
 * https://docs.bailian.console.aliyun.com/zh/model-studio/decision-model-api
 */

import { DECISION_LIMITS, DECISION_MODEL } from "./constants.ts";
import { QwenError, requestJson } from "./http.ts";
import type { Plan } from "./plan.ts";

export type QuestionType = "choice" | "yes_no" | "score";

export interface Question {
	id: string;
	type: QuestionType;
	question: string;
	/** For choice: "name" or "name: what it means". For score: the levels from lowest to highest. */
	options?: string[];
}

export interface Answer {
	id: string;
	/** The option or level chosen, or "yes" / "no". */
	answer: string;
	/** Probability of `answer`, 0 to 1. */
	probability: number;
	/** The model's own certainty. Not given for yes/no questions. */
	confidence?: number;
	/** For score: the average level, counted from 0. It can fall between two levels. */
	score?: number;
	/** Every option with its probability, likeliest first. */
	all: Array<{ name: string; probability: number }>;
}

/** Split "name: meaning". A URL or a time is not a name with a meaning, so a space must follow. */
function option(text: string): [string, string] {
	const at = text.search(/:\s/);
	return at > 0 ? [text.slice(0, at).trim(), text.slice(at + 1).trim()] : [text.trim(), text.trim()];
}

function toWire(q: Question): Record<string, unknown> {
	const base = { instructions: q.question };
	// The service's name for a yes/no question; its answer is the probability of yes.
	if (q.type === "yes_no") return { type: "noul", ...base };
	const options = q.options ?? [];
	const { min, max } = DECISION_LIMITS.options;
	if (options.length < min || options.length > max) {
		throw new QwenError(`Question "${q.id}" is a ${q.type}, so it needs ${min} to ${max} options.`);
	}
	if (q.type === "score") return { type: "score", ...base, criteria: options };
	const criteria = new Map(options.map(option));
	if (criteria.size !== options.length) throw new QwenError(`Question "${q.id}" lists the same option twice.`);
	return { type: "choice", ...base, criteria: Object.fromEntries(criteria) };
}

export function decisionBody(o: { input: string; questions: Question[]; images?: string[] }): Record<string, unknown> {
	const { questions, images = [] } = o;
	if (!questions.length || questions.length > DECISION_LIMITS.questions) {
		throw new QwenError(`Ask 1 to ${DECISION_LIMITS.questions} questions at a time.`);
	}
	if (new Set(questions.map((q) => q.id)).size !== questions.length) throw new QwenError("Every question needs its own id.");
	if (images.length > DECISION_LIMITS.images) throw new QwenError(`At most ${DECISION_LIMITS.images} images.`);
	return {
		model: DECISION_MODEL,
		state: o.input,
		...(images.length ? { images: images.map((url) => ({ url })) } : {}),
		questions: Object.fromEntries(questions.map((q) => [q.id, toWire(q)])),
	};
}

const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function readAnswer(id: string, raw: any): Answer | undefined {
	if (raw?.type === "noul" && isNumber(raw.noul)) {
		const all = [
			{ name: "yes", probability: raw.noul },
			{ name: "no", probability: 1 - raw.noul },
		].sort((a, b) => b.probability - a.probability);
		return { id, answer: all[0]!.name, probability: all[0]!.probability, all };
	}
	// Score probabilities are keyed by level number; the legend says what each level means.
	const all = Object.entries(raw?.probabilities ?? {})
		.filter((entry): entry is [string, number] => isNumber(entry[1]))
		.map(([key, probability]) => ({ name: raw.type === "score" ? String(raw.legend?.[key] ?? key) : key, probability }))
		.sort((a, b) => b.probability - a.probability);
	const top = raw?.type === "choice" ? (all.find((o) => o.name === raw.choice) ?? all[0]) : all[0];
	if (!top) return undefined;
	return {
		id,
		answer: top.name,
		probability: top.probability,
		all,
		...(isNumber(raw.confidence) ? { confidence: raw.confidence } : {}),
		...(isNumber(raw.score) ? { score: raw.score } : {}),
	};
}

export async function decide(
	plan: Plan,
	o: { input: string; questions: Question[]; images?: string[]; signal?: AbortSignal },
): Promise<{ answers: Answer[]; missing: string[]; usage?: unknown }> {
	const body = await requestJson(`${plan.baseUrl}/systemone`, {
		method: "POST",
		headers: { Authorization: `Bearer ${plan.apiKey}` },
		body: decisionBody(o),
		signal: o.signal,
		timeoutMs: 60_000, // the service itself stops at 30 seconds
		retry: "idempotent",
		what: "decision",
	});
	const answers: Answer[] = [];
	const missing: string[] = [];
	for (const { id } of o.questions) {
		const answer = readAnswer(id, body?.answers?.[id]);
		if (answer) answers.push(answer);
		else missing.push(id);
	}
	if (!answers.length) throw new QwenError(`Qwen decision returned no answers: ${JSON.stringify(body).slice(0, 300)}`);
	return { answers, missing, usage: body.usage };
}

/** Never rounds an uncertain answer up to 100% or down to 0%. */
export function percent(p: number): string {
	if (p > 0 && p < 0.01) return "<1%";
	if (p < 1 && p > 0.99) return ">99%";
	return `${Math.round(p * 100)}%`;
}

const SHOWN = 5;

export function formatAnswer(a: Answer): string {
	const others = a.all.filter((o) => o.name !== a.answer);
	const facts = [
		a.score === undefined ? "" : `average level ${a.score.toFixed(2)}, counting from 0`,
		a.confidence === undefined ? "" : `confidence ${a.confidence.toFixed(2)}`,
		others.length ? `others: ${others.slice(0, SHOWN).map((o) => `${o.name} ${percent(o.probability)}`).join(", ")}${others.length > SHOWN ? `, and ${others.length - SHOWN} more` : ""}` : "",
	].filter(Boolean);
	return `${a.id}: ${a.answer} (${percent(a.probability)})${facts.length ? `; ${facts.join("; ")}` : ""}`;
}
