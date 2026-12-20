/**
 * substeps_steer tool tests: guard errors (no plan, nothing running, wrong
 * step) and the happy path — steering a live run through the full tool
 * wiring (plan tool → step tool → steer tool).
 */

import { describe, expect, it } from "vitest";
import type { ChildEvent, ChildHandle } from "../../src/child/types.ts";
import { StepEngine } from "../../src/engine.ts";
import { PlanStore } from "../../src/plan.ts";
import { createSubstepsPlanTool } from "../../src/tools/plan.ts";
import { createSubstepsStepTool } from "../../src/tools/step.ts";
import { createSubstepsSteerTool } from "../../src/tools/steer.ts";
import { fakeCtx, mockPi } from "../helpers/mock-pi.ts";

/** Gated fake child: prompt() holds until release(); records steer calls. */
function makeGatedChild(): ChildHandle & { steers: string[]; release(): void; aborted: number } {
	const listeners = new Set<(event: ChildEvent) => void>();
	let releaseGate!: () => void;
	const gate = new Promise<void>((resolve) => {
		releaseGate = resolve;
	});
	const handle: ChildHandle & { steers: string[]; release(): void; aborted: number } = {
		steers: [],
		aborted: 0,
		release: () => releaseGate(),
		prompt: () => gate,
		abort: async () => {
			handle.aborted += 1;
			releaseGate();
		},
		steer: async (message: string) => {
			handle.steers.push(message);
		},
		getLastAssistantText: () => "Done report.",
		subscribe: (listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		dispose: () => {},
	};
	return handle;
}

function makeTools(child?: ReturnType<typeof makeGatedChild>) {
	const { pi, tools } = mockPi();
	const plan = new PlanStore();
	const created: Array<ChildHandle & { steers: string[]; release(): void; aborted: number }> = [];
	const engine = new StepEngine({
		plan,
		createChild: async () => {
			const c = child ?? makeGatedChild();
			created.push(c);
			return c;
		},
	});
	pi.registerTool(createSubstepsPlanTool({ plan, engine, persist: () => {} }) as never);
	pi.registerTool(createSubstepsStepTool({ plan, engine, persist: () => {} }) as never);
	pi.registerTool(createSubstepsSteerTool({ plan, engine, persist: () => {} }) as never);
	return { tools, plan, engine, created };
}

async function waitFor(predicate: () => boolean): Promise<void> {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > 2000) throw new Error("waitFor timed out");
		await new Promise((resolve) => setTimeout(resolve, 1));
	}
}

describe("substeps_steer tool", () => {
	it("errors without a plan", async () => {
		const { tools } = makeTools();
		const { ctx } = fakeCtx();
		const result = await tools.get("substeps_steer")!.definition.execute(
			"tc",
			{ step: 1, message: "hello" },
			undefined,
			undefined,
			ctx,
		);
		expect(result.isError).toBe(true);
		expect(result.content[0].text).toContain("No plan set");
	});

	it("errors when no step is running", async () => {
		const { tools, plan } = makeTools();
		plan.setPlan("G", [{ title: "Only", task: "Do it" }]);
		const { ctx } = fakeCtx();
		const result = await tools.get("substeps_steer")!.definition.execute(
			"tc",
			{ step: 1, message: "hello" },
			undefined,
			undefined,
			ctx,
		);
		expect(result.isError).toBe(true);
		expect(result.content[0].text).toContain("is not running");
	});

	it("errors when the step ref is not the running step", async () => {
		const { tools } = makeTools();
		const { ctx } = fakeCtx();
		await tools.get("substeps_plan")!.definition.execute(
			"tc-plan",
			{ goal: "G", steps: [{ title: "A", task: "a" }, { title: "B", task: "b" }] },
			undefined,
			undefined,
			ctx,
		);
		void tools.get("substeps_step")!.definition.execute("tc-step", { step: 1, watch: false }, undefined, undefined, ctx);
		await waitFor(() => true);
		const result = await tools.get("substeps_steer")!.definition.execute(
			"tc",
			{ step: 2, message: "wrong step" },
			undefined,
			undefined,
			ctx,
		);
		expect(result.isError).toBe(true);
		expect(result.content[0].text).toContain("not the running step");
	});

	it("delivers the message to the running child and reports success", async () => {
		const child = makeGatedChild();
		const { tools, engine } = makeTools(child);
		const { ctx } = fakeCtx();
		await tools.get("substeps_plan")!.definition.execute(
			"tc-plan",
			{ goal: "G", steps: [{ title: "Only", task: "Do it" }] },
			undefined,
			undefined,
			ctx,
		);

		const stepRun = tools
			.get("substeps_step")!
			.definition.execute("tc-step", { step: 1, watch: false }, undefined, undefined, ctx);
		await waitFor(() => engine.active !== undefined);

		const result = await tools.get("substeps_steer")!.definition.execute(
			"tc-steer",
			{ step: "s1", message: "Wrap up and report now." },
			undefined,
			undefined,
			ctx,
		);
		expect(result.isError).toBeUndefined();
		expect(result.content[0].text).toContain("Steered step s1");
		expect(child.steers).toEqual(["Wrap up and report now."]);
		expect(engine.active?.activities.some((a) => a.kind === "note" && a.label.startsWith("Steered:"))).toBe(true);

		child.release();
		const stepResult = await stepRun;
		const details = (stepResult as { details?: { status?: string } }).details;
		expect(details?.status).toBe("done");
	});
});