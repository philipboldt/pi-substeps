/**
 * substeps_status tool: shows the current plan, step statuses, the active/last
 * run, and the plan usage so far (PLAN.md 3.5: per-step tokens + plan cost).
 * Pure render over the plan store + engine state.
 */

import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { renderStatus } from "../ui/render.ts";
import type { SubstepsToolContext } from "./context.ts";

export function createSubstepsStatusTool(deps: SubstepsToolContext) {
	return defineTool({
		name: "substeps_status",
		label: "Substeps: status",
		description: "Show the current plan, step statuses, and the active/last run.",
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, _signal, _onUpdate, _ctx) {
			return { content: [{ type: "text", text: renderStatus(deps.plan.getPlan(), deps.engine.active ?? deps.engine.last, deps.engine.usageReport()) }], details: {} };
		},
	});
}