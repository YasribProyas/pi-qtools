import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createCaps } from "../../src/capabilities.ts";
import { createModelStore } from "../../src/model-store.ts";
import { fetchLiveModels, PROBE_REQUESTS, probeModel, testImage } from "../../src/probe.ts";
import { json, plan, sse, stubFetch, tempDir } from "./helpers.mjs";

const ok = () => sse([{ choices: [{ delta: { content: "ok" } }] }]);

test("clear answers are recorded and the request count is what the user is told", async (t) => {
	const calls = stubFetch(t, (_u, init) => {
		const b = JSON.parse(init.body);
		if (b.enable_search) return json({ error: { message: "does not support enable_search" } }, 400);
		if (b.reasoning_effort === "medium") return json({ message: "bad effort" }, 400);
		if (b.tools?.[0].type === "image_search") return sse([{ type: "response.created" }, { type: "error", message: "not supported" }]);
		return ok();
	});
	const p = await probeModel(plan, "m", { today: "2026-12-26" });
	assert.equal(calls.length, PROBE_REQUESTS);
	assert.deepEqual(p.caps, { chat_search: false, web_search: true, web_extractor: true, code_interpreter: true, web_search_image: true, image_search: false });
	assert.equal(p.vision, true);
	assert.deepEqual(p.efforts, ["minimal", "low", "high", "xhigh", "max"]);
});

test("a server error is unknown, not unsupported", async (t) => {
	stubFetch(t, (_u, init) => (JSON.parse(init.body).tools || JSON.parse(init.body).reasoning_effort ? json({}, 500) : ok()));
	const p = await probeModel(plan, "m");
	assert.deepEqual(p.caps, { chat_search: true });
	assert.equal(p.efforts, undefined);
});

test("a model that refuses chat is recorded as such after one request; an outage records nothing", async (t) => {
	const calls = stubFetch(t, () => json({ message: "url error, please check url" }, 400));
	assert.deepEqual(await probeModel(plan, "m", { today: "2026-12-26" }), { at: "2026-12-26", chat: false, caps: {} });
	assert.equal(calls.length, 1);
	stubFetch(t, () => json({}, 500));
	await assert.rejects(probeModel(plan, "m"), /no clear answer/);
});

test("probe results outrank the shipped table; learned skips outrank both", () => {
	const store = createModelStore(tempDir());
	store.setProbe("glm-5.3", { at: "2026-12-26", caps: { chat_search: true, web_search_image: true } });
	const caps = createCaps({ probed: (id) => store.probes()[id]?.caps });
	assert.equal(caps.capsFor("glm-5.3").chat.search, true);
	assert.equal(caps.capsFor("glm-5.3").responses.web_search_image, true);
	assert.equal(caps.capsFor("glm-5.3").responses.code_interpreter, true);
	const blocked = createCaps({ probed: (id) => store.probes()[id]?.caps, blocklist: () => ["glm-5.3"] });
	assert.equal(blocked.searchCapable("glm-5.3"), false);
});

test("the model store survives a restart and a damaged file", () => {
	const dir = tempDir();
	createModelStore(dir).setLive("p", ["a"]);
	assert.deepEqual(createModelStore(dir).live("p").ids, ["a"]);
	writeFileSync(join(dir, "qtools-models.json"), "nope");
	assert.equal(createModelStore(dir).live("p"), undefined);
});

test("the live list is read from the plan, and an empty one is an error", async (t) => {
	const calls = stubFetch(t, () => json({ data: [{ id: "a" }, { id: "a" }, {}] }));
	assert.deepEqual(await fetchLiveModels(plan), ["a"]);
	assert.equal(calls[0].url, "https://q.test/compatible-mode/v1/models");
	stubFetch(t, () => json({ data: [] }));
	await assert.rejects(fetchLiveModels(plan), /empty/);
});

test("the probe image is a real PNG", () => {
	assert.match(testImage(), /^data:image\/png;base64,iVBORw0KGgo/);
});
