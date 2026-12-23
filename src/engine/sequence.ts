/**
 * Sequence logic for substeps_run (PLAN.md 1.6): range resolution, the
 * review:"parent"/"none"/"agent" driving loops, outcome previews, and the
 * reviewer gate (a fresh reviewer child after every settled worker step).
 *
 * The engine stays the host: runSequenceRange calls back into StepEngine#runStep
 * (the single-active guard lives there); the reviewer gate needs a small
 * handle/child context the engine supplies.
 */

import type { ChildFactory, ChildHandle } from "../child/types.ts";
import { buildPlanOverview, buildReviewPrompt } from "../prompt.ts";
import { kindDefaultTools, type Plan, type PlanStore, type PlanStep } from "../plan.ts";
import { writeResultArtifact } from "../results.ts";
import { addUsage, emptyUsage, extractUsage, sumUsage } from "../usage.ts";
import { addActivity, recordChildEvent } from "./activities.ts";
import type { UsageTotals } from "../usage.ts";
import type {
	RunHandle,
	RunReviewMode,
	RunSequenceOptions,
	RunStepOptions,
	SequenceResult,
	SequenceReviewOutcome,
	SequenceStepOutcome,
	StepEngineDeps,
	StepResult,
} from "./types.ts";

/** Cap for the per-step report preview inside a sequence result. */
export const SEQUENCE_PREVIEW_CAP = 600;

/** The engine callbacks the sequence loop drives. */
export interface SequenceHost {
	runStep(ref: string | number, options: RunStepOptions): Promise<StepResult>;
	runReviewer(step: PlanStep, workerResult: StepResult, options: RunSequenceOptions): Promise<SequenceReviewOutcome>;
}

/** Handle/child plumbing the reviewer gate needs from the engine. */
export interface ReviewerContext {
	deps: StepEngineDeps;
	createChild: ChildFactory;
	/** Publish the handle as active+last and notify update listeners. */
	publish: (handle: RunHandle) => void;
	/** Clear the active handle after the gate settled (engine emits). */
	clearActive: () => void;
	emit: () => void;
	getActiveChild: () => ChildHandle | undefined;
	setActiveChild: (child: ChildHandle | undefined) => void;
}

/** Capped single-paragraph preview for sequence outcomes. */
export function previewText(text: string | undefined): string {
	const flat = (text ?? "").replace(/\s+/g, " ").trim();
	if (!flat) return "(no final report)";
	return flat.length <= SEQUENCE_PREVIEW_CAP ? flat : `${flat.slice(0, SEQUENCE_PREVIEW_CAP - 1)}…`;
}

/** Pass-through subset of the sequence options onto each worker runStep call. */
export function workerStepOptions(options: RunSequenceOptions): RunStepOptions {
	return {
		...(options.signal ? { signal: options.signal } : {}),
		...(options.handoff ? { handoff: options.handoff } : {}),
		...(options.cwd ? { cwd: options.cwd } : {}),
		...(options.timeoutSec != null ? { timeoutSec: options.timeoutSec } : {}),
		...(options.maxTurns != null ? { maxTurns: options.maxTurns } : {}),
		...(options.idleTimeoutMs != null ? { idleTimeoutMs: options.idleTimeoutMs } : {}),
	};
}

/**
 * Auto-advance loop (PLAN.md 1.6): the host drives a range of steps itself,
 * always exactly one child at a time. "parent" runs one step per call (the
 * next in range) for parent review; "none" runs the whole range and stops on
 * the first error/abort; "agent" additionally runs a reviewer child after
 * every settled worker step (worker → reviewer → next worker).
 *
 * Called by StepEngine#runSequence after the plan/active guards passed;
 * throws on bad from/until refs or an inverted range.
 */
export async function runSequenceRange(host: SequenceHost, plan: PlanStore, storePlan: Plan, options: RunSequenceOptions): Promise<SequenceResult> {
	const review: RunReviewMode = options.review ?? "none";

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
		...workerStepOptions(options),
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
		...(result.outputViolations ? { outputViolations: result.outputViolations } : {}),
		...(result.usage && result.usage.messages > 0 ? { usage: result.usage } : {}),
		textPreview: previewText(result.text),
	});

	// --- review: "parent" — one step per call, back to the parent ---------
	if (review === "parent") {
		const target = options.from != null ? range[0] : range.find((s) => s.status !== "done");
		if (!target) {
			return { review, outcomes: [], totalDurationMs: 0 };
		}
		const result = await host.runStep(target.id, workerOptions(options.context));
		const nextStep = range.find((s) => s.id !== target.id && s.status !== "done");
		const outcome = toOutcome(result);
		return {
			review,
			outcomes: [outcome],
			totalDurationMs: outcome.durationMs,
			...(result.usage && result.usage.messages > 0 ? { totalUsage: result.usage } : {}),
			single: result,
			...(result.status !== "done" ? { stoppedAt: { stepId: result.stepId, reason: result.status === "aborted" ? "aborted" : "error" } } : {}),
			...(nextStep ? { next: nextStep.id } : {}),
		};
	}

	// --- review: "none" | "agent" — drive the whole range -----------------
	const outcomes: SequenceStepOutcome[] = [];
	let total = 0;
	let totalUsage: UsageTotals | undefined;
	let stoppedAt: SequenceResult["stoppedAt"];
	for (const [i, step] of range.entries()) {
		if (options.signal?.aborted) {
			stoppedAt = { stepId: step.id, reason: "aborted" };
			break;
		}
		const result = await host.runStep(step.id, workerOptions(i === 0 ? options.context : undefined));
		total += result.durationMs;
		const outcome = toOutcome(result);
		if (result.usage) totalUsage = addUsage(totalUsage ?? emptyUsage(), result.usage);
		if (review === "agent" && result.status === "done") {
			const gate = await host.runReviewer(step, result, options);
			total += gate.durationMs;
			if (gate.usage) totalUsage = addUsage(totalUsage ?? emptyUsage(), gate.usage);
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
			stoppedAt = { stepId: step.id, reason: result.status === "aborted" ? "aborted" : "error" };
			break;
		}
	}
	return {
		review,
		outcomes,
		totalDurationMs: total,
		...(totalUsage && totalUsage.messages > 0 ? { totalUsage } : {}),
		...(stoppedAt ? { stoppedAt } : {}),
	};
}

/**
 * Reviewer gate for one settled worker step (runSequence review:"agent"):
 * a fresh child with the review prompt (worker report + task + goal) and
 * the "review" kind's default toolset. Not a plan step: no plan mutation —
 * the report lives in the sequence outcome and, when the engine has a
 * resultsDir, as a durable <stepId>-review.md artifact. Live visibility
 * works like any run (the handle is published as active/last).
 */
export async function runReviewerGate(ctx: ReviewerContext, step: PlanStep, workerResult: StepResult, options: RunSequenceOptions): Promise<SequenceReviewOutcome> {
	const plan = ctx.deps.plan;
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
	ctx.publish(handle);

	let child: ChildHandle | undefined;
	let unsubscribe: (() => void) | undefined;
	let aborted = false;
	const onAbort = (): void => {
		aborted = true;
		void ctx.getActiveChild()?.abort().catch(() => {});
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
		addActivity(handle, "note", `Review prompt sent (${prompt.length} chars)`, () => ctx.emit());

		child = await ctx.createChild({
			cwd: options.cwd ?? ctx.deps.cwd,
			model: options.reviewModel ?? ctx.deps.model,
			thinkingLevel: options.reviewThinking ?? ctx.deps.thinkingLevel,
			tools: options.reviewTools ?? kindDefaultTools("review"),
			handoff: options.handoff ?? ctx.deps.handoffMode ?? "deps",
		});
		ctx.setActiveChild(child);
		if (typeof child.pid === "number") handle.childPid = child.pid;
		unsubscribe = child.subscribe((event) => {
			// Usage accounting (PLAN.md 3.5): the reviewer child's usage counts too.
			const usage = extractUsage(event);
			if (usage) handle.usage = addUsage(handle.usage ?? emptyUsage(), usage);
			recordChildEvent(handle, event, { emit: () => ctx.emit() });
		});

		await child.prompt(prompt);

		const text = child.getLastAssistantText() ?? "";
		handle.finalText = text;
		const status: "done" | "aborted" = aborted ? "aborted" : "done";
		handle.status = status;
		addActivity(handle, "note", status === "aborted" ? "Review aborted" : "Review finished", () => ctx.emit());
		handle.endedAt = Date.now();
		ctx.emit();
		return {
			status,
			durationMs: handle.endedAt - startedAt,
			textPreview: previewText(text),
			...(handle.usage && handle.usage.messages > 0 ? { usage: handle.usage } : {}),
			...writeReviewArtifact(ctx, step, handle),
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		handle.status = aborted ? "aborted" : "error";
		handle.error = message;
		addActivity(handle, "note", `Review ${handle.status}: ${message}`, () => ctx.emit());
		handle.endedAt = Date.now();
		ctx.emit();
		return {
			status: handle.status,
			durationMs: handle.endedAt - startedAt,
			textPreview: previewText(handle.finalText),
			...(handle.usage && handle.usage.messages > 0 ? { usage: handle.usage } : {}),
			...writeReviewArtifact(ctx, step, handle),
			error: message,
		};
	} finally {
		unsubscribe?.();
		options.signal?.removeEventListener("abort", onAbort);
		child?.dispose();
		ctx.setActiveChild(undefined);
		ctx.clearActive();
	}
}

/** Persist a settled reviewer gate as <stepId>-review.md (best-effort). */
function writeReviewArtifact(ctx: ReviewerContext, step: PlanStep, handle: RunHandle): { artifactPath?: string } {
	const resultsDir = ctx.deps.resultsDir;
	if (!resultsDir) return {};
	const artifactPath = writeResultArtifact({
		resultsDir,
		sessionId: ctx.deps.getSessionId?.() ?? "current",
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
		...(handle.usage && handle.usage.messages > 0 ? { usage: handle.usage } : {}),
	});
	return artifactPath ? { artifactPath } : {};
}