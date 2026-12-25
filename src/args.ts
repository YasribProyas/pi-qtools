/** Parsing, help and completions for /qimage, /qvideo and /qspeak. */

import { IMAGE_MODELS, SPEECH_FORMATS, SPEECH_MODEL, VIDEO_DURATION, VIDEO_MODEL_INFO, VIDEO_MODELS, VIDEO_RATIOS, VIDEO_RESOLUTIONS } from "./constants.ts";
import { QwenError } from "./http.ts";
import { searchVoices, voiceName, VOICES } from "./voices.ts";

export type Kind = "image" | "video" | "speech";
export type FlagName = "model" | "size" | "image" | "ratio" | "duration" | "voice" | "format";

interface Flag {
	name: FlagName;
	names: string[];
	hint: string;
	/** Closed list of values, for checking and completion. */
	values?: string[];
	/** Values offered as completions without being the only valid ones. */
	suggest?: string[];
	/** Completions found by searching for what was typed. */
	search?: (typed: string) => Array<{ label: string; description: string }>;
	/** The flag may stand alone, giving "", and the command then asks. */
	optional?: boolean;
}

const FLAGS: Record<Kind, Flag[]> = {
	image: [
		{ name: "image", names: ["-i", "--image", "--img"], hint: "picture to edit: path or URL" },
		{ name: "model", names: ["-m", "--model"], hint: "model", values: IMAGE_MODELS },
		{ name: "size", names: ["-s", "--size"], hint: "size, e.g. 1024x1024 or 2K", suggest: ["1024x1024", "1K", "2K"] },
	],
	video: [
		{ name: "image", names: ["-i", "--image", "--img"], hint: "source picture: path or URL" },
		{ name: "model", names: ["-m", "--model"], hint: "model", values: VIDEO_MODELS },
		{ name: "size", names: ["-s", "--size"], hint: "resolution", suggest: VIDEO_RESOLUTIONS },
		{ name: "ratio", names: ["-r", "--ratio"], hint: "aspect ratio", values: VIDEO_RATIOS },
		{ name: "duration", names: ["-d", "--duration"], hint: `seconds, ${VIDEO_DURATION.min}-${VIDEO_DURATION.max}`, suggest: ["5", "10"] },
	],
	speech: [
		{ name: "voice", names: ["-v", "--voice"], hint: "voice", optional: true, search: (typed) => searchVoices(typed).map((v) => ({ label: v.name, description: v.about })) },
		{ name: "format", names: ["-f", "--format"], hint: "audio format", values: SPEECH_FORMATS },
	],
};

interface Token {
	/** As typed, for prompt text. */
	raw: string;
	/** Unquoted and unescaped, for flag values. */
	value: string;
}

/**
 * Split on spaces. A quote groups words only when it opens a word and a matching one closes a word,
 * so the apostrophe in "a cat's hat" is just a letter.
 */
export function tokenize(input: string): Token[] {
	const tokens: Token[] = [];
	let rest = input.trim();
	while (rest) {
		const quoted = /^(["'])(.*?)\1(?=\s|$)/s.exec(rest);
		const match = quoted ?? /^(?:\\\s|\S)+/.exec(rest)!;
		tokens.push({ raw: match[0], value: quoted ? quoted[2]! : match[0].replace(/\\(\s)/g, "$1") });
		rest = rest.slice(match[0].length).trimStart();
	}
	return tokens;
}

export type ParsedArgs = { prompt: string; help: boolean } & Partial<Record<FlagName, string>>;

/** Only known flags are flags; any other word starting with a dash is part of the prompt. */
export function parseArgs(kind: Kind, input: string): ParsedArgs {
	const tokens = tokenize(input);
	if (tokens.some((t) => t.raw === "-h" || t.raw === "--help") || input.trim() === "help") return { prompt: "", help: true };
	const out: ParsedArgs = { prompt: "", help: false };
	const words: Token[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const flag = FLAGS[kind].find((f) => f.names.includes(tokens[i]!.raw));
		if (!flag) {
			words.push(tokens[i]!);
			continue;
		}
		const value = tokens[++i]?.value;
		if (!value && flag.optional) {
			out[flag.name] = "";
			continue;
		}
		if (!value) throw new QwenError(`${tokens[i - 1]!.raw} needs a value (${flag.hint}).`);
		if (flag.values && !flag.values.includes(value)) {
			throw new QwenError(`"${value}" is not a valid ${flag.name}. Choose one of: ${flag.values.join(", ")}.`);
		}
		out[flag.name] = value;
	}
	// A prompt that is one quoted string loses its quotes; quotes inside a prompt are kept.
	out.prompt = words.length === 1 ? words[0]!.value : words.map((w) => w.raw).join(" ");
	return out;
}

export interface Completion {
	value: string;
	label: string;
	description?: string;
}

/**
 * pi replaces the whole argument region with the chosen value, so each candidate repeats what was
 * already typed, and nothing is offered while a prompt is being written.
 */
export function completions(kind: Kind, prefix: string): Completion[] | null {
	const words = prefix.trim() ? prefix.trim().split(/\s+/) : [];
	const flagOf = (w: string | undefined) => FLAGS[kind].find((f) => w !== undefined && f.names.includes(w));
	const last = words.at(-1);
	const open = flagOf(last);
	const flag = open ?? (/\s$/.test(prefix) ? undefined : flagOf(words.at(-2)));
	if (flag) {
		const typed = open ? "" : (last ?? "");
		const head = open ? words : words.slice(0, -1);
		const found =
			flag.search?.(typed) ?? (flag.values ?? flag.suggest ?? []).filter((v) => v.startsWith(typed)).map((v) => ({ label: v, description: flag.hint }));
		const items = found.map((f) => ({ value: `${[...head, f.label].join(" ")} `, ...f }));
		return items.length ? items : null;
	}
	if (last && !last.startsWith("-")) return null;
	const head = last ? words.slice(0, -1) : [];
	const items = [
		...FLAGS[kind].map((f) => ({ label: f.names[0]!, description: f.hint, value: `${[...head, f.names[0]].join(" ")} ` })),
		{ label: "--help", description: "show all options", value: "--help" },
	].filter((c) => c.label.startsWith(last ?? ""));
	return items.length ? items : null;
}

export function helpText(kind: Kind, outDir: string, defaults: { imageModel: string; videoModel: string; speechVoice: string }): string {
	if (kind === "image") {
		return [
			"/qimage <prompt> [-i image] [-m model] [-s size]",
			"",
			"  prompt   what to draw, or how to change the picture given with -i",
			"  -i       picture to edit: path, http(s) URL or data URL. Quote paths with spaces.",
			`  -m       ${IMAGE_MODELS.join(", ")} (default ${defaults.imageModel})`,
			"  -s       1K, 2K, 4K or WIDTHxHEIGHT from 768x768 to 4096x4096 total pixels",
			"",
			`Saves to ${outDir}`,
		].join("\n");
	}
	if (kind === "video") {
		return [
			"/qvideo <prompt> [-i image] [-m model] [-s resolution] [-r ratio] [-d seconds]",
			"",
			"  prompt   scene and motion",
			"  -i       source picture, at least 300x300: path, http(s) URL or data URL",
			...VIDEO_MODEL_INFO.map((m, i) => `  ${i ? "  " : "-m"}       ${m.id}: ${m.note}`),
			`           default ${defaults.videoModel}; giving -i to a text-only model switches to happyhorse-1.1-i2v`,
			`  -s       ${VIDEO_RESOLUTIONS.join(", ")} (default 720P); WIDTHxHEIGHT also works`,
			`  -r       ${VIDEO_RATIOS.join(", ")} (default 16:9). With a picture, its own shape is used.`,
			`  -d       ${VIDEO_DURATION.min}-${VIDEO_DURATION.max} seconds (default ${VIDEO_DURATION.default})`,
			"",
			"Runs in the background for about two minutes. /qtools-jobs shows progress.",
			`Saves to ${outDir}`,
		].join("\n");
	}
	return [
		"/qspeak <text> [-v voice] [-f format]",
		"",
		"  text     what to say",
		`  -v       voice name (default ${voiceName(defaults.speechVoice)}). End with a bare -v to choose from ${VOICES.length}.`,
		`  -f       ${SPEECH_FORMATS.join(", ")} (default mp3)`,
		"",
		`/qvoice changes the default voice. Uses ${SPEECH_MODEL}. Saves to ${outDir}`,
	].join("\n");
}
