import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createJobRunner } from "../../src/job-runner.ts";
import { createJobStore, HEARTBEAT_STALE_MS, JOB_LIFETIME_MS } from "../../src/jobs.ts";
import { json, plan, stubFetch, tempDir } from "./helpers.mjs";

const input = { taskId: "T1", provider: "p", model: "happyhorse-1.1-t2v", prompt: "a cat", cwd: "/proj" };
const running = (over = {}) => ({ ...input, status: "running", submittedAt: Date.now(), ...over });
function runner(store, dir, owner, done) {
	return createJobRunner({ store, owner, planFor: async () => plan, outDir: () => dir, onDone: (j) => done.push(j), intervalMs: () => 1 });
}
const succeed = (u) => (u.includes("/tasks/") ? json({ output: { task_status: "SUCCEEDED", video_url: "https://h/v.mp4" } }) : new Response("vid"));

test("a finished video is saved and reported once", async (t) => {
	stubFetch(t, succeed);
	const dir = tempDir();
	const store = createJobStore(join(dir, "jobs.json"));
	const done = [];
	const r = runner(store, dir, "A", done);
	r.start(input);
	await r.idle();
	assert.equal(done.length, 1);
	assert.ok(existsSync(done[0].file));
	assert.equal(store.list()[0].status, "done");
});

test("a restart picks the job up, only in the same directory", async (t) => {
	stubFetch(t, (u) => (u.includes("/tasks/") ? json({ output: { task_status: "RUNNING" } }) : new Response("")));
	const dir = tempDir();
	const store = createJobStore(join(dir, "jobs.json"));
	const first = runner(store, dir, "A", []);
	first.start(input);
	first.stop();
	await first.idle();
	assert.equal(store.list()[0].status, "running");
	stubFetch(t, succeed);
	const done = [];
	const second = runner(store, dir, "B", done);
	assert.equal(second.resume("/elsewhere"), 0);
	assert.equal(second.resume("/proj"), 1);
	await second.idle();
	assert.equal(done.length, 1);
});

test("two live sessions never watch the same job; a silent one is replaced", () => {
	let clock = Date.now();
	const store = createJobStore(join(tempDir(), "jobs.json"), () => clock);
	store.add(running({ owner: "A", heartbeat: clock }));
	assert.equal(store.claim("/proj", "B").length, 0);
	clock += HEARTBEAT_STALE_MS + 1;
	assert.equal(store.claim("/proj", "B").length, 1);
	assert.equal(store.beat("T1", "A"), false);
	assert.equal(store.finish("T1", "A", { status: "done" }), false);
	assert.equal(store.finish("T1", "B", { status: "done" }), true);
});

test("failures carry the service's reason", async (t) => {
	stubFetch(t, () => json({ output: { task_status: "FAILED", message: "image too small" } }));
	const dir = tempDir();
	const done = [];
	const r = runner(createJobStore(join(dir, "jobs.json")), dir, "A", done);
	r.start(input);
	await r.idle();
	assert.deepEqual([done[0].status, done[0].detail], ["failed", "image too small"]);
});

test("old jobs expire, and a damaged file reads as empty", () => {
	const file = join(tempDir(), "jobs.json");
	const store = createJobStore(file);
	store.add(running({ submittedAt: Date.now() - JOB_LIFETIME_MS - 1 }));
	assert.equal(store.claim("/proj", "A").length, 0);
	assert.equal(store.list()[0].status, "failed");
	writeFileSync(file, "{oops");
	assert.deepEqual(store.list(), []);
	assert.deepEqual(store.claim("/proj", "A"), []);
});
