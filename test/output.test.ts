/**
 * Structured output contracts (PLAN.md 2.3): contract-definition validation,
 * resolution (declared vs. implicit review verdict), output validation
 * (JSON + verdict), prompt lines, and the violation feedback text.
 */

import { describe, expect, it } from "vitest";
import {
	contractPromptLines,
	contractViolationFeedback,
	resolveOutputContract,
	validateContractDefinition,
	validateOutput,
	type ResolvedOutputContract,
} from "../src/output.ts";

const json: ResolvedOutputContract = { kind: "json", schema: { required: ["summary", "files"] } };
const verdict: ResolvedOutputContract = { kind: "verdict" };

describe("validateContractDefinition", () => {
	it("accepts a valid declaration and normalizes it", () => {
		const contract = validateContractDefinition("s1", {
			format: "json",
			schema: { required: [" verdict ", "issues"], description: "  The review verdict.  " },
		});
		expect(contract).toEqual({ format: "json", schema: { required: ["verdict", "issues"], description: "The review verdict." } });
	});

	it("accepts a bare format declaration", () => {
		expect(validateContractDefinition("s1", { format: "json" })).toEqual({ format: "json" });
	});

	it("rejects malformed declarations with a per-step error", () => {
		expect(() => validateContractDefinition("Build", "json")).toThrow('Step "Build" has an invalid output contract');
		expect(() => validateContractDefinition("Build", [])).toThrow("invalid output contract");
		expect(() => validateContractDefinition("Build", { format: "yaml" })).toThrow('output format "yaml"');
		expect(() => validateContractDefinition("Build", { format: "json", schema: "x" })).toThrow("invalid output schema");
		expect(() => validateContractDefinition("Build", { format: "json", schema: { required: "summary" } })).toThrow("not a list of non-empty key names");
		expect(() => validateContractDefinition("Build", { format: "json", schema: { required: [""] } })).toThrow("not a list of non-empty key names");
		expect(() => validateContractDefinition("Build", { format: "json", schema: { description: "  " } })).toThrow("invalid output schema.description");
	});
});

describe("resolveOutputContract", () => {
	it("no contract for work/research steps without a declaration", () => {
		expect(resolveOutputContract({ kind: undefined })).toBeUndefined();
		expect(resolveOutputContract({ kind: "work" })).toBeUndefined();
		expect(resolveOutputContract({ kind: "research" })).toBeUndefined();
	});

	it("review kinds fall back to the implicit verdict contract (2.2)", () => {
		expect(resolveOutputContract({ kind: "review" })).toEqual({ kind: "verdict" });
	});

	it("a declared contract wins over the implicit one", () => {
		const output = { format: "json" as const, schema: { required: ["verdict"] } };
		expect(resolveOutputContract({ kind: "review", output })).toEqual({ kind: "json", schema: { required: ["verdict"] } });
		expect(resolveOutputContract({ kind: "work", output })).toEqual({ kind: "json", schema: { required: ["verdict"] } });
	});
});

describe("validateOutput — json format", () => {
	it("accepts a parseable object carrying the required keys", () => {
		expect(validateOutput(`{"summary": "done", "files": ["a.ts"]}`, json)).toEqual([]);
	});

	it("accepts a fenced ```json block and an embedded object", () => {
		expect(validateOutput('Here you go:\n```json\n{"summary": "x", "files": []}\n```', json)).toEqual([]);
		expect(validateOutput('Report:\n{"summary": "x", "files": []}\nThanks.', json)).toEqual([]);
	});

	it("reports a parse failure", () => {
		const problems = validateOutput("just prose, no json at all", json);
		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain("not a valid JSON document");
	});

	it("requires an object at the top level", () => {
		expect(validateOutput('[1, 2]', json)[0]).toContain("must be an object at the top level (got an array)");
		expect(validateOutput('"str"', json)[0]).toContain("got a string");
	});

	it("lists every missing required key", () => {
		const problems = validateOutput('{"summary": "x"}', json);
		expect(problems).toEqual(['The JSON object is missing the required key "files".']);
	});

	it("a contract without required keys only checks parseability", () => {
		expect(validateOutput('{"anything": 1}', { kind: "json" })).toEqual([]);
	});
});

describe("validateOutput — verdict format (review kind)", () => {
	it("accepts a verdict line plus an issues section", () => {
		const text = "Verdict: fail\n\n## Issues\n\n1. src/a.ts — bug (high)\n";
		expect(validateOutput(text, verdict)).toEqual([]);
	});

	it("accepts a passing verdict with 'none'", () => {
		expect(validateOutput("Verdict: pass\n\n## Issues\n\nnone\n", verdict)).toEqual([]);
	});

	it("tolerates leading prose-free whitespace/markers and case", () => {
		expect(validateOutput("**Verdict: PASS**\nfound nothing in 3 files", verdict)).toEqual([]);
	});

	it("requires the verdict on the first non-empty line", () => {
		const problems = validateOutput("Some preamble.\n\nVerdict: pass\n## Issues\nnone", verdict);
		expect(problems.some((p) => p.includes("first non-empty line"))).toBe(true);
	});

	it("requires an issues list (heading or 'none')", () => {
		const problems = validateOutput("Verdict: pass\n\nAll good, ship it.", verdict);
		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain('## Issues');
	});

	it("collects both problems when neither is present", () => {
		expect(validateOutput("totally free-form text", verdict)).toHaveLength(2);
	});
});

describe("contractPromptLines / contractViolationFeedback", () => {
	it("json contract lines name format + required keys + description", () => {
		const lines = contractPromptLines({ kind: "json", schema: { required: ["summary"], description: "Be brief." } });
		expect(lines).toContain("## Output contract (validated)");
		expect(lines.join("\n")).toContain('"summary"');
		expect(lines.join("\n")).toContain("Be brief.");
		expect(lines.join("\n")).toContain("one automatic retry");
	});

	it("verdict contract lines state the verdict/issues shape", () => {
		const text = contractPromptLines(verdict).join("\n");
		expect(text).toContain("Verdict: pass");
		expect(text).toContain("## Issues");
	});

	it("violation feedback names the problems and the expectation", () => {
		const text = contractViolationFeedback(json, ['Missing the required key "files".'], 1);
		expect(text).toContain("Output contract violated (attempt 1)");
		expect(text).toContain('Missing the required key "files"');
		expect(text).toContain('"files"');
		expect(text).toContain("do not redo the work itself");
	});

	it("verdict violation feedback states the verdict expectation", () => {
		const text = contractViolationFeedback(verdict, ["no verdict"], 2);
		expect(text).toContain("attempt 2");
		expect(text).toContain("Verdict: pass");
	});
});