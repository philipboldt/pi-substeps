/**
 * Plan store: pure logic, no pi imports. A plan is a goal plus an ordered
 * list of steps. Steps transition pending -> running -> done|error|aborted.
 *
 * Serialization format is stable and persisted through pi.appendEntry() so a
 * plan survives session reloads and branch navigation.
 */

export type StepStatus = "pending" | "running" | "done" | "error" | "aborted";

/** Cap on a step's attempts (substeps-ex retries convention: max 3 total). */
export const MAX_STEP_ATTEMPTS = 3;

export interface PlanStep {
	id: string;
	title: string;
	task: string;
	status: StepStatus;
	attempts: number;
	/**
	 * Resolved step ids this step depends on (normalized at setPlan time).
	 * Absent on legacy plans restored from old entries: effectiveDependencies()
	 * then falls back to the previous step.
	 */
	dependsOn?: string[];
}

export interface Plan {
	goal: string;
	steps: PlanStep[];
	createdAt: number;
	updatedAt: number;
}

export interface PlanStepInput {
	title: string;
	task: string;
	/**
	 * Step refs ("s1" or 1-based numbers) this step depends on; the automatic
	 * context handoff collects their reports. Default: the previous step.
	 */
	dependsOn?: string[];
}

export class PlanStore {
	#plan: Plan | undefined;
	#counter = 0;

	getPlan(): Plan | undefined {
		return this.#plan;
	}

	/** Replace the whole plan. Existing results are not carried over. */
	setPlan(goal: string, steps: PlanStepInput[]): Plan {
		if (!goal || goal.trim().length === 0) throw new Error("Plan goal must not be empty");
		if (steps.length === 0) throw new Error("Plan needs at least one step");
		for (const step of steps) {
			if (!step.title || step.title.trim().length === 0) throw new Error("Every step needs a title");
			if (!step.task || step.task.trim().length === 0) throw new Error(`Step "${step.title}" needs a task`);
		}
		this.#counter = 0;
		const built: PlanStep[] = steps.map((step) => ({
			id: `s${++this.#counter}`,
			title: step.title.trim(),
			task: step.task.trim(),
			status: "pending" as StepStatus,
			attempts: 0,
			...(step.dependsOn !== undefined ? { dependsOn: [...step.dependsOn] } : {}),
		}));

		// Resolve dependency refs against the fresh plan; absent dependsOn
		// defaults to the previous step (first step: none).
		const byRef = (raw: string): PlanStep | undefined => {
			const id = raw.trim().toLowerCase();
			return built.find((step) => step.id === id) ?? built[Number.parseInt(id, 10) - 1];
		};
		built.forEach((step, index) => {
			if (step.dependsOn === undefined) {
				step.dependsOn = index > 0 ? [built[index - 1].id] : [];
				return;
			}
			const resolved: string[] = [];
			for (const raw of step.dependsOn) {
				if (typeof raw !== "string") throw new Error(`Step "${step.title}" has a non-string dependsOn entry`);
				const target = byRef(raw);
				if (!target) throw new Error(`Step "${step.title}" depends on unknown step "${raw}"`);
				if (target.id === step.id) throw new Error(`Step "${step.title}" depends on itself`);
				if (!resolved.includes(target.id)) resolved.push(target.id);
			}
			step.dependsOn = resolved;
		});

		this.#plan = {
			goal: goal.trim(),
			steps: built,
			createdAt: Date.now(),
			updatedAt: Date.now(),
		};
		return this.#plan;
	}

	/** Resolve a step by id ("s2") or 1-based number (1). 0 maps to the first step. */
	step(ref: string | number): PlanStep | undefined {
		const plan = this.#plan;
		if (!plan) return undefined;
		if (typeof ref === "number") {
			if (ref >= 1 && ref <= plan.steps.length) return plan.steps[ref - 1];
			if (ref === 0) return plan.steps[0];
			return undefined;
		}
		const id = String(ref).trim().toLowerCase();
		return plan.steps.find((step) => step.id === id) ?? plan.steps[Number.parseInt(id, 10) - 1];
	}

	stepIndex(ref: string | number): number {
		const plan = this.#plan;
		if (!plan) return -1;
		const found = this.step(ref);
		return found ? plan.steps.indexOf(found) : -1;
	}

	markRunning(ref: string | number): PlanStep {
		const step = this.#requireStep(ref);
		step.status = "running";
		step.attempts += 1;
		this.#touch();
		return step;
	}

	markStatus(ref: string | number, status: StepStatus): PlanStep {
		const step = this.#requireStep(ref);
		step.status = status;
		this.#touch();
		return step;
	}

	/** Reset running steps back to pending (e.g. after a parent crash). */
	recover(): void {
		if (!this.#plan) return;
		for (const step of this.#plan.steps) {
			if (step.status === "running") step.status = "pending";
		}
		this.#touch();
	}

	/**
	 * Dependencies used for the automatic context handoff: the explicit
	 * dependsOn list, else (legacy plans without the field) the previous step.
	 */
	effectiveDependencies(ref: string | number): string[] {
		const plan = this.#plan;
		if (!plan) return [];
		const step = this.step(ref);
		if (!step) return [];
		if (step.dependsOn) return [...step.dependsOn];
		const index = plan.steps.indexOf(step);
		return index > 0 ? [plan.steps[index - 1].id] : [];
	}

	nextPending(): PlanStep | undefined {
		return this.#plan?.steps.find((step) => step.status === "pending");
	}

	isFinished(): boolean {
		const plan = this.#plan;
		return !!plan && plan.steps.length > 0 && plan.steps.every((step) => step.status !== "pending" && step.status !== "running");
	}

	#requireStep(ref: string | number): PlanStep {
		const step = this.step(ref);
		if (!step) throw new Error(`Unknown step "${ref}"`);
		return step;
	}

	#touch(): void {
		if (this.#plan) this.#plan.updatedAt = Date.now();
	}

	toJSON(): Plan {
		if (!this.#plan) throw new Error("No plan set");
		// Deep copy so persisted state is detached from live objects.
		return JSON.parse(JSON.stringify(this.#plan)) as Plan;
	}

	static restore(data: unknown): PlanStore {
		const store = new PlanStore();
		if (
			data &&
			typeof data === "object" &&
			typeof (data as Plan).goal === "string" &&
			Array.isArray((data as Plan).steps) &&
			(data as Plan).steps.length > 0
		) {
			store.#plan = data as Plan;
			store.#counter = (data as Plan).steps.length;
		}
		return store;
	}
}