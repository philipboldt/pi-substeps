import { describe, expect, it } from "vitest";

import { buildPlanOverview, buildStepPrompt, type StepPrompt } from "../src/prompt.ts";

function basePrompt(overrides: Partial<StepPrompt> = {}): StepPrompt {
	return {
		goal: "g",
		stepTitle: "t",
		stepTask: "k",
		stepNumber: 1,
		stepCount: 3,
		planOverview: "- [running] s1: t",
		...overrides,
	};
}

describe("buildStepPrompt / buildPlanOverview", () => {
	it("builds overview lines", () => {
		const overview = buildPlanOverview([
			{ id: "s1", title: "A", status: "done" },
			{ id: "s2", title: "B", status: "running" },
		]);
		expect(overview).toBe("- [done] s1: A\n- [running] s2: B");
	});

	it("omits context section when empty", () => {
		const prompt = buildStepPrompt(basePrompt());
		expect(prompt).not.toContain("Context from the orchestrator");
	});

	it("omits context section when blank", () => {
		const prompt = buildStepPrompt(basePrompt({ parentContext: "   \n  " }));
		expect(prompt).not.toContain("Context from the orchestrator");
	});

	it("includes context section when parent context is present", () => {
		const prompt = buildStepPrompt(basePrompt({ parentContext: "  review notes  " }));
		expect(prompt).toContain("## Context from the orchestrator");
		expect(prompt).toContain("review notes");
	});

	it("includes goal, step header, and reporting sections", () => {
		const prompt = buildStepPrompt(basePrompt({ stepNumber: 2, stepCount: 5, stepTitle: "My step" }));
		expect(prompt).toContain("# Subagent step 2/5");
		expect(prompt).toContain("## Your step: My step");
		expect(prompt).toContain("## Overall goal");
		expect(prompt).toContain("## Plan status");
		expect(prompt).toContain("- [running] s1: t");
		expect(prompt).toContain("## Reporting");
	});

	it("builds empty overview for no steps", () => {
		expect(buildPlanOverview([])).toBe("");
	});
});