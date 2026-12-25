/** A searchable list of voices, used by /qvoice, /qspeak -v and the settings panel. */

import { type ExtensionCommandContext, getSelectListTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Container, getKeybindings, Input, SelectList, Spacer, Text } from "@earendil-works/pi-tui";
import { exactVoice, resolveVoice, searchVoices, VOICES } from "./voices.ts";

const LIST_KEYS = ["tui.select.up", "tui.select.down", "tui.select.pageUp", "tui.select.pageDown", "tui.select.confirm", "tui.select.cancel"] as const;

export function voicePicker(theme: Theme, current: string, query: string, done: (id?: string) => void): Component {
	const input = new Input();
	input.focused = true;
	input.setValue(query);
	let list: SelectList;
	let count = 0;
	const search = () => {
		const found = searchVoices(input.getValue());
		count = found.length;
		list = new SelectList(
			found.map((v) => ({ value: v.id, label: v.id === current ? `${v.name} (now)` : v.name, description: v.about })),
			12,
			getSelectListTheme(),
		);
		// With no search text, start on the voice in use.
		if (!input.getValue().trim()) list.setSelectedIndex(Math.max(0, found.findIndex((v) => v.id === current)));
		list.onSelect = (item) => done(item.value);
		list.onCancel = () => done(undefined);
	};
	search();
	return {
		render(width) {
			const box = new Container();
			box.addChild(new Text(theme.fg("accent", theme.bold("Choose a voice")), 0, 0));
			box.addChild(input);
			box.addChild(new Spacer(1));
			box.addChild(count ? list : new Text(theme.fg("warning", "No voice matches. Try: female, male, calm, news, English"), 0, 0));
			box.addChild(new Spacer(1));
			box.addChild(new Text(theme.fg("dim", `${count} of ${VOICES.length} · type to search, e.g. "male news english" · enter to choose · escape to cancel`), 0, 0));
			return box.render(width);
		},
		invalidate: () => list.invalidate(),
		handleInput(data) {
			if (LIST_KEYS.some((key) => getKeybindings().matches(data, key))) {
				list.handleInput(data);
				return;
			}
			const before = input.getValue();
			input.handleInput(data);
			if (input.getValue() !== before) search();
		},
	};
}

/**
 * A full name is used as it is; anything else opens the list, searched for it. Undefined when
 * cancelled. Without the terminal UI there is no list, so a description is an error naming matches.
 */
export async function chooseVoice(ctx: ExtensionCommandContext, current: string, text: string): Promise<string | undefined> {
	const exact = text ? exactVoice(text) : undefined;
	if (exact) return exact;
	if (ctx.mode !== "tui") return text ? resolveVoice(text) : undefined;
	return ctx.ui.custom<string | undefined>((tui, theme, _keys, done) => {
		const picker = voicePicker(theme, current, text, done);
		return {
			render: (width: number) => picker.render(width),
			invalidate: () => picker.invalidate(),
			handleInput: (data: string) => {
				picker.handleInput?.(data);
				tui.requestRender();
			},
		};
	});
}
