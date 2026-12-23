/**
 * renderStepResult / renderSequenceResult: the output-contract violation
 * annotation (PLAN.md 2.3) alongside the regular status/stop notes.
 */

import { describe, expect, it } from "vitest";
import { renderSequenceResult, renderStatus, renderStepResult } from "../../src/ui/render.ts";
import type { SequenceResult, StepResult } from "../../src/engine.ts";
import { PlanStore } from "../../src/plan.ts";

function stepResult(overrides: Partial<StepResult> = {}): StepResult {
	return {
		stepId: "s1",
		stepTitle: "Do it",
		status: "done",
		text: '{"summary": "done"}',
		activities: [],
		durationMs: 1234,
		...overrides,
	};
}

describe("renderStepResult — output contract violations", () => {
	it("annotates the head and lists the problems", () => {
		const text = renderStepResult(
			stepResult({
				outputViolations: ['The JSON object is missing the required key "files".', "second problem"],
			}),
		);
		expect(text).toContain("output contract violated");
		expect(text).toContain("Output contract violated (report kept as-is):");
		expect(text).toContain('- The JSON object is missing the required key "files".');
		expect(text).toContain("- second problem");
		// The report text itself is still shown.
		expect(text).toContain("Subagent report:");
	});

	it("stays quiet without violations", () => {
		const text = renderStepResult(stepResult());
		expect(text).not.toContain("output contract violated");
		expect(text).not.toContain("Output contract violated");
	});
});

describe("renderSequenceResult — output contract violations", () => {
	it("marks a contracted outcome line", () => {
		const result: SequenceResult = {
			review: "none",
			totalDurationMs: 10,
			outcomes: [
				{
					stepId: "s1",
					stepTitle: "Do it",
					status: "done",
					durationMs: 10,
					textPreview: "not json",
					outputViolations: ["The final message is not a valid JSON document."],
				},
			],
		};
		expect(renderSequenceResult(result)).toContain("output contract violated");
	});
});
describe("usage rendering (3.5)", () => {
	const usage = { input: 1200, output: 300, cacheRead: 0, cacheWrite: 0, totalTokens: 1500, cost: 0.0412, messages: 2 };

	it("renderStepResult shows the usage summary in the head", () => {
		const text = renderStepResult(stepResult({ usage }));
		expect(text).toContain("Status: done");
		expect(text).toContain("1.5k tok · 1.2k in / 300 out · $0.04");
	});

	it("renderStepResult stays quiet without usage", () => {
		expect(renderStepResult(stepResult())).not.toContain(" tok ·");
	});

	it("renderSequenceResult shows total + per-outcome tokens", () => {
		const result: SequenceResult = {
			review: "none",
			totalDurationMs: 10,
			totalUsage: { ...usage, messages: 4 },
			outcomes: [
				{ stepId: "s1", stepTitle: "Do it", status: "done", durationMs: 10, textPreview: "ok", usage: { ...usage, messages: 2 } },
				{ stepId: "s2", stepTitle: "Do it", status: "done", durationMs: 5, textPreview: "ok" },
			],
		};
		const text = renderSequenceResult(result);
		expect(text).toContain("1.5k tok · 1.2k in / 300 out · $0.04");
		expect(text).toContain("1.5k tok");
		// s2 has no usage: exactly two tokens segments (total + s1).
		expect(text.split(" tok").length - 1).toBe(2);
	});

	it("renderStatus shows per-step tokens and the plan cost line", () => {
		const plan = new PlanStore();
		plan.setPlan("G", [
			{ title: "One", task: "Do it" },
			{ title: "Two", task: "Do it" },
		]);
		plan.markStatus("s1", "done");
		const text = renderStatus(plan.getPlan(), undefined, {
			steps: { s1: usage },
			plan: usage,
		});
		expect(text).toContain("[s1] One · 1.5k tok");
		expect(text).toContain("Plan usage so far: 1.5k tok · 1.2k in / 300 out · $0.04");
	});
});
