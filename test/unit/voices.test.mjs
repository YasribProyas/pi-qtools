import assert from "node:assert/strict";
import { test } from "node:test";
import { completions, parseArgs } from "../../src/args.ts";
import { SPEECH_VOICE } from "../../src/constants.ts";
import { generateSpeech } from "../../src/media.ts";
import { exactVoice, resolveVoice, searchVoices, VOICES } from "../../src/voices.ts";
import { json, plan, stubFetch, tempDir } from "./helpers.mjs";

test("the list is whole: unique ids, every field filled, and the default is in it", () => {
	assert.equal(VOICES.length, 599);
	assert.equal(new Set(VOICES.map((v) => v.name)).size, 599);
	for (const v of VOICES) assert.match(v.about, /^((fe)?male )?\d+ · [a-z].* · .+ · (Chinese|English)/, v.name);
	assert.ok(VOICES.some((v) => v.id === SPEECH_VOICE));
});

test("search: every word counts, male is not female, and English speakers come first", () => {
	assert.ok(searchVoices("male").every((v) => v.about.startsWith("male")));
	assert.deepEqual(searchVoices("man"), searchVoices("male"));
	assert.equal(searchVoices("english").length, 10);
	assert.deepEqual(searchVoices("male news english").map((v) => v.name), ["loongjameszhao"]);
	assert.equal(searchVoices("").length, 599);
	assert.ok(VOICES.slice(0, 10).every((v) => v.about.includes("English")));
});

test("names become ids; descriptions list matches; unknown ids pass, for cloned voices", () => {
	assert.equal(resolveVoice("LoongRyanMa"), "qwen-audio-3.0-tts-plus-loongryanma");
	assert.equal(resolveVoice("qwen-audio-3.0-tts-plus-loongryanma"), "qwen-audio-3.0-tts-plus-loongryanma");
	assert.equal(resolveVoice("my-clone-123"), "my-clone-123");
	assert.equal(exactVoice("late-night"), undefined);
	assert.throws(() => resolveVoice("calm male"), /Matches \(10 of \d+\)/);
	assert.throws(() => resolveVoice("zzz"), /No voice matches/);
});

test("-v suggests voices, and may be left bare to open the list", () => {
	assert.equal(completions("speech", "hi -v ").length, 599);
	assert.deepEqual(completions("speech", "hi -v olivia").map((c) => c.value), ["hi -v loongolivialin "]);
	assert.deepEqual(parseArgs("speech", "hi there -v"), { prompt: "hi there", help: false, voice: "" });
});

test("a voice of another model gets an error that says so", async (t) => {
	stubFetch(t, () => json({ code: "InvalidParameter", message: "[cosyvoice:]Engine error [411]: TTS speak operation failed" }, 400));
	await assert.rejects(generateSpeech(plan, { text: "x", voice: "other", dir: tempDir() }), /"other" probably does not belong.*\/qvoice/s);
});
