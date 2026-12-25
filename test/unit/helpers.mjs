// Shared stubs. Nothing here touches the network or needs pi.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const tempDir = () => mkdtempSync(join(tmpdir(), "qtools-test-"));
export const plan = { provider: "qwen-token-plan-individual", baseUrl: "https://q.test/compatible-mode/v1", origin: "https://q.test", apiKey: "k" };
export const json = (body, status = 200, headers = {}) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/** Replace fetch with `handler(url, init, n)`; returns the recorded calls. */
export function stubFetch(t, handler) {
	const calls = [];
	const real = globalThis.fetch;
	globalThis.fetch = async (url, init = {}) => {
		if (init.signal?.aborted) throw init.signal.reason;
		calls.push({ url: String(url), method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined });
		return handler(String(url), init, calls.length);
	};
	t.after(() => {
		globalThis.fetch = real;
	});
	return calls;
}

/** An SSE response. `hang` leaves it open after the last event; `fail` breaks it. */
export function sse(events, { hang = false, fail = false } = {}) {
	const enc = new TextEncoder();
	return new Response(
		new ReadableStream({
			start(c) {
				for (const e of events) c.enqueue(enc.encode(`data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`));
				if (fail) setTimeout(() => c.error(new TypeError("terminated")), 5);
				else if (!hang) c.close();
			},
		}),
		{ headers: { "content-type": "text/event-stream" } },
	);
}

export function context({ provider = "anthropic", id = "claude-opus-5-6", keys = {}, stored = [], models = [], baseUrls = {} } = {}) {
	return {
		model: { id, provider },
		modelRegistry: {
			getAll: () => models,
			getProvider: (p) => (baseUrls[p] ? { baseUrl: baseUrls[p] } : undefined),
			getApiKeyForProvider: async (p) => keys[p],
			getProviderAuthStatus: (p) => ({ source: stored.includes(p) ? "stored" : "environment" }),
		},
	};
}
