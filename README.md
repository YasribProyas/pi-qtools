# pi-qtools

Bridge between [pi](https://pi.dev) and the **Qwen Token Plan** subscription.

The plan includes server-side tools and media models that pi cannot reach on its own: pi talks
`/chat/completions` to a chat model, while these live on `/responses`, on native
`/api/v1/services/...` endpoints, or behind task polling. This package exposes them as tools for the
agent and slash commands for you. They work whichever model is active, including non-Qwen ones.

```bash
pi install npm:pi-qtools
```

Then run `/login` and choose a Qwen Token Plan: Individual or Team, international or China.

## Tools

| Tool | What it does |
|---|---|
| `qwen_web_search` | Answer with source URLs and the queries issued |
| `qwen_web_extractor` | Reads given pages toward a stated goal |
| `qwen_code_interpreter` | Runs Python in Alibaba's sandbox; returns the code and real output |
| `qwen_image_search` | Text to image URLs |
| `qwen_reverse_image_search` | Similar pictures for a URL or local file |
| `qwen_look_at_image` | Answers a question about pictures, for models that cannot see |
| `qwen_decide` | Classifies, scores or answers yes/no with probabilities, using `decision-model` |
| `qwen_deep_search` | Multi-step research. Very expensive: about 300k prompt tokens a run |
| `qwen_generate_image` | Draws, or edits a picture passed as `image` |
| `qwen_generate_video` | Text or picture to a 3-15 second clip, in the background |
| `qwen_video_status` | How background videos are going |
| `qwen_generate_speech` | Text to an mp3 or wav |

Local images may be up to 8 MB. Answers are capped at 50KB, and the full text is saved to a temporary
file. An answer that starts with `[PARTIAL` was cut short by Qwen and holds what had arrived.

`qwen_decide` is for sorting things the same way every time: "which of these 12 comments are spam?", or
"how urgent is this ticket, and which team gets it?". You just ask; the agent writes the questions. It
takes up to 16 questions and 4 images at once, and gives no reasons, only probabilities.

## Commands

| Command | |
|---|---|
| `/qimage <prompt> [-i image] [-m model] [-s size]` | Draw or edit; shows a preview |
| `/qvideo <prompt> [-i image] [-m model] [-s res] [-r ratio] [-d seconds]` | Render in the background |
| `/qspeak <text> [-v voice] [-f mp3\|wav]` | Speak. End with a bare `-v` to choose from the list |
| `/qvoice [search]` | Choose the default voice |
| `/qtools-jobs` | Background videos started in this directory |
| `/qtools-probe [model…]` | Measure what new plan models support |
| `/qtools-config` | Settings |

Files are saved in `out/qtools/` under the current directory. `--help` on a media command lists every
option. Quote paths that contain spaces.

Videos keep rendering if you close pi: the next session in the same directory collects them. Qwen
keeps results for 24 hours. In print mode there is no next session, so the call waits instead.

### Voices

`/qvoice` opens a list of 599 voices to search by gender, age, style, use or language, for example
`female gentle` or `male news english`. The same list is in `/qtools-config`, and `/qspeak -v ` suggests
from it as you type. A voice you cloned yourself works too: give its id.

Only 10 of them speak English: `longanlingxin` and `longanlufeng`, the two main voices, which also speak
Chinese, and the eight whose names start with `loong`. The rest are Chinese only. The list ships with
this package, translated from the one Alibaba publishes for `qwen-audio-3.0-tts-plus`.

## Search in the main loop

When the active model is a Qwen plan chat model, `enable_search` is added to pi's own requests, so the
model can search without calling a tool.

| mode | cost per turn | behaviour |
|---|---|---|
| `off` | 0 | memory only |
| `turbo` (default) | ~330 tokens | searches, fresh answers |
| `max` | ~420 tokens | wider search and inline `[n]` citations |

`search_strategy: "agent"` and `enable_code_interpreter` are never added: both reject any `tools`
array, and pi always sends one. That is why those two are separate tools.

## Which model and plan are used

**Plan:** the active model's plan, else the one you are logged in to.

**Model:** the one named in the call, else the active model if it is on the plan and can do the job,
else the first capable one in a cheap-first list led by your *Built-in tool model* setting
(`qwen3.6-flash` by default). Naming a model that cannot do the job is an error.

What a model can do comes from the first of these that knows:

1. **Learned skip.** An unmeasured model rejected search injection, so it is skipped from then on.
2. **Your probe.** `/qtools-probe` measured it on your plan.
3. **The shipped table**, `CAPS` in `src/capabilities.ts`, measured on the live endpoint.
4. **Its family**, for example "GLM rejects `enable_search`".
5. **Nothing assumed.** The `/responses` tools are tried; search is not injected.

The caution in the last step has a reason. `glm-5.3` once shipped unmeasured, took the injected
`enable_search`, and failed every turn. Missing the search bonus is a far smaller loss.

| model | chat search | deep search | search / code / extract | image search | reverse image |
|---|---|---|---|---|---|
| qwen3.8-max, qwen3.8-flash | yes | no | yes | yes | yes |
| qwen3.7-max | yes | yes | yes | **no** | **no** |
| qwen3.7-plus, qwen3.6-flash | yes | yes | yes | yes | yes |
| deepseek-v4-*, deepseek-v4.1-flash | yes | yes | yes | no | no |
| glm-5.2, glm-5.3 | **no** | no | yes | no | no |
| auto (plan router) | yes | unknown | yes | unknown | unknown |

Measured 2026-10-10. Newer models such as `qwen4-max` and `glm-5.4` are not in the table yet and
follow their family until you probe them.

### Probing

`/qtools-probe` lists the plan's unmeasured chat models, tells you how many short requests it will
send (14 per model), and asks before starting. Only clear answers are stored. A throttle or a timeout
stays unknown rather than becoming "no". A model that refuses a plain chat message is remembered as
not a chat model, after that single request.

## Models added to pi

pi's own list can lag behind the plan. When a session starts, at most every six hours, the plan's
live `/models` list is read, and chat models pi does not have are added. pi's entries always win.

That list has bare names for everything on the plan, including video, speech and classifier models that
fail on every chat message. So a model is added only when it is known to chat: its details ship with
this package, or `/qtools-probe` got a reply from it. New models waiting for a probe are named in
`/qtools-config` under *Plan models added to pi*.

pi replaces a provider's whole list with whatever an extension returns, so when there is no list to
merge into, or nothing to add, the extension returns nothing. An early version returned `[]` there
and wiped every built-in plan model.

## Settings

`/qtools-config` edits `<agentDir>/qtools.json`, which holds only values that differ from these:

```json
{
  "searchMode": "turbo",
  "fallbackModel": "qwen3.6-flash",
  "showReasoning": false,
  "deepSearchMaxTokens": 16384,
  "imageModel": "wan2.7-image",
  "videoModel": "happyhorse-1.1-t2v",
  "speechVoice": "longanlingxin",
  "searchBlocklist": []
}
```

`qtools-models.json` (live lists and probe results) and `qtools-jobs.json` (videos) sit beside it and
are safe to delete, though deleting the second forgets videos still rendering.

## What was learned about the API

*Measured* means tried on the live plan. *Documented* means taken from Alibaba's documentation and not
yet tried on the plan by this project.

- **Unknown tool types are silently ignored.** The console says `t2i_search` and `i2i_search`; the API
  wants `web_search_image` and `image_search`. No error does not mean supported. (measured)
- **A built-in tool may simply not run**, with the model answering from memory. Results carry a warning
  when that happens. (measured)
- **`web_extractor` needs `web_search`** in the same request. (measured)
- **Non-streaming calls are cut at 300 seconds** with nothing returned, and good searches have taken
  256. Requests therefore stream. (timings measured; streaming events documented)
- **A video submit returns 200 and a task id even when the request is wrong.** The reason appears only
  in the finished task, so read the status, not the submit. (measured)
- **Video images** go in `input.media[]` as `first_frame` for i2v and `reference_image` for r2v, at
  least 300x300. The clip follows the picture's shape. (measured)
- **Video size** is set by `resolution` (480P, 720P, 1080P), `ratio` and `duration`. (documented)
- **Image editing** is one extra `{ "image": … }` part before the text. A wrong shape still returns a
  picture, drawn from the text alone. (measured)
- **Image size** is 1K, 2K or 4K (documented), or 589,824 to 16,777,216 total pixels (measured).
- **`decision-model` is not a chat model.** It has its own route, `/compatible-mode/v1/systemone`, and
  calls a yes/no question `noul`; the answer is the probability of yes. (route measured, format documented)
- **Speech** needs `voice`, which earlier attempts here left out, and it must belong to the model.
  Alibaba's Token Plan page suggests `longanhuan_v3.6`, but its voice list has that under
  `qwen-audio-3.0-tts-flash`, not the plan's `plus` model. (documented)

## Known gaps

- Speech recognition and realtime voice are not implemented.
- Streaming, speech, `decision-model`, `wan3.0-video` and the new video parameters follow the documentation and have been
  tested against a mock only.

## Development

```sh
npm test                    # unit tests; needs nothing installed
npm install                 # dev tools and the pi packages
npm run check               # type-check, unit and integration tests
npm run test:e2e            # real pi against a local mock endpoint
pi -e ./extensions/qtools.ts "prompt"
```

No test contacts Qwen. If pi loads the package from this directory, delete `node_modules` after
testing: an extension can pick up its own copy of pi's packages, which does not share pi's theme and
key bindings.

| | |
|---|---|
| `extensions/qtools.ts` | connects everything to pi's events |
| `src/plan.ts`, `capabilities.ts`, `catalog.ts`, `model-store.ts`, `probe.ts` | which plan, which model, what it can do |
| `src/http.ts`, `responses.ts`, `media.ts`, `decide.ts`, `output.ts` | requests and results |
| `src/jobs.ts`, `job-runner.ts` | background videos |
| `src/tools.ts`, `commands.ts`, `settings.ts`, `render.ts`, `args.ts` | what the agent and you see |

Only the last group, `app.ts` and the entry point import pi at runtime. Keep it that way: it is what
lets the release run its tests with nothing installed.

To add a measured model, run `/qtools-probe`, then copy the result into `CAPS`.

## License

MIT
