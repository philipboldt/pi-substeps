/**
 * substeps_plan tool: plan editing instead of replace-only (PLAN.md 2.1).
 *
 * Operations:
 * - set (default): replace the whole plan (goal + steps)
 * - add: append steps to the existing plan
 * - remove: delete steps by ref (ids of survivors stay stable)
 * - reorder: give the step refs in a new order
 * - editStep: patch one step (title/task/dependsOn/kind); a done step keeps
 *   its result, a pending step gets its cached result reset
 * - clear: drop the whole plan (same effect as /substeps clear)
 */

import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { STEP_KINDS, STEP_THINKING_LEVELS, type PlanStepInput } from "../plan.ts";
import type { StepOutputContract } from "../output.ts";
import { errorResult } from "../ui/render.ts";
import type { SubstepsToolContext } from "./context.ts";

const STEP_REF = Type.Union([Type.String(), Type.Number()], {
	description: "Step ref: id like 's1', or 1-based number",
});

export function createSubstepsPlanTool(deps: SubstepsToolContext) {
	const { plan, engine, persist } = deps;

	const stepShape = Type.Object({
		title: Type.String({ description: "Short step title" }),
		task: Type.String({ description: "Full task description for the subagent executing this step" }),
		dependsOn: Type.Optional(
			Type.Array(Type.String({ description: "Step ref this step depends on (id like 's1', or 1-based number as string)" }), {
				description: "Step ids whose reports are handed to this step automatically. Default: the previous step (first step: none).",
			}),
		),
		kind: Type.Optional(
			Type.Union(STEP_KINDS.map((k) => Type.Literal(k)), {
				description: "Step kind: 'work' (default: full toolset), 'review' (read-only tools + verdict/issues output contract), 'research' (read + web tools, no bash).",
			}),
		),
		agent: Type.Optional(
			Type.String({
				description: "Agent type name: resolved from <cwd>/.pi/agents/<name>.md frontmatter (system prompt, model, tools). Falls back to the built-in step behavior when the file carries no fields.",
			}),
		),
		model: Type.Optional(Type.String({ description: "Model override for this step's child (beats the agent/engine default)" })),
		thinking: Type.Optional(Type.Union(STEP_THINKING_LEVELS.map((level) => Type.Literal(level)), { description: "Thinking-level override for this step's child" })),
		tools: Type.Optional(Type.Array(Type.String(), { description: "Tool allowlist override for this step's child (beats the kind default)" })),
		output: Type.Optional(
			Type.Object(
				{
					format: Type.Union([Type.Literal("json")], { description: "Output format. v1: 'json' — the child's final message must be a single valid JSON document." }),
					schema: Type.Optional(
						Type.Object(
							{
								required: Type.Optional(Type.Array(Type.String(), { description: "Top-level JSON keys the final message must carry" })),
								description: Type.Optional(Type.String({ description: "What the JSON output should contain (embedded in the child prompt)" })),
							},
							{ additionalProperties: false },
						),
					),
				},
				{
					additionalProperties: false,
					description: "Structured output contract (PLAN.md 2.3): the child's final message is validated; a violation triggers one automatic retry with the validation error. A review-kind step without one gets the implicit verdict/issues contract.",
				},
			),
		),
	});

	/** Render the plan summary shared by all ops. */
	const summary = (): string => {
		const planObject = plan.getPlan();
		if (!planObject) return "No plan set. Call again with op 'set' (goal + steps) to create one.";
		const lines = planObject.steps.map((s, i) => {
			const kind = s.kind && s.kind !== "work" ? ` [${s.kind}]` : "";
			const agent = s.agent ? ` @${s.agent}` : "";
			const contract = s.output ? " {json}" : "";
			return `${i + 1}. [${s.id}] ${s.title}${kind}${agent}${contract} — ${s.status}`;
		});
		return `Plan: ${planObject.goal} (${planObject.steps.length} steps)\n\n${lines.join("\n")}\n\nRun a step with substeps_step, review the result, then continue.`;
	};

	return defineTool({
		name: "substeps_plan",
		label: "Substeps: plan",
		description:
			"Create or edit the ordered plan of steps for sequential subagents. op 'set' (default) replaces the whole plan; 'add' appends steps; 'remove' deletes steps by ref; 'reorder' reorders; 'editStep' patches one step (title/task/dependsOn/kind/agent/model/thinking/tools/output — a done step keeps its result); clear: true drops the plan. A step may set kind (work|review|research) and agent ('.pi/agents/<name>.md' frontmatter) plus per-step model/thinking/tools overrides. A step may also declare an output contract (output: { format: 'json', schema: { required?: [...], description?: ... } }): the child's final message is validated against it; a violation triggers one automatic retry with the validation error. Review-kind steps get an implicit verdict/issues contract. Each step runs with its own fresh subagent (clean context), one at a time.",
		parameters: Type.Object({
			op: Type.Optional(
				Type.Union([Type.Literal("set"), Type.Literal("add"), Type.Literal("remove"), Type.Literal("reorder"), Type.Literal("editStep")], {
					description: "Editing operation. Default 'set' (replace the plan).",
				}),
			),
			clear: Type.Optional(Type.Boolean({ description: "Drop the whole plan (same as /substeps clear)." })),
			goal: Type.Optional(Type.String({ description: "The overall goal all steps work toward (required for op 'set')" })),
			steps: Type.Optional(
				Type.Array(stepShape, { description: "Steps for op 'set' (ordered, first runs first) or op 'add' (appended after the current steps)" }),
			),
			remove: Type.Optional(Type.Array(STEP_REF, { description: "Step refs to remove (op 'remove')" })),
			order: Type.Optional(Type.Array(STEP_REF, { description: "All current step refs in the new order (op 'reorder')" })),
			step: Type.Optional(STEP_REF),
			title: Type.Optional(Type.String({ description: "New title (op 'editStep')" })),
			task: Type.Optional(Type.String({ description: "New task text (op 'editStep')" })),
			dependsOn: Type.Optional(Type.Array(Type.String(), { description: "New dependsOn refs (op 'editStep')" })),
			kind: Type.Optional(Type.Union(STEP_KINDS.map((k) => Type.Literal(k)), { description: "New step kind (op 'editStep')" })),
			agent: Type.Optional(Type.String({ description: "New agent type name (op 'editStep')" })),
			model: Type.Optional(Type.String({ description: "New model override (op 'editStep')" })),
			thinking: Type.Optional(Type.Union(STEP_THINKING_LEVELS.map((level) => Type.Literal(level)), { description: "New thinking-level override (op 'editStep')" })),
			tools: Type.Optional(Type.Array(Type.String(), { description: "New tool allowlist override (op 'editStep')" })),
			output: Type.Optional(
				Type.Union(
					[
						Type.Object(
							{
								format: Type.Union([Type.Literal("json")], { description: "Output format. v1: 'json'." }),
								schema: Type.Optional(
									Type.Object(
										{
											required: Type.Optional(Type.Array(Type.String(), { description: "Top-level JSON keys the final message must carry" })),
											description: Type.Optional(Type.String({ description: "What the JSON output should contain" })),
										},
										{ additionalProperties: false },
									),
								),
							},
							{ additionalProperties: false },
						),
						Type.Null(),
					],
					{ description: "New structured output contract (op 'editStep'); null drops it again." },
				),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
			const op = params.op ?? "set";

			try {
				if (params.clear === true) {
					if (!plan.getPlan()) return errorResult("No plan to clear.");
					const tombstone = plan.clear();
					persist(tombstone);
					return {
						content: [{ type: "text", text: "Plan cleared. Call again with op 'set' (goal + steps) to create a new plan." }],
						details: { op: "clear" },
					};
				}

				if (op === "set") {
					if (!params.goal) return errorResult("op 'set' needs a goal.");
					if (!params.steps || params.steps.length === 0) return errorResult("op 'set' needs at least one step.");
					const planObject = plan.setPlan(params.goal, params.steps as PlanStepInput[]);
					persist(planObject);
					return {
						content: [{ type: "text", text: `Plan set (${planObject.steps.length} steps).\n\n${summary()}` }],
						details: { op: "set", stepCount: planObject.steps.length },
					};
				}

				if (op === "add") {
					if (!params.steps || params.steps.length === 0) return errorResult("op 'add' needs at least one step.");
					const planObject = plan.add(params.steps as PlanStepInput[]);
					persist(planObject);
					return {
						content: [{ type: "text", text: `Added ${params.steps.length} step(s).\n\n${summary()}` }],
						details: { op: "add", added: params.steps.length },
					};
				}

				if (op === "remove") {
					if (!params.remove || params.remove.length === 0) return errorResult("op 'remove' needs step refs in 'remove'.");
					// Resolve + reset cached results before the store drops the steps.
					const removedIds = params.remove.map((ref) => plan.step(ref)?.id).filter((id): id is string => !!id);
					const planObject = plan.remove(params.remove as Array<string | number>);
					for (const id of removedIds) engine.resetStepResult(id);
					persist(planObject);
					return {
						content: [{ type: "text", text: `Removed ${removedIds.length} step(s)${removedIds.length ? ` (${removedIds.join(", ")})` : ""}.\n\n${summary()}` }],
						details: { op: "remove", removed: removedIds },
					};
				}

				if (op === "reorder") {
					if (!params.order || params.order.length === 0) return errorResult("op 'reorder' needs all step refs in 'order'.");
					const planObject = plan.reorder(params.order as Array<string | number>);
					persist(planObject);
					return {
						content: [{ type: "text", text: `Reordered.\n\n${summary()}` }],
						details: { op: "reorder" },
					};
				}

				// op === "editStep"
				if (params.step == null) return errorResult("op 'editStep' needs a step ref.");
				const outcome = plan.editStep(params.step, {
					...(params.title !== undefined ? { title: params.title } : {}),
					...(params.task !== undefined ? { task: params.task } : {}),
					...(params.dependsOn !== undefined ? { dependsOn: params.dependsOn } : {}),
					...(params.kind !== undefined ? { kind: params.kind } : {}),
					...(params.agent !== undefined ? { agent: params.agent } : {}),
					...(params.model !== undefined ? { model: params.model } : {}),
					...(params.thinking !== undefined ? { thinking: params.thinking } : {}),
					...(params.tools !== undefined ? { tools: params.tools } : {}),
					...(params.output !== undefined ? { output: params.output as StepOutputContract | null } : {}),
				});
				if (outcome.resetResult) engine.resetStepResult(outcome.step.id);
				const planObject = plan.getPlan()!;
				persist(planObject);
				const note = outcome.resetResult ? " (not a done step — any cached result was reset)" : " (done step kept its result)";
				return {
					content: [{ type: "text", text: `Edited step ${outcome.step.id}.${note}\n\n${summary()}` }],
					details: { op: "editStep", stepId: outcome.step.id },
				};
			} catch (error) {
				return errorResult(error instanceof Error ? error.message : String(error));
			}
		},
	});
}