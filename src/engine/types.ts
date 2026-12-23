/**
 * Shared types of the step engine: run handles, step/sequence results, and
 * the dependency-injection surface (plan store + child factory).
 */

import type { ChildEvent, ChildFactory } from "../child/types.ts";
import type { SubstepsRunBus } from "../events.ts";
import type { HandoffMode } from "../prompt.ts";
import type { UsageTotals } from "../usage.ts";
import type { PlanStore, StepThinkingLevel } from "../plan.ts";

export interface StepActivity {
	at: number;
	kind: "text" | "thinking" | "tool_start" | "toolargs" | "tool_end" | "tool_update" | "note";
	label: string;
}

/** How a substeps_run sequence gates each step (PLAN.md 1.6). */
export type RunReviewMode = "none" | "parent" | "agent";

/** Why a watchdog stopped a run (subagents-ex RunStop reasons). */
export type WatchdogStopReason = "timeout" | "idle" | "max_turns";

export type RunStatus = "running" | "done" | "error" | "aborted";

export interface RunHandle {
	stepId: string;
	stepTitle: string;
	task: string;
	status: RunStatus;
	activities: StepActivity[];
	finalText?: string;
	error?: string;
	startedAt: number;
	endedAt?: number;
	/** OS pid of the managed child process, when the child exposes one (rpc factory). */
	childPid?: number;
	/** Bumped on every change so renderers can cheaply detect updates. */
	revision: number;
	/** Attempt number of this run (1-based; retries bump it). */
	attempt?: number;
	/** Set when a watchdog/limit stopped the run (status settles as "aborted"). */
	stopReason?: WatchdogStopReason;
	/** Output-contract problems of the final report (PLAN.md 2.3; marked, not retried again). */
	outputViolations?: string[];
	/** Accumulated child LLM usage (tokens/cost) of this run (PLAN.md 3.5). */
	usage?: UsageTotals;
}

export interface StepResult {
	stepId: string;
	stepTitle: string;
	status: Exclude<RunStatus, "running">;
	text: string;
	activities: StepActivity[];
	durationMs: number;
	error?: string;
	/** OS pid of the managed child process, when the child factory exposed one. */
	childPid?: number;
	/** Path of the durable step-result artifact (when resultsDir is configured). */
	artifactPath?: string;
	/** Attempt number of this run (1-based; retries bump it). */
	attempt?: number;
	/** Set when a watchdog/limit stopped the run. */
	stopReason?: WatchdogStopReason;
	/**
	 * Output-contract problems of the final report (PLAN.md 2.3): the step ran
	 * (and possibly auto-retried once) but the report still violates its
	 * declared contract. Marked on the result; the report text is kept.
	 */
	outputViolations?: string[];
	/** Accumulated child LLM usage (tokens/cost) of this step run (PLAN.md 3.5). */
	usage?: UsageTotals;
}

export interface RunStepOptions {
	/** Override the step task from the plan. */
	task?: string;
	/** Extra context for the child (review notes, decisions, file hints). */
	context?: string;
	/** External abort signal (e.g. the parent tool call's signal). */
	signal?: AbortSignal;
	/** Tool allowlist for the child. Highest precedence over step/agent/kind defaults. */
	tools?: string[];
	/** Model override for the child (name/pattern). Precedence: run param > plan step field > agent > engine default. */
	model?: string;
	/** Thinking-level override for the child. Same precedence as model. */
	thinking?: StepThinkingLevel;
	/** Working directory for the child (also the agent-resolution root). Defaults to the engine's cwd. */
	cwd?: string;
	/** Mirror child events as one-line strings (e.g. a watch window log). */
	eventSink?: (line: string) => void;
	/** Per-run handoff mode override; default: the engine's handoffMode ("deps"). */
	handoff?: HandoffMode;
	/** Re-run a failed step, appending the previous failure as feedback. */
	retry?: boolean;
	/** Hard timeout for this run in seconds (0/undefined = off). */
	timeoutSec?: number;
	/** Turn budget for this run (0/undefined = off). */
	maxTurns?: number;
	/** Idle watchdog window in ms; any child event resets it (0 = off). */
	idleTimeoutMs?: number;
}

/**
 * Options for substeps_run (PLAN.md 1.6): the engine drives a range of steps
 * itself, always exactly one child at a time (runStep's single-active guard
 * stays the invariant; no parallelism, no DAG scheduling).
 */
export interface RunSequenceOptions {
	/** First step to run (id or 1-based number). Default: the first non-done step. */
	from?: string | number;
	/** Last step to run (inclusive). Default: the last step of the plan. */
	until?: string | number;
	/**
	 * How each step is gated: "none" = run the whole range, aggregate at the
	 * end; "parent" = run ONE step (the next in range) and return to the parent
	 * for review; "agent" = a reviewer child gates every worker step
	 * (worker settles → reviewer runs → next worker).
	 */
	review?: RunReviewMode;
	/** Extra context for the child of the FIRST step (like substeps_step context). */
	context?: string;
	/** External abort signal (e.g. the parent tool call's signal); stops the sequence. */
	signal?: AbortSignal;
	/** Per-run handoff mode override for worker steps. */
	handoff?: HandoffMode;
	/** Working directory for the children (also the agent-resolution root). */
	cwd?: string;
	/** Reviewer-child model override (review:"agent" only). */
	reviewModel?: string;
	/** Reviewer-child thinking override. */
	reviewThinking?: StepThinkingLevel;
	/** Reviewer-child tool allowlist; default the "review" kind default. */
	reviewTools?: string[];
	/** Hard timeout per worker run in seconds (0/undefined = off). */
	timeoutSec?: number;
	/** Turn budget per worker run (0/undefined = off). */
	maxTurns?: number;
	/** Idle watchdog window per worker run in ms (0 = off). */
	idleTimeoutMs?: number;
}

/** The reviewer gate's outcome for one worker step (review:"agent"). */
export interface SequenceReviewOutcome {
	status: "done" | "error" | "aborted";
	durationMs: number;
	/** Capped preview of the review report. */
	textPreview: string;
	/** Durable reviewer artifact (<results>/<session>/<stepId>-review.md), when the engine has a resultsDir. */
	artifactPath?: string;
	error?: string;
	/** Accumulated reviewer-child LLM usage (PLAN.md 3.5). */
	usage?: UsageTotals;
}

/** One settled worker step inside a sequence result. */
export interface SequenceStepOutcome {
	stepId: string;
	stepTitle: string;
	status: "done" | "error" | "aborted";
	durationMs: number;
	attempt?: number;
	stopReason?: WatchdogStopReason;
	error?: string;
	artifactPath?: string;
	/** Capped preview of the worker's final report. */
	textPreview: string;
	/** Output-contract problems of the final report, when still violated (PLAN.md 2.3). */
	outputViolations?: string[];
	/** Accumulated worker-child LLM usage (PLAN.md 3.5). */
	usage?: UsageTotals;
	/** Present only in review:"agent" mode. */
	review?: SequenceReviewOutcome;
}

export interface SequenceResult {
	/** The gate mode this run used. */
	review: RunReviewMode;
	/** Steps run in this call, in order (empty when the range had nothing to do). */
	outcomes: SequenceStepOutcome[];
	/** Sum of the run durations of all outcomes. */
	totalDurationMs: number;
	/** Sum of the usage of all outcomes (workers + reviewer gates), PLAN.md 3.5. */
	totalUsage?: UsageTotals;
	/** Set when the sequence stopped before reaching `until`. */
	stoppedAt?: { stepId: string; reason: "error" | "aborted" | "review" };
	/** review:"parent" only: the full StepResult of the single step that ran. */
	single?: StepResult;
	/** review:"parent" only: the next non-done step in range to run, when any. */
	next?: string;
}

export interface StepEngineDeps {
	plan: PlanStore;
	createChild?: ChildFactory;
	model?: unknown;
	thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	cwd?: string;
	/** Called after plan mutations so the extension can persist entries. */
	onPlanChanged?: (plan: PlanStore) => void;
	/**
	 * Results artifact root: when set, every settled step is persisted as
	 * <resultsDir>/<sessionId>/<stepId>-<attempt>.md. Best-effort.
	 */
	resultsDir?: string;
	/** Session id for the results/<sessionId> dir; default "current". */
	getSessionId?: () => string | undefined;
	/**
	 * Which prior step reports the child prompt includes automatically:
	 * "deps" (default: only the step's dependsOn), "all" (every settled step
	 * before this one), or "none". Per-run override: RunStepOptions.handoff.
	 */
	handoffMode?: HandoffMode;
	/** Default per-step hard timeout in seconds; default config stepTimeoutSec() (off). */
	timeoutSec?: number;
	/** Default per-step turn budget; default config stepMaxTurns() (off). */
	maxTurns?: number;
	/** Default idle watchdog window (ms); default config idleTimeoutMs() (10 min). */
	idleTimeoutMs?: number;
	/**
	 * Run event bus (PLAN.md 3.6): receives substeps:run_started/updated/settled
	 * when the extension wires it to pi.events. Optional; absent = no bus.
	 */
	events?: SubstepsRunBus;
}