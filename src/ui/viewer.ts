/**
 * Live watch viewer overlay: opens the substep viewer (viewer.ts component)
 * via ctx.ui.custom for the active (or last) run. Auto-closes when a step
 * finishes. Thin wrapper around the DI-tested viewer component.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { RunHandle } from "../engine.ts";
import type { PlanStore } from "../plan.ts";
import { createSubstepViewerComponent } from "../viewer.ts";

/** Engine surface the viewer needs (StepEngine satisfies this). */
export interface ViewerEngine {
	active: RunHandle | undefined;
	last: RunHandle | undefined;
	onUpdate(listener: (handle: RunHandle) => void): () => void;
}

/**
 * Open the live overlay for the active (or last) run.
 *
 * Auto-close: the step tool calls this BEFORE engine.runStep, so the run is
 * not active yet at open time — the old `autoCloseOnFinish = !!engine.active`
 * snapshot was always false and the overlay stayed open over the editor,
 * swallowing every keystroke. Instead, close on the first update that reports
 * a terminal status with no active run (idle `/substeps watch` on a finished
 * run fires no updates, so it stays open until Esc/q).
 */
export function openViewer(engine: ViewerEngine, plan: Pick<PlanStore, "getPlan">, ctx: Pick<ExtensionContext, "ui">): void {
	void ctx.ui
		.custom<void>((tui, theme, keybindings, done) => {
			let unsubscribe = () => {};
			const component = createSubstepViewerComponent({
				getRun: () => engine.active ?? engine.last,
				getGoal: () => plan.getPlan()?.goal ?? "",
				theme: theme as never,
				keybindings: keybindings as never,
				requestRender: () => tui.requestRender(),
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
					return component.render(width);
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
		})
		.catch((err) => {
			ctx.ui.notify(`Substeps watch overlay failed to open: ${String(err)}`, "error");
		});
}