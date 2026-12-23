/**
 * substeps_status tool tests: empty state, plan rendering, managed-child pid.
 */

import { describe, expect, it } from "vitest";
import { StepEngine } from "../../src/engine.ts";
import { PlanStore } from "../../src/plan.ts";
import { createSubstepsStatusTool } from "../../src/tools/status.ts";
import { fakeCtx, fakeTuiCtx, mockPi } from "../helpers/mock-pi.ts";
import { makeExtension } from "../helpers/fake-child.ts";
import { renderStatus } from "../../src/ui/render.ts";

describe("substeps_status tool", () => {
	it("reports no plan before one is set", async () => {
		const { pi, tools } = mockPi();
		const plan = new PlanStore();
		const engine = new StepEngine({ plan });
		pi.registerTool(createSubstepsStatusTool({ plan, engine, persist: () => {} }) as never);

		const result = await tools.get("substeps_status")!.definition.execute("tc", {}, undefined, undefined, fakeCtx().ctx);
		expect(result.content[0].text).toContain("No plan set");
	});

	it("shows the live child pid of a managed run", async () => {
		const { tools } = makeExtension(4321);
		const { ctx } = fakeTuiCtx();
		await tools.get("substeps_plan")!.definition.execute(
			"tc-plan",
			{ goal: "G", steps: [{ title: "Only", task: "Do it" }] },
			undefined,
			undefined,
			ctx,
		);

		await tools.get("substeps_step")!.definition.execute("tc-step", { step: 1, watch: false }, undefined, undefined, ctx);

		const status = await tools.get("substeps_status")!.definition.execute("tc-status", {}, undefined, undefined, ctx);
		expect(status.content[0].text).toContain("pid 4321");
		expect(status.content[0].text).toContain("Last run: s1 Only");
	});

	it("shows per-step tokens and the plan usage so far (3.5)", async () => {
		const usageMessage = {
			type: "message_end",
			message: {
				role: "assistant",
				usage: { input: 1200, output: 300, cacheRead: 0, cacheWrite: 0, totalTokens: 1500, cost: { total: 0.0412 } },
			},
		};
		const { tools } = makeExtension(undefined, [usageMessage]);
		const { ctx } = fakeTuiCtx();
		await tools.get("substeps_plan")!.definition.execute(
			"tc-plan",
			{ goal: "G", steps: [{ title: "Only", task: "Do it" }] },
			undefined,
			undefined,
			ctx,
		);

		await tools.get("substeps_step")!.definition.execute("tc-step", { step: 1, watch: false }, undefined, undefined, ctx);

		const status = await tools.get("substeps_status")!.definition.execute("tc-status", {}, undefined, undefined, ctx);
		const text = status.content[0].text;
		expect(text).toContain("[s1] Only · 1.5k tok");
		expect(text).toContain("Plan usage so far: 1.5k tok · 1.2k in / 300 out · $0.04");
		expect(text).toContain("· 1.5k tok · 1.2k in / 300 out · $0.04"); // Last-run line carries it too.
	});

	it("surfaces the attempt count in the plan overview", () => {
		const plan = new PlanStore();
		plan.setPlan("G", [{ title: "Only", task: "Do it" }]);
		// Simulate a step that failed and was retried once (markRunning counts attempts).
		plan.markRunning("s1");
		plan.markStatus("s1", "error");
		plan.markRunning("s1");
		plan.markStatus("s1", "error");
		const text = renderStatus(plan.getPlan(), undefined);
		expect(text).toContain("(attempt 2/3)");
	});
});