/**
 * substeps_plan tool tests: store + persist + status reflection.
 */

import { describe, expect, it, vi } from "vitest";
import { StepEngine } from "../../src/engine.ts";
import { PlanStore } from "../../src/plan.ts";
import { createSubstepsPlanTool } from "../../src/tools/plan.ts";
import { createSubstepsStatusTool } from "../../src/tools/status.ts";
import { fakeCtx, mockPi } from "../helpers/mock-pi.ts";

/** Plan + status tools wired over a fresh store/engine. */
function makeTools() {
	const { pi, tools } = mockPi();
	const plan = new PlanStore();
	const engine = new StepEngine({ plan });
	const persisted: unknown[] = [];
	pi.registerTool(createSubstepsPlanTool({ plan, engine, persist: (p) => persisted.push(p) }) as never);
	pi.registerTool(createSubstepsStatusTool({ plan, engine, persist: () => {} }) as never);
	return { pi, tools, plan, engine, persisted };
}

describe("substeps_plan tool", () => {
	it("stores and persists a plan", async () => {
		const { tools, persisted } = makeTools();
		const { ctx } = fakeCtx();
		const result = await tools.get("substeps_plan")!.definition.execute(
			"tc1",
			{ goal: "Ship it", steps: [{ title: "Scout", task: "Map code" }, { title: "Build", task: "Build it" }] },
			undefined,
			undefined,
			ctx,
		);

		expect(result.content[0].text).toContain("Plan set (2 steps)");
		expect(result.content[0].text).toContain("1. [s1] Scout");
		expect(result.content[0].text).toContain("2. [s2] Build");
		expect(persisted).toHaveLength(1);
	});

	it("re-setting replaces the plan", async () => {
		const { tools, plan } = makeTools();
		const { ctx } = fakeCtx();
		await tools.get("substeps_plan")!.definition.execute(
			"tc1",
			{ goal: "Old", steps: [{ title: "A", task: "a" }] },
			undefined,
			undefined,
			ctx,
		);
		const result = await tools.get("substeps_plan")!.definition.execute(
			"tc2",
			{ goal: "New", steps: [{ title: "B", task: "b" }, { title: "C", task: "c" }] },
			undefined,
			undefined,
			ctx,
		);

		expect(result.content[0].text).toContain("Plan set (2 steps)");
		expect(plan.getPlan()!.goal).toBe("New");
		expect(plan.getPlan()!.steps.map((s) => s.title)).toEqual(["B", "C"]);
	});

	it("stores explicit dependsOn and defaults the rest to the previous step", async () => {
		const { tools, plan } = makeTools();
		const { ctx } = fakeCtx();
		await tools.get("substeps_plan")!.definition.execute(
			"tc1",
			{
				goal: "Ship it",
				steps: [
					{ title: "Scout", task: "Map code" },
					{ title: "Build", task: "Build it" },
					{ title: "Review", task: "Review it", dependsOn: ["s1"] },
				],
			},
			undefined,
			undefined,
			ctx,
		);

		expect(plan.getPlan()!.steps.map((s) => s.dependsOn)).toEqual([[], ["s1"], ["s1"]]);
	});

	it("status reflects the stored plan", async () => {
		const { tools } = makeTools();
		const { ctx } = fakeCtx();
		await tools.get("substeps_plan")!.definition.execute(
			"tc1",
			{ goal: "Ship it", steps: [{ title: "Scout", task: "Map code" }] },
			undefined,
			undefined,
			ctx,
		);
		const status = await tools.get("substeps_status")!.definition.execute("tc2", {}, undefined, undefined, ctx);
		expect(status.content[0].text).toContain("Ship it");
		expect(status.content[0].text).toContain("[s1] Scout");
	});
});
describe("substeps_plan tool: editing ops (2.1)", () => {
	async function exec(tools: ReturnType<typeof makeTools>["tools"], params: Record<string, unknown>): Promise<{ text: string; isError?: boolean }> {
		const { ctx } = fakeCtx();
		const result = await tools.get("substeps_plan")!.definition.execute("tc", params, undefined, undefined, ctx);
		return { text: result.content[0].text, ...(result.isError ? { isError: true } : {}) };
	}

	it("op 'set' is the default and stores kinds", async () => {
		const { tools, plan } = makeTools();
		const result = await exec(tools, {
			goal: "Ship it",
			steps: [
				{ title: "Build", task: "Build it" },
				{ title: "Review", task: "Review it", kind: "review" },
			],
		});
		expect(result.text).toContain("Plan set (2 steps)");
		expect(plan.step("s2")!.kind).toBe("review");
		expect(plan.getPlan()!.version).toBe(1);
	});

	it("op 'add' appends after the current steps", async () => {
		const { tools, plan, persisted } = makeTools();
		await exec(tools, { goal: "G", steps: [{ title: "A", task: "a" }] });
		const result = await exec(tools, { op: "add", steps: [{ title: "B", task: "b", kind: "research" }] });
		expect(result.text).toContain("Added 1 step(s)");
		expect(plan.getPlan()!.steps.map((s) => s.id)).toEqual(["s1", "s2"]);
		expect(plan.step("s2")!.kind).toBe("research");
		expect(persisted).toHaveLength(2);
	});

	it("op 'remove' deletes steps and reports the removed ids", async () => {
		const { tools, plan } = makeTools();
		await exec(tools, { goal: "G", steps: [{ title: "A", task: "a" }, { title: "B", task: "b" }, { title: "C", task: "c" }] });
		const result = await exec(tools, { op: "remove", remove: ["s2"] });
		expect(result.text).toContain("Removed 1 step(s) (s2)");
		expect(plan.getPlan()!.steps.map((s) => s.id)).toEqual(["s1", "s3"]);
	});

	it("op 'reorder' applies the new order", async () => {
		const { tools, plan } = makeTools();
		await exec(tools, { goal: "G", steps: [{ title: "A", task: "a" }, { title: "B", task: "b" }] });
		const result = await exec(tools, { op: "reorder", order: ["s2", 1] });
		expect(result.text).toContain("Reordered");
		expect(plan.getPlan()!.steps.map((s) => s.title)).toEqual(["B", "A"]);
	});

	it("op 'editStep' patches a pending step and resets its cached result", async () => {
		const { tools, plan } = makeTools();
		await exec(tools, { goal: "G", steps: [{ title: "A", task: "a" }, { title: "B", task: "b" }] });
		const result = await exec(tools, { op: "editStep", step: "s1", task: "A v2", kind: "review" });
		expect(result.text).toContain("Edited step s1");
		expect(result.text).toContain("cached result was reset");
		expect(plan.step("s1")!.task).toBe("A v2");
		expect(plan.step("s1")!.kind).toBe("review");
	});

	it("op 'editStep' on a done step keeps its result", async () => {
		const { tools, plan, engine } = makeTools();
		await exec(tools, { goal: "G", steps: [{ title: "A", task: "a" }] });
		plan.markStatus("s1", "done");
		const resetSpy = vi.spyOn(engine, "resetStepResult");
		const result = await exec(tools, { op: "editStep", step: 1, title: "A v2" });
		expect(result.text).toContain("done step kept its result");
		expect(plan.step("s1")!.status).toBe("done");
		expect(resetSpy).not.toHaveBeenCalled();
	});

	it("clear: true drops the plan and persists a tombstone", async () => {
		const { tools, plan, persisted } = makeTools();
		await exec(tools, { goal: "G", steps: [{ title: "A", task: "a" }] });
		const result = await exec(tools, { clear: true });
		expect(result.text).toContain("Plan cleared");
		expect(plan.getPlan()).toBeUndefined();
		const tombstone = persisted[persisted.length - 1] as { steps: unknown[] };
		expect(tombstone.steps).toEqual([]);
	});

	it("surfaces editing errors without throwing", async () => {
		const { tools } = makeTools();
		const noPlan = await exec(tools, { op: "add", steps: [{ title: "A", task: "a" }] });
		expect(noPlan.isError).toBe(true);
		expect(noPlan.text).toContain("No plan set");

		await exec(tools, { goal: "G", steps: [{ title: "A", task: "a" }, { title: "B", task: "b" }] });
		const unknown = await exec(tools, { op: "editStep", step: "s9", title: "x" });
		expect(unknown.isError).toBe(true);
		expect(unknown.text).toContain("Unknown step");

		const missing = await exec(tools, { op: "editStep", step: "s1" });
		expect(missing.isError).toBe(true);
		expect(missing.text).toContain("at least one");
	});
});

describe("substeps_plan agent + config fields (2.4/1.5)", () => {
	it("set carries agent/model/thinking/tools and the summary shows the agent badge", async () => {
		const { tools, plan } = makeTools();
		const { ctx } = fakeCtx();
		const result = await tools.get("substeps_plan")!.definition.execute(
			"tc1",
			{
				goal: "Ship it",
				steps: [
					{ title: "Scout", task: "Map" },
					{ title: "Review", task: "Review", kind: "review", agent: "reviewer", model: "m", thinking: "high", tools: ["read", "grep"] },
				],
			},
			undefined,
			undefined,
			ctx,
		);
		expect(result.content[0].text).toContain("2. [s2] Review [review] @reviewer");
		expect(plan.step("s2")).toMatchObject({ agent: "reviewer", model: "m", thinking: "high", tools: ["read", "grep"] });
	});

	it("editStep patches agent/model/thinking/tools", async () => {
		const { tools, plan } = makeTools();
		const { ctx } = fakeCtx();
		await tools.get("substeps_plan")!.definition.execute(
			"tc1",
			{ goal: "Ship it", steps: [{ title: "Do it", task: "Do" }] },
			undefined,
			undefined,
			ctx,
		);
		const result = await tools.get("substeps_plan")!.definition.execute(
			"tc2",
			{ op: "editStep", step: "s1", agent: "reviewer", model: "m2", thinking: "low", tools: ["read"] },
			undefined,
			undefined,
			ctx,
		);
		expect(result.content[0].text).toContain("Edited step s1.");
		expect(plan.step("s1")).toMatchObject({ agent: "reviewer", model: "m2", thinking: "low", tools: ["read"] });
	});

	it("an invalid agent/model surfaces as a tool error", async () => {
		const { tools } = makeTools();
		const { ctx } = fakeCtx();
		await tools.get("substeps_plan")!.definition.execute(
			"tc1",
			{ goal: "Ship it", steps: [{ title: "Do it", task: "Do" }] },
			undefined,
			undefined,
			ctx,
		);
		const result = await tools.get("substeps_plan")!.definition.execute(
			"tc2",
			{ op: "editStep", step: "s1", agent: "  " },
			undefined,
			undefined,
			ctx,
		);
		expect(JSON.stringify(result)).toContain("non-empty agent");
	});
});

describe("substeps_plan tool — output contracts (2.3)", () => {
	it("op 'set' stores the contract and the summary marks it", async () => {
		const { tools, plan } = makeTools();
		const { ctx } = fakeCtx();
		const result = await tools.get("substeps_plan")!.definition.execute(
			"tc1",
			{
				goal: "Ship it",
				steps: [
					{ title: "Build", task: "Do" },
					{ title: "Review", task: "Check", output: { format: "json", schema: { required: ["verdict", "issues"] } } },
				],
			},
			undefined,
			undefined,
			ctx,
		);
		expect(plan.step("s2")!.output).toEqual({ format: "json", schema: { required: ["verdict", "issues"] } });
		expect(result.content[0].text).toContain("{json}");
	});

	it("op 'editStep' sets and clears the contract", async () => {
		const { tools, plan } = makeTools();
		const { ctx } = fakeCtx();
		const exec = tools.get("substeps_plan")!.definition.execute.bind(tools.get("substeps_plan")!.definition);
		await exec("tc1", { goal: "Ship it", steps: [{ title: "A", task: "a" }] }, undefined, undefined, ctx);
		const set = await exec("tc2", { op: "editStep", step: "s1", output: { format: "json", schema: { required: ["x"] } } }, undefined, undefined, ctx);
		expect(set.content[0].text).toContain("Edited step s1.");
		expect(plan.step("s1")!.output).toEqual({ format: "json", schema: { required: ["x"] } });
		const cleared = await exec("tc3", { op: "editStep", step: "s1", output: null }, undefined, undefined, ctx);
		expect(cleared.content[0].text).toContain("Edited step s1.");
		expect(plan.step("s1")!.output).toBeUndefined();
	});

	it("an invalid contract declaration surfaces as a tool error", async () => {
		const { tools } = makeTools();
		const { ctx } = fakeCtx();
		const result = await tools.get("substeps_plan")!.definition.execute(
			"tc1",
			{ goal: "Ship it", steps: [{ title: "A", task: "a", output: { format: "yaml" } }] },
			undefined,
			undefined,
			ctx,
		);
		expect(result.content[0].text).toContain('output format "yaml"');
	});
});
