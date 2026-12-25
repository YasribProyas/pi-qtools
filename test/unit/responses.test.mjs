import assert from "node:assert/strict";
import { test } from "node:test";
import { capOutput, formatResponses, MAX_BYTES, toUsage } from "../../src/output.ts";
import { chatCall, responsesCall } from "../../src/responses.ts";
import { json, plan, sse, stubFetch } from "./helpers.mjs";

const search = { type: "web_search_call", action: { query: "q1", sources: [{ url: "https://a" }, { url: "https://a" }] } };
const message = { type: "message", content: [{ text: "the answer" }] };
const call = (extra = {}) => responsesCall(plan, { model: "m", input: "hi", tools: ["web_search"], what: "web search", ...extra });

test("a stream is collected, with progress along the way", async (t) => {
	const calls = stubFetch(t, () => sse([
		{ type: "response.output_item.done", item: search },
		{ type: "response.output_text.delta", delta: "the ans" },
		{ type: "response.completed", response: { status: "completed", output: [search, message], usage: { input_tokens: 9, output_tokens: 1 } } },
	]));
	const seen = [];
	const r = await call({ onProgress: (x) => seen.push(x) });
	assert.equal(calls[0].body.stream, true);
	assert.deepEqual(seen, ["searched: q1", "the ans"]);
	assert.equal(r.text, "the answer");
	assert.deepEqual(r.sources, ["https://a"]);
	assert.equal(r.status, "completed");
});

test("a final event without output falls back to the streamed items", async (t) => {
	stubFetch(t, () => sse([{ type: "response.output_item.done", item: message }, { type: "response.completed", response: { status: "completed", output: [] } }]));
	assert.equal((await call()).text, "the answer");
});

for (const [name, options] of [["goes silent", { hang: true }], ["drops", { fail: true }], ["just ends", {}]]) {
	test(`a stream that ${name} keeps what arrived`, async (t) => {
		stubFetch(t, () => sse([{ type: "response.output_item.done", item: search }, { type: "response.output_text.delta", delta: "half" }], options));
		const r = await call({ idleMs: 30 });
		assert.equal(r.status, "partial");
		assert.equal(r.text, "half");
		assert.deepEqual(r.queries, ["q1"]);
		assert.match(formatResponses(r), /^\[PARTIAL: /);
	});
}

test("silence with nothing received is an error, not an empty answer", async (t) => {
	stubFetch(t, () => sse([], { hang: true }));
	await assert.rejects(call({ idleMs: 20 }), /produced nothing/);
});

test("failures inside a 200 stream are errors", async (t) => {
	stubFetch(t, () => sse([{ type: "response.failed", response: { error: { message: "quota" } } }]));
	await assert.rejects(call(), /web search failed: quota/);
	stubFetch(t, () => sse([{ code: "Throttling", message: "slow down" }]));
	await assert.rejects(call(), /slow down/);
});

test("an endpoint that ignores streaming still works", async (t) => {
	stubFetch(t, () => json({ status: "completed", output: [message] }));
	assert.equal((await call()).text, "the answer");
});

test("cancelling a stream rejects instead of returning a partial", async (t) => {
	stubFetch(t, () => sse([{ type: "response.output_text.delta", delta: "half" }], { hang: true }));
	const ac = new AbortController();
	setTimeout(() => ac.abort(), 20);
	await assert.rejects(call({ signal: ac.signal }), { name: "AbortError" });
});

test("image results parse from a JSON string", async (t) => {
	const item = { type: "web_search_image_call", output: JSON.stringify([{ url: "https://i/1", title: "One" }, { url: "ftp://no" }]) };
	stubFetch(t, () => json({ output: [item] }));
	assert.deepEqual((await call()).images, [{ url: "https://i/1", title: "One" }]);
});

test("the unfired-tool warning and the answer come before the evidence", () => {
	const r = { text: "A", reasoning: "", queries: [], sources: ["https://s"], code: [], pages: [], images: [], callTypes: [], status: "completed" };
	const out = formatResponses(r, { expectCall: "web_search_call" });
	assert.ok(out.indexOf("never fired") < out.indexOf("A\n") && out.indexOf("A\n") < out.indexOf("https://s"));
});

test("chat: text, usage and mid-stream errors", async (t) => {
	stubFetch(t, () => sse([{ choices: [{ delta: { content: "he" } }] }, { choices: [{ delta: { content: "y" } }] }, { choices: [], usage: { prompt_tokens: 5, completion_tokens: 2 } }, "[DONE]"]));
	const r = await chatCall(plan, { model: "m", content: "x", what: "deep search" });
	assert.equal(r.text, "hey");
	assert.equal(toUsage(r.usage).totalTokens, 7);
	stubFetch(t, () => sse([{ error: { message: "nope" } }]));
	await assert.rejects(chatCall(plan, { model: "m", content: "x", what: "deep search" }), /nope/);
});

test("output is capped by bytes and lines, on a character boundary", () => {
	assert.equal(capOutput("short"), "short");
	let full;
	const cut = capOutput("é".repeat(MAX_BYTES), (s) => { full = s; return "/tmp/full"; });
	assert.ok(Buffer.byteLength(cut) < MAX_BYTES + 200);
	assert.ok(!cut.includes("\uFFFD"));
	assert.equal(full.length, MAX_BYTES);
	assert.match(cut, /Full output: \/tmp\/full/);
	assert.ok(capOutput("x\n".repeat(5000), () => "f").split("\n").length < 2010);
});

test("usage separates cached input and ignores empty reports", () => {
	const u = toUsage({ input_tokens: 100, output_tokens: 10, input_tokens_details: { cached_tokens: 40 }, output_tokens_details: { reasoning_tokens: 4 } });
	assert.deepEqual([u.input, u.cacheRead, u.output, u.reasoning, u.totalTokens], [60, 40, 10, 4, 110]);
	assert.equal(toUsage({}), undefined);
	assert.equal(toUsage(undefined), undefined);
});
