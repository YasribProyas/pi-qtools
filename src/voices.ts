/** The voices SPEECH_MODEL accepts, and finding one by name or description. */

import { SPEECH_MODEL } from "./constants.ts";
import { QwenError } from "./http.ts";
import { CHINESE_VOICES, ENGLISH_VOICES } from "./voice-list.ts";

export interface Voice {
	/** What the API wants. */
	id: string;
	/** What people see and type: the id without the model name in front. */
	name: string;
	/** Gender, age, style, use and language, in that order. */
	about: string;
}

function basic(list: string, language: string): Voice[] {
	return list.trim().split("\n").map((line) => {
		const [name = "", gender = "", age, style, use] = line.split("|");
		return { id: `${SPEECH_MODEL}-${name}`, name, about: [`${gender} ${age}`.trim(), style, use, language].join(" · ") };
	});
}

/**
 * Voices belong to one model: another model's voice is an error. The two main voices come first,
 * then the others that speak English. Alibaba recommends the main ones as the most stable.
 */
export const VOICES: readonly Voice[] = [
	{ id: "longanlingxin", name: "longanlingxin", about: "female 25 · warm, understanding · companion · Chinese and English · main voice" },
	{ id: "longanlufeng", name: "longanlufeng", about: "male 25 · bright, cheerful · companion · Chinese and English · main voice" },
	...basic(ENGLISH_VOICES, "English"),
	...basic(CHINESE_VOICES, "Chinese"),
];

const SAME: Record<string, string> = { man: "male", men: "male", woman: "female", women: "female" };

/** Every word must start a word of the description ("male" is not "female"), or be part of the name. */
export function searchVoices(query: string): Voice[] {
	const wanted = query.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
	return VOICES.filter((voice) => {
		const words = voice.about.toLowerCase().split(/[^a-z0-9]+/);
		return wanted.every((w) => words.some((word) => word.startsWith(SAME[w] ?? w)) || (!SAME[w] && w.length > 2 && voice.name.includes(w)));
	});
}

/** The id for a full name or id, else undefined. */
export function exactVoice(input: string): string | undefined {
	const text = input.trim();
	const known = VOICES.find((v) => v.id === text.toLowerCase() || v.name === text.toLowerCase());
	if (known) return known.id;
	// Voices people clone or design themselves have ids no list can know.
	return /^\S*[-_\d]\S*$/.test(text) && !searchVoices(text).length ? text : undefined;
}

/** Like exactVoice, but a description is answered with an error that lists what matches. */
export function resolveVoice(input: string): string {
	const exact = exactVoice(input);
	if (exact) return exact;
	const matches = searchVoices(input);
	if (!matches.length) {
		throw new QwenError(`No voice matches "${input}". Try words such as: female, male, calm, news, English. There are ${VOICES.length} voices.`);
	}
	const shown = matches.slice(0, 10).map((v) => `  ${v.name}: ${v.about}`);
	throw new QwenError(`"${input}" is not a voice name. Matches (${shown.length} of ${matches.length}):\n${shown.join("\n")}`);
}

export const voiceName = (id: string): string => VOICES.find((v) => v.id === id)?.name ?? id;
