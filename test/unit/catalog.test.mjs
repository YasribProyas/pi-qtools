// pi REPLACES a provider's whole list with what refreshModels returns, so a merge that loses the
// baseline would delete every model pi knows about. Measured once: it did.
import assert from "node:assert/strict";
import { test } from "node:test";
import { isChatModelId, liveRows, mergeCatalog, QTOOLS_MODELS } from "../../src/catalog.ts";

const piCatalog = [
	{ id: "qwen3.8-max", name: "Qwen3.8 Max", contextWindow: 1000000 },
	{ id: "glm-5.3", name: "GLM-5.3", contextWindow: 1000000 },
];

test("no baseline is flagged unsafe, not silently replaced", () => {
	for (const baseline of [undefined, []]) {
		assert.deepEqual(mergeCatalog(baseline, QTOOLS_MODELS), { models: [], added: [], unsafe: true });
	}
});

test("pi's models are kept in order and unchanged, and its row wins", () => {
	const theirs = { id: "auto", name: "Vendor Name" };
	const r = mergeCatalog([...piCatalog, theirs], liveRows(["auto", "glm-5.4"]));
	assert.deepEqual(r.models.slice(0, 3), [...piCatalog, theirs]);
	assert.deepEqual(r.added, ["glm-5.4"]);
});

test("no duplicates, and odd baseline entries do not crash the merge", () => {
	const r = mergeCatalog([null, {}, { id: 42 }, piCatalog[0], piCatalog[0]], liveRows(["auto"]));
	assert.equal(r.models.filter((m) => m?.id === "qwen3.8-max").length, 1);
	assert.equal(r.models.length, 5);
});

test("nothing is offered that the plan does not serve now", () => {
	assert.deepEqual(liveRows([]), []);
	assert.deepEqual(liveRows(["qwen3.8-max"]).map((m) => m.id), ["qwen3.8-max"]);
});

test("generation, speech and embedding ids never reach the chat picker", () => {
	const no = ["wan2.7-image", "wan3.0-video", "qwen-image-3.0-pro", "qwen-audio-3.0-tts-plus", "qwen-audio-3.0-realtime-plus", "happyhorse-1.1-t2v", "text-embedding-v4", "qwen3-rerank", "qwen3.5-asr-flash"];
	for (const id of no) assert.equal(isChatModelId(id), false, id);
	for (const id of ["auto", "qwen4-max", "glm-5.4", "kimi-k3.1-pro", "deepseek-v4.1-flash-1214"]) assert.equal(isChatModelId(id), true, id);
});

test("an unmeasured id claims nothing; a probed one claims what was measured", () => {
	const [plain] = liveRows(["qwen5-max"]);
	assert.deepEqual([plain.reasoning, plain.input], [false, ["text"]]);
	assert.match(plain.name, /unmeasured/);
	const [probed] = liveRows(["qwen5-max"], { "qwen5-max": { at: "2026-12-26", caps: {}, vision: true, efforts: ["low", "high"] } });
	assert.deepEqual([probed.reasoning, probed.input], [true, ["text", "image"]]);
	assert.deepEqual([probed.thinkingLevelMap.low, probed.thinkingLevelMap.medium], ["low", null]);
});

test("every curated row is complete", () => {
	for (const m of QTOOLS_MODELS) {
		assert.ok(m.type === "chat" && m.contextWindow > 0 && m.maxTokens > 0 && m.compat.thinkingFormat === "qwen", m.id);
	}
});
