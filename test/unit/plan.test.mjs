import assert from "node:assert/strict";
import { test } from "node:test";
import { createCaps } from "../../src/capabilities.ts";
import { activePlanModel, pickModel, resolvePlan } from "../../src/plan.ts";
import { context } from "./helpers.mjs";

const caps = createCaps();
const pick = (o) => pickModel({ caps, eligible: (id) => caps.capsFor(id).responses.web_search, what: "web search", available: [], ...o });
const images = (id) => caps.capsFor(id).responses.web_search_image;

test("another provider's model is never a candidate", () => {
	assert.equal(activePlanModel(context()), undefined);
	assert.equal(pick({ active: activePlanModel(context()) }), "qwen3.6-flash");
	const onPlan = context({ provider: "qwen-token-plan-individual", id: "qwen3.8-flash" });
	assert.equal(pick({ active: activePlanModel(onPlan) }), "qwen3.8-flash");
});

test("the logged-in plan is used, not the first registered one", async () => {
	const ctx = context({ keys: { "qwen-token-plan-cn": "cn" }, stored: ["qwen-token-plan-cn"] });
	assert.equal((await resolvePlan(ctx)).provider, "qwen-token-plan-cn");
});

test("a stored login beats a shared environment key", async () => {
	const ctx = context({ keys: { "qwen-token-plan-individual": "env", "qwen-token-plan": "team" }, stored: ["qwen-token-plan"] });
	assert.equal((await resolvePlan(ctx)).apiKey, "team");
});

test("the active plan wins, and pi's base URL is used for both API roots", async () => {
	const ctx = context({ provider: "qwen-token-plan", id: "qwen4-max", keys: { "qwen-token-plan": "t" }, stored: ["qwen-token-plan-individual"], baseUrls: { "qwen-token-plan": "https://h.test/compatible-mode/v1/" } });
	const plan = await resolvePlan(ctx);
	assert.equal(plan.baseUrl, "https://h.test/compatible-mode/v1");
	assert.equal(plan.origin, "https://h.test");
});

test("no login gives an instruction", async () => {
	await assert.rejects(resolvePlan(context()), /\/login/);
});

test("a requested model must exist and be capable", () => {
	const available = ["qwen3.8-flash", "glm-5.3"];
	assert.throws(() => pick({ requested: "qwen9", available }), /does not list a model called "qwen9".*qwen3\.8-flash/);
	assert.throws(() => pick({ requested: "glm-5.3", eligible: images, what: "image search", available }), /glm-5\.3 is not known to support image search.*qwen3\.8-flash/);
	assert.equal(pick({ requested: "glm-5.3", available }), "glm-5.3");
});

test("retired models are skipped in the fallback chain", () => {
	assert.equal(pick({ available: ["qwen3.7-plus", "qwen3.8-max"] }), "qwen3.7-plus");
});
