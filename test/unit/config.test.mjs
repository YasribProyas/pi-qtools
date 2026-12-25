import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createConfigStore, DEFAULTS } from "../../src/config.ts";
import { tempDir } from "./helpers.mjs";

const setup = (content, name = "qtools.json") => {
	const dir = tempDir();
	if (content !== undefined) writeFileSync(join(dir, name), typeof content === "string" ? content : JSON.stringify(content));
	const store = createConfigStore(dir);
	store.load();
	return { dir, store, disk: () => JSON.parse(readFileSync(join(dir, "qtools.json"), "utf8")) };
};

test("the old expensive default does not survive in an unversioned file", () => {
	const { store } = setup({ searchMode: "max", fallbackModel: "qwen3.7-max" });
	assert.equal(store.get().fallbackModel, "qwen3.6-flash");
	assert.equal(store.get().searchMode, "max");
});

test("a deliberate choice of the same model is kept", () => {
	const { dir, store } = setup();
	store.update({ fallbackModel: "qwen3.7-max" });
	const again = createConfigStore(dir);
	again.load();
	assert.equal(again.get().fallbackModel, "qwen3.7-max");
});

test("only differences from the defaults are written", () => {
	const { store, disk } = setup();
	store.update({ searchMode: "off", imageModel: DEFAULTS.imageModel });
	assert.deepEqual(disk(), { version: 2, searchMode: "off" });
});

test("two sessions do not undo each other", () => {
	const { dir, store } = setup();
	const other = createConfigStore(dir);
	other.load();
	store.update({ searchMode: "off" });
	other.update((c) => ({ searchBlocklist: [...c.searchBlocklist, "x"] }));
	assert.equal(other.get().searchMode, "off");
	store.load();
	assert.deepEqual(store.get().searchBlocklist, ["x"]);
});

test("a damaged file means defaults, and is kept when saving", () => {
	const { dir, store } = setup("{nope");
	assert.deepEqual(store.get(), DEFAULTS);
	assert.match(store.error(), /could not be read/);
	store.update({ searchMode: "max" });
	assert.ok(existsSync(join(dir, "qtools.json.damaged")));
	assert.equal(store.get().searchMode, "max");
});

test("invalid values fall back one by one, and the legacy filename is read", () => {
	const { store } = setup({ searchMode: "warp", videoModel: "nope", showReasoning: true }, "qwen-tools.json");
	assert.equal(store.get().searchMode, "turbo");
	assert.equal(store.get().videoModel, DEFAULTS.videoModel);
	assert.equal(store.get().showReasoning, true);
});
