/**
 * Background video jobs. They live in one JSON file so a restart does not lose a paid render. A
 * job is watched by one session at a time: the watcher renews a heartbeat, and another session may
 * take over only once that has gone quiet.
 */

import { readJson, withLock, writeJson } from "./files.ts";

export interface Job {
	taskId: string;
	provider: string;
	model: string;
	prompt: string;
	/** Directory pi ran in; the clip is saved under it, and only sessions there resume the job. */
	cwd: string;
	submittedAt: number;
	status: "running" | "done" | "failed";
	owner?: string;
	heartbeat?: number;
	file?: string;
	url?: string;
	detail?: string;
}

/** Watchers check at most every 15s, so a minute of silence means the session is gone. */
export const HEARTBEAT_STALE_MS = 60_000;
/** Task ids and result URLs are only valid for a day. */
export const JOB_LIFETIME_MS = 24 * 60 * 60_000;
const KEEP_FINISHED = 30;

export interface JobStore {
	list(): Job[];
	add(job: Job): void;
	/** Take over this directory's unwatched jobs. */
	claim(cwd: string, owner: string): Job[];
	/** Renew the watch. False when another session now owns the job. */
	beat(taskId: string, owner: string): boolean;
	/** Record the outcome. False when another session now owns the job. */
	finish(taskId: string, owner: string, result: Pick<Job, "status" | "file" | "url" | "detail">): boolean;
	/** Let other sessions take over at once. */
	release(owner: string): void;
}

export function createJobStore(path: string, now: () => number = Date.now): JobStore {
	function read(): Job[] {
		try {
			const jobs = readJson<{ jobs?: Job[] }>(path)?.jobs;
			return Array.isArray(jobs) ? jobs.filter((j) => typeof j?.taskId === "string" && typeof j.cwd === "string") : [];
		} catch {
			return []; // a damaged list must not stop pi from starting
		}
	}
	function edit<T>(change: (jobs: Job[]) => T): T {
		return withLock(path, () => {
			const jobs = read();
			const result = change(jobs);
			const finished = jobs.filter((j) => j.status !== "running").slice(-KEEP_FINISHED);
			writeJson(path, { jobs: jobs.filter((j) => j.status === "running" || finished.includes(j)) });
			return result;
		});
	}
	const owned = (jobs: Job[], id: string, owner: string) => jobs.find((j) => j.taskId === id && j.owner === owner && j.status === "running");

	return {
		list: read,
		add: (job) => edit((jobs) => void jobs.push(job)),
		claim: (cwd, owner) => {
			if (!read().some((j) => j.status === "running")) return [];
			return edit((jobs) => {
				const mine: Job[] = [];
				for (const job of jobs) {
					if (job.status !== "running") continue;
					if (now() - job.submittedAt > JOB_LIFETIME_MS) {
						job.status = "failed";
						job.detail = "expired before it could be collected";
						continue;
					}
					const watched = job.owner && now() - (job.heartbeat ?? 0) < HEARTBEAT_STALE_MS;
					if (job.cwd !== cwd || watched) continue;
					job.owner = owner;
					job.heartbeat = now();
					mine.push({ ...job });
				}
				return mine;
			});
		},
		beat: (id, owner) =>
			edit((jobs) => {
				const job = owned(jobs, id, owner);
				if (job) job.heartbeat = now();
				return Boolean(job);
			}),
		finish: (id, owner, result) =>
			edit((jobs) => {
				const job = owned(jobs, id, owner);
				if (job) Object.assign(job, result, { owner: undefined, heartbeat: undefined });
				return Boolean(job);
			}),
		release: (owner) => {
			if (!read().some((j) => j.owner === owner)) return;
			edit((jobs) => {
				for (const job of jobs) if (job.owner === owner) job.owner = job.heartbeat = undefined;
			});
		},
	};
}
