/**
 * Shared dependency bag for the substeps tool factories (the former
 * extension.ts closure): plan store, step engine, and the plan persistence
 * hook. Each tool factory receives this and builds its own ToolDefinition.
 */

import type { StepEngine } from "../engine.ts";
import type { Plan, PlanStore } from "../plan.ts";

export interface SubstepsToolContext {
	plan: PlanStore;
	engine: StepEngine;
	/** Persist a plan snapshot as a session entry (best-effort). */
	persist: (planObject: Plan) => void;
	/** Results artifact root (substeps_result); default config resultsDir(). */
	resultsDir?: string;
	/** Session id for the results/<sessionId> dir; default: ctx session or "current". */
	getSessionId?: () => string | undefined;
}