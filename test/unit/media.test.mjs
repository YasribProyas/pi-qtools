import assert from "node:assert/strict";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { completions, helpText, parseArgs } from "../../src/args.ts";
import { generateImage, generateSpeech, imageSize, saveMedia, toImageUrl, videoBody, videoSize, waitForTask } from "../../src/media.ts";
import { json, plan, stubFetch, tempDir } from "./helpers.mjs";

const fast = { intervalMs: () => 0 };

test("results that finish together get separate files", async (t) => {
	stubFetch(t, (u) => new Response(u));
	const dir = tempDir();
	await Promise.all([1, 2, 3, 4].map((i) => saveMedia(`https://h/${i}.png?sig`, dir, "wan2.7-image")));
	assert.equal(readdirSync(dir).length, 4);
});

test("a throttled or broken status check does not abandon a paid video", async (t) => {
	const calls = stubFetch(t, (_u, _i, n) => {
		if (n === 1) return json({ message: "throttled" }, 429);
		if (n === 2) throw new TypeError("fetch failed");
		return json({ output: { task_status: n < 5 ? "RUNNING" : "SUCCEEDED", video_url: "https://v" } });
	});
	const state = await waitForTask(plan, "T", fast);
	assert.equal(state.url, "https://v");
	assert.equal(calls.length, 5);
});

test("a bad key ends the wait at once, and so does cancelling", async (t) => {
	const calls = stubFetch(t, () => json({ message: "bad key" }, 401));
	await assert.rejects(waitForTask(plan, "T", fast), /401.*bad key.*\/login/);
	assert.equal(calls.length, 1);
	const ac = new AbortController();
	setTimeout(() => ac.abort(), 20);
	const t0 = Date.now();
	await assert.rejects(waitForTask(plan, "T", { signal: ac.signal }), { name: "AbortError" });
	assert.ok(Date.now() - t0 < 500);
});

test("unknown models are refused before anything is sent", async (t) => {
	const calls = stubFetch(t, () => json({}));
	await assert.rejects(generateImage(plan, { prompt: "p", model: "wan9", cwd: "/" }), /"wan9" is not an image model.*wan2\.7-image/);
	assert.throws(() => videoBody({ prompt: "p", model: "sora", cwd: "/" }), /not a video model/);
	assert.equal(calls.length, 0);
});

test("image sizes accept x or * and are range checked", () => {
	assert.equal(imageSize("1024x768"), "1024*768");
	assert.equal(imageSize("2k"), "2K");
	assert.throws(() => imageSize("512x512"), /768x768/);
	assert.throws(() => imageSize("big"), /not a valid/);
});

test("image editing sends the picture before the text", async (t) => {
	const calls = stubFetch(t, () => json({ output: { choices: [{ message: { content: [{ image: "https://i" }] } }] } }));
	const r = await generateImage(plan, { prompt: "p", model: "wan2.7-image", image: "https://src", cwd: "/" });
	assert.deepEqual(calls[0].body.input.messages[0].content, [{ image: "https://src" }, { text: "p" }]);
	assert.deepEqual(r.urls, ["https://i"]);
});

test("pixel sizes become a resolution and the nearest ratio", () => {
	assert.deepEqual(videoSize("1280*720"), { resolution: "720P", ratio: "16:9" });
	assert.deepEqual(videoSize("1080x1920"), { resolution: "1080P", ratio: "9:16" });
	assert.deepEqual(videoSize("832*480"), { resolution: "480P", ratio: "16:9" });
	assert.deepEqual(videoSize("480p"), { resolution: "480P" });
	assert.throws(() => videoSize("huge"), /not a valid video size/);
});

test("video bodies: text, image switch, and required image", () => {
	const base = { prompt: "p", cwd: "/" };
	assert.deepEqual(videoBody({ ...base, model: "happyhorse-1.1-t2v" }).parameters, { resolution: "720P", ratio: "16:9", duration: 5 });
	const edited = videoBody({ ...base, model: "happyhorse-1.1-t2v", image: "https://i" });
	assert.equal(edited.model, "happyhorse-1.1-i2v");
	assert.deepEqual(edited.input.media, [{ type: "first_frame", url: "https://i" }]);
	assert.equal(edited.parameters.ratio, undefined);
	assert.equal(videoBody({ ...base, model: "wan3.0-video" }).input.media, undefined);
	assert.throws(() => videoBody({ ...base, model: "happyhorse-1.1-r2v" }), /needs an image/);
	assert.throws(() => videoBody({ ...base, model: "happyhorse-1.1-t2v", duration: 60 }), /3 to 15/);
});

test("local images: relative to the project, @ prefix, spaces, and clear refusals", () => {
	const dir = tempDir();
	writeFileSync(join(dir, "my cat.JPG"), "x");
	writeFileSync(join(dir, "notes.txt"), "x");
	assert.match(toImageUrl("my cat.JPG", dir), /^data:image\/jpeg;base64,/);
	assert.match(toImageUrl("@my cat.JPG", dir), /^data:image\/jpeg/);
	assert.throws(() => toImageUrl("nope.png", dir), /Image not found/);
	assert.throws(() => toImageUrl("notes.txt", dir), /not a supported image/);
	assert.throws(() => toImageUrl(".", dir), /Image not found/);
});

test("speech sends the documented request, including the required voice", async (t) => {
	const calls = stubFetch(t, (u) => (u.includes("SpeechSynthesizer") ? json({ output: { audio: { url: "https://h/a.mp3" } } }) : new Response("snd")));
	const dir = tempDir();
	const r = await generateSpeech(plan, { text: "hi", dir });
	assert.deepEqual(calls[0].body, { model: "qwen-audio-3.0-tts-plus", input: { text: "hi", voice: "longanhuan_v3.6", format: "mp3", sample_rate: 24000 } });
	assert.match(r.file.path, /\.mp3$/);
});

test("arguments: quotes, escapes, and prompts that contain dashes or apostrophes", () => {
	assert.deepEqual(parseArgs("image", `make it blue -i "my cat.png" -m wan2.7-image-pro`), { help: false, prompt: "make it blue", image: "my cat.png", model: "wan2.7-image-pro" });
	assert.equal(parseArgs("image", String.raw`x -i my\ cat.png`).image, "my cat.png");
	assert.equal(parseArgs("image", "a cat's hat - at night, --moody 'til dawn").prompt, "a cat's hat - at night, --moody 'til dawn");
	assert.equal(parseArgs("image", `a sign saying "hello"`).prompt, `a sign saying "hello"`);
	assert.equal(parseArgs("image", `"a red cat"`).prompt, "a red cat");
	assert.equal(parseArgs("video", "help").help, true);
	assert.equal(parseArgs("video", "a cry for help").help, false);
});

test("arguments: a misspelled model or missing value is an error, not prompt text", () => {
	assert.throws(() => parseArgs("image", "blue -m wan2.7-image-prox"), /"wan2\.7-image-prox" is not a valid model.*wan2\.7-image-pro/);
	assert.throws(() => parseArgs("image", "blue -m"), /-m needs a value/);
	assert.throws(() => parseArgs("video", "blue -r 2:1"), /not a valid ratio/);
});

test("completions keep what was typed and stay quiet during a prompt", () => {
	assert.equal(completions("image", "a red cat"), null);
	assert.ok(completions("image", "").some((c) => c.label === "-m"));
	assert.ok(completions("image", "cat -m ").every((c) => c.value.startsWith("cat -m ")));
	assert.deepEqual(completions("image", "cat -m wan2.7-image-p").map((c) => c.value), ["cat -m wan2.7-image-pro "]);
	assert.equal(completions("image", "cat -i "), null);
	for (const kind of ["image", "video", "speech"]) assert.match(helpText(kind, "/out", { imageModel: "a", videoModel: "b" }), /Saves to \/out/);
});
