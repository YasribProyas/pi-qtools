# qtools makeover implementation plan

> Executed natively in one session. Steps use checkbox syntax for tracking.

**Goal:** make qtools reliable from any active model, current with the plan, and pleasant to use.

**Architecture:** decision logic and network code live in `src/` modules with no pi *value* imports,
so they are tested with plain `node --test` and a stubbed `fetch`. Only the UI modules, tool
registration and the entry point touch pi.

**Tech stack:** TypeScript run by pi and by Node's type stripping; `node:test`; `tsc` for checks.

**Spec:** `docs/superpowers/specs/2026-12-26-qtools-makeover-design.md`

## Global constraints

- Existing tool, command and flag names do not change.
- `npm test` needs no install step; type-check and integration tests may.
- No runtime dependencies. No live Qwen calls in any test.
- A capability is "measured" only if someone measured it.

## Review focus

- Two pi processes in one directory must not both finish the same video job.
- A job or config file that is corrupt must not stop the extension loading.
- An aborted call must stop at once, including during a retry wait.
- A stream that ends without a final event must keep what it delivered.
- A prompt containing dashes ("a well-lit room - at night") must not be parsed as flags.

## Tasks

- [x] **1. Foundations:** `src/http.ts` (`request`, `readSse`, `sleep`, `QwenError`), `src/config.ts`
      (`createConfigStore`), `src/plan.ts` (`resolvePlan`, `pickModel`). Tests: `http`, `config`, `plan`.
- [x] **2. Calls:** `src/responses.ts` (`responsesCall`, `chatCall`), `src/output.ts` (`capOutput`,
      `toUsage`, `formatResponses`). Tests: `responses`, `output`.
- [x] **3. Media:** `src/args.ts`, `src/media.ts`, `src/jobs.ts`. Tests: `args`, `media`, `jobs`.
- [x] **4. Models:** `src/catalog.ts` live merge, `src/model-store.ts`, `src/probe.ts`, probe results
      in `src/capabilities.ts`. Tests: `catalog`, `caps`, `probe`.
- [x] **5. Surface:** `src/tools.ts`, `src/commands.ts`, `src/settings.ts`, `src/render.ts`, thin
      `extensions/qtools.ts`. Test: `test/integration.test.mjs` against real pi packages.
- [x] **6. Safety net and docs:** `tsconfig.json`, `.github/workflows/ci.yml`, README, CHANGELOG.
- [x] **7. Verify:** all tests, type-check, mock end-to-end run in real pi, model list comparison.
