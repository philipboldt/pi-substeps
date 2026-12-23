/**
 * Pure rendering helpers for the pi-substeps surfaces: the step tool's live
 * content line, the finished-step result text with its activity trace, the
 * status report, and the error result envelope. No pi imports — everything
 * here is a pure function over RunHandle/StepResult/Plan and testable
 * without a TUI.
 */

import type { RunHandle, SequenceResult, StepResult } from "../engine.ts";
import { formatDuration, statusIcon, truncateText } from "../format.ts";
import { MAX_STEP_ATTEMPTS, type Plan } from "../plan.ts";
import { formatUsage, formatUsageTokens, type UsageReport } from "../usage.ts";

/** Activity lines shown in the live tool-call rendering while a step runs. */
export const LIVE_ACTIVITY_LIMIT = 10;

/** Activity trace lines appended to the finished step tool result. */
export const ACTIVITY_TRACE_LIMIT = 40;

/** One-line status for the tool's live content while a step runs. */
export function liveStatusLine(handle: RunHandle): string {
	const icon = handle.status === "running" ? "⏳" : handle.status === "done" ? "✓" : handle.status === "error" ? "✗" : "⊘";
	const usage = formatUsageTokens(handle.usage);
	return `${icon} step ${handle.stepId} ${handle.stepTitle} · ${handle.status} · ${formatDuration((handle.endedAt ?? Date.now()) - handle.startedAt)}` +
		(usage ? ` · ${usage}` : "");
}

/** Compact 1-cell-wide marker per activity kind (mirrors the watch viewer). */
export function activityMark(kind: string): string {
	switch (kind) {
		case "tool_start": return "›";
		case "tool_end": return "↳";
		case "text": return "❯";
		case "thinking": return "┊";
		case "toolargs": return "…";
		default: return "·";
	}
}

/** Single-line preview of an activity label: head for short, tail for streams. */
export function activityPreview(kind: string, label: string, maxChars = 160): string {
	const flat = label.replace(/\s+/g, " ").trim();
	const cap = Math.max(4, maxChars);
	if (flat.length <= cap) return flat;
	// Streaming text/thinking grows forward: the tail is the live part.
	return kind === "text" || kind === "thinking" ? `…${flat.slice(-(cap - 1))}` : `${flat.slice(0, cap - 1)}…`;
}

/** Full status report: goal, per-step markers, and the active/last run line. */
export function renderStatus(planObject: Plan | undefined, run: RunHandle | undefined, usage?: UsageReport): string {
	if (!planObject) return "No plan set. Use substeps_plan to create one.";
	const lines: string[] = [`Goal: ${planObject.goal}`, ""];
	planObject.steps.forEach((step, i) => {
		const marker = step.status === "running" ? "⏳" : statusIcon(step.status);
		const attempts = step.attempts > 1 ? `  (attempt ${step.attempts}/${MAX_STEP_ATTEMPTS})` : "";
		const kind = step.kind && step.kind !== "work" ? ` [${step.kind}]` : "";
		const stepTokens = formatUsageTokens(usage?.steps[step.id]);
		const usageNote = stepTokens ? ` · ${stepTokens}` : "";
		lines.push(`${marker} ${i + 1}. [${step.id}] ${step.title}${kind}${step.status === "running" ? "  (running)" : ""}${attempts}${usageNote}`);
	});
	// Plan cost so far (PLAN.md 3.5): summed child usage of all settled steps.
	const planUsage = formatUsage(usage?.plan);
	if (planUsage) lines.push("", `Plan usage so far: ${planUsage}`);
	if (run) {
		lines.push("");
		const runUsage = formatUsage(run.usage);
		lines.push(
			`Last run: ${run.stepId} ${run.stepTitle} · ${run.status} · ${formatDuration((run.endedAt ?? Date.now()) - run.startedAt)}` +
				(run.childPid != null ? ` · pid ${run.childPid}` : "") +
				(runUsage ? ` · ${runUsage}` : ""),
		);
	}
	lines.push("", "Run a step: substeps_step { step: 1 }. Watch: /substeps watch or alt+w.");
	return lines.join("\n");
}

/** Finished-step tool result text: header, report/error body, artifact path, activity trace. */
export function renderStepResult(result: StepResult): string {
	const attemptNote = result.attempt != null && result.attempt > 1 ? ` · attempt ${result.attempt}/${MAX_STEP_ATTEMPTS}` : "";
	const stopNote = result.stopReason ? ` · stopped by ${result.stopReason === "max_turns" ? "turn budget" : `${result.stopReason} watchdog`}` : "";
	const contractNote = result.outputViolations?.length ? ` · output contract violated` : "";
	const usageNote = formatUsage(result.usage) ? ` · ${formatUsage(result.usage)}` : "";
	const head = `Step ${result.stepId} — ${result.stepTitle}\nStatus: ${result.status} · ${formatDuration(result.durationMs)}${attemptNote}${stopNote}${contractNote}${usageNote}`;
	let body: string;
	if (result.status === "error") {
		body = `${head}\n\nError:\n${result.error ?? "unknown"}`;
	} else {
		const text = result.text.trim() || "(no final report from subagent)";
		body = `${head}\n\nSubagent report:\n${truncateText(text, 8000, 120)}`;
	}
	if (result.outputViolations?.length) {
		body += `\n\nOutput contract violated (report kept as-is):\n${result.outputViolations.map((violation) => `- ${violation}`).join("\n")}`;
	}
	// The preview above is capped at 8k chars; the full report + activity log
	// always live in the durable artifact (when the write succeeded).
	const artifactNote = result.artifactPath
		? `\n\nFull report saved to: ${result.artifactPath}\nRead it back (paginated) with substeps_result { step: "${result.stepId}" }.`
		: "";
	return `${body}${artifactNote}\n\n${renderActivityTrace(result)}`;
}

/**
 * Compact activity trace appended to every step tool result. In TUI the
 * widget/overlay shows the stream live; in RPC/chat the tool result is the
 * only channel, so the manager chat can see what the subagent was doing:
 * tool calls with arg/result previews (same truncation rules as the widget)
 * plus the managed child pid. Capped at the last ACTIVITY_TRACE_LIMIT lines.
 */
function renderActivityTrace(result: StepResult): string {
	const activities = result.activities;
	const shown = activities.slice(-ACTIVITY_TRACE_LIMIT);
	const notes: string[] = [];
	if (activities.length > shown.length) notes.push(`last ${shown.length} of ${activities.length}`);
	if (result.childPid != null) notes.push(`child pid ${result.childPid}`);
	const header = notes.length > 0 ? `## Subagent activity (${notes.join(" · ")})` : "## Subagent activity";
	if (shown.length === 0) return `${header}\n(none recorded)`;
	const lines = shown.map((act) => `${activityMark(act.kind)} ${activityPreview(act.kind, act.label)}`);
	return [header, ...lines].join("\n");
}

/**
 * Aggregate summary for a substeps_run call (review:"none"/"agent"): one
 * line per step plus its review gate when present. Per-step previews stay
 * short (sequence previews are already capped); the full reports live in the
 * step artifacts — every line names its path (tool-result cap awareness).
 */
export function renderSequenceResult(result: SequenceResult): string {
	const lines: string[] = [];
	const headParts = [`Substeps run — review: ${result.review}`, `${result.outcomes.length} step${result.outcomes.length === 1 ? "" : "s"}`, formatDuration(result.totalDurationMs)];
	const totalUsage = formatUsage(result.totalUsage);
	if (totalUsage) headParts.push(totalUsage);
	if (result.stoppedAt) headParts.push(`stopped at ${result.stoppedAt.stepId} (${result.stoppedAt.reason})`);
	lines.push(headParts.join(" · "));
	for (const outcome of result.outcomes) {
		const icon = outcome.status === "done" ? "✓" : outcome.status === "error" ? "✗" : "⊘";
		const attempt = outcome.attempt != null && outcome.attempt > 1 ? ` · attempt ${outcome.attempt}` : "";
		const stop = outcome.stopReason ? ` · ${outcome.stopReason === "max_turns" ? "turn budget" : `${outcome.stopReason} watchdog`}` : "";
		const tokens = formatUsageTokens(outcome.usage);
		lines.push(`${icon} ${outcome.stepId} — ${outcome.stepTitle} · ${outcome.status} · ${formatDuration(outcome.durationMs)}${attempt}${stop}${tokens ? ` · ${tokens}` : ""}`);
		if (outcome.status === "error") {
			lines.push(`  Error: ${truncateText(outcome.error ?? "unknown", 500, 60)}`);
		} else if (outcome.textPreview !== "(no final report)") {
			lines.push(`  ${truncateText(outcome.textPreview, 300, 60)}`);
		}
		if (outcome.outputViolations?.length) {
			lines.push(`  ⚠ output contract violated: ${truncateText(outcome.outputViolations[0], 300, 60)}`);
		}
		if (outcome.artifactPath) {
			lines.push(`  Full report: ${outcome.artifactPath} (substeps_result { step: "${outcome.stepId}" })`);
		}
		if (outcome.review) {
			const rIcon = outcome.review.status === "done" ? "✓" : outcome.review.status === "error" ? "✗" : "⊘";
			const rTokens = formatUsageTokens(outcome.review.usage);
			lines.push(`  ${rIcon} review · ${outcome.review.status} · ${formatDuration(outcome.review.durationMs)}${rTokens ? ` · ${rTokens}` : ""}`);
			if (outcome.review.status === "error") lines.push(`    Error: ${truncateText(outcome.review.error ?? "unknown", 500, 60)}`);
			else lines.push(`    ${truncateText(outcome.review.textPreview, 300, 60)}`);
		}
	}
	if (result.outcomes.length === 0) {
		lines.push("(nothing to run — every step in range is already done)");
	}
	return lines.join("\n");
}

/** Tool-result envelope for a guard error (e.g. no plan set). */
export function errorResult(message: string): {
	content: Array<{ type: "text"; text: string }>;
	details: { error: string };
	isError: true;
} {
	return { content: [{ type: "text", text: `Error: ${message}` }], details: { error: message }, isError: true };
}