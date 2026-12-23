/**
 * Plan store: pure logic, no pi imports. A plan is a goal plus an ordered
 * list of steps. Steps transition pending -> running -> done|error|aborted.
 *
 * Serialization format is stable and persisted through pi.appendEntry() so a
 * plan survives session reloads and branch navigation. Plans are editable:
 * setPlan replaces everything, while add/remove/reorder/editStep mutate in
 * place (step ids stay stable; a done step's result survives an edit). A
 * version counter on every content mutation lets session_start restore pick
 * the freshest persisted entry instead of trusting entry position.
 */

import { validateContractDefinition, type StepOutputContract } from "./output.ts";

export type StepStatus = "pending" | "running" | "done" | "error" | "aborted";

/** Cap on a step's attempts (substeps-ex retries convention: max 3 total). */
export const MAX_STEP_ATTEMPTS = 3;

/** Step kinds (PLAN.md 2.2): drive the child's default toolset + prompt role. */
export const STEP_KINDS = ["work", "review", "research"] as const;
export type StepKind = (typeof STEP_KINDS)[number];

/**
 * Thinking levels a step/plan/agent may request (PLAN.md 1.5). The pi CLI and
 * SDK accept exactly these values (pi-coding-agent cli/args VALID_THINKING_LEVELS).
 */
export const STEP_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type StepThinkingLevel = (typeof STEP_THINKING_LEVELS)[number];

/**
 * Default child tool allowlist per kind (PLAN.md 2.2). "work" has no entry
 * (pi's default tool selection applies); review is read-mostly but keeps
 * bash for verification runs; research is read + web only, no bash.
 * Unknown tool names in a --tools allowlist are simply ignored by pi.
 */
const KIND_DEFAULT_TOOLS: Partial<Record<StepKind, string[]>> = {
	review: ["read", "grep", "find", "ls", "bash"],
	research: ["read", "ls", "find", "grep", "web_search", "web_fetch"],
};

/** Default child tool allowlist for a step kind (undefined for "work"). */
export function kindDefaultTools(kind: StepKind | undefined): string[] | undefined {
	if (!kind || kind === "work") return undefined;
	const tools = KIND_DEFAULT_TOOLS[kind];
	return tools ? [...tools] : undefined;
}

export interface PlanStep {
	id: string;
	title: string;
	task: string;
	status: StepStatus;
	attempts: number;
	/**
	 * Resolved step ids this step depends on (normalized at set/add/edit time).
	 * Absent on legacy plans restored from old entries: effectiveDependencies()
	 * then falls back to the previous step.
	 */
	dependsOn?: string[];
	/** Step kind: work (default) | review | research. */
	kind?: StepKind;
	/** Agent type name resolved from .pi/agents/<name>.md (PLAN.md 2.4). */
	agent?: string;
	/** Model override for this step's child (name or pattern). */
	model?: string;
	/** Thinking-level override for this step's child. */
	thinking?: StepThinkingLevel;
	/** Tool allowlist override for this step's child (beats the kind default). */
	tools?: string[];
	/**
	 * Structured output contract (PLAN.md 2.3): the child's final message is
	 * validated against it; a violation triggers one automatic retry with the
	 * validation error as feedback. A review-kind step without one falls back
	 * to the implicit verdict/issues contract (PLAN.md 2.2).
	 */
	output?: StepOutputContract;
}

export interface Plan {
	goal: string;
	steps: PlanStep[];
	createdAt: number;
	updatedAt: number;
	/**
	 * Bumped on every content mutation (set/add/remove/reorder/editStep).
	 * Absent on legacy entries (treated as 0); session_start restore prefers
	 * the entry with the highest version over branch position.
	 */
	version?: number;
}

export interface PlanStepInput {
	title: string;
	task: string;
	/**
	 * Step refs ("s1" or 1-based numbers) this step depends on; the automatic
	 * context handoff collects their reports. Default: the previous step.
	 */
	dependsOn?: string[];
	/** Step kind: work (default) | review | research. */
	kind?: StepKind;
	/** Agent type name (.pi/agents/<name>.md; PLAN.md 2.4). */
	agent?: string;
	/** Model override for this step's child. */
	model?: string;
	/** Thinking-level override for this step's child. */
	thinking?: StepThinkingLevel;
	/** Tool allowlist override for this step's child. */
	tools?: string[];
	/** Structured output contract for the step's final report (PLAN.md 2.3). */
	output?: StepOutputContract;
}

/** Field patch for editStep; at least one field must be present. */
export interface PlanStepPatch {
	title?: string;
	task?: string;
	dependsOn?: string[];
	kind?: StepKind;
	agent?: string;
	model?: string;
	thinking?: StepThinkingLevel;
	tools?: string[];
	/** New output contract; null drops it again. */
	output?: StepOutputContract | null;
}

/** Result of a PlanStore mutation: the plan plus whether the target step was reset. */
export interface EditStepOutcome {
	step: PlanStep;
	/** True when the edited step was pending (a stale cached result was reset). */
	resetResult: boolean;
}

/** Snapshot persisted for a cleared plan (steps: [] → restore yields no plan). */
export interface PlanTombstone {
	goal: string;
	steps: [];
	createdAt: number;
	updatedAt: number;
	version: number;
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
		for (const step of steps) validateStepInput(step);
		this.#counter = 0;
		const built: PlanStep[] = steps.map((step) => ({
			id: `s${++this.#counter}`,
			title: step.title.trim(),
			task: step.task.trim(),
			status: "pending" as StepStatus,
			attempts: 0,
			...(step.dependsOn !== undefined ? { dependsOn: [...step.dependsOn] } : {}),
			...(step.kind !== undefined ? { kind: step.kind } : {}),
			...stepConfigFields(step),
		}));
		this.#resolveDependencies(built, built);


		this.#plan = {
			goal: goal.trim(),
			steps: built,
			createdAt: Date.now(),
			updatedAt: Date.now(),
			version: 1,
		};
		return this.#plan;
	}

	/**
	 * Append steps to the existing plan (ids continue after the highest
	 * existing one; dependsOn refs may target existing steps). The plan must
	 * already exist.
	 */
	add(steps: PlanStepInput[]): Plan {
		const plan = this.#requirePlan();
		if (steps.length === 0) throw new Error("Plan needs at least one step to add");
		for (const step of steps) validateStepInput(step);
		const built: PlanStep[] = steps.map((step) => ({
			id: `s${++this.#counter}`,
			title: step.title.trim(),
			task: step.task.trim(),
			status: "pending" as StepStatus,
			attempts: 0,
			...(step.dependsOn !== undefined ? { dependsOn: [...step.dependsOn] } : {}),
			...(step.kind !== undefined ? { kind: step.kind } : {}),
			...stepConfigFields(step),
		}));
		plan.steps.push(...built);
		this.#resolveDependencies(built, plan.steps);
		this.#bump();
		return plan;
	}

	/**
	 * Remove steps by ref. Ids stay stable for the survivors (a removed s1
	 * does not renumber s2/s3), and the removed ids are dropped from every
	 * remaining dependsOn list. At least one step must survive (clear the
	 * whole plan with clear()).
	 */
	remove(refs: Array<string | number>): Plan {
		const plan = this.#requirePlan();
		if (refs.length === 0) throw new Error("remove needs at least one step ref");
		const removed = new Set<PlanStep>();
		for (const ref of refs) removed.add(this.#requireStep(ref));
		if (removed.size === plan.steps.length) {
			throw new Error("remove would delete every step — clear the plan instead (op: set, or /substeps clear)");
		}
		const removedIds = new Set([...removed].map((step) => step.id));
		plan.steps = plan.steps.filter((step) => !removed.has(step));
		for (const step of plan.steps) {
			if (step.dependsOn) step.dependsOn = step.dependsOn.filter((id) => !removedIds.has(id));
		}
		this.#bump();
		return plan;
	}

	/**
	 * Reorder steps: `order` lists the current step refs in the new order
	 * (a permutation of the existing steps — every step exactly once).
	 * Ids travel with their step.
	 */
	reorder(order: Array<string | number>): Plan {
		const plan = this.#requirePlan();
		if (order.length !== plan.steps.length) {
			throw new Error(`reorder needs exactly ${plan.steps.length} step refs (got ${order.length})`);
		}
		const ordered: PlanStep[] = [];
		const seen = new Set<PlanStep>();
		for (const ref of order) {
			const step = this.#requireStep(ref);
			if (seen.has(step)) throw new Error(`reorder lists step "${step.id}" more than once`);
			seen.add(step);
			ordered.push(step);
		}
		plan.steps = ordered;
		this.#bump();
		return plan;
	}

	/**
	 * Edit one step in place. A done step keeps its status, attempts, and
	 * result; editing a pending step resets it (the store-level reset flag
	 * tells the caller to drop any cached result). Returns the target plus
	 * whether the caller should reset the step's cached result.
	 */
	editStep(ref: string | number, patch: PlanStepPatch): EditStepOutcome {
		const plan = this.#requirePlan();
		const step = this.#requireStep(ref);
		if (patch.title !== undefined) {
			if (!patch.title || patch.title.trim().length === 0) throw new Error("Step title must not be empty");
			step.title = patch.title.trim();
		}
		if (patch.task !== undefined) {
			if (!patch.task || patch.task.trim().length === 0) throw new Error(`Step "${step.title}" needs a task`);
			step.task = patch.task.trim();
		}
		if (patch.kind !== undefined) {
			if (!(STEP_KINDS as readonly string[]).includes(patch.kind)) {
				throw new Error(`Unknown step kind "${patch.kind}" (expected work | review | research)`);
			}
			step.kind = patch.kind;
		}
		if (patch.dependsOn !== undefined) {
			const resolved: string[] = [];
			for (const raw of patch.dependsOn) {
				if (typeof raw !== "string") throw new Error(`Step "${step.title}" has a non-string dependsOn entry`);
				const target = this.#byRef(plan.steps, raw);
				if (!target) throw new Error(`Step "${step.title}" depends on unknown step "${raw}"`);
				if (target.id === step.id) throw new Error(`Step "${step.title}" depends on itself`);
				if (!resolved.includes(target.id)) resolved.push(target.id);
			}
			step.dependsOn = resolved;
		}
		if (patch.agent !== undefined) {
			if (!patch.agent || patch.agent.trim().length === 0) throw new Error(`Step "${step.title}" needs a non-empty agent name`);
			step.agent = patch.agent.trim();
		}
		if (patch.model !== undefined) {
			if (!patch.model || patch.model.trim().length === 0) throw new Error(`Step "${step.title}" needs a non-empty model`);
			step.model = patch.model.trim();
		}
		if (patch.thinking !== undefined) {
			if (!(STEP_THINKING_LEVELS as readonly string[]).includes(patch.thinking)) {
				throw new Error(`Step "${step.title}" has unknown thinking level "${patch.thinking}" (expected ${STEP_THINKING_LEVELS.join(" | ")})`);
			}
			step.thinking = patch.thinking;
		}
		if (patch.tools !== undefined) {
			for (const tool of patch.tools) {
				if (typeof tool !== "string" || tool.trim().length === 0) throw new Error(`Step "${step.title}" has an invalid tools entry`);
			}
			step.tools = patch.tools.map((tool) => tool.trim());
		}
		if (patch.output !== undefined) {
			step.output = patch.output === null ? undefined : validateContractDefinition(step.title, patch.output);
		}
		if (
			patch.title === undefined &&
			patch.task === undefined &&
			patch.kind === undefined &&
			patch.dependsOn === undefined &&
			patch.agent === undefined &&
			patch.model === undefined &&
			patch.thinking === undefined &&
			patch.tools === undefined &&
			patch.output === undefined
		) {
			throw new Error("editStep needs at least one of title, task, dependsOn, kind, agent, model, thinking, tools, or output");
		}
		const resetResult = step.status !== "done";
		this.#bump();
		return { step, resetResult };
	}

	/** Drop the whole plan (the command persists the returned tombstone). */
	clear(): PlanTombstone {
		const previous = this.#plan;
		this.#plan = undefined;
		this.#counter = 0;
		const now = Date.now();
		return {
			goal: "",
			steps: [],
			createdAt: previous?.createdAt ?? now,
			updatedAt: now,
			version: (previous?.version ?? 0) + 1,
		};
	}

	/**
	 * Adopt a persisted snapshot verbatim (session_start restore): ids,
	 * statuses, attempts, dependsOn, kinds, and the version all survive —
	 * no rebuild through setPlan().
	 */
	adopt(snapshot: Plan): void {
		if (!snapshot || !Array.isArray(snapshot.steps) || snapshot.steps.length === 0) {
			throw new Error("Cannot adopt a plan without steps");
		}
		this.#plan = JSON.parse(JSON.stringify(snapshot)) as Plan;
		this.#counter = maxStepNumber(this.#plan.steps);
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

	#requirePlan(): Plan {
		if (!this.#plan) throw new Error("No plan set. Use the substeps_plan tool first.");
		return this.#plan;
	}

	/** Ref resolution against an explicit step list (new or existing steps). */
	#byRef(steps: PlanStep[], raw: string): PlanStep | undefined {
		const id = raw.trim().toLowerCase();
		return steps.find((step) => step.id === id) ?? steps[Number.parseInt(id, 10) - 1];
	}

	/**
	 * Resolve + validate the dependsOn refs of freshly built steps against
	 * the full step list (existing steps for add, all steps for setPlan).
	 * Absent dependsOn defaults to the plan predecessor of each new step.
	 */
	#resolveDependencies(built: PlanStep[], all: PlanStep[]): void {
		for (const step of built) {
			if (step.dependsOn === undefined) {
				// Default: the step directly before it in the full order.
				const index = all.indexOf(step);
				step.dependsOn = index > 0 ? [all[index - 1].id] : [];
				continue;
			}
			const resolved: string[] = [];
			for (const raw of step.dependsOn) {
				if (typeof raw !== "string") throw new Error(`Step "${step.title}" has a non-string dependsOn entry`);
				const target = this.#byRef(all, raw);
				if (!target) throw new Error(`Step "${step.title}" depends on unknown step "${raw}"`);
				if (target.id === step.id) throw new Error(`Step "${step.title}" depends on itself`);
				if (!resolved.includes(target.id)) resolved.push(target.id);
			}
			step.dependsOn = resolved;
		}
	}

	#touch(): void {
		if (this.#plan) this.#plan.updatedAt = Date.now();
	}

	#bump(): void {
		const plan = this.#plan;
		if (!plan) return;
		plan.version = (plan.version ?? 0) + 1;
		this.#touch();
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
			store.#counter = maxStepNumber(store.#plan.steps);
		}
		return store;
	}
}

function validateStepInput(step: PlanStepInput): void {
	if (!step.title || step.title.trim().length === 0) throw new Error("Every step needs a title");
	if (!step.task || step.task.trim().length === 0) throw new Error(`Step "${step.title}" needs a task`);
	if (step.agent !== undefined && (!step.agent || step.agent.trim().length === 0)) throw new Error(`Step "${step.title}" needs a non-empty agent name`);
	if (step.model !== undefined && (!step.model || step.model.trim().length === 0)) throw new Error(`Step "${step.title}" needs a non-empty model`);
	if (step.thinking !== undefined && !(STEP_THINKING_LEVELS as readonly string[]).includes(step.thinking)) {
		throw new Error(`Step "${step.title}" has unknown thinking level "${step.thinking}" (expected ${STEP_THINKING_LEVELS.join(" | ")})`);
	}
	if (step.tools !== undefined) {
		for (const tool of step.tools) {
			if (typeof tool !== "string" || tool.trim().length === 0) throw new Error(`Step "${step.title}" has an invalid tools entry`);
		}
	}
	if (step.output !== undefined) validateContractDefinition(step.title, step.output);
}

/** Optional per-step config fields carried onto a freshly built step. */
function stepConfigFields(step: PlanStepInput): Pick<PlanStep, "agent" | "model" | "thinking" | "tools" | "output"> | Record<string, never> {
	return {
		...(step.agent !== undefined ? { agent: step.agent.trim() } : {}),
		...(step.model !== undefined ? { model: step.model.trim() } : {}),
		...(step.thinking !== undefined ? { thinking: step.thinking } : {}),
		...(step.tools !== undefined ? { tools: step.tools.map((tool) => tool.trim()) } : {}),
		...(step.output !== undefined ? { output: validateContractDefinition(step.title, step.output) } : {}),
	};
}

/** Highest numeric suffix among step ids ("s7" → 7); 0 when none parses. */
function maxStepNumber(steps: PlanStep[]): number {
	let max = 0;
	for (const step of steps) {
		const n = Number.parseInt(step.id.slice(1), 10);
		if (Number.isFinite(n) && n > max) max = n;
	}
	return max;
}