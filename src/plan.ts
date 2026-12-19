/**
 * Plan store: pure logic, no pi imports. A plan is a goal plus an ordered
 * list of steps. Steps transition pending -> running -> done|error|aborted.
 *
 * Serialization format is stable and persisted through pi.appendEntry() so a
 * plan survives session reloads and branch navigation.
 */

export type StepStatus = "pending" | "running" | "done" | "error" | "aborted";

export interface PlanStep {
	id: string;
	title: string;
	task: string;
	status: StepStatus;
	attempts: number;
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
		this.#plan = {
			goal: goal.trim(),
			steps: steps.map((step) => ({
				id: `s${++this.#counter}`,
				title: step.title.trim(),
				task: step.task.trim(),
				status: "pending" as StepStatus,
				attempts: 0,
			})),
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