// The whole extension against the real pi packages, with only the network and the session faked.
//   npm install && npm run test:integration
import assert from "node:assert/strict";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { json, sse, stubFetch, tempDir } from "../unit/helpers.mjs";

const agentDir = tempDir();
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_OFFLINE = "1";
const pkg = await import("@earendil-works/pi-coding-agent");
pkg.initTheme("dark");
const { getThemeByName } = pkg;
const extension = (await import("../../extensions/qtools.ts")).default;

const PLAN = "qwen-token-plan-individual";
const theme = getThemeByName?.("dark") ?? { fg: (_c, s) => s, bold: (s) => s, bg: (_c, s) => s };

function load({ mode = "tui", provider = "anthropic", id = "claude-opus-5-6" } = {}) {
	const tools = {}, commands = {}, events = {}, providers = {};
	const log = { notes: [], entries: [], messages: [], usage: [], status: [], confirms: [] };
	extension({
		registerProvider: (n, c) => (providers[n] = c),
		registerTool: (t) => (tools[t.name] = t),
		registerCommand: (n, c) => (commands[n] = c),
		registerEntryRenderer: (n, r) => (log.entryRenderer = r),
		registerMessageRenderer: (n, r) => (log.messageRenderer = r),
		on: (n, h) => (events[n] = h),
		appendEntry: (type, data) => log.entries.push(data),
		appendUsage: (u) => log.usage.push(u),
		sendMessage: (m, o) => log.messages.push([m, o]),
	});
	const cwd = tempDir();
	const listed = ["qwen3.6-flash", "qwen3.8-flash", "qwen3.8-max", "qwen3.7-plus", "glm-5.3"];
	const ctx = {
		cwd, mode, hasUI: mode === "tui", model: { id, provider },
		ui: {
			notify: (m, l) => log.notes.push([l, m]),
			setStatus: (k, v) => log.status.push([k, v]),
			confirm: async (...a) => (log.confirms.push(a), false),
		},
		modelRegistry: {
			getAll: () => listed.map((m) => ({ id: m, provider: PLAN, input: m.startsWith("glm") ? ["text"] : ["text", "image"] })),
			getProvider: () => ({ baseUrl: "https://q.test/compatible-mode/v1" }),
			getApiKeyForProvider: async (p) => (p === PLAN ? "secret" : undefined),
			getProviderAuthStatus: () => ({ source: "stored" }),
			refresh: async () => {},
		},
	};
	const run = (name, params, signal) => tools[name].execute("1", params, signal, () => {}, ctx);
	const start = () => events.session_start({ reason: "startup" }, ctx);
	return { tools, commands, events, providers, log, ctx, run, start };
}
const until = async (check) => { for (let i = 0; i < 400 && !check(); i++) await new Promise((r) => setTimeout(r, 25)); assert.ok(check(), "timed out waiting"); };
const draw = (c) => c.render(100).join("\n");
const rc = (over = {}) => ({ state: {}, showImages: true, isError: false, keyHint: (_k, t) => t, ...over });
const answer = () => sse([{ type: "response.completed", response: { output: [{ type: "web_search_call", action: { query: "q", sources: [{ url: "https://s" }] } }, { type: "message", content: [{ text: "fact" }] }], usage: { input_tokens: 61000, output_tokens: 900 } } }]);

test("every existing tool and command name is still there", () => {
	const { tools, commands } = load();
	for (const n of ["web_search", "web_extractor", "code_interpreter", "image_search", "reverse_image_search", "deep_search", "generate_image", "generate_video", "look_at_image", "decide", "generate_speech", "video_status"]) assert.ok(tools[`qwen_${n}`], n);
	for (const n of ["qimage", "qvideo", "qspeak", "qvoice", "qtools-config", "qtools-jobs", "qtools-probe"]) assert.ok(commands[n], n);
});

test("from Claude, a search runs on a plan model with the plan's key, and reports usage", async (t) => {
	const calls = stubFetch(t, answer);
	const { run, tools } = load();
	const r = await run("qwen_web_search", { query: "q" });
	assert.equal(calls[0].body.model, "qwen3.6-flash");
	assert.equal(calls[0].headers.Authorization, "Bearer secret");
	assert.equal(r.usage.totalTokens, 61900);
	const collapsed = draw(tools.qwen_web_search.renderResult(r, { expanded: false, isPartial: false }, theme, rc()));
	assert.match(collapsed, /1 source.*qwen3\.6-flash.*62k tokens/);
	assert.doesNotMatch(collapsed, /fact/);
	assert.match(draw(tools.qwen_web_search.renderResult(r, { expanded: true, isPartial: false }, theme, rc())), /fact/);
	assert.match(draw(tools.qwen_web_search.renderCall({ query: "cats" }, theme, rc())), /cats/);
	draw(tools.qwen_web_search.renderCall(undefined, theme, rc()));
});

test("a page dump is capped", async (t) => {
	stubFetch(t, () => json({ output: [{ type: "web_extractor_call", urls: ["https://s"], output: "x".repeat(200_000) }, { type: "message", content: [{ text: "gist" }] }] }));
	const r = await load().run("qwen_web_extractor", { urls: ["https://s"], goal: "g" });
	assert.ok(r.content[0].text.length < 53_000);
	assert.match(r.content[0].text, /^gist/);
});

test("text-only active model: image questions go to a model that can see", async (t) => {
	const calls = stubFetch(t, () => sse([{ choices: [{ delta: { content: "a cat" } }] }]));
	const app = load({ provider: PLAN, id: "glm-5.3" });
	writeFileSync(join(app.ctx.cwd, "cat.png"), "x");
	const r = await app.run("qwen_look_at_image", { images: ["cat.png"], question: "what?" });
	assert.equal(calls[0].body.model, "qwen3.6-flash");
	assert.match(calls[0].body.messages[0].content[0].image_url.url, /^data:image\/png/);
	assert.match(r.content[0].text, /a cat/);
});

test("images: four results make four files, and a failed download keeps the others", async (t) => {
	stubFetch(t, (u) => u.includes("/generation") ? json({ output: { choices: [1, 2, 3, 4].map((i) => ({ message: { content: [{ image: `https://h/${i}.png` }] } })) } }) : u.endsWith("4.png") ? json({}, 404) : new Response("img"));
	const { run, ctx, tools } = load();
	const r = await run("qwen_generate_image", { prompt: "p", save: true, size: "1024x1024" });
	assert.equal(readdirSync(join(ctx.cwd, "out/qtools")).length, 3);
	assert.match(r.content[0].text, /Could not download/);
	draw(tools.qwen_generate_image.renderResult(r, { expanded: false, isPartial: false }, theme, rc()));
});

test("/qimage: errors are shown, results stay out of the model's context", async (t) => {
	stubFetch(t, (u) => (u.includes("/generation") ? json({ output: { choices: [{ message: { content: [{ image: "https://h/1.png" }] } }] }, usage: { input_tokens: 5, output_tokens: 1 } }) : new Response("img")));
	const { commands, log, ctx } = load();
	await commands.qimage.handler("blue -m wan2.7-imag", ctx);
	assert.match(log.notes[0][1], /not a valid model/);
	await commands.qimage.handler("a blue cat", ctx);
	assert.equal(log.messages.length, 0);
	assert.ok(existsSync(log.entries[0].files[0].path));
	assert.equal(log.usage[0].usage.totalTokens, 6);
	assert.match(draw(log.entryRenderer({ data: log.entries[0] }, {}, theme)), /a blue cat/);
	assert.equal(log.status.at(-1)[1], undefined);
});

test("video: returns at once in a session, then announces without starting a turn", { timeout: 20_000 }, async (t) => {
	const calls = stubFetch(t, (u) => (u.includes("video-synthesis") ? json({ output: { task_id: "T1" } }) : u.includes("/tasks/") ? json({ output: { task_status: "SUCCEEDED", video_url: "https://h/v.mp4" } }) : new Response("vid")));
	const { run, start, log, events, ctx } = load();
	start();
	const r = await run("qwen_generate_video", { prompt: "p" });
	assert.match(r.content[0].text, /background/);
	assert.deepEqual(calls[0].body.parameters, { resolution: "720P", ratio: "16:9", duration: 5 });
	await until(() => log.messages.length);
	const [message, options] = log.messages[0];
	assert.match(message.content, /Video ready: .*\.mp4/);
	assert.deepEqual(options, { triggerTurn: false });
	draw(log.messageRenderer(message, {}, theme));
	assert.match((await run("qwen_video_status", {})).content[0].text, /done/);
	events.session_shutdown({}, ctx);
});

test("video: in print mode the call waits, and a failed task is an error", { timeout: 20_000 }, async (t) => {
	stubFetch(t, (u) => (u.includes("video-synthesis") ? json({ output: { task_id: "T2" } }) : json({ output: { task_status: "FAILED", message: "image too small" } })));
	const { run, start } = load({ mode: "print" });
	start();
	await assert.rejects(run("qwen_generate_video", { prompt: "p" }), /T2 ended as FAILED: image too small/);
});

test("probing asks first and sends nothing when declined", async (t) => {
	const calls = stubFetch(t, () => json({ data: [{ id: "qwen9-max" }, { id: "wan2.7-image" }, { id: "qwen3.8-max" }] }));
	const { commands, log, ctx } = load();
	await commands["qtools-probe"].handler("", ctx);
	assert.equal(calls.length, 1);
	assert.match(log.confirms[0].join(" "), /Probe 1 model.*qwen9-max.*about 14 short requests/s);
});

test("catalog: live additions are merged, and pi's list is never emptied", async () => {
	const { providers } = load();
	const refresh = (models) => providers[PLAN].refreshModels({ stored: models && { models } });
	assert.equal(await refresh(undefined), undefined);
	assert.equal(await refresh([{ id: "qwen3.8-max" }]), undefined, "an unknown live id is not offered");
	(await import("../../src/model-store.ts")).createModelStore(agentDir).setProbe("qwen9-max", { at: "2026-12-26", chat: true, caps: {} });
	const merged = await load().providers[PLAN].refreshModels({ stored: { models: [{ id: "qwen3.8-max" }] } });
	assert.deepEqual(merged.map((m) => m.id), ["qwen3.8-max", "qwen9-max"]);
	assert.equal(await providers["qwen-token-plan-cn"].refreshModels({ stored: { models: [{ id: "a" }] } }), undefined);
});

test("search injection: plan models only, and a wrong guess heals itself", () => {
	const { events, log, ctx } = load({ provider: PLAN, id: "qwen9-max" });
	const send = (model) => events.before_provider_request({ payload: { model } }, ctx);
	assert.equal(send("qwen9-max").enable_search, true);
	assert.equal(send("glm-5.3"), undefined);
	events.message_end({ message: { role: "assistant", stopReason: "error", provider: PLAN, model: "qwen9-max", errorMessage: "400 does not support enable_search" } }, ctx);
	assert.equal(send("qwen9-max"), undefined);
	assert.equal(log.notes.length, 1);
	const claude = load();
	assert.equal(claude.events.before_provider_request({ payload: { model: "qwen3.8-max" } }, claude.ctx), undefined);
});

test("the settings panel draws, and changing a value updates the file", async () => {
	const { commands, ctx } = load({ provider: PLAN, id: "qwen3.8-max" });
	let panel;
	ctx.ui.custom = async (make) => (panel = make({ requestRender() {} }, theme, {}, () => {}));
	await commands["qtools-config"].handler("", ctx);
	assert.match(draw(panel), /Main-loop web search/);
	panel.handleInput("\r");
	assert.match(draw(panel), /max/);
	const config = JSON.parse((await import("node:fs")).readFileSync(join(agentDir, "qtools.json"), "utf8"));
	assert.equal(config.searchMode, "max");
});

test("voices: pick a default by searching, use it, and choose another for one call", async (t) => {
	const calls = stubFetch(t, (u) => (u.includes("SpeechSynthesizer") ? json({ output: { audio: { url: "https://h/a.mp3" } } }) : new Response("snd")));
	const said = () => calls.filter((c) => c.body?.input).at(-1).body.input.voice;
	const { commands, ctx, log, run } = load();
	const keys = (...typed) => (ctx.ui.custom = (make) => new Promise((done) => {
		const picker = make({ requestRender() {} }, theme, {}, done);
		draw(picker);
		for (const k of typed) picker.handleInput(k);
	}));
	keys(..."olivia", "\r");
	await commands.qvoice.handler("", ctx);
	await commands.qspeak.handler("hello there", ctx);
	assert.equal(said(), "qwen-audio-3.0-tts-plus-loongolivialin");
	assert.match(log.entries.at(-1).title, /^loongolivialin: hello there/);
	keys("\x1b[B", "\r");
	await commands.qspeak.handler("hello -v main", ctx);
	assert.equal(said(), "longanlufeng");
	const before = calls.length;
	keys("\x1b");
	await commands.qspeak.handler("hello -v", ctx);
	assert.equal(calls.length, before, "cancelling sends nothing");
	await run("qwen_generate_speech", { text: "x" });
	assert.equal(said(), "qwen-audio-3.0-tts-plus-loongolivialin");
	await assert.rejects(run("qwen_generate_speech", { text: "x", voice: "male english news" }), /loongjameszhao/);
	assert.equal(calls.filter((c) => c.body?.input).length, 3);
});

test("qwen_decide: one answer shows in the collapsed row, and a dropped one is flagged", async (t) => {
	const calls = stubFetch(t, () => json({ answers: { spam: { type: "noul", noul: 0.98 } }, usage: { input_tokens: 40 } }));
	const { run, tools } = load();
	const ask = (...ids) => run("qwen_decide", { input: "buy now", questions: ids.map((id) => ({ id, type: "yes_no", question: "Is it spam?" })) });
	const r = await ask("spam");
	assert.equal(calls[0].url, "https://q.test/compatible-mode/v1/systemone");
	assert.match(draw(tools.qwen_decide.renderResult(r, { expanded: false, isPartial: false }, theme, rc())), /yes 98% · decision-model · 40 tokens/);
	draw(tools.qwen_decide.renderCall({ questions: [undefined] }, theme, rc()));
	assert.match((await ask("spam", "ad")).content[0].text, /no answer for: ad/);
});
