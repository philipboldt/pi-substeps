/**
 * Live watch viewer: renders the current/last subagent run as a pi TUI
 * component (used via ctx.ui.custom overlay in the extension). Kept
 * dependency-light: only pi-tui width helpers are imported, so tests can
 * fake the theme, keybindings, and run handle.
 */

import { truncateToWidth } from "@earendil-works/pi-tui";
import type { RunHandle } from "./engine.ts";
import { formatDuration, statusIcon } from "./format.ts";

export interface ViewerTheme {
	fg(color: string, text: string): string;
	bold?(text: string): string;
}

export interface ViewerKeybindings {
	matches(data: string, action: string): boolean;
}

export interface SubstepViewerOptions {
	getRun: () => RunHandle | undefined;
	getGoal: () => string;
	theme: ViewerTheme;
	keybindings: ViewerKeybindings;
	requestRender: () => void;
	/** Called when the user closes the viewer (Esc/q) or the run finishes. */
	done: () => void;
	/** Approximate viewport height in lines. */
	height?: number;
	/** Max chars per activity line before truncation. */
	maxChars?: number;
}

const DEFAULT_HEIGHT = 28;

export class SubstepViewer {
	#opts: SubstepViewerOptions;
	#scrollOffset = 0;
	#autoFollow = true;
	#contentVersion = -1;
	#cachedWidth: number | undefined;
	#cachedLines: string[] | undefined;
	#closed = false;

	constructor(options: SubstepViewerOptions) {
		this.#opts = options;
	}

	/** Rendered lines for the given width (cached per width + content revision). */
	renderLines(width: number): string[] {
		const version = this.#version();
		if (this.#cachedLines && this.#cachedWidth === width && this.#contentVersion === version) {
			return this.#cachedLines;
		}
		this.#cachedWidth = width;
		this.#contentVersion = version;
		this.#cachedLines = this.#renderLines(width);
		return this.#cachedLines;
	}

	#version(): number {
		return this.#opts.getRun()?.revision ?? 0;
	}

	/** Content lines (activities + optional final report), before chrome. */
	#contentLines(): string[] {
		const run = this.#opts.getRun();
		const theme = this.#opts.theme;
		const maxChars = this.#opts.maxChars ?? 500;
		if (!run) return [theme.fg("dim", "No run yet. Start one with the substeps_step tool.")];

		const lines: string[] = [];
		for (const activity of run.activities) {
			const text = activity.label.length > maxChars ? `${activity.label.slice(0, maxChars - 3)}...` : activity.label;
			for (const raw of text.split("\n")) {
				switch (activity.kind) {
					case "tool_start":
						lines.push(theme.fg("accent", "›") + ` ${raw}`);
						break;
					case "tool_end": {
						// Plain name only → compact marker; otherwise a result preview to show.
						if (raw.startsWith("tool")) lines.push(theme.fg("dim", "  ↩"));
						else lines.push(theme.fg(raw.startsWith("✗") ? "error" : "dim", `  ↳ ${truncateToWidth(raw, Math.max(10, maxChars - 2))}`));
						break;
					}
					case "note":
						lines.push(theme.fg("dim", `  ${raw}`));
						break;
					case "thinking":
						lines.push(theme.fg("dim", `  ${raw}`));
						break;
					case "toolargs":
						lines.push(theme.fg("dim", `  ${raw}`));
						break;
					case "text":
					default:
						lines.push(raw);
				}
			}
		}

		if (run.status !== "running" && run.finalText) {
			lines.push("");
			lines.push(theme.fg("dim", "─".repeat(40)));
			lines.push(theme.fg("muted", "Final report"));
			lines.push("");
			for (const raw of run.finalText.split("\n")) lines.push(raw);
		}
		return lines;
	}

	#renderLines(width: number): string[] {
		const run = this.#opts.getRun();
		const theme = this.#opts.theme;
		const height = this.#opts.height ?? DEFAULT_HEIGHT;

		const out: string[] = [];

		// Header
		const goal = this.#opts.getGoal();
		out.push(theme.fg("accent", theme.bold ? theme.bold("Substeps") : "Substeps") + (goal ? theme.fg("muted", `  —  ${truncateToWidth(goal, Math.max(10, width - 20))}`) : ""));
		if (run) {
			const elapsed = formatDuration((run.endedAt ?? Date.now()) - run.startedAt);
			const icon = run.status === "running" ? "⏳" : statusIcon(run.status);
			out.push(
				`${icon} ${theme.fg("accent", run.stepId)} ${truncateToWidth(run.stepTitle, Math.max(10, width - 20))}  ` +
					theme.fg("dim", `${run.status} · ${elapsed}${run.childPid != null ? ` · pid ${run.childPid}` : ""}`),
			);
		}
		out.push(theme.fg("dim", "─".repeat(Math.min(width, 60))));

		// Body window
		const bodyHeight = Math.max(3, height - 5);
		const content = this.#contentLines();
		if (this.#autoFollow || this.#version() !== this.#contentVersion) {
			// New content arrived: keep the tail visible unless the user scrolled up.
			if (this.#autoFollow) this.#scrollOffset = Math.max(0, content.length - bodyHeight);
			this.#contentVersion = this.#version();
		}
		const start = Math.min(this.#scrollOffset, Math.max(0, content.length - bodyHeight));
		const window = content.slice(start, start + bodyHeight);
		for (const line of window) out.push(truncateToWidth(line, width));
		// Pad to keep the viewport stable
		while (out.length < height - 2) out.push("");

		// Footer
		const scrollHint = this.#autoFollow ? "following" : `${start + 1}-${Math.min(start + bodyHeight, content.length)} of ${content.length}`;
		out.push(theme.fg("dim", `↑/↓ scroll · Esc/q close · ${scrollHint}`));

		return out.map((line) => truncateToWidth(line, width));
	}

	handleInput(data: string): void {
		const kb = this.#opts.keybindings;
		const up = kb.matches(data, "tui.select.up") || data === "up" || data === "\x1b[A";
		const down = kb.matches(data, "tui.select.down") || data === "down" || data === "\x1b[B";
		const close = kb.matches(data, "tui.select.cancel") || data === "escape" || data === "q" || data === "\x1b";
		const end = kb.matches(data, "tui.select.pageDown") || data === "end";

		if (up) {
			this.#autoFollow = false;
			this.#scrollOffset = Math.max(0, this.#scrollOffset - 1);
		} else if (down) {
			this.#scrollOffset += 1;
			const contentLength = this.#contentLines().length;
			const bodyHeight = Math.max(3, (this.#opts.height ?? DEFAULT_HEIGHT) - 5);
			if (this.#scrollOffset >= contentLength - bodyHeight) this.#autoFollow = true;
		} else if (end) {
			this.#autoFollow = true;
		} else if (close) {
			this.#closed = true;
			this.#opts.done();
			return;
		} else {
			return;
		}

		this.invalidate();
		this.#opts.requestRender();
	}

	get closed(): boolean {
		return this.#closed;
	}

	invalidate(): void {
		this.#cachedLines = undefined;
		this.#cachedWidth = undefined;
	}
}

/** Build the component object pi-tui expects from ctx.ui.custom. */
export function createSubstepViewerComponent(options: SubstepViewerOptions) {
	const viewer = new SubstepViewer(options);
	return {
		viewer,
		render(width: number): string[] {
			return viewer.renderLines(width);
		},
		handleInput(data: string): void {
			viewer.handleInput(data);
		},
		invalidate(): void {
			viewer.invalidate();
		},
	};
}