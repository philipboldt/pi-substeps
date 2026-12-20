/**
 * substeps_plan tool tests: store + persist + status reflection.
 */

import { describe, expect, it } from "vitest";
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