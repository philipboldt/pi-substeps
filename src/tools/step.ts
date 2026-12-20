/**
 * substeps_step tool: runs one plan step with a fresh subagent (clean
 * context). Owns the watch-mode switch (none/widget/overlay/window), the
 * live widget, the progress emitter, and the live result rendering.
 */

import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { coerceWatchValue } from "../config.ts";
import type { StepResult } from "../engine.ts";
import { formatDuration } from "../format.ts";
import { createProgressEmitter } from "../progress.ts";
import {
	activityMark,
	activityPreview,
	errorResult,
	liveStatusLine,
	LIVE_ACTIVITY_LIMIT,
	renderStepResult,
} from "../ui/render.ts";
import { openViewer } from "../ui/viewer.ts";
import { startLiveWidget } from "../ui/widget.ts";
import { openWatcherWindow } from "../ui/watch-window.ts";
import type { SubstepsToolContext } from "./context.ts";

export function createSubstepsStepTool(deps: SubstepsToolContext) {
	const { plan, engine } = deps;

	return defineTool({
		name: "substeps_step",
		label: "Substeps: run step",
		description:
			"Run one plan step with a fresh subagent (clean context). Only one step runs at a time. Returns the subagent's final report. Review it, then run the next step. Optional context is passed to the subagent (e.g. notes from earlier steps).",
		parameters: Type.Object({
			step: Type.Union([Type.Number(), Type.String()], { description: "Step id (s1, s2, ...) or number (1-based index)" }),
			task: Type.Optional(Type.String({ description: "Override the step's task text" })),
			context: Type.Optional(Type.String({ description: "Extra context for the subagent (decisions, review notes, file hints)" })),
			watch: Type.Optional(
				Type.Union(
					[Type.Literal("auto"), Type.Literal("overlay"), Type.Literal("window"), Type.Boolean(), Type.String()],
					{ description: "Visibility during the step: 'auto' (live trace below the editor in TUI, none in RPC), 'overlay' (in-TUI live overlay), 'window' (new terminal window via wt), false (none). Default 'auto'. String forms like 'false'/'true' are coerced." },
				),
			),
		}),
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			if (!plan.getPlan()) {
				return errorResult("No plan set. Use substeps_plan first.");
			}

			const w = coerceWatchValue(params.watch ?? "auto");
			// One live surface per step, never two: in TUI 'auto' renders the
			// trace below the editor (the widget); the overlay is reserved for
			// explicit requests (/substeps watch, alt+w, watch:'overlay').
			const mode =
				w === false ? "none" :
				w === "window" ? "window" :
				w === "overlay" ? "overlay" :
				ctx.mode === "tui" ? "widget" : "none";

			// Live visibility while the step runs.
			if (mode === "widget") startLiveWidget(engine, ctx);
			let eventSink: ((line: string) => void) | undefined;
			if (mode === "window") {
				eventSink = openWatcherWindow(ctx);
			} else if (mode === "overlay") {
				ctx.ui.notify("Substep running — live watch overlay open (↑/↓ scroll, Esc/q close)", "info");
				openViewer(engine, plan, ctx);
			} else if (mode === "none") {
				ctx.ui.notify("Substep running (no live watch)", "info");
			}

			// Live progress channel: child events already reach this process
			// push-based; forward them as one notify line per meaningful moment.
			// TUI: notification. RPC: lands as extension_ui_request (method=notify)
			// on the manager's stdout stream → driver/manager chat sees live progress.
			const emitter = createProgressEmitter({
				getStepId: () => engine.active?.stepId ?? engine.last?.stepId ?? "s?",
				emit: (line) => {
					try {
						ctx.ui.notify(line, "info");
					} catch {
						/* progress must never break the run */
					}
				},
			});
			const unsubProgress = engine.onEvent((_handle, event) => emitter.onEvent(event));

			// Live stream under the prompt: mirror engine updates into the tool
			// call's own inline rendering (same mechanism as pi's subagent example).
			const unsubLive = engine.onUpdate((handle) => {
				onUpdate?.({
					content: [{ type: "text", text: liveStatusLine(handle) }],
					details: {
						stepId: handle.stepId,
						stepTitle: handle.stepTitle,
						status: handle.status,
						durationMs: (handle.endedAt ?? Date.now()) - handle.startedAt,
						activities: handle.activities.slice(-LIVE_ACTIVITY_LIMIT * 2).map(({ kind, label }) => ({ kind, label })),
					},
				});
			});

			let result: StepResult;
			try {
				result = await engine.runStep(params.step, {
					task: params.task,
					context: params.context,
					signal,
					cwd: ctx.cwd,
					eventSink,
				});
			} finally {
				unsubLive();
				unsubProgress();
				emitter.flush();
			}

			return {
				content: [{ type: "text", text: renderStepResult(result) }],
				details: {
					stepId: result.stepId,
					status: result.status,
					durationMs: result.durationMs,
					activityCount: result.activities.length,
					...(result.childPid != null ? { pid: result.childPid } : {}),
				},
			};
		},
		renderResult(result, options, theme) {
			const details = result.details as {
				stepId?: string;
				stepTitle?: string;
				status?: string;
				durationMs?: number;
				activities?: Array<{ kind: string; label: string }>;
			} | undefined;
			if (!details?.stepId) return undefined as never;

			const expanded = (options as { expanded?: boolean } | undefined)?.expanded === true;
			const status = details.status ?? "running";
			const running = status === "running";
			const icon = running ? "⏳" : status === "done" ? "✓" : status === "error" ? "✗" : "⊘";
			const color = running ? "warning" : status === "error" ? "error" : "success";

			const activities = details.activities ?? [];
			const shown = expanded ? activities : activities.slice(-LIVE_ACTIVITY_LIMIT);
			const header =
				`${icon} substep ${details.stepId}` +
				(details.stepTitle ? ` · ${details.stepTitle}` : "") +
				` · ${status} · ${formatDuration(details.durationMs ?? 0)}` +
				(!expanded && activities.length > shown.length ? ` · ${theme.fg("muted", `last ${shown.length} of ${activities.length} items`)} ` : "") +
				(expanded ? "" : theme.fg("muted", "(Ctrl+O to expand)"));

			const lines: string[] = [theme.fg(color, header)];
			for (const activity of shown) {
				lines.push(theme.fg("dim", `${activityMark(activity.kind)} ${activityPreview(activity.kind, activity.label)}`));
			}
			return {
				render(width: number): string[] {
					return lines.map((line) => line.slice(0, Math.max(0, width)));
				},
				invalidate(): void {},
			} as never;
		},
	});
}
