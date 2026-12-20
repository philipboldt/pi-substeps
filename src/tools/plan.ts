/**
 * substeps_plan tool: stores an ordered plan of steps. Each step later runs
 * with its own fresh subagent (clean context), one at a time.
 */

import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { SubstepsToolContext } from "./context.ts";

export function createSubstepsPlanTool(deps: SubstepsToolContext) {
	return defineTool({
		name: "substeps_plan",
		label: "Substeps: set plan",
		description:
			"Store an ordered plan of steps for sequential subagents. Each step will later be executed by its own fresh subagent (clean context), one at a time. Call this once after planning; refine with new calls if needed (replaces the plan).",
		parameters: Type.Object({
			goal: Type.String({ description: "The overall goal all steps work toward" }),
			steps: Type.Array(
				Type.Object({
					title: Type.String({ description: "Short step title" }),
					task: Type.String({ description: "Full task description for the subagent executing this step" }),
					dependsOn: Type.Optional(
						Type.Array(Type.String({ description: "Step ref this step depends on (id like 's1', or 1-based number as string)" }), {
							description:
								"Step ids whose reports are handed to this step automatically. Default: the previous step (first step: none).",
						}),
					),
				}),
				{ description: "Ordered steps, first runs first" },
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
			const planObject = deps.plan.setPlan(params.goal, params.steps);
			deps.persist(planObject);
			const summary = planObject.steps.map((s, i) => `${i + 1}. [${s.id}] ${s.title}`).join("\n");
			return {
				content: [{ type: "text", text: `Plan set (${planObject.steps.length} steps).\n\n${summary}\n\nRun step 1 with substeps_step, review the result, then continue.` }],
				details: { stepCount: planObject.steps.length },
			};
		},
	});
}
