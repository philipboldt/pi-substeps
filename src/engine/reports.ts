/**
 * Step report resolution for the engine: durable artifacts (<resultsDir>)
 * first, an in-memory settled map as fallback. On top of that: literal task
 * placeholders ({previous}, {steps.sN}), the handoff "Results of previous
 * steps" sections, and the retry failure-feedback text.
 */

import { HANDOFF_TOTAL_CAP, type HandoffMode, type HandoffSection } from "../prompt.ts";
import { readResultReport } from "../results.ts";
import type { PlanStore, PlanStep } from "../plan.ts";
import type { RunHandle } from "./types.ts";

/** Cap for the retry failure-feedback text in the prompt. */
const RETRY_FEEDBACK_CAP = 2000;

/**
 * Settled step reports by step id: the durable artifact when a resultsDir is
 * configured (survives session reloads), the in-memory map otherwise.
 */
export class StepReports {
	#resultsDir: string | undefined;
	#getSessionId: (() => string | undefined) | undefined;
	#results = new Map<string, string>();

	constructor(resultsDir?: string, getSessionId?: () => string | undefined) {
		this.#resultsDir = resultsDir;
		this.#getSessionId = getSessionId;
	}

	/** Resolve one step's report: artifact first, in-memory map as fallback. */
	report(stepId: string): string | undefined {
		if (this.#resultsDir) {
			try {
				const stored = readResultReport(this.#resultsDir, this.#getSessionId?.() ?? "current", stepId);
				if (stored.report.trim().length > 0) return stored.report;
			} catch {
				/* no artifact (yet) — fall back to the in-memory map */
			}
		}
		return this.#results.get(stepId);
	}

	set(stepId: string, text: string): void {
		this.#results.set(stepId, text);
	}

	/**
	 * Drop the cached in-memory result for a step (plan editStep on a pending
	 * step, or remove): a later run must not hand off a stale report from the
	 * previous life of that step id. Durable artifacts are kept.
	 */
	reset(stepId: string): void {
		this.#results.delete(stepId);
	}
}

/** Resolve one literal task placeholder against prior step reports. */
export function resolveStepReport(plan: PlanStore, reports: StepReports, step: PlanStep, ref: string): string {
	const storePlan = plan.getPlan();
	if (ref === "previous") {
		// {previous} = the direct plan predecessor's report; empty when the
		// step has none (subagents-ex: chain reference unavailable → "").
		const index = storePlan ? storePlan.steps.findIndex((s) => s.id === step.id) : -1;
		if (index <= 0) return "";
		return reports.report(storePlan!.steps[index - 1].id) ?? "";
	}
	const target = plan.step(ref);
	const text = target ? reports.report(target.id) : undefined;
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
export function collectHandoffSections(plan: PlanStore, reports: StepReports, step: PlanStep, mode: HandoffMode): HandoffSection[] {
	if (mode === "none") return [];
	const storePlan = plan.getPlan();
	if (!storePlan) return [];
	const index = storePlan.steps.findIndex((s) => s.id === step.id);
	const ids =
		mode === "all"
			? storePlan.steps.slice(0, index).filter((s) => s.status === "done" || s.status === "error").map((s) => s.id)
			: plan.effectiveDependencies(step.id).filter((id) => id !== step.id);
	const sections: HandoffSection[] = [];
	for (const id of ids) {
		const text = reports.report(id);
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

/** Failure-feedback text for a retried step (error first, report tail as fallback). */
export function retryFeedback(step: PlanStep, last: RunHandle | undefined, reports: StepReports): { attempt: number; reason: string } {
	const reason =
		(last && last.stepId === step.id && last.error) ||
		reports.report(step.id)?.trim() ||
		(last && last.stepId === step.id && last.status === "aborted" ? "the attempt was aborted (no error recorded)" : undefined) ||
		"unknown error (no failure detail recorded)";
	return { attempt: step.attempts, reason: reason.length > RETRY_FEEDBACK_CAP ? reason.slice(0, RETRY_FEEDBACK_CAP - 1) + "…" : reason };
}