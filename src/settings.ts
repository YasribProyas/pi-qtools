/** The /qtools-config panel. */

import { type ExtensionCommandContext, getSelectListTheme, getSettingsListTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Container, type SelectItem, SelectList, type SettingItem, SettingsList, Spacer, Text } from "@earendil-works/pi-tui";
import { type App, canSee } from "./app.ts";
import { CAPS, type Caps, FAMILY_CAPS, UNKNOWN_CAPS } from "./capabilities.ts";
import { isChatModelId, liveRows, unprovenIds } from "./catalog.ts";
import { type QtoolsConfig, SEARCH_MODES, type SearchMode } from "./config.ts";
import { IMAGE_MODELS, VIDEO_MODEL_INFO } from "./constants.ts";
import { voicePicker } from "./voice-picker.ts";
import { voiceName, VOICES } from "./voices.ts";
import { activePlanModel, type Plan, planModels, resolvePlan } from "./plan.ts";

const MODE_NOTES: Record<SearchMode, string> = {
	off: "Model answers from memory. Cheapest; no fresh facts.",
	turbo: "About 330 extra prompt tokens per turn. Searches and returns a fresh answer.",
	max: "About 420 extra prompt tokens per turn. Wider search plus inline [n] citations.",
};
const TOKEN_CAPS = [4096, 8192, 16384, 32768, 65536];

/**
 * Console capability label -> the `tools[].type` the API wants. Sending a label is silently
 * accepted and ignored, exactly like a made-up name, so the difference is worth showing.
 */
const TYPE_MAP = [
	{ label: "web_search", type: "web_search", tool: "qwen_web_search" },
	{ label: "web_extractor", type: "web_extractor", tool: "qwen_web_extractor (needs web_search)" },
	{ label: "code_interpreter", type: "code_interpreter", tool: "qwen_code_interpreter" },
	{ label: "t2i_search", type: "web_search_image", tool: "qwen_image_search" },
	{ label: "i2i_search", type: "image_search", tool: "qwen_reverse_image_search" },
] as const;

function capsText(caps: Caps): string {
	const chat = [caps.chat.search && "search", caps.chat.agent && "deep search", caps.chat.ci && "code"].filter(Boolean);
	const tools = Object.entries(caps.responses).filter(([, on]) => on).map(([name]) => name);
	return `chat: ${chat.join(", ") || "none"} | tools: ${tools.join(", ") || "none"}`;
}

function submenu(theme: Theme, title: string, items: SelectItem[], current: string, done: (value?: string) => void): Component {
	const box = new Container();
	box.addChild(new Text(theme.fg("accent", theme.bold(title)), 0, 0));
	box.addChild(new Spacer(1));
	const list = new SelectList(items, Math.min(items.length + 2, 12), getSelectListTheme());
	const index = items.findIndex((i) => i.value === current);
	if (index >= 0) list.setSelectedIndex(index);
	// Do NOT pass { navigateTo } to done(): in pi-tui 0.87 that left the submenu open.
	list.onSelect = (item) => done(item.value);
	list.onCancel = () => done(undefined);
	box.addChild(list);
	return {
		render: (width) => box.render(width),
		invalidate: () => box.invalidate(),
		handleInput: (data) => list.handleInput(data),
	};
}

export async function openSettings(app: App, ctx: ExtensionCommandContext): Promise<void> {
	if (ctx.mode !== "tui") {
		ctx.ui.notify(`/qtools-config needs the terminal UI. Settings file: ${app.config.path}`, "info");
		return;
	}
	app.config.load();
	if (app.config.error()) ctx.ui.notify(app.config.error()!, "warning");
	const plan = await resolvePlan(ctx).catch(() => undefined);

	await ctx.ui.custom<void>((tui, theme, _keys, done) => {
		const items = settingItems(app, ctx, plan, theme);
		const list = new SettingsList(
			items,
			Math.min(items.length + 2, 14),
			getSettingsListTheme(),
			(id, value) => {
				applySetting(app, id, value);
				if (app.config.error()) ctx.ui.notify(app.config.error()!, "error");
				// Rebuild so that every row reflects the change, not only the edited one.
				const fresh = settingItems(app, ctx, plan, theme);
				for (const row of items) {
					const next = fresh.find((f) => f.id === row.id)!;
					row.description = next.description;
					list.updateValue(row.id, next.currentValue);
				}
				tui.requestRender();
			},
			() => done(undefined),
			{ enableSearch: true },
		);
		const box = new Container();
		box.addChild(new Text(theme.fg("accent", theme.bold("Qwen Tools Configuration")), 0, 0));
		box.addChild(new Spacer(1));
		box.addChild(list);
		return {
			render: (width: number) => box.render(width),
			invalidate: () => box.invalidate(),
			handleInput: (data: string) => {
				list.handleInput(data);
				tui.requestRender();
			},
		};
	});
}

function applySetting(app: App, id: string, value: string): void {
	const change: Partial<QtoolsConfig> = {};
	if (id === "searchMode" && SEARCH_MODES.includes(value as SearchMode)) change.searchMode = value as SearchMode;
	else if (id === "fallbackModel" && value) change.fallbackModel = value;
	else if (id === "showReasoning") change.showReasoning = value === "enabled";
	else if (id === "imageModel" && value) change.imageModel = value;
	else if (id === "videoModel" && value) change.videoModel = value;
	else if (id === "speechVoice" && value) change.speechVoice = value;
	else if (id === "deepSearchMaxTokens" && Number(value) > 0) change.deepSearchMaxTokens = Number(value);
	else if (id === "learnedSkips" && value === "clear") change.searchBlocklist = [];
	else return;
	app.config.update(change);
}

function settingItems(app: App, ctx: ExtensionCommandContext, plan: Plan | undefined, theme: Theme): SettingItem[] {
	const config = app.config.get();
	const { caps } = app;
	const active = activePlanModel(ctx);
	const live = plan ? app.models.live(plan.provider) : undefined;
	const listed = plan ? planModels(ctx, plan.provider) : [];
	const served = [...new Set([...listed, ...liveRows(live?.ids ?? [], app.models.probes()).map((m) => m.id)])];
	const chatIds = served.length ? served : Object.keys(CAPS).filter(isChatModelId);
	const waiting = unprovenIds(live?.ids ?? [], app.models.probes()).filter((id) => !listed.includes(id));
	const pick =
		(title: string, options: SelectItem[]) =>
		(current: string, done: (value?: string) => void): Component =>
			submenu(theme, title, options, current, done);
	const browse = (title: string, options: SelectItem[]) => (_current: string, done: (value?: string) => void) =>
		submenu(theme, title, options, "", () => done(undefined));

	const searchNote = !active
		? " Applies only while a Qwen plan model is active."
		: caps.searchCapable(active)
			? ""
			: ` ${active} does not take search injection (${caps.capsSource(active)}), so it is skipped; qwen_web_search still works.`;

	return [
		{
			id: "searchMode",
			label: "Main-loop web search",
			description: MODE_NOTES[config.searchMode] + searchNote,
			currentValue: config.searchMode,
			values: [...SEARCH_MODES],
		},
		{
			id: "fallbackModel",
			label: "Built-in tool model",
			description:
				"Used when the active model is not on the plan or cannot run a tool. If this one cannot either, the next is tried: " +
				caps.fallbackChain().join(" -> "),
			currentValue: config.fallbackModel,
			submenu: pick(
				"Built-in tool model",
				chatIds.map((id) => ({ value: id, label: id, description: capsText(caps.capsFor(id)) })),
			),
		},
		{
			id: "showReasoning",
			label: "Include model reasoning",
			description: "Adds the model's own reasoning to tool results. More context, more tokens.",
			currentValue: config.showReasoning ? "enabled" : "disabled",
			values: ["disabled", "enabled"],
		},
		{
			id: "deepSearchMaxTokens",
			label: "Deep search output cap",
			description: "Longest answer qwen_deep_search may write. Its input cost, about 300k tokens a run, is not affected.",
			currentValue: String(config.deepSearchMaxTokens),
			submenu: pick("Deep search output cap", TOKEN_CAPS.map((n) => ({ value: String(n), label: String(n) }))),
		},
		{
			id: "imageModel",
			label: "Default image model",
			description: "For qwen_generate_image and /qimage.",
			currentValue: config.imageModel,
			submenu: pick("Default image model", IMAGE_MODELS.map((m) => ({ value: m, label: m }))),
		},
		{
			id: "videoModel",
			label: "Default video model",
			description: "For qwen_generate_video and /qvideo. Videos render in the background for about two minutes.",
			currentValue: config.videoModel,
			submenu: pick(
				"Default video model",
				VIDEO_MODEL_INFO.map((m) => ({ value: m.id, label: m.id, description: m.basis === "measured" ? m.note : `${m.note} (from the docs, not yet measured)` })),
			),
		},
		{
			id: "speechVoice",
			label: "Default voice",
			description: `For qwen_generate_speech and /qspeak. ${VOICES.find((v) => v.id === config.speechVoice)?.about ?? "A voice of your own."}`,
			currentValue: voiceName(config.speechVoice),
			submenu: (_current, done) => voicePicker(theme, config.speechVoice, "", done),
		},
		{
			id: "capabilities",
			label: "Per-model capabilities",
			description: "What each model can run, and how that is known. /qtools-probe measures new models.",
			currentValue: active ? `${active}: ${caps.capsSource(active)}` : `${chatIds.length} models`,
			submenu: browse("Per-model capabilities", [
				...chatIds.map((id) => ({
					value: id,
					label: id,
					description: `${capsText(caps.capsFor(id))}${plan && canSee(app, ctx, plan.provider, id) ? " | sees images" : ""} | ${caps.capsSource(id)}`,
				})),
				...FAMILY_CAPS.map((rule, i) => ({ value: `family:${i}`, label: `family ${rule.match.source}`, description: `${capsText(rule.caps)} | inferred: ${rule.why}` })),
				{ value: "unknown", label: "anything else", description: `${capsText(UNKNOWN_CAPS)} | nothing assumed about search injection` },
			]),
		},
		{
			id: "typemap",
			label: "Tool names (label vs API)",
			description: "The Qwen console's labels differ from the API's type names. Sending a label is silently ignored.",
			currentValue: `${TYPE_MAP.length} mapped`,
			submenu: browse("Console label -> API tools[].type", TYPE_MAP.map((t) => ({
				value: t.type,
				label: `${t.label}  ->  "${t.type}"`,
				description: `${t.tool} | works on: ${chatIds.filter((id) => caps.capsFor(id).responses[t.type]).join(", ") || "none"}`,
			}))),
		},
		{
			id: "learnedSkips",
			label: "Learned skips",
			description: config.searchBlocklist.length
				? "Unmeasured models that rejected search injection. Press enter to forget them."
				: "Unmeasured models that reject search injection are remembered here.",
			currentValue: config.searchBlocklist.join(", ") || "none",
			values: ["clear"],
		},
		{
			id: "catalog",
			label: "Plan models added to pi",
			description: live
				? `The plan served ${live.ids.length} models when last checked, ${new Date(live.at).toLocaleString()}. Chat models pi lacks are added.` +
					(waiting.length ? ` Not added until /qtools-probe confirms they can chat: ${waiting.join(", ")}.` : "")
				: "The plan's model list has not been read yet; it is checked when a session starts.",
			currentValue: (plan && app.added.get(plan.provider)?.join(", ")) || "none needed",
		},
		{
			id: "provider",
			label: "Plan",
			description: "The plan that pays for the qwen_* tools: the active one, else the one you are logged in to.",
			currentValue: plan ? `${plan.provider}${plan.provider === ctx.model?.provider ? " (active)" : ""}` : "not logged in",
		},
	];
}
