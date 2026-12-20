/**
 * Step engine: runs plan steps one at a time through a ChildFactory.
 *
 * - Single-active guard: only one subagent may run at a time.
 * - Every step gets a fresh child (clean context) via the factory.
 * - Child session events are mapped to a compact activity log that both the
 *   tool result and the live viewer render.
 * - The engine is dependency-injected (plan store + child factory) so it is
 *   fully testable without pi.
 */

import type { ChildEvent, ChildFactory } from "./child/types.ts";
import { sdkChildFactory } from "./child/sdk.ts";
import { resolveAgent } from "./agents.ts";
import { idleTimeoutMs as configIdleTimeoutMs, stepMaxTurns as configStepMaxTurns, stepTimeoutSec as configStepTimeoutSec } from "./config.ts";
import {
	HANDOFF_TOTAL_CAP,
	buildPlanOverview,
	buildReviewPrompt,
	buildStepPrompt,
	expandTaskPlaceholders,
	type HandoffMode,
	type HandoffSection,
} from "./prompt.ts";
import { readResultReport, writeResultArtifact } from "./results.ts";
import { describeChildEvent, formatToolCall, resultPreview } from "./format.ts";
import { kindDefaultTools, MAX_STEP_ATTEMPTS, PlanStore, type PlanStep, type StepStatus, type StepThinkingLevel } from "./plan.ts";

export interface StepActivity {
	at: number;
	kind: "text" | "thinking" | "tool_start" | "toolargs" | "tool_end" | "tool_update" | "note";
	label: string;
}

/** Cap for streamed tool-argument deltas (the watch window uses the same). */
const TOOL_ARGS_MAX = 600;

/** Cap for the retry failure-feedback text in the prompt. */
const RETRY_FEEDBACK_CAP = 2000;

/** Cap for the per-step report preview inside a sequence result. */
const SEQUENCE_PREVIEW_CAP = 600;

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
}

export class StepEngine {
	#deps: StepEngineDeps;
	#createChild: ChildFactory;
	#active: RunHandle | undefined;
	#activeChild: import("./child/types.ts").ChildHandle | undefined;
	#last: RunHandle | undefined;
	/** Settled step reports by step id (in-memory fallback when no artifacts). */
	#results = new Map<string, string>();
	#listeners = new Set<(handle: RunHandle) => void>();
	#eventListeners = new Set<(handle: RunHandle, event: ChildEvent) => void>();

	constructor(deps: StepEngineDeps) {
		this.#deps = deps;
		this.#createChild = deps.createChild ?? sdkChildFactory;
	}

	get active(): RunHandle | undefined {
		return this.#active;
	}

	get last(): RunHandle | undefined {
		return this.#last;
	}

	get plan(): PlanStore {
		return this.#deps.plan;
	}

	/** Subscribe to run handle changes (for the viewer). Returns unsubscribe. */
	onUpdate(listener: (handle: RunHandle) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Subscribe to every child event (for live widgets). Returns unsubscribe. */
	onEvent(listener: (handle: RunHandle, event: ChildEvent) => void): () => void {
		this.#eventListeners.add(listener);
		return () => this.#eventListeners.delete(listener);
	}

	#emit(): void {
		const handle = this.#active ?? this.#last;
		if (!handle) return;
		handle.revision += 1;
		for (const listener of this.#listeners) listener(handle);
	}

	async runStep(ref: string | number, options: RunStepOptions = {}): Promise<StepResult> {
		const plan = this.#deps.plan;
		const storePlan = plan.getPlan();
		if (!storePlan) throw new Error("No plan set. Use the substeps_plan tool first.");

		if (this.#active) {
			throw new Error(
				`Step "${this.#active.stepId}" (${this.#active.stepTitle}) is still running. Only one subagent runs at a time — wait for it, or interrupt it.`,
			);
		}

		const step = plan.step(ref);
		if (!step) throw new Error(`Unknown step "${ref}". Use substeps_status to list steps.`);

		// Retry with failure feedback: only a previously failed/aborted step may
		// be retried, and the attempts are capped (substeps-ex: max 3 total).
		const retryRequested = options.retry === true;
		if (retryRequested) {
			if (step.status !== "error" && step.status !== "aborted") {
				throw new Error(
					`Step "${step.id}" (${step.title}) is not retryable: its last status is "${step.status}". retry: true re-runs the last failed attempt with its failure as feedback.`,
				);
			}
			if (step.attempts >= MAX_STEP_ATTEMPTS) {
				throw new Error(
					`Step "${step.id}" already used ${step.attempts} of ${MAX_STEP_ATTEMPTS} attempts (cap). Adjust its task/context, or run it without retry.`,
				);
			}
		}

		const index = plan.stepIndex(step.id);
		const handoffMode = options.handoff ?? this.#deps.handoffMode ?? "deps";
		const rawTask = options.task?.trim() || step.task;
		// Literal placeholders ({previous}, {steps.sN}) expand before the spawn;
		// a reference without a result yet fails the run with a clear error.
		const task = expandTaskPlaceholders(rawTask, (ref) => this.#resolvePlaceholder(step, ref));
		const previousResults = this.#collectHandoff(step, handoffMode);
		const retryFeedback = retryRequested ? this.#retryFeedback(step) : undefined;

		// Per-step configuration + agent types (PLAN.md 1.5/2.4). Precedence for
		// model/thinking/tools: run param > plan step field > agent definition >
		// engine default; tools additionally fall back to the kind default. An
		// agent named on the step but nowhere on disk fails the run with a clear
		// error (a typo'd agent must not silently run with built-in behavior).
		const runCwd = options.cwd ?? this.#deps.cwd;
		const agentDef = step.agent ? resolveAgent(step.agent, runCwd) : undefined;
		if (step.agent && !agentDef) {
			throw new Error(
				`Step "${step.id}" (${step.title}) names agent "${step.agent}", but no .pi/agents/${step.agent}.md was found from "${runCwd ?? process.cwd()}" upward. Create the agent file, or edit the step to drop the agent.`,
			);
		}
		const model = options.model ?? step.model ?? agentDef?.model ?? this.#deps.model;
		const thinkingLevel = options.thinking ?? step.thinking ?? (agentDef?.thinking as StepThinkingLevel | undefined) ?? this.#deps.thinkingLevel;
		const tools = options.tools ?? step.tools ?? agentDef?.tools ?? kindDefaultTools(step.kind);

		const handle: RunHandle = {
			stepId: step.id,
			stepTitle: step.title,
			task,
			status: "running",
			activities: [],
			startedAt: Date.now(),
			revision: 0,
		};
		this.#active = handle;
		this.#last = handle;

		plan.markRunning(step.id);
		handle.attempt = step.attempts;
		this.#deps.onPlanChanged?.(plan);
		this.#emit();

		let child: import("./child/types.ts").ChildHandle | undefined;
		// Debug mirror of child events (PI_SUBSTEPS_DEBUG=1 → stderr, or explicit sink).
		const debugSink: ((line: string) => void) | undefined =
			options.eventSink ??
			(process.env.PI_SUBSTEPS_DEBUG ? (line) => process.stderr.write(line + "\n") : undefined);
		let unsubscribe: (() => void) | undefined;
		let aborted = false;

		// Watchdog/limits (subagents-ex semantics): a hard timeout, an idle
		// watchdog reset by EVERY child event, and an optional turn budget.
		// Any trigger notes an activity, flips the run into aborted, and
		// tree-kills the child via its handle (abort → killTree in rpc mode).
		const idleMs = options.idleTimeoutMs ?? this.#deps.idleTimeoutMs ?? configIdleTimeoutMs();
		const timeoutSec = options.timeoutSec ?? this.#deps.timeoutSec ?? configStepTimeoutSec();
		const maxTurns = options.maxTurns ?? this.#deps.maxTurns ?? configStepMaxTurns();
		let turns = 0;
		let idleTimer: ReturnType<typeof setTimeout> | undefined;
		let hardTimer: ReturnType<typeof setTimeout> | undefined;
		const triggerStop = (reason: WatchdogStopReason, message: string): void => {
			if (aborted || handle.status !== "running") return;
			handle.stopReason = reason;
			aborted = true;
			this.#addActivity(handle, "note", message);
			void this.#activeChild?.abort().catch(() => {});
		};
		const armIdle = (): void => {
			if (!idleMs) return;
			if (idleTimer) clearTimeout(idleTimer);
			idleTimer = setTimeout(
				() => triggerStop("idle", `No child events for ${Math.round(idleMs / 1000)}s — idle watchdog abort`),
				idleMs,
			);
			(idleTimer as { unref?: () => void }).unref?.();
		};

		const onAbort = (): void => {
			aborted = true;
			void this.#activeChild?.abort().catch(() => {});
		};
		if (options.signal) {
			if (options.signal.aborted) onAbort();
			else options.signal.addEventListener("abort", onAbort, { once: true });
		}

		try {
			child = await this.#createChild({
				cwd: runCwd,
				model,
				thinkingLevel,
				// Tool selection: an explicit per-run allowlist wins; otherwise a
				// review/research step falls back to its kind's read-only default
				// (PLAN.md 2.2), and "work" steps keep pi's default selection.
				// An agent type's tools sit in between (run > step > agent > kind).
				tools,
				handoff: handoffMode,
				// Agent system prompt (PLAN.md 2.4): replaces the child's base prompt.
				...(agentDef?.systemPrompt ? { systemPrompt: agentDef.systemPrompt } : {}),
			});
			this.#activeChild = child;

			// Managed children (rpc factory) expose their OS pid: show it in the
			// manager surfaces (widget, overlay, status) before anything else fires.
			if (typeof child.pid === "number") handle.childPid = child.pid;

			unsubscribe = child.subscribe((event) => {
				// Every child event is progress: reset the idle watchdog.
				armIdle();
				if (event.type === "turn_end" && maxTurns) {
					turns += 1;
					if (turns >= maxTurns) triggerStop("max_turns", `Turn budget reached (${maxTurns} turns) — aborting`);
				}
				this.#recordActivity(handle, event);
				if (debugSink) {
					try {
						debugSink(`[substeps] ${describeChildEvent(event)}`);
					} catch {
						/* debug sink must never break the run */
					}
				}
			});

			const prompt = buildStepPrompt({
				goal: storePlan.goal,
				stepTitle: step.title,
				stepTask: task,
				stepNumber: index + 1,
				stepCount: storePlan.steps.length,
				planOverview: buildPlanOverview(storePlan.steps),
				parentContext: options.context,
				previousResults,
				...(retryFeedback ? { retryFeedback } : {}),
				...(step.kind ? { stepKind: step.kind } : {}),
				...(agentDef ? { agent: { name: agentDef.name, ...(agentDef.description ? { description: agentDef.description } : {}) } } : {}),
			});

			this.#addActivity(handle, "note", `Prompt sent (${prompt.length} chars)`);
			// Hard timeout: set once, counts from the first prompt.
			if (timeoutSec) {
				hardTimer = setTimeout(
					() => triggerStop("timeout", `Step exceeded its ${timeoutSec}s timeout — aborting`),
					timeoutSec * 1000,
				);
				(hardTimer as { unref?: () => void }).unref?.();
			}
			armIdle();
			await child.prompt(prompt);

			const finalText = child.getLastAssistantText() ?? "";
			handle.finalText = finalText;

			const status: StepStatus = aborted ? "aborted" : "done";
			handle.status = status;
			plan.markStatus(step.id, status);
			this.#deps.onPlanChanged?.(plan);

			this.#addActivity(handle, "note", status === "aborted" ? "Aborted" : "Finished");
			return this.#finish(handle);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (aborted) {
				handle.status = "aborted";
				handle.error = message;
				plan.markStatus(step.id, "aborted");
			} else {
				handle.status = "error";
				handle.error = message;
				plan.markStatus(step.id, "error");
				this.#addActivity(handle, "note", `Error: ${message}`);
			}
			this.#deps.onPlanChanged?.(plan);
			return this.#finish(handle);
		} finally {
			unsubscribe?.();
			if (idleTimer) clearTimeout(idleTimer);
			if (hardTimer) clearTimeout(hardTimer);
			options.signal?.removeEventListener("abort", onAbort);
			child?.dispose();
			this.#activeChild = undefined;
			this.#active = undefined;
			this.#emit();
		}
	}

	/**
	 * Auto-advance loop (PLAN.md 1.6): the engine drives a range of steps
	 * itself, always exactly one child at a time. "parent" runs one step per
	 * call (the next in range) for parent review; "none" runs the whole range
	 * and stops on the first error/abort; "agent" additionally runs a reviewer
	 * child after every settled worker step (worker → reviewer → next worker).
	 */
	async runSequence(options: RunSequenceOptions = {}): Promise<SequenceResult> {
		const plan = this.#deps.plan;
		const storePlan = plan.getPlan();
		if (!storePlan) throw new Error("No plan set. Use the substeps_plan tool first.");
		if (this.#active) {
			throw new Error(
				`Step "${this.#active.stepId}" (${this.#active.stepTitle}) is still running. Only one subagent runs at a time — wait for it, or interrupt it.`,
			);
		}
		const review = options.review ?? "none";

		// Range resolution: explicit from/until win; the default `from` is the
		// first non-done step (so a resumed run skips settled steps).
		const steps = storePlan.steps;
		const resolveRef = (ref: string | number, which: "from" | "until"): PlanStep => {
			const step = plan.step(ref);
			if (!step) {
				throw new Error(`substeps_run ${which}: unknown step "${ref}". Use substeps_status to list steps.`);
			}
			return step;
		};
		const firstNonDone = steps.findIndex((s) => s.status !== "done");
		const fromIndex = options.from != null ? plan.stepIndex(resolveRef(options.from, "from").id) : Math.max(0, firstNonDone);
		const untilIndex = options.until != null ? plan.stepIndex(resolveRef(options.until, "until").id) : steps.length - 1;
		// Default `from` with everything done → nothing to run (empty range).
		if (options.from == null && firstNonDone === -1) {
			return { review, outcomes: [], totalDurationMs: 0 };
		}
		if (untilIndex < fromIndex) {
			throw new Error(
				`substeps_run: empty range — from "${options.from}" (${steps[fromIndex]?.id ?? "?"}) comes after until "${options.until}" (${steps[untilIndex]?.id ?? "?"}).`,
			);
		}
		const range = steps.slice(fromIndex, untilIndex + 1);

		const workerOptions = (context?: string): RunStepOptions => ({
			...(context ? { context } : {}),
			...(options.signal ? { signal: options.signal } : {}),
			...(options.handoff ? { handoff: options.handoff } : {}),
			...(options.cwd ? { cwd: options.cwd } : {}),
			...(options.timeoutSec != null ? { timeoutSec: options.timeoutSec } : {}),
			...(options.maxTurns != null ? { maxTurns: options.maxTurns } : {}),
			...(options.idleTimeoutMs != null ? { idleTimeoutMs: options.idleTimeoutMs } : {}),
		});
		const toOutcome = (result: StepResult): SequenceStepOutcome => ({
			stepId: result.stepId,
			stepTitle: result.stepTitle,
			status: result.status,
			durationMs: result.durationMs,
			...(result.attempt != null ? { attempt: result.attempt } : {}),
			...(result.stopReason ? { stopReason: result.stopReason } : {}),
			...(result.error ? { error: result.error } : {}),
			...(result.artifactPath ? { artifactPath: result.artifactPath } : {}),
			textPreview: this.#preview(result.text),
		});

		// --- review: "parent" — one step per call, back to the parent ---------
		if (review === "parent") {
			const target = options.from != null ? range[0] : range.find((s) => s.status !== "done");
			if (!target) {
				return { review, outcomes: [], totalDurationMs: 0 };
			}
			const result = await this.runStep(target.id, workerOptions(options.context));
			const nextStep = range.find((s) => s.id !== target.id && s.status !== "done");
			const outcome = toOutcome(result);
			return {
				review,
				outcomes: [outcome],
				totalDurationMs: outcome.durationMs,
				single: result,
				...(result.status !== "done" ? { stoppedAt: { stepId: result.stepId, reason: result.status === "aborted" ? "aborted" : "error" } } : {}),
				...(nextStep ? { next: nextStep.id } : {}),
			};
		}

		// --- review: "none" | "agent" — drive the whole range -----------------
		const outcomes: SequenceStepOutcome[] = [];
		let total = 0;
		let stoppedAt: SequenceResult["stoppedAt"];
		for (const [i, step] of range.entries()) {
			if (options.signal?.aborted) {
				stoppedAt = { stepId: step.id, reason: "aborted" };
				break;
			}
			const result = await this.runStep(step.id, workerOptions(i === 0 ? options.context : undefined));
			total += result.durationMs;
			const outcome = toOutcome(result);
			if (review === "agent" && result.status === "done") {
				const gate = await this.#runReviewer(step, result, options);
				total += gate.durationMs;
				outcome.review = gate;
				outcomes.push(outcome);
				if (gate.status !== "done") {
					stoppedAt = { stepId: step.id, reason: "review" };
					break;
				}
				continue;
			}
			outcomes.push(outcome);
			if (result.status !== "done") {
				stoppedAt = { stepId: result.stepId, reason: result.status === "aborted" ? "aborted" : "error" };
				break;
			}
		}
		return {
			review,
			outcomes,
			totalDurationMs: total,
			...(stoppedAt ? { stoppedAt } : {}),
		};
	}

	/** Capped single-paragraph preview for sequence outcomes. */
	#preview(text: string | undefined): string {
		const flat = (text ?? "").replace(/\s+/g, " ").trim();
		if (!flat) return "(no final report)";
		return flat.length <= SEQUENCE_PREVIEW_CAP ? flat : `${flat.slice(0, SEQUENCE_PREVIEW_CAP - 1)}…`;
	}

	/**
	 * Reviewer gate for one settled worker step (runSequence review:"agent"):
	 * a fresh child with the review prompt (worker report + task + goal) and
	 * the "review" kind's default toolset. Not a plan step: no plan mutation —
	 * the report lives in the sequence outcome and, when the engine has a
	 * resultsDir, as a durable <stepId>-review.md artifact. Live visibility
	 * works like any run (the handle is published as active/last).
	 */
	async #runReviewer(step: PlanStep, workerResult: StepResult, options: RunSequenceOptions): Promise<SequenceReviewOutcome> {
		const plan = this.#deps.plan;
		const storePlan = plan.getPlan()!;
		const index = plan.stepIndex(step.id);
		const startedAt = Date.now();
		const handle: RunHandle = {
			stepId: step.id,
			stepTitle: `${step.title} (review)`,
			task: `Review of step ${step.id}`,
			status: "running",
			activities: [],
			startedAt,
			revision: 0,
		};
		this.#active = handle;
		this.#last = handle;
		this.#emit();

		let child: import("./child/types.ts").ChildHandle | undefined;
		let unsubscribe: (() => void) | undefined;
		let aborted = false;
		const onAbort = (): void => {
			aborted = true;
			void this.#activeChild?.abort().catch(() => {});
		};
		if (options.signal) {
			if (options.signal.aborted) onAbort();
			else options.signal.addEventListener("abort", onAbort, { once: true });
		}

		try {
			const prompt = buildReviewPrompt({
				goal: storePlan.goal,
				stepTitle: step.title,
				stepTask: step.task,
				stepNumber: index + 1,
				stepCount: storePlan.steps.length,
				planOverview: buildPlanOverview(storePlan.steps),
				report: workerResult.text,
			});
			this.#addActivity(handle, "note", `Review prompt sent (${prompt.length} chars)`);

			child = await this.#createChild({
				cwd: options.cwd ?? this.#deps.cwd,
				model: options.reviewModel ?? this.#deps.model,
				thinkingLevel: options.reviewThinking ?? this.#deps.thinkingLevel,
				tools: options.reviewTools ?? kindDefaultTools("review"),
				handoff: options.handoff ?? this.#deps.handoffMode ?? "deps",
			});
			this.#activeChild = child;
			if (typeof child.pid === "number") handle.childPid = child.pid;
			unsubscribe = child.subscribe((event) => this.#recordActivity(handle, event));

			await child.prompt(prompt);

			const text = child.getLastAssistantText() ?? "";
			handle.finalText = text;
			const status: "done" | "aborted" = aborted ? "aborted" : "done";
			handle.status = status;
			this.#addActivity(handle, "note", status === "aborted" ? "Review aborted" : "Review finished");
			handle.endedAt = Date.now();
			this.#emit();
			return {
				status,
				durationMs: handle.endedAt - startedAt,
				textPreview: this.#preview(text),
				...this.#writeReviewArtifact(step, handle),
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			handle.status = aborted ? "aborted" : "error";
			handle.error = message;
			this.#addActivity(handle, "note", `Review ${handle.status}: ${message}`);
			handle.endedAt = Date.now();
			this.#emit();
			return {
				status: handle.status,
				durationMs: handle.endedAt - startedAt,
				textPreview: this.#preview(handle.finalText),
				...this.#writeReviewArtifact(step, handle),
				error: message,
			};
		} finally {
			unsubscribe?.();
			options.signal?.removeEventListener("abort", onAbort);
			child?.dispose();
			this.#activeChild = undefined;
			this.#active = undefined;
			this.#emit();
		}
	}

	/**
	 * Deliver a steering message to the running step's child (substeps_steer).
	 * Only while the step runs and the child factory supports steering; any
	 * other combination throws a clear error.
	 */
	async steer(stepRef: string | number, message: string): Promise<void> {
		const text = message.trim();
		if (!text) throw new Error("Steering message must not be empty.");
		const step = this.#deps.plan.step(stepRef);
		if (!step) throw new Error(`Unknown step "${stepRef}". Use substeps_status to list steps.`);
		const handle = this.#active;
		if (!handle) {
			throw new Error(`Step "${step.id}" (${step.title}) is not running — no subagent is active. Steering needs a live step.`);
		}
		if (step.id !== handle.stepId) {
			throw new Error(`Step "${step.id}" is not the running step ("${handle.stepId}" is running).`);
		}
		const child = this.#activeChild;
		if (!child?.steer) {
			throw new Error(`The child of step "${step.id}" does not support steering (this child factory has no steer).`);
		}
		await child.steer(text);
		this.#addActivity(handle, "note", `Steered: ${text.length > 120 ? `${text.slice(0, 119)}…` : text}`);
	}

	/** Failure-feedback text for a retried step (error first, report tail as fallback). */
	#retryFeedback(step: PlanStep): { attempt: number; reason: string } {
		const last = this.#last;
		const reason =
			(last && last.stepId === step.id && last.error) ||
			this.#stepReport(step.id)?.trim() ||
			(last && last.stepId === step.id && last.status === "aborted" ? "the attempt was aborted (no error recorded)" : undefined) ||
			"unknown error (no failure detail recorded)";
		return { attempt: step.attempts, reason: reason.length > RETRY_FEEDBACK_CAP ? reason.slice(0, RETRY_FEEDBACK_CAP - 1) + "…" : reason };
	}

	/** Abort the currently running step (if any). */
	async abortActive(): Promise<boolean> {
		if (!this.#active) return false;
		await this.#activeChild?.abort();
		return true;
	}

	#finish(handle: RunHandle): StepResult {
		handle.endedAt = Date.now();
		this.#emit();
		const artifactPath = this.#writeArtifact(handle);
		this.#results.set(handle.stepId, handle.finalText ?? "");
		return {
			stepId: handle.stepId,
			stepTitle: handle.stepTitle,
			status: handle.status === "running" ? "done" : handle.status,
			text: handle.finalText ?? "",
			activities: [...handle.activities],
			durationMs: handle.endedAt - handle.startedAt,
			...(handle.error ? { error: handle.error } : {}),
			...(handle.childPid != null ? { childPid: handle.childPid } : {}),
			...(artifactPath ? { artifactPath } : {}),
			...(handle.attempt != null ? { attempt: handle.attempt } : {}),
			...(handle.stopReason ? { stopReason: handle.stopReason } : {}),
		};
	}

	/** Persist the settled step as a durable result artifact (best-effort). */
	#writeArtifact(handle: RunHandle): string | undefined {
		const resultsDir = this.#deps.resultsDir;
		if (!resultsDir) return undefined;
		const attempt = this.#deps.plan.step(handle.stepId)?.attempts ?? 1;
		return writeResultArtifact({
			resultsDir,
			sessionId: this.#deps.getSessionId?.() ?? "current",
			stepId: handle.stepId,
			stepTitle: handle.stepTitle,
			task: handle.task,
			attempt,
			status: handle.status,
			startedAt: handle.startedAt,
			endedAt: handle.endedAt,
			childPid: handle.childPid,
			text: handle.finalText ?? "",
			error: handle.error,
			activities: handle.activities,
		});
	}

	/** Persist a settled reviewer gate as <stepId>-review.md (best-effort). */
	#writeReviewArtifact(step: PlanStep, handle: RunHandle): { artifactPath?: string } {
		const resultsDir = this.#deps.resultsDir;
		if (!resultsDir) return {};
		const artifactPath = writeResultArtifact({
			resultsDir,
			sessionId: this.#deps.getSessionId?.() ?? "current",
			stepId: step.id,
			stepTitle: handle.stepTitle,
			task: handle.task,
			attempt: 1,
			status: handle.status,
			startedAt: handle.startedAt,
			endedAt: handle.endedAt,
			childPid: handle.childPid,
			text: handle.finalText ?? "",
			error: handle.error,
			activities: handle.activities,
			review: true,
		});
		return artifactPath ? { artifactPath } : {};
	}

	/**
	 * Drop the engine's cached in-memory result for a step (plan editStep on a
	 * pending step, or remove): a later run must not hand off a stale report
	 * from the previous life of that step id. Durable artifacts are kept.
	 */
	resetStepResult(stepId: string): void {
		this.#results.delete(stepId);
	}

	#addActivity(handle: RunHandle, kind: StepActivity["kind"], label: string): void {
		handle.activities.push({ at: Date.now(), kind, label });
		this.#emit();
	}

	/**
	 * Resolve one step's report for the handoff/placeholders: the durable
	 * artifact first (survives session reloads), the in-memory settled map as
	 * fallback (no resultsDir configured, or artifact missing/empty).
	 */
	#stepReport(stepId: string): string | undefined {
		const resultsDir = this.#deps.resultsDir;
		if (resultsDir) {
			try {
				const stored = readResultReport(resultsDir, this.#deps.getSessionId?.() ?? "current", stepId);
				if (stored.report.trim().length > 0) return stored.report;
			} catch {
				/* no artifact (yet) — fall back to the in-memory map */
			}
		}
		return this.#results.get(stepId);
	}

	/** Resolve one literal task placeholder against prior step reports. */
	#resolvePlaceholder(step: PlanStep, ref: string): string {
		const storePlan = this.#deps.plan.getPlan();
		if (ref === "previous") {
			// {previous} = the direct plan predecessor's report; empty when the
			// step has none (subagents-ex: chain reference unavailable → "").
			const index = storePlan ? storePlan.steps.findIndex((s) => s.id === step.id) : -1;
			if (index <= 0) return "";
			return this.#stepReport(storePlan!.steps[index - 1].id) ?? "";
		}
		const target = this.#deps.plan.step(ref);
		const text = target ? this.#stepReport(target.id) : undefined;
		if (!target || text == null) {
			throw new Error(
				`Task placeholder "{steps.${ref}}" references step ${target?.id ?? ref} without a result yet. Run that step first or remove the placeholder.`,
			);
		}
		return text;
	}

	/**
	 * Collect the reports the "Results of previous steps" section carries:
	 * "deps" = the step's dependsOn, "all" = every settled step before it.
	 * Each report is truncated to its share of HANDOFF_TOTAL_CAP.
	 */
	#collectHandoff(step: PlanStep, mode: HandoffMode): HandoffSection[] {
		if (mode === "none") return [];
		const storePlan = this.#deps.plan.getPlan();
		if (!storePlan) return [];
		const index = storePlan.steps.findIndex((s) => s.id === step.id);
		const ids =
			mode === "all"
				? storePlan.steps.slice(0, index).filter((s) => s.status === "done" || s.status === "error").map((s) => s.id)
				: this.#deps.plan.effectiveDependencies(step.id).filter((id) => id !== step.id);
		const sections: HandoffSection[] = [];
		for (const id of ids) {
			const text = this.#stepReport(id);
			if (!text || text.trim().length === 0) continue;
			const dep = storePlan.steps.find((s) => s.id === id);
			sections.push({ stepId: id, stepTitle: dep?.title ?? id, text: text.trim() });
		}
		if (sections.length === 0) return [];
		const perStepCap = Math.max(1, Math.floor(HANDOFF_TOTAL_CAP / sections.length));
		for (const section of sections) {
			if (section.text.length > perStepCap) {
				section.text = section.text.slice(0, perStepCap);
				section.truncated = true;
			}
		}
		return sections;
	}

	#recordActivity(handle: RunHandle, event: ChildEvent): void {
		handle.revision += 1;
		for (const listener of this.#eventListeners) {
			try {
				listener(handle, event);
			} catch {
				/* listeners must never break the run */
			}
		}
		switch (event.type) {
			case "message_update": {
				const update = event.assistantMessageEvent as { type?: string; delta?: string } | undefined;
				if (update?.delta) {
					switch (update.type) {
						case "text_delta":
							this.#appendStreaming(handle, "text", update.delta);
							return;
						case "thinking_delta":
							this.#appendStreaming(handle, "thinking", update.delta);
							return;
						case "toolcall_delta":
							this.#appendStreaming(handle, "toolargs", update.delta, TOOL_ARGS_MAX);
							return;
					}
				}
				return;
			}
			case "tool_execution_start": {
				const label = formatToolCall(String(event.toolName ?? "tool"), event.args ?? event.input);
				this.#addActivity(handle, "tool_start", label);
				return;
			}
			case "tool_execution_end": {
				// Mark the most recent matching tool_start as ended; include a short result preview.
				const name = String(event.toolName ?? event.toolCallId ?? "tool");
				const preview = resultPreview(event.result);
				this.#addActivity(
					handle,
					"tool_end",
					preview ? `${event.isError === true ? "✗" : "✓"} ${name}: ${preview}` : name,
				);
				return;
			}
			case "agent_settled":
			case "auto_retry_start": {
				if (event.type === "auto_retry_start") {
					this.#addActivity(handle, "note", `Retry ${String(event.attempt)}/${String(event.maxAttempts)}: ${String(event.errorMessage)}`);
				}
				return;
			}
			default:
				return;
		}
	}

	/** Coalesce streaming deltas into the last activity of the same kind (optional char cap). */
	#appendStreaming(handle: RunHandle, kind: "text" | "thinking" | "toolargs", delta: string, cap?: number): void {
		const last = handle.activities[handle.activities.length - 1];
		if (last && last.kind === kind) {
			if (cap === undefined || last.label.length + delta.length <= cap || last.label.length < cap) {
				last.label = cap === undefined ? last.label + delta : (last.label + delta).slice(0, cap);
			}
			this.#emit();
		} else {
			this.#addActivity(handle, kind, cap === undefined ? delta : delta.slice(0, cap));
		}
	}
}