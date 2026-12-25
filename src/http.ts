/**
 * Network primitives shared by every Qwen call: typed errors, cancellable waits, a bounded
 * retry policy and an SSE reader with an idle limit. Imports nothing, so it is tested with a
 * stubbed `fetch` and no pi install.
 */

export class QwenError extends Error {
	readonly status: number | undefined;
	readonly code: string | undefined;
	constructor(message: string, options: { status?: number; code?: string; cause?: unknown } = {}) {
		super(message, options.cause === undefined ? undefined : { cause: options.cause });
		this.name = "QwenError";
		this.status = options.status;
		this.code = options.code;
	}
}

/** Codes this module raises itself, as opposed to codes relayed from the service. */
export const TIMEOUT_CODE = "qtools_timeout";

export function isAbort(err: unknown, signal?: AbortSignal): boolean {
	return Boolean(signal?.aborted) || (err as { name?: string } | undefined)?.name === "AbortError";
}

function abortReason(signal: AbortSignal): Error {
	return signal.reason instanceof Error ? signal.reason : new DOMException("Cancelled", "AbortError");
}

/** A wait that ends the moment the signal fires, so cancelling never sits out a poll interval. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(abortReason(signal));
		const onAbort = () => {
			clearTimeout(timer);
			reject(abortReason(signal!));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * Pull a message out of the error shapes this gateway really returns: OpenAI style, DashScope
 * style, an SSE frame ("data: {...}") on a non-streaming status, and JSON encoded twice.
 */
export function parseError(raw: string): { message: string; code?: string } {
	let value: unknown = raw.trim().replace(/^data:\s*/, "");
	for (let i = 0; i < 2 && typeof value === "string"; i++) {
		try {
			value = JSON.parse(value);
		} catch {
			break;
		}
	}
	if (value && typeof value === "object") {
		const body = value as { error?: unknown; message?: unknown; code?: unknown };
		const inner = (body.error && typeof body.error === "object" ? body.error : body) as {
			message?: unknown;
			code?: unknown;
		};
		const code = typeof inner.code === "string" ? inner.code : undefined;
		if (typeof inner.message === "string" && inner.message) return { message: inner.message, code };
		if (typeof body.error === "string") return { message: body.error, code };
		if (code) return { message: code, code };
	}
	const text = typeof value === "string" ? value : raw;
	return { message: text.slice(0, 400) || "no detail in the response" };
}

/**
 * - `idempotent`: reads. Retries throttling, gateway errors and network failures.
 * - `throttled`: billed submits. Retries 429 and 529 only, because after a gateway error the work may
 *   already have been accepted and a second submit would be billed twice.
 */
export type RetryPolicy = "idempotent" | "throttled" | "none";

export interface RequestOptions {
	method?: string;
	headers?: Record<string, string>;
	body?: unknown;
	signal?: AbortSignal;
	/** Limit for receiving the response headers. */
	timeoutMs?: number;
	retry?: RetryPolicy;
	/** Names the call in error messages, e.g. "web search". */
	what?: string;
	/** Base wait between attempts; tests set 0. */
	backoffMs?: number;
}

const MAX_RETRIES = 2;
const MAX_RETRY_AFTER_MS = 30_000;

function shouldRetry(status: number, policy: RetryPolicy): boolean {
	if (policy === "none") return false;
	if (status === 429 || status === 529) return true; // throttled, or overloaded: not accepted
	return policy === "idempotent" && (status === 502 || status === 503);
}

function retryDelay(res: Response | undefined, attempt: number, base: number): number {
	const header = Number(res?.headers.get("retry-after"));
	if (Number.isFinite(header) && header > 0) return Math.min(header * 1000, MAX_RETRY_AFTER_MS);
	return base * 2 ** attempt;
}

/** fetch with a header timeout, the retry policy above, and readable errors for non-2xx. */
export async function request(url: string, options: RequestOptions = {}): Promise<Response> {
	const { retry = "none", what = "request", backoffMs = 1500, timeoutMs = 60_000, signal } = options;
	for (let attempt = 0; ; attempt++) {
		if (signal?.aborted) throw abortReason(signal);
		const timer = new AbortController();
		const timeout = setTimeout(() => timer.abort(), timeoutMs);
		let res: Response;
		try {
			res = await fetch(url, {
				method: options.method ?? "GET",
				headers: {
					...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
					...options.headers,
				},
				body: options.body === undefined ? undefined : JSON.stringify(options.body),
				signal: signal ? AbortSignal.any([signal, timer.signal]) : timer.signal,
			});
		} catch (err) {
			clearTimeout(timeout);
			if (signal?.aborted) throw abortReason(signal);
			if (timer.signal.aborted) {
				throw new QwenError(`Qwen ${what}: no response within ${Math.round(timeoutMs / 1000)}s.`, {
					code: TIMEOUT_CODE,
				});
			}
			if (retry === "idempotent" && attempt < MAX_RETRIES) {
				await sleep(retryDelay(undefined, attempt, backoffMs), signal);
				continue;
			}
			const cause = (err as { cause?: { message?: string } })?.cause?.message;
			throw new QwenError(`Qwen ${what}: network error (${cause ?? (err as Error)?.message ?? err}).`, { cause: err });
		}
		clearTimeout(timeout);
		if (res.ok) return res;
		if (shouldRetry(res.status, retry) && attempt < MAX_RETRIES) {
			await res.body?.cancel().catch(() => {});
			await sleep(retryDelay(res, attempt, backoffMs), signal);
			continue;
		}
		const detail = parseError(await res.text().catch(() => ""));
		const hint =
			res.status === 401 || res.status === 403
				? " Check the plan login with /login."
				: res.status === 504
					? " The service gave up; try a narrower request."
					: "";
		throw new QwenError(`Qwen ${what} failed (${res.status}): ${detail.message}${hint}`, {
			status: res.status,
			code: detail.code,
		});
	}
}

/** request() for JSON bodies. The timeout covers reading the body as well. */
export async function requestJson(url: string, options: RequestOptions = {}): Promise<any> {
	const bodyLimit = AbortSignal.timeout((options.timeoutMs ?? 60_000) + 5_000);
	const res = await request(url, options);
	const raw = await withLimit(res.text(), bodyLimit, options.what ?? "request");
	try {
		return JSON.parse(raw);
	} catch {
		throw new QwenError(`Qwen ${options.what ?? "request"} returned something that is not JSON: ${raw.slice(0, 200)}`, {
			status: res.status,
		});
	}
}

function withLimit<T>(work: Promise<T>, limit: AbortSignal, what: string): Promise<T> {
	return new Promise((resolve, reject) => {
		const stop = () => reject(new QwenError(`Qwen ${what}: the response stalled.`, { code: TIMEOUT_CODE }));
		if (limit.aborted) return stop();
		limit.addEventListener("abort", stop, { once: true });
		work.then(resolve, reject).finally(() => limit.removeEventListener("abort", stop));
	});
}

export interface SseLimits {
	/** Longest silence allowed between chunks. */
	idleMs: number;
	/** Date.now() value after which the stream is abandoned. */
	deadline: number;
	signal?: AbortSignal;
}

/**
 * Parsed `data:` payloads from an SSE body. Raises a TIMEOUT_CODE error on silence or at the
 * deadline, so the caller can keep what already arrived.
 */
export async function* readSse(body: ReadableStream<Uint8Array>, limits: SseLimits): AsyncGenerator<any> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	const parse = (line: string): any => {
		const trimmed = line.trim();
		if (!trimmed.startsWith("data:")) return undefined;
		const data = trimmed.slice(5).trim();
		if (!data || data === "[DONE]") return undefined;
		try {
			return JSON.parse(data);
		} catch {
			return undefined;
		}
	};
	try {
		while (true) {
			const wait = Math.min(limits.idleMs, limits.deadline - Date.now());
			const chunk = await readWithin(reader, wait, limits.signal);
			buffer += chunk.done ? decoder.decode() : decoder.decode(chunk.value, { stream: true });
			const lines = buffer.split("\n");
			buffer = chunk.done ? "" : (lines.pop() ?? "");
			for (const line of lines) {
				const value = parse(line);
				if (value !== undefined) yield value;
			}
			if (chunk.done) return;
		}
	} finally {
		// Not awaited: a stalled connection may never settle its cancel.
		reader.cancel().catch(() => {});
	}
}

function readWithin(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	ms: number,
	signal?: AbortSignal,
): Promise<{ done: boolean; value?: Uint8Array }> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(abortReason(signal));
		const finish = (fn: () => void) => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			fn();
		};
		const onAbort = () => finish(() => reject(abortReason(signal!)));
		const timer = setTimeout(
			() => finish(() => reject(new QwenError("The stream stopped sending data.", { code: TIMEOUT_CODE }))),
			Math.max(0, ms),
		);
		signal?.addEventListener("abort", onAbort, { once: true });
		reader.read().then(
			(r) => finish(() => resolve(r)),
			(e) => finish(() => reject(e)),
		);
	});
}
