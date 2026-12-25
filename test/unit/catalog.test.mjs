// pi REPLACES a provider's whole list with what refreshModels returns, so a merge that loses the
// baseline would delete every model pi knows about. Measured once: it did.
import assert from "node:assert/strict";
import { test } from "node:test";
import { liveRows, mergeCatalog, QTOOLS_MODELS, unprovenIds } from "../../src/catalog.ts";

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
	assert.deepEqual(liveRows(["glm-5.4"]).map((m) => m.id), ["glm-5.4"]);
});

// The Individual plan's real list on 2026-12-26. Guessing from names let decision-model and happywan
// into the picker, where every message failed with "url error, please check url".
const REAL_LIST = [
	"qwen3.7-max", "qwen3.7-plus", "qwen3.6-flash", "glm-5.2", "deepseek-v4-pro", "wan2.7-image", "wan2.7-image-pro",
	"qwen-audio-3.0-tts-plus", "deepseek-v4-flash-0731", "qwen3.8-max", "qwen-audio-3.0-realtime-plus", "deepseek-v4-pro-0813",
	"qwen3.8-flash", "deepseek-v4.1-flash", "glm-5.3", "auto", "wan3.0-video", "deepseek-v4.1-flash-1017", "qwen-image-3.0-pro",
	"qwen-audio-3.0-asr-flash", "qwen4-max", "decision-model", "glm-5.4", "happywan", "deepseek-v4.1-flash-1214",
];

test("only models known to chat are offered from the plan's real list", () => {
	assert.deepEqual(liveRows(REAL_LIST).map((m) => m.id), ["auto", "glm-5.4", "deepseek-v4.1-flash-1214"]);
});

test("an unknown id waits for a probe, whatever its name looks like", () => {
	const at = "2026-12-26";
	assert.deepEqual(liveRows(["qwen5-max", "surprise"]), []);
	assert.deepEqual(unprovenIds(["auto", "qwen5-max", "wan2.7-image", "surprise"]), ["qwen5-max", "surprise"]);
	const [probed] = liveRows(["qwen5-max"], { "qwen5-max": { at, caps: {}, vision: true, efforts: ["low", "high"] } });
	assert.deepEqual([probed.reasoning, probed.input], [true, ["text", "image"]]);
	assert.deepEqual([probed.thinkingLevelMap.low, probed.thinkingLevelMap.medium], ["low", null]);
	const refused = { surprise: { at, caps: {}, chat: false } };
	assert.deepEqual(liveRows(["surprise"], refused), []);
	assert.deepEqual(unprovenIds(["surprise"], refused), []);
});

test("every curated row is complete", () => {
	for (const m of QTOOLS_MODELS) {
		assert.ok(m.type === "chat" && m.contextWindow > 0 && m.maxTokens > 0 && m.compat.thinkingFormat === "qwen", m.id);
	}
});
