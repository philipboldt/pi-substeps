/**
 * Step engine: runs plan steps one at a time through a ChildFactory.
 *
 * - Single-active guard: only one subagent may run at a time.
 * - Every step gets a fresh child (clean context) via the factory.
 * - Child session events are mapped to a compact activity log that both the
 *   tool result and the live viewer render.
 * - The engine is dependency-injected (plan store + child factory) so it is
 *   fully testable without pi.
 *
 * The supporting modules live in src/engine/:
 * - types.ts      — public run/sequence/result types
 * - activities.ts — child event → activity-log mapping, streaming coalescing
 * - watchdog.ts   — timeout / idle / turn-budget stop logic
 * - reports.ts    — step report resolution, placeholders, handoff, retry feedback
 * - sequence.ts   — substeps_run range loop + reviewer gate
 */

import type { ChildEvent, ChildFactory, ChildHandle } from "./child/types.ts";
import { sdkChildFactory } from "./child/sdk.ts";
import { resolveAgent } from "./agents.ts";
import { idleTimeoutMs as configIdleTimeoutMs, stepMaxTurns as configStepMaxTurns, stepTimeoutSec as configStepTimeoutSec } from "./config.ts";
import { buildPlanOverview, buildStepPrompt, expandTaskPlaceholders, type HandoffMode } from "./prompt.ts";
import { writeResultArtifact } from "./results.ts";
import { describeChildEvent } from "./format.ts";
import { kindDefaultTools, MAX_STEP_ATTEMPTS, PlanStore, type PlanStep, type StepStatus, type StepThinkingLevel } from "./plan.ts";
import { contractViolationFeedback, resolveOutputContract, validateOutput } from "./output.ts";
import { runEventPayload } from "./events.ts";
import { addUsage, buildUsageReport, emptyUsage, extractUsage, type UsageReport, type UsageTotals } from "./usage.ts";
import { addActivity, recordChildEvent } from "./engine/activities.ts";
import { RunWatchdog } from "./engine/watchdog.ts";
import { StepReports, collectHandoffSections, resolveStepReport, retryFeedback } from "./engine/reports.ts";
import { runReviewerGate, runSequenceRange, type SequenceHost } from "./engine/sequence.ts";
import type {
	RunHandle,
	RunSequenceOptions,
	RunStepOptions,
	SequenceReviewOutcome,
	SequenceResult,
	StepActivity,
	StepResult,
} from "./engine/types.ts";

export type {
	RunHandle,
	RunReviewMode,
	RunSequenceOptions,
	RunStatus,
	RunStepOptions,
	SequenceResult,
	SequenceReviewOutcome,
	SequenceStepOutcome,
	StepActivity,
	StepEngineDeps,
	StepResult,
	WatchdogStopReason,
} from "./engine/types.ts";

import type { StepEngineDeps } from "./engine/types.ts";

/** Which bus phase an engine emit publishes (undefined = derive from status). */
type BusPhase = "started" | "updated" | "settled";

export class StepEngine {
	#deps: StepEngineDeps;
	#createChild: ChildFactory;
	#active: RunHandle | undefined;
	#activeChild: ChildHandle | undefined;
	#last: RunHandle | undefined;
	/** Settled step reports by step id (in-memory fallback when no artifacts). */
	#reports: StepReports;
	/** Accumulated child usage per step across attempts (PLAN.md 3.5). */
	#stepUsage = new Map<string, UsageTotals>();
	#listeners = new Set<(handle: RunHandle) => void>();
	#eventListeners = new Set<(handle: RunHandle, event: ChildEvent) => void>();
	/** Run handles already published as settled (one settle per run; PLAN 3.6). */
	#settledRuns = new WeakSet<RunHandle>();

	constructor(deps: StepEngineDeps) {
		this.#deps = deps;
		this.#createChild = deps.createChild ?? sdkChildFactory;
		this.#reports = new StepReports(deps.resultsDir, deps.getSessionId);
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

	/**
	 * Per-step + plan-wide LLM usage totals (PLAN.md 3.5): summed from the
	 * children's `message_end` usage events, across all attempts of every
	 * settled step of this engine's lifetime. In-memory only.
	 */
	usageReport(): UsageReport {
		return buildUsageReport(this.#stepUsage);
	}

	#emit(phase?: BusPhase): void {
		const handle = this.#active ?? this.#last;
		if (!handle) return;
		handle.revision += 1;
		for (const listener of this.#listeners) listener(handle);
		this.#busPublish(handle, phase ?? (handle.status === "running" ? "updated" : "settled"));
	}

	/**
	 * Publish one bus event (PLAN.md 3.6). `started` is published explicitly at
	 * the run's first emit; `updated` rides every engine emit while the run is
	 * live; `settled` fires exactly once per run handle, deferred until the
	 * handle carries its final endedAt (so durationMs is complete).
	 */
	#busPublish(handle: RunHandle, phase: BusPhase): void {
		const bus = this.#deps.events;
		if (!bus) return;
		if (phase === "settled") {
			// A settle before endedAt is final (e.g. the "Finished" note emitted
			// before #finish runs) would carry no duration — wait for #finish.
			if (handle.endedAt == null) return;
			if (this.#settledRuns.has(handle)) return;
			this.#settledRuns.add(handle);
		}
		const event = runEventPayload(handle);
		try {
			if (phase === "started") bus.runStarted(event);
			else if (phase === "updated") bus.runUpdated(event);
			else bus.runSettled(event);
		} catch {
			/* a broken bus must never break the run */
		}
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
		const task = expandTaskPlaceholders(rawTask, (placeholderRef) => resolveStepReport(plan, this.#reports, step, placeholderRef));
		const previousResults = collectHandoffSections(plan, this.#reports, step, handoffMode);
		const retryFeedback_ = retryRequested ? retryFeedback(step, this.#last, this.#reports) : undefined;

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

		// Structured output contract (PLAN.md 2.3): the declared step contract, or
		// the implicit verdict/issues contract of a review-kind step (PLAN.md 2.2).
		const contract = resolveOutputContract(step);

		// One attempt per loop iteration. A contract violation may continue the
		// loop exactly once, carrying the validation error as retry feedback.
		let contractFeedback: { attempt: number; reason: string } | undefined;
		for (;;) {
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
			this.#emit("started");

			let child: ChildHandle | undefined;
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
			const watchdog = new RunWatchdog({
				idleMs: options.idleTimeoutMs ?? this.#deps.idleTimeoutMs ?? configIdleTimeoutMs(),
				timeoutSec: options.timeoutSec ?? this.#deps.timeoutSec ?? configStepTimeoutSec(),
				maxTurns: options.maxTurns ?? this.#deps.maxTurns ?? configStepMaxTurns(),
				signal: options.signal,
				onStop: (reason, message) => {
					if (aborted) return;
					aborted = true;
					if (reason) handle.stopReason = reason;
					if (message) this.#addActivity(handle, "note", message);
					void this.#activeChild?.abort().catch(() => {});
				},
			});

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
					watchdog.armIdle();
					if (event.type === "turn_end") watchdog.noteTurn();
					// Usage accounting (PLAN.md 3.5): settled assistant messages
					// carry their token/cost usage; accumulate across all attempts.
					const usage = extractUsage(event);
					if (usage) handle.usage = addUsage(handle.usage ?? emptyUsage(), usage);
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
					...(contractFeedback ?? retryFeedback_ ? { retryFeedback: contractFeedback ?? retryFeedback_ } : {}),
					...(contract ? { output: contract } : {}),
					...(step.kind ? { stepKind: step.kind } : {}),
					...(agentDef ? { agent: { name: agentDef.name, ...(agentDef.description ? { description: agentDef.description } : {}) } } : {}),
				});

				this.#addActivity(handle, "note", `Prompt sent (${prompt.length} chars)`);
				// Hard timeout: set once, counts from the first prompt.
				watchdog.armHardTimeout();
				watchdog.armIdle();
				await child.prompt(prompt);

				const finalText = child.getLastAssistantText() ?? "";
				handle.finalText = finalText;

				// Output contract check (PLAN.md 2.3): a settled, non-aborted report
				// is validated against the step's contract. A violation runs ONE
				// automatic retry with the validation error as feedback (reuses the
				// 1.3 failure-feedback machinery); a second violation (or no attempts
				// left) marks the violation on the result instead of retrying again.
				let violations: string[] = [];
				if (contract && !aborted) violations = validateOutput(finalText, contract);
				if (violations.length > 0) {
					this.#addActivity(handle, "note", `Output contract violated: ${violations[0]}`);
					if (contractFeedback === undefined && step.attempts < MAX_STEP_ATTEMPTS) {
						const reason = contractViolationFeedback(contract!, violations, step.attempts);
						contractFeedback = { attempt: step.attempts, reason };
						handle.status = "error";
						handle.error = reason;
						handle.endedAt = Date.now();
						plan.markStatus(step.id, "error");
						this.#deps.onPlanChanged?.(plan);
						this.#writeArtifact(handle);
						this.#addActivity(handle, "note", "Output contract violated — retrying with feedback");
						this.#emit();
						continue;
					}
					handle.outputViolations = violations;
				}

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
				watchdog.dispose();
				child?.dispose();
				this.#activeChild = undefined;
				this.#active = undefined;
				this.#emit();
			}
		}
	}

	/**
	 * Auto-advance loop (PLAN.md 1.6): delegates to runSequenceRange after the
	 * plan/active guards; the loop drives this.runStep (single-active guard)
	 * and, in review:"agent" mode, the reviewer gate below.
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
		const host: SequenceHost = {
			runStep: (ref, workerOptions) => this.runStep(ref, workerOptions),
			runReviewer: (step, workerResult, seqOptions) => this.#runReviewer(step, workerResult, seqOptions),
		};
		return runSequenceRange(host, plan, storePlan, options);
	}

	/** Reviewer gate for one settled worker step (see engine/sequence.ts). */
	#runReviewer(step: PlanStep, workerResult: StepResult, options: RunSequenceOptions): Promise<SequenceReviewOutcome> {
		return runReviewerGate(
			{
				deps: this.#deps,
				createChild: this.#createChild,
				publish: (handle) => {
					this.#active = handle;
					this.#last = handle;
					this.#emit("started");
				},
				clearActive: () => {
					this.#active = undefined;
					this.#emit();
				},
				emit: () => this.#emit(),
				getActiveChild: () => this.#activeChild,
				setActiveChild: (child) => {
					this.#activeChild = child;
				},
			},
			step,
			workerResult,
			options,
		);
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

	/** Abort the currently running step (if any). */
	async abortActive(): Promise<boolean> {
		if (!this.#active) return false;
		await this.#activeChild?.abort();
		return true;
	}

	#finish(handle: RunHandle): StepResult {
		handle.endedAt = Date.now();
		// Roll this run's usage into the per-step totals (PLAN.md 3.5).
		if (handle.usage && handle.usage.messages > 0) {
			this.#stepUsage.set(handle.stepId, addUsage(this.#stepUsage.get(handle.stepId) ?? emptyUsage(), handle.usage));
		}
		this.#emit();
		const artifactPath = this.#writeArtifact(handle);
		this.#reports.set(handle.stepId, handle.finalText ?? "");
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
			...(handle.outputViolations ? { outputViolations: [...handle.outputViolations] } : {}),
			...(handle.usage && handle.usage.messages > 0 ? { usage: { ...handle.usage } } : {}),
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
			...(handle.usage && handle.usage.messages > 0 ? { usage: handle.usage } : {}),
		});
	}

	/**
	 * Drop the engine's cached in-memory result for a step (plan editStep on a
	 * pending step, or remove): a later run must not hand off a stale report
	 * from the previous life of that step id. Durable artifacts are kept.
	 */
	resetStepResult(stepId: string): void {
		this.#reports.reset(stepId);
		this.#stepUsage.delete(stepId);
	}

	#addActivity(handle: RunHandle, kind: StepActivity["kind"], label: string): void {
		addActivity(handle, kind, label, () => this.#emit());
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
		recordChildEvent(handle, event, { emit: () => this.#emit() });
	}
}