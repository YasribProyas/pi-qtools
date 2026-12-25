/** Watches background videos for one session: polls, saves the clip, reports once. */

import { isAbort } from "./http.ts";
import type { Job, JobStore } from "./jobs.ts";
import { saveMedia, waitForTask } from "./media.ts";
import type { Plan } from "./plan.ts";

export interface JobRunnerOptions {
	store: JobStore;
	owner: string;
	planFor: (provider: string) => Promise<Plan>;
	outDir: (job: Job) => string;
	onDone: (job: Job) => void;
	/** Called whenever the number of watched jobs or a status changes. */
	onChange?: (running: number) => void;
	intervalMs?: (n: number) => number;
}

export interface JobRunner {
	start(job: Omit<Job, "status" | "owner" | "heartbeat" | "submittedAt">): Job;
	/** Pick up unwatched jobs for a directory. Returns how many. */
	resume(cwd: string): number;
	/** Stop watching and leave the jobs for the next session. */
	stop(): void;
	/** Resolves when nothing is being watched. */
	idle(): Promise<void>;
}

export function createJobRunner(o: JobRunnerOptions): JobRunner {
	const ac = new AbortController();
	const watching = new Map<string, Promise<void>>();

	async function watch(job: Job): Promise<void> {
		let result: Pick<Job, "status" | "file" | "url" | "detail">;
		try {
			const plan = await o.planFor(job.provider);
			const state = await waitForTask(plan, job.taskId, {
				signal: ac.signal,
				intervalMs: o.intervalMs,
				onTick: () => {
					let mine = true;
					try {
						mine = o.store.beat(job.taskId, o.owner);
					} catch {
						/* a busy state file says nothing about the video */
					}
					// Another session took over, e.g. after this machine slept: leave it to them.
					if (!mine) throw new LostJob();
				},
			});
			if (state.status !== "SUCCEEDED" || !state.url) {
				result = { status: "failed", detail: state.detail ?? `task ended as ${state.status}` };
			} else {
				result = { status: "done", url: state.url };
				try {
					result.file = (await saveMedia(state.url, o.outDir(job), job.model, ac.signal)).path;
				} catch (err) {
					if (isAbort(err, ac.signal)) throw err;
					result.detail = `the clip is ready but could not be saved: ${(err as Error).message}`;
				}
			}
		} catch (err) {
			if (err instanceof LostJob || isAbort(err, ac.signal)) return;
			result = { status: "failed", detail: (err as Error).message };
		}
		if (o.store.finish(job.taskId, o.owner, result)) o.onDone({ ...job, ...result });
	}

	function track(job: Job): void {
		const run = watch(job)
			.catch(() => {
				/* the state file is unavailable; the job stays on disk for the next session */
			})
			.finally(() => {
				watching.delete(job.taskId);
				if (!ac.signal.aborted) o.onChange?.(watching.size);
			});
		watching.set(job.taskId, run);
		o.onChange?.(watching.size);
	}

	return {
		start(input) {
			const now = Date.now();
			const job: Job = { ...input, status: "running", submittedAt: now, owner: o.owner, heartbeat: now };
			o.store.add(job);
			track(job);
			return job;
		},
		resume(cwd) {
			const jobs = o.store.claim(cwd, o.owner).filter((j) => !watching.has(j.taskId));
			for (const job of jobs) track(job);
			return jobs.length;
		},
		stop() {
			ac.abort();
			o.store.release(o.owner);
		},
		idle: async () => {
			while (watching.size) await Promise.all(watching.values());
		},
	};
}

class LostJob extends Error {}
