/**
 * substeps_step tool: runs one plan step with a fresh subagent (clean
 * context). Owns the in-TUI live inline view inside the chat window's tool
 * block (plus optional /substeps watch overlay) and non-TUI RPC progress.
 */

import { defineTool } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { coerceWatchValue } from "../config.ts";
import type { RunHandle, StepResult } from "../engine.ts";
import { formatDuration } from "../format.ts";
import { createProgressEmitter } from "../progress.ts";
import { STEP_THINKING_LEVELS } from "../plan.ts";
import {
	ACTIVITY_TRACE_LIMIT,
	activityMark,
	activityPreview,
	errorResult,
	liveStatusLine,
	LIVE_ACTIVITY_LIMIT,
	renderStepResult,
} from "../ui/render.ts";
import { openViewer } from "../ui/viewer.ts";
import type { SubstepsToolContext } from "./context.ts";

/** Tick interval (TUI only) so elapsed time updates smoothly during quiet waits. */
const INLINE_TICK_MS = 1000;

export function createSubstepsStepTool(deps: SubstepsToolContext) {
	const { plan, engine } = deps;

	return defineTool({
		name: "substeps_step",
		label: "Substeps: run step",
		description:
			"Run one plan step with a fresh subagent (clean context). Only one step runs at a time. Returns the subagent's final report. Review it, then run the next step. Optional context is passed to the subagent (e.g. notes from earlier steps). On a failed step, retry: true re-runs it with the previous failure appended as feedback (max 3 attempts).",
		parameters: Type.Object({
			step: Type.Union([Type.Number(), Type.String()], { description: "Step id (s1, s2, ...) or number (1-based index)" }),
			task: Type.Optional(Type.String({ description: "Override the step's task text" })),
			context: Type.Optional(Type.String({ description: "Extra context for the subagent (decisions, review notes, file hints)" })),
			handoff: Type.Optional(
				Type.Union(
					[Type.Literal("all"), Type.Literal("deps"), Type.Literal("none")],
					{ description: "Which earlier step reports the prompt carries automatically: 'deps' (the step's dependsOn; default), 'all' (every settled step before this one), 'none'." },
				),
			),
			retry: Type.Optional(
				Type.Boolean({ description: "Re-run a failed step: the previous error/report is appended to the prompt as failure feedback. Max 3 attempts per step." }),
			),
			model: Type.Optional(Type.String({ description: "Model override for this step's child (name or pattern). Precedence: here > plan step field > agent type > engine default." })),
			thinking: Type.Optional(
				Type.Union(STEP_THINKING_LEVELS.map((level) => Type.Literal(level)), {
					description: "Thinking-level override for this step's child. Same precedence as model.",
				}),
			),
			tools: Type.Optional(
				Type.Array(Type.String(), {
					description: "Tool allowlist for this step's child (tool names; unknown names are ignored). Overrides the step/agent tool defaults and the kind default.",
				}),
			),
			cwd: Type.Optional(Type.String({ description: "Working directory for this step's child (also the root for .pi/agents resolution). Default: the parent's cwd." })),
			watch: Type.Optional(
				Type.Union(
					[Type.Literal("auto"), Type.Literal("overlay"), Type.Boolean(), Type.String()],
					{ description: "In-TUI visibility during the step: 'overlay' (in-TUI live overlay, default), 'auto' (live trace inline in the chat window, none in RPC), false (compact status only). Never opens an external terminal window. String forms like 'false'/'true' are coerced." },
				),
			),
		}),
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			if (!plan.getPlan()) {
				return errorResult("No plan set. Use substeps_plan first.");
			}

			const w = coerceWatchValue(params.watch ?? "overlay");
			// Render live progress directly inside the chat window's tool block
			// (nothing below the input line, and never open a second terminal
			// window). 'overlay' opens the full-screen scrollable overlay (the
			// default); false keeps the running tool block to a single summary
			// line. Legacy 'window' (once an external watch window) is treated
			// exactly like 'auto': inline in the TUI, none in RPC.
			const mode =
				w === false ? "none" :
				w === "overlay" && ctx.mode === "tui" ? "overlay" :
				ctx.mode === "tui" ? "inline" : "none";

			if (mode === "overlay") {
				openViewer(engine, plan, ctx);
			} else if (mode === "none" && ctx.mode !== "tui") {
				ctx.ui.notify("Substep running (no live watch)", "info");
			}

			// Live progress channel for non-TUI modes (RPC / print): pi turns each
			// notify into an `extension_ui_request` (method=notify) on stdout so
			// drivers/chat managers see live progress without polling. In TUI mode
			// ctx.ui.notify appends a permanent line into the chat log that lingers
			// after the step finishes, so skip it there.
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
			const pushLiveUpdate = (handle: RunHandle): void => {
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
						activities: handle.activities.slice(-LIVE_ACTIVITY_LIMIT * 2).map(({ kind, label }) => ({ kind, label })),
					},
				});
			};
			const unsubLive = engine.onUpdate(pushLiveUpdate);
			// In TUI, tick elapsed duration once per second during quiet waits.
			const tick =
				ctx.mode === "tui" && onUpdate
					? setInterval(() => {
							if (engine.active) pushLiveUpdate(engine.active);
						}, INLINE_TICK_MS)
					: undefined;
			(tick as { unref?: () => void } | undefined)?.unref?.();

			let result: StepResult;
			try {
				result = await engine.runStep(params.step, {
					task: params.task,
					context: params.context,
					signal,
					cwd: params.cwd ?? ctx.cwd,
					...(params.handoff ? { handoff: params.handoff } : {}),
					...(params.retry ? { retry: true } : {}),
					...(params.model ? { model: params.model } : {}),
					...(params.thinking ? { thinking: params.thinking } : {}),
					...(params.tools && params.tools.length > 0 ? { tools: params.tools } : {}),
				});
			} finally {
				if (tick) clearInterval(tick);
				unsubLive();
				unsubProgress?.();
				emitter?.flush();
			}

			return {
				content: [{ type: "text", text: renderStepResult(result) }],
				details: {
					stepId: result.stepId,
					stepTitle: result.stepTitle,
					status: result.status,
					durationMs: result.durationMs,
					activityCount: result.activities.length,
					...(result.childPid != null ? { pid: result.childPid } : {}),
					...(result.attempt != null ? { attempt: result.attempt } : {}),
					...(result.stopReason ? { stopReason: result.stopReason } : {}),
					activities: result.activities.slice(-ACTIVITY_TRACE_LIMIT).map(({ kind, label }) => ({ kind, label })),
				},
			};
		},
		renderResult(result, options, theme) {
			const details = result.details as {
				stepId?: string;
				stepTitle?: string;
				status?: string;
				durationMs?: number;
				pid?: number;
				attempt?: number;
				stopReason?: string;
				activityCount?: number;
				inlineLive?: boolean;
				activities?: Array<{ kind: string; label: string }>;
			} | undefined;
			if (!details?.stepId) return { render: () => [], invalidate(): void {} };

			const expanded = (options as { expanded?: boolean } | undefined)?.expanded === true;
			const status = details.status ?? "running";
			const running = status === "running";
			const icon = running ? "⏳" : status === "done" ? "✓" : status === "error" ? "✗" : "⊘";
			const color = running ? "warning" : status === "error" ? "error" : "success";

			const activities = (details.activities ?? []).filter((a) => a.label.replace(/\s+/g, " ").trim().length > 0);
			const totalActivities = details.activityCount ?? activities.length;
			// Show the live activity stream inline in the chat window while
			// running (unless watch:false / overlay), and collapse to a clean
			// 1-line summary when finished. Ctrl+O always expands the trace.
			const showActivities = expanded || (running && details.inlineLive !== false);
			const shown = !showActivities ? [] : expanded ? activities : activities.slice(-LIVE_ACTIVITY_LIMIT);

			const headerParts = [
				`${icon} substep ${details.stepId}`,
				...(details.stepTitle ? [details.stepTitle] : []),
				status,
				formatDuration(details.durationMs ?? 0),
				...(details.attempt != null && details.attempt > 1 ? [`attempt ${details.attempt}`] : []),
				...(!showActivities && totalActivities > 0 ? [`${totalActivities} ${totalActivities === 1 ? "item" : "items"}`] : []),
				...(details.pid != null ? [`pid ${details.pid}`] : []),
			];
			let header = theme.fg(color, headerParts.join(" · "));
			if (showActivities && !expanded && totalActivities > shown.length) {
				header += ` · ${theme.fg("muted", `last ${shown.length} of ${totalActivities} items`)}`;
			}
			if (!expanded && totalActivities > 0) {
				header += ` ${theme.fg("muted", "(Ctrl+O to expand)")}`;
			}

			return {
				render(width: number): string[] {
					const maxWidth = Math.max(0, width);
					const previewCap = Math.max(20, maxWidth - 2);
					const lines: string[] = [truncateToWidth(header, maxWidth, "…")];
					for (const activity of shown) {
						const text = activityPreview(activity.kind, activity.label, previewCap);
						if (!text) continue;
						const line = theme.fg("dim", `${activityMark(activity.kind)} ${text}`);
						lines.push(truncateToWidth(line, maxWidth, "…"));
					}
					return lines;
				},
				invalidate(): void {},
			};
		},
	});
}
