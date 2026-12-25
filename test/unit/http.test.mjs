import assert from "node:assert/strict";
import { test } from "node:test";
import { parseError, QwenError, readSse, request, sleep, TIMEOUT_CODE } from "../../src/http.ts";
import { json, sse, stubFetch } from "./helpers.mjs";

test("sleep stops at once when cancelled", async () => {
	const ac = new AbortController();
	const t0 = Date.now();
	setTimeout(() => ac.abort(), 20);
	await assert.rejects(sleep(5000, ac.signal), { name: "AbortError" });
	assert.ok(Date.now() - t0 < 500);
});

test("reads retry throttling and gateway errors", async (t) => {
	const calls = stubFetch(t, (_u, _i, n) => (n < 3 ? json({}, n === 1 ? 429 : 503) : json({ ok: 1 })));
	const res = await request("https://q.test/x", { retry: "idempotent", backoffMs: 0 });
	assert.equal(res.status, 200);
	assert.equal(calls.length, 3);
});

test("billed submits retry 429 but never a gateway or network error", async (t) => {
	const calls = stubFetch(t, (_u, _i, n) => (n === 1 ? json({}, 429) : json({ message: "bad gateway" }, 502)));
	await assert.rejects(request("https://q.test/x", { method: "POST", retry: "throttled", backoffMs: 0 }), /502.*bad gateway/);
	assert.equal(calls.length, 2);
	const net = stubFetch(t, () => { throw new TypeError("fetch failed"); });
	await assert.rejects(request("https://q.test/x", { method: "POST", retry: "throttled", backoffMs: 0 }), /network error/);
	assert.equal(net.length, 1);
});

test("cancelling during a retry wait ends the call", async (t) => {
	stubFetch(t, () => json({}, 429, { "retry-after": "20" }));
	const ac = new AbortController();
	setTimeout(() => ac.abort(), 20);
	const t0 = Date.now();
	await assert.rejects(request("https://q.test/x", { retry: "idempotent", signal: ac.signal }), { name: "AbortError" });
	assert.ok(Date.now() - t0 < 500);
});

test("a server that never answers is reported as a timeout", async (t) => {
	stubFetch(t, (_u, init) => new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(init.signal.reason))));
	await assert.rejects(request("https://q.test/x", { timeoutMs: 20 }), (e) => e instanceof QwenError && e.code === TIMEOUT_CODE);
});

test("error text is found in every shape the gateway uses", () => {
	assert.deepEqual(parseError('{"error":{"message":"a","code":"c"}}'), { message: "a", code: "c" });
	assert.deepEqual(parseError('{"code":"c","message":"b"}'), { message: "b", code: "c" });
	assert.equal(parseError('data: {"error":{"message":"framed"}}').message, "framed");
	assert.equal(parseError(JSON.stringify('{"message":"twice"}')).message, "twice");
	assert.equal(parseError("<html>").message, "<html>");
});

test("SSE: split characters, a final line without newline, and silence", async () => {
	const bytes = new TextEncoder().encode('data: {"t":"é"}\n\ndata: {"t":"end"}');
	const cut = bytes.indexOf(0xc3) + 1;
	const body = new ReadableStream({ start(c) { c.enqueue(bytes.slice(0, cut)); c.enqueue(bytes.slice(cut)); c.close(); } });
	const seen = [];
	for await (const e of readSse(body, { idleMs: 100, deadline: Date.now() + 1000 })) seen.push(e.t);
	assert.deepEqual(seen, ["é", "end"]);
	await assert.rejects(async () => {
		for await (const _ of readSse(sse([{ a: 1 }], { hang: true }).body, { idleMs: 20, deadline: Date.now() + 1000 }));
	}, (e) => e.code === TIMEOUT_CODE);
});
