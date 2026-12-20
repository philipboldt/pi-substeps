/**
 * substeps_steer tool: delivers a steering message to the running step's
 * child (substeps_steer semantics, tintinweb/pi-subagents pattern). Only
 * while the step runs — the message enters after the current assistant
 * turn, before the next LLM call. Anything else returns a guard error.
 */

import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { errorResult } from "../ui/render.ts";
import type { SubstepsToolContext } from "./context.ts";

export function createSubstepsSteerTool(deps: SubstepsToolContext) {
	const { plan, engine } = deps;

	return defineTool({
		name: "substeps_steer",
		label: "Substeps: steer running step",
		description:
			"Send a steering message to the currently running step's subagent (e.g. course-correct, add a hint, tell it to wrap up). Only works while the step runs; the message is delivered after the subagent's current turn.",
		parameters: Type.Object({
			step: Type.Union([Type.Number(), Type.String()], { description: "Step id (s1, s2, ...) or number — must be the running step" }),
			message: Type.String({ description: "The steering message for the subagent" }),
		}),
		async execute(toolCallId, params, _signal, _onUpdate, _ctx) {
			if (!plan.getPlan()) return errorResult("No plan set. Use substeps_plan first.");

			try {
				await engine.steer(params.step, params.message);
			} catch (error) {
				return errorResult(error instanceof Error ? error.message : String(error));
			}

			const handle = engine.active;
			const stepId = handle?.stepId ?? String(params.step).toLowerCase();
			return {
				content: [
					{
						type: "text",
						text: `Steered step ${stepId} — the message is queued for the running subagent (delivered after its current turn).`,
					},
				],
				details: { stepId, steered: true },
			};
		},
	});
}