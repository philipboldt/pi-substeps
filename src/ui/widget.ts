/**
 * Live activity widget under the prompt while a step runs. Thin wrapper:
 * reads the engine's active run handle and renders it via the shared widget
 * lines (format.ts).
 *
 * Live-only: the handle is engine.active (NOT `active ?? last`) — the finished
 * run's trace must not linger under the input line forever; the tool result
 * and the watch overlay already carry it.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ChildEvent } from "../child/types.ts";
import type { RunHandle } from "../engine.ts";
import { renderSubstepWidgetLines } from "../format.ts";

/** Engine surface the widget needs (StepEngine satisfies this). */
export interface LiveWidgetEngine {
	active: RunHandle | undefined;
	onUpdate(listener: (handle: RunHandle) => void): () => void;
	onEvent(listener: (handle: RunHandle, event: ChildEvent) => void): () => void;
}

/** Live activity widget under the prompt while a step runs. */
export function startLiveWidget(engine: LiveWidgetEngine, ctx: Pick<ExtensionContext, "ui" | "mode">): void {
	if (ctx.mode !== "tui") return;
	ctx.ui.setWidget(
		"substeps",
		(tui: { requestRender(): void }, theme: { fg(color: string, text: string): string }) => {
			const renderLines = (width: number): string[] => {
				const handle = engine.active;
				if (!handle) return [];
				return renderSubstepWidgetLines(handle, theme, width);
			};
			// Both channels: child events refresh the trace; run updates catch the
			// settle moment (active → undefined) so the widget clears promptly.
			const unsubscribeEvents = engine.onEvent(() => tui.requestRender());
			const unsubscribeUpdates = engine.onUpdate(() => tui.requestRender());
			return {
				render(width: number): string[] {
					return renderLines(width);
				},
				invalidate(): void {},
				dispose(): void {
					unsubscribeEvents();
					unsubscribeUpdates();
				},
			} as never;
		},
		{ placement: "belowEditor" },
	);
}