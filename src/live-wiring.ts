/**
 * Shared live-watch wiring for the substeps_step / substeps_run tools.
 *
 * Both tools expose the same in-TUI visibility options (watch: overlay /
 * auto / false) and otherwise duplicate ~60 lines of wiring: the mode
 * computation, the openViewer call (or the "no live watch" notify in
 * non-TUI), the non-TUI progress emitter, the live onUpdate push into the
 * tool block, the 1s TUI tick, and the finally-cleanup. This module owns
 * all of that; the tools keep only their tool-specific semantics (notify
 * text, inlineLive flag semantics, result rendering).
 */

import type { AgentToolUpdateCallback, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { RunHandle, StepEngine } from "./engine.ts";
import type { PlanStore } from "./plan.ts";
import { createProgressEmitter } from "./progress.ts";
import { formatUsageTokens } from "./usage.ts";
import { LIVE_ACTIVITY_LIMIT, liveStatusLine } from "./ui/render.ts";
import { openViewer } from "./ui/viewer.ts";

/** In-TUI visibility mode after coercing the watch param + ctx.mode. */
export type LiveWatchMode = "none" | "overlay" | "inline";

/** Tick interval (TUI only) so elapsed time updates smoothly during quiet waits. */
const INLINE_TICK_MS = 1000;

/**
 * Compute the live-view mode from the (already coerced) watch param and the
 * context mode. 'overlay' opens the full-screen scrollable overlay (TUI
 * only); false keeps the running tool block to a single summary line.
 * Legacy 'window' (once an external watch window) is treated exactly like
 * 'auto': inline in the TUI, none in RPC/print.
 */
export function computeLiveWatchMode(
	watch: "auto" | "overlay" | "window" | boolean,
	ctxMode: string,
): LiveWatchMode {
	return watch === false ? "none" :
		watch === "overlay" && ctxMode === "tui" ? "overlay" :
		ctxMode === "tui" ? "inline" : "none";
}

export interface LiveWiringOptions {
	engine: StepEngine;
	plan: PlanStore;
	ctx: Pick<ExtensionContext, "mode" | "ui">;
	/** Coerced watch value (see coerceWatchValue). */
	watch: "auto" | "overlay" | "window" | boolean;
	/** The tool's onUpdate callback (RPC tool_execution_update / live tool block). */
	onUpdate?: AgentToolUpdateCallback;
	/** Notify text for the non-TUI "no live watch" case (tool-specific). */
	noLiveWatchText: string;
}

export interface LiveWiring {
	mode: LiveWatchMode;
	/** Push one handle's live status into the tool block / RPC updates. */
	push: (handle: RunHandle) => void;
	/** clearInterval + unsubscribe + emitter flush; call in a finally block. */
	cleanup: () => void;
}

/**
 * Wire the live view for one tool execution: opens the overlay (or emits the
 * non-TUI "no live watch" note), subscribes to engine updates/events, ticks
 * elapsed duration once per second in the TUI, and returns a handle whose
 * cleanup() tears everything down.
 */
export function wireLiveView(options: LiveWiringOptions): LiveWiring {
	const { engine, plan, ctx, watch, onUpdate, noLiveWatchText } = options;
	const mode = computeLiveWatchMode(watch, ctx.mode);

	if (mode === "overlay") {
		openViewer(engine, plan, ctx);
	} else if (mode === "none" && ctx.mode !== "tui") {
		ctx.ui.notify(noLiveWatchText, "info");
	}

	// Live progress channel for non-TUI modes (RPC / print): pi turns each
	// notify into an `extension_ui_request` (method=notify) on stdout so
	// drivers/chat managers see live progress without polling. In TUI mode
	// ctx.ui.notify appends a permanent line into the chat log that lingers
	// after the run finishes, so skip it there.
	const emitter =
		ctx.mode !== "tui"
			? createProgressEmitter({
					getStepId: () => engine.active?.stepId ?? engine.last?.stepId ?? "s?",
					emit: (line) => {
						try {
							ctx.ui.notify(line, "info");
						} catch {
							/* progress must never break the run */
						}
					},
				})
			: undefined;
	const unsubProgress = emitter ? engine.onEvent((_handle, event) => emitter.onEvent(event)) : undefined;

	// Live stream inside the chat window's tool block (and RPC
	// tool_execution_update).
	const push = (handle: RunHandle): void => {
		onUpdate?.({
			content: [{ type: "text", text: liveStatusLine(handle) }],
			details: {
				stepId: handle.stepId,
				stepTitle: handle.stepTitle,
				status: handle.status,
				durationMs: (handle.endedAt ?? Date.now()) - handle.startedAt,
				activityCount: handle.activities.length,
				inlineLive: mode === "inline",
				...(handle.childPid != null ? { pid: handle.childPid } : {}),
				...(handle.usage && handle.usage.messages > 0 ? { usage: formatUsageTokens(handle.usage) } : {}),
				activities: handle.activities.slice(-LIVE_ACTIVITY_LIMIT * 2).map(({ kind, label }) => ({ kind, label })),
			},
		});
	};
	const unsubLive = engine.onUpdate(push);
	// In TUI, tick elapsed duration once per second during quiet waits.
	const tick =
		ctx.mode === "tui" && onUpdate
			? setInterval(() => {
					if (engine.active) push(engine.active);
				}, INLINE_TICK_MS)
			: undefined;
	(tick as { unref?: () => void } | undefined)?.unref?.();

	return {
		mode,
		push,
		cleanup: () => {
			if (tick) clearInterval(tick);
			unsubLive();
			unsubProgress?.();
			emitter?.flush();
		},
	};
}