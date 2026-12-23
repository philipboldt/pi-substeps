/**
 * substeps_run tool: the auto-advance loop (PLAN.md 1.6). The engine drives a
 * range of steps itself — always exactly one child at a time (runStep's
 * single-active guard). review:"parent" advances ONE step per call (today's
 * substeps_step behavior, but the engine picks the next step); review:"none"
 * runs the whole range with an aggregated summary; review:"agent" gates every
 * worker step with a reviewer child. substeps_step stays the manual default.
 */

import { defineTool } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { coerceWatchValue } from "../config.ts";
import type { RunHandle } from "../engine.ts";
import { formatDuration } from "../format.ts";
import { createProgressEmitter } from "../progress.ts";
import {
	LIVE_ACTIVITY_LIMIT,
	errorResult,
	liveStatusLine,
	renderSequenceResult,
	renderStepResult,
} from "../ui/render.ts";
import { openViewer } from "../ui/viewer.ts";
import type { SubstepsToolContext } from "./context.ts";

/** Tick interval (TUI only) so elapsed time updates smoothly during quiet waits. */
const INLINE_TICK_MS = 1000;

export function createSubstepsRunTool(deps: SubstepsToolContext) {
	const { plan, engine } = deps;

	return defineTool({
		name: "substeps_run",
		label: "Substeps: run sequence",
		description:
			"Auto-advance: the engine drives a range of plan steps itself (one child at a time). " +
			"review: 'parent' (default) = run the NEXT step in range and return its report for your review (call again to advance); " +
			"'none' = run every step in range, stop on the first error/abort, return an aggregated summary; " +
			"'agent' = like 'none', but a reviewer subagent gates every step (worker settles → reviewer runs → next worker). " +
			"substeps_step remains the single-step manual default.",
		parameters: Type.Object({
			from: Type.Optional(
				Type.Union([Type.Number(), Type.String()], { description: "First step to run (s1, s2, ... or 1-based number). Default: the first step not yet done." }),
			),
			until: Type.Optional(Type.Union([Type.Number(), Type.String()], { description: "Last step to run (inclusive). Default: the last step of the plan." })),
			review: Type.Optional(
				Type.Union(
					[Type.Literal("none"), Type.Literal("parent"), Type.Literal("agent")],
					{ description: "'parent' (default): one step per call, back to you with its report. 'none': run the whole range, aggregate. 'agent': a reviewer child gates each step." },
				),
			),
			context: Type.Optional(Type.String({ description: "Extra context for the subagent of the FIRST step (e.g. review notes, decisions)." })),
			watch: Type.Optional(
				Type.Union(
					[Type.Literal("auto"), Type.Literal("overlay"), Type.Boolean(), Type.String()],
					{ description: "In-TUI visibility: 'overlay' (full-screen overlay, default), 'auto' (live trace inline in the chat window), false (compact status only)." },
				),
			),
		}),
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			if (!plan.getPlan()) {
				return errorResult("No plan set. Use substeps_plan first.");
			}

			const w = coerceWatchValue(params.watch ?? "overlay");
			// 'overlay' is the default (full-screen overlay in the TUI); false
			// keeps a compact status line only. Legacy 'window' (once an external
			// watch window) is treated exactly like 'auto': inline in the TUI,
			// none in RPC/print.
			const mode =
				w === false ? "none" :
				w === "overlay" && ctx.mode === "tui" ? "overlay" :
				ctx.mode === "tui" ? "inline" : "none";

			if (mode === "overlay") {
				openViewer(engine, plan, ctx);
			} else if (mode === "none" && ctx.mode !== "tui") {
				ctx.ui.notify("Substeps run started (no live watch)", "info");
			}

			// Non-TUI progress channel: one notify line per meaningful child
			// event moment (same emitter as substeps_step; it follows whatever
			// handle the engine publishes — worker steps AND reviewer gates).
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
			const tick =
				ctx.mode === "tui" && onUpdate
					? setInterval(() => {
							if (engine.active) pushLiveUpdate(engine.active);
						}, INLINE_TICK_MS)
					: undefined;
			(tick as { unref?: () => void } | undefined)?.unref?.();

			let sequence;
			try {
				sequence = await engine.runSequence({
					...(params.from != null ? { from: params.from } : {}),
					...(params.until != null ? { until: params.until } : {}),
					...(params.review ? { review: params.review } : { review: "parent" }),
					...(params.context ? { context: params.context } : {}),
					...(signal ? { signal } : {}),
				});
			} finally {
				if (tick) clearInterval(tick);
				unsubLive();
				unsubProgress?.();
				emitter?.flush();
			}

			const review = sequence.review;
			const text =
				review === "parent" && sequence.single
					? renderStepResult(sequence.single) +
						(sequence.next
							? `\n\nSequence stopped after this step for parent review. Advance with substeps_run (next: ${sequence.next}) or substeps_step { step: "${sequence.next}" }.`
							: "\n\nSequence complete — every step in range is done.")
					: renderSequenceResult(sequence);

			return {
				content: [{ type: "text", text }],
				details: {
					review,
					...(sequence.next ? { next: sequence.next } : {}),
					...(sequence.stoppedAt ? { stoppedAt: sequence.stoppedAt } : {}),
					totalDurationMs: sequence.totalDurationMs,
					stepCount: sequence.outcomes.length,
					doneCount: sequence.outcomes.filter((o) => o.status === "done").length,
					// review:"parent" surfaces the single step like substeps_step does.
					...(sequence.single
						? {
								stepId: sequence.single.stepId,
								stepTitle: sequence.single.stepTitle,
								status: sequence.single.status,
								durationMs: sequence.single.durationMs,
								...(sequence.single.childPid != null ? { pid: sequence.single.childPid } : {}),
								...(sequence.single.attempt != null ? { attempt: sequence.single.attempt } : {}),
							}
						: {}),
					steps: sequence.outcomes.map((o) => ({
						stepId: o.stepId,
						stepTitle: o.stepTitle,
						status: o.status,
						durationMs: o.durationMs,
						...(o.attempt != null ? { attempt: o.attempt } : {}),
						...(o.artifactPath ? { artifactPath: o.artifactPath } : {}),
						...(o.review ? { review: { status: o.review.status, durationMs: o.review.durationMs, ...(o.review.artifactPath ? { artifactPath: o.review.artifactPath } : {}) } } : {}),
					})),
				},
			};
		},
		renderResult(result, options, theme) {
			const details = result.details as {
				review?: string;
				stepCount?: number;
				doneCount?: number;
				totalDurationMs?: number;
				stoppedAt?: { stepId: string; reason: string };
				next?: string;
				steps?: Array<{ stepId: string; status: string; review?: { status: string } }>;
				stepId?: string;
				status?: string;
			} | undefined;
			if (!details) return { render: () => [], invalidate(): void {} };

			const expanded = (options as { expanded?: boolean } | undefined)?.expanded === true;
			const lines: string[] = [];

			// review:"parent" reuses the single-step details (renderStepResult shape).
			if (details.stepId) {
				const running = details.status === "running";
				const icon = running ? "⏳" : details.status === "done" ? "✓" : details.status === "error" ? "✗" : "⊘";
				lines.push(
					theme.fg(running ? "warning" : details.status === "error" ? "error" : "success", `▶ substeps run · review parent · ${icon} step ${details.stepId} ${details.status}`),
				);
				if (details.next) lines.push(theme.fg("muted", `next: ${details.next}`));
			} else {
				const allDone = (details.doneCount ?? 0) === (details.stepCount ?? 0);
				const icon = details.stoppedAt ? "⊘" : allDone ? "✓" : "✗";
				const headParts = [
					`${icon} substeps run`,
					`review ${details.review ?? "none"}`,
					`${details.doneCount ?? 0}/${details.stepCount ?? 0} done`,
					formatDuration(details.totalDurationMs ?? 0),
					...(details.stoppedAt ? [`stopped at ${details.stoppedAt.stepId} (${details.stoppedAt.reason})`] : []),
				];
				lines.push(theme.fg(details.stoppedAt ? "warning" : allDone ? "success" : "error", headParts.join(" · ")));
				const shown = expanded ? details.steps ?? [] : (details.steps ?? []).slice(-LIVE_ACTIVITY_LIMIT);
				for (const step of shown) {
					const mark = step.status === "done" ? "✓" : step.status === "error" ? "✗" : "⊘";
					const review = step.review ? ` · review ${step.review.status === "done" ? "✓" : step.review.status === "error" ? "✗" : "⊘"}` : "";
					lines.push(theme.fg("dim", ` ${mark} ${step.stepId} ${step.status}${review}`));
				}
				if (!expanded && (details.steps?.length ?? 0) > shown.length) {
					lines.push(theme.fg("muted", ` (last ${shown.length} of ${details.steps?.length})`));
				}
				if (details.next) lines.push(theme.fg("muted", `next: ${details.next}`));
			}

			return {
				render(width: number): string[] {
					const maxWidth = Math.max(0, width);
					return lines.map((line) => truncateToWidth(line, maxWidth, "…"));
				},
				invalidate(): void {},
			};
		},
	});
}