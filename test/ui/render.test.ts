/**
 * renderStepResult / renderSequenceResult: the output-contract violation
 * annotation (PLAN.md 2.3) alongside the regular status/stop notes.
 */

import { describe, expect, it } from "vitest";
import { renderSequenceResult, renderStepResult } from "../../src/ui/render.ts";
import type { SequenceResult, StepResult } from "../../src/engine.ts";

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