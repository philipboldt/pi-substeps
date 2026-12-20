/**
 * Live watch viewer overlay: opens the substep viewer (viewer.ts component)
 * via ctx.ui.custom for the active (or last) run. Auto-closes when a step
 * finishes. Thin wrapper around the DI-tested viewer component.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { RunHandle } from "../engine.ts";
import type { PlanStore } from "../plan.ts";
import { createSubstepViewerComponent } from "../viewer.ts";

/** Engine surface the viewer needs (StepEngine satisfies this). */
export interface ViewerEngine {
	active: RunHandle | undefined;
	last: RunHandle | undefined;
	onUpdate(listener: (handle: RunHandle) => void): () => void;
}

/** Reserved bottom rows so the floating overlay never covers the input line + footer. */
const OVERLAY_MARGIN_BOTTOM = 5;
const OVERLAY_MARGIN_TOP = 1;
const OVERLAY_MARGIN_X = 2;

/**
 * Open the live overlay for the active (or last) run.
 *
 * Uses `ctx.ui.custom(..., { overlay: true, overlayOptions })` so pi renders
 * the viewer as a floating overlay above the chat without replacing the
 * editor/input line (`overlay: false` swaps out editorContainer).
 *
 * Auto-close: the step tool calls this BEFORE engine.runStep, so the run is
 * not active yet at open time. Close on the first update that reports a
 * terminal status with no active run (idle `/substeps watch` on a finished
 * run fires no updates, so it stays open until Esc/q).
 */
export function openViewer(engine: ViewerEngine, plan: Pick<PlanStore, "getPlan">, ctx: Pick<ExtensionContext, "ui">): void {
	const termRows = typeof process.stdout?.rows === "number" && process.stdout.rows > 0 ? process.stdout.rows : 30;
	const availRows = Math.max(10, termRows - OVERLAY_MARGIN_TOP - OVERLAY_MARGIN_BOTTOM);
	const innerHeight = Math.max(8, Math.min(26, availRows - 2));

	void ctx.ui
		.custom<void>(
			(tui, theme, keybindings, done) => {
				let unsubscribe = () => {};
				const component = createSubstepViewerComponent({
					getRun: () => engine.active ?? engine.last,
					getGoal: () => plan.getPlan()?.goal ?? "",
					theme,
					keybindings,
					requestRender: () => tui.requestRender(),
					height: innerHeight,
					done: () => {
						unsubscribe();
						done();
					},
				});

				unsubscribe = engine.onUpdate((handle) => {
					component.invalidate();
					tui.requestRender();
					if (handle.status !== "running" && !engine.active) {
						unsubscribe();
						done();
					}
				});

				return {
					render(width: number): string[] {
						const maxWidth = Math.max(1, width);
						if (maxWidth < 10) return component.render(maxWidth);
						const innerWidth = maxWidth - 4;
						const body = component.render(innerWidth);
						const top = theme.fg("dim", `╭${"─".repeat(maxWidth - 2)}╮`);
						const bottom = theme.fg("dim", `╰${"─".repeat(maxWidth - 2)}╯`);
						const framed = body.map((line) => {
							const clipped = truncateToWidth(line, innerWidth, "…");
							const pad = " ".repeat(Math.max(0, innerWidth - visibleWidth(clipped)));
							return `${theme.fg("dim", "│ ")}${clipped}${pad}${theme.fg("dim", " │")}`;
						});
						return [top, ...framed, bottom];
					},
					handleInput(data: string): void {
						component.handleInput(data);
					},
					invalidate(): void {
						component.invalidate();
					},
					dispose(): void {
						unsubscribe();
					},
				};
			},
			{
				overlay: true,
				overlayOptions: {
					width: "92%",
					minWidth: 40,
					maxHeight: "100%",
					anchor: "center",
					margin: {
						top: OVERLAY_MARGIN_TOP,
						bottom: OVERLAY_MARGIN_BOTTOM,
						left: OVERLAY_MARGIN_X,
						right: OVERLAY_MARGIN_X,
					},
				},
			},
		)
		.catch((err) => {
			ctx.ui.notify(`Substeps watch overlay failed to open: ${String(err)}`, "error");
		});
}