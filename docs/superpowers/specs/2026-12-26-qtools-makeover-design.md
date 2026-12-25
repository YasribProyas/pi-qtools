# qtools makeover: design

**Why.** The measurements of the Qwen Token Plan are good; the code around them is brittle and
the model data is an October snapshot. The goal is a tool that can be trusted from any active
model. Approved in conversation on 2026-12-26, in this order.

**Goals**

1. Fix the reproduced bugs, each pinned by a test.
2. Split the 1,690-line extension into modules; tests and type-checks on every push.
3. Replace the frozen model list with the plan's live one, plus `/qtools-probe`.
4. Compact results, inline image previews, token accounting, background video that survives restarts.
5. New capabilities: image understanding first, speech last.

**Non-goals.** Realtime voice, ASR, publishing a release, changing pi itself.

**Anti-goals.** Renaming a tool or command. Spending quota without being asked. Assuming a
capability nobody measured (the glm-5.3 lesson).

## Behaviour

- **Model and plan.** Side calls only ever use a plan model. The active model is a candidate only
  when its provider is a `qwen-token-plan*` one. The provider is the active one, else the plan
  with a stored login, else any plan with a key, Individual before Team, international before China.
- **Bad input is an error.** Unknown or incapable `model`, unknown flag value, bad size, missing
  prompt: a message naming the valid choices, and no request is sent.
- **Command arguments** accept quotes and backslash-escaped spaces.
- **Requests.** `/responses` streams. No data for 150s, or 285s overall (the gateway cuts at 300s),
  ends the call; anything already received is returned and labelled partial. 429/502/503 are
  retried twice, honouring `Retry-After`. Billed media submits are retried on 429 only. Task
  polling tolerates transient failures and cancels at once.
- **Output** is capped at 50KB / 2000 lines with the answer first; the full text goes to a temp file.
- **Usage** is returned on every tool result, and recorded with `pi.appendUsage` for commands.
- **Config** stores only values that differ from defaults, so new defaults reach existing users. An
  unversioned file whose fallback is the old default `qwen3.7-max` moves to the new default.
- **Model overlay.** pi's list always wins. Ids the live `/models` route serves and pi lacks are
  added using a curated row, a probe result, or else a conservative row (text only, no reasoning
  controls). Nothing is added that the live list does not contain. The last live list is cached.
- **`/qtools-probe`** measures unmeasured live chat models after a confirmation that states the
  request count. Only definite answers are stored; a throttle or timeout stays "unknown".
- **Video** runs in the background when pi is interactive, and blocks in print/JSON mode or with
  `wait: true`. Jobs are stored on disk, resumed at session start in the same directory, and
  announced when done. `qwen_video_status` and `/qtools-jobs` list and check them.
- **Video parameters** are `resolution`, `ratio` and `duration`, as documented for the plan. `-s WxH`
  is still accepted and is translated.
- **Images** are previewed inline in the terminal. The model gets the path and URL, not the pixels.
- **New tools:** `qwen_look_at_image`, `qwen_generate_speech`, `qwen_video_status`.
  **New commands:** `/qspeak`, `/qtools-jobs`, `/qtools-probe`. **New video model:** `wan3.0-video`.

## Approaches considered

- **Incremental rebuild behind the same names (chosen).** Keeps the measured tables and daily use intact.
- Patch the bugs in place: fastest, but the single file stays untestable.
- Rewrite on pi's native image/classifier provider API: attractive, but it covers images only.

## Known limits

No live calls were made while building this. Streaming, speech, `wan3.0-video` and the video
parameters follow Alibaba's current documentation and are marked as documented, not measured.
