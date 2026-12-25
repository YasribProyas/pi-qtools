/** Compact tool rows: one line when collapsed, everything when expanded, pictures inline. */

import { readFileSync, statSync } from "node:fs";
import type { AgentToolResult, Theme, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { type Component, Container, Image, Text } from "@earendil-works/pi-tui";
import type { SavedFile } from "./media.ts";

export interface ToolDetails {
	/** The collapsed line. */
	summary: string;
	/** Something the user should notice even when collapsed. */
	warning?: string;
	model?: string;
	tokens?: number;
	previews?: SavedFile[];
	[extra: string]: unknown;
}

interface RenderContext {
	state: any;
	showImages: boolean;
	isError: boolean;
	durationMs?: number;
	keyHint(id: string, text: string): string;
}

const MAX_PREVIEW_BYTES = 12 * 1024 * 1024;

/** An inline picture, or nothing when the file has gone or is too large to draw. */
export function preview(file: SavedFile, theme: Theme): Component | undefined {
	if (!file.mime.startsWith("image/")) return undefined;
	try {
		if (statSync(file.path).size > MAX_PREVIEW_BYTES) return undefined;
		return new Image(readFileSync(file.path).toString("base64"), file.mime, { fallbackColor: (s) => theme.fg("dim", s) }, { maxWidthCells: 60, maxHeightCells: 24 });
	} catch {
		return undefined;
	}
}

const compact = (n: number) => (n < 1000 ? String(n) : n < 1e6 ? `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k` : `${(n / 1e6).toFixed(1)}M`);
const oneLine = (text: string, max = 100) => {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

export function renderCall(title: string, subject: (args: any) => unknown) {
	return (args: any, theme: Theme): Component => {
		const about = subject(args ?? {});
		const text = theme.fg("toolTitle", theme.bold(title));
		return new Text(about ? `${text} ${theme.fg("muted", oneLine(String(about)))}` : text, 0, 0);
	};
}

export function renderResult(result: AgentToolResult<ToolDetails>, options: ToolRenderResultOptions, theme: Theme, context: RenderContext): Component {
	const text = result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
	if (options.isPartial) return new Text(theme.fg("warning", oneLine(text.slice(-300), 160) || "working…"), 0, 0);
	const details = result.details;
	if (context.isError || !details?.summary) return new Text(context.isError ? theme.fg("error", text) : text, 0, 0);

	const facts = [
		details.summary,
		details.model,
		details.tokens ? `${compact(details.tokens)} tokens` : undefined,
		context.durationMs && context.durationMs >= 1000 ? `${Math.round(context.durationMs / 1000)}s` : undefined,
	].filter(Boolean);
	const box = new Container();
	box.addChild(new Text(theme.fg("success", "✓ ") + theme.fg("muted", facts.join(" · ")), 0, 0));
	if (details.warning) box.addChild(new Text(theme.fg("warning", `! ${details.warning}`), 0, 0));
	if (context.showImages) {
		// Read each file once per row, not on every redraw.
		context.state.previews ??= (details.previews ?? []).map((f) => preview(f, theme)).filter(Boolean);
		for (const image of context.state.previews as Component[]) box.addChild(image);
	}
	if (options.expanded) box.addChild(new Text(`\n${text}`, 0, 0));
	else box.addChild(new Text(theme.fg("dim", context.keyHint("app.tools.expand", "to expand")), 0, 0));
	return box;
}
