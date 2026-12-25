# Changelog

## 0.4.0 - 2026-12-26

### Fixed

- The tools now work when the active model is not on the Qwen plan. They used to send that model's
  name to Qwen, and to look up the Team plan's key even when only Individual was logged in.
- Web searches and page extraction stream, show progress, and return what they have if Qwen stalls.
  They used to wait 300 seconds and then lose everything.
- A throttled or failed status check no longer abandons a paid video, and cancelling is immediate.
- Several images finishing in the same second no longer overwrite each other.
- A misspelled model, size or ratio is an error that lists the valid choices. It used to run the
  default model with the typo added to the prompt.
- Image paths may contain spaces when quoted, and are relative to the project directory.
- Tool output is capped at 50KB, with the full text saved to a temporary file.
- Video requests send `resolution`, `ratio` and `duration`, the documented parameters. `size` is not
  among them. `-s 1280x720` still works and is translated.

### Added

- `qwen_look_at_image`: ask about a picture, for models that cannot see.
- `qwen_decide`: labels, yes/no answers and scores with probabilities, from `decision-model`.
- `qwen_generate_speech` and `/qspeak`, with a searchable list of 599 voices in `/qvoice`.
- Background videos that survive a restart, `/qtools-jobs` and `qwen_video_status`.
- `wan3.0-video`, plus video ratio and duration.
- `/qtools-probe`: measure what a new plan model supports. It asks before using quota.
- Inline image previews, compact tool rows, and token counts in pi's totals.
- All four Token Plan providers, and pi's new gateway addresses.
- Type-checking, integration and end-to-end tests on every push.

### Changed

- The model overlay follows the plan's live list instead of fixed rows, so retired models such as
  `qwen4-max-preview` disappear. A new model is added once pi, this package or `/qtools-probe` knows
  that it can chat, so video, speech and classifier models stay out of the picker.
- In an interactive session `qwen_generate_video` returns at once. Pass `wait: true` to block.
- Settings files hold only what differs from the defaults. A file from an earlier version with the
  old default fallback, `qwen3.7-max`, moves to the cheaper `qwen3.6-flash`; choose it again in
  `/qtools-config` if you want it.
- Asking for a model that cannot do the job is an error instead of a silent switch.
