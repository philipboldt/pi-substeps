/**
 * Structured output contracts (PLAN.md 2.3): a step may declare the shape of
 * its final report (`output: { format: "json", schema?: ... }`). The engine
 * embeds the contract in the step prompt, validates the child's final message
 * after it settles, and — on a violation — runs one automatic retry with the
 * validation error as failure feedback (the retry-with-feedback machinery of
 * PLAN.md 1.3). A second violation marks the violation on the result instead
 * of retrying again.
 *
 * v1 validation without Ajv: JSON-parse + required-keys check, plus the
 * implicit verdict/issues contract of review-kind steps (PLAN.md 2.2,
 * stew675/pi-orchestration pattern): the first line must be "Verdict:
 * pass|fail" and the report must carry an issues list.
 *
 * Pure logic, no pi imports.
 */

import type { PlanStep } from "./plan.ts";

/** Lightweight schema of a declared output contract (v1: required keys only). */
export interface OutputContractSchema {
	/** Top-level JSON keys the final message must carry. */
	required?: string[];
	/** Human-readable description of the expected output (embedded in the prompt). */
	description?: string;
}

/** Declared contract on a plan step (the `output` field, PLAN.md 2.3). */
export interface StepOutputContract {
	/** v1: the final message must be a single parseable JSON document. */
	format: "json";
	schema?: OutputContractSchema;
}

/** Effective contract for one step: declared ("json") or implicit ("verdict"). */
export interface ResolvedOutputContract {
	/** "json" = declared contract; "verdict" = implicit review-kind contract (PLAN.md 2.2). */
	kind: "json" | "verdict";
	schema?: OutputContractSchema;
}

/** Input variant accepted by the plan store/tool before validation. */
export type StepOutputContractInput = {
	format?: string;
	schema?: { required?: unknown; description?: unknown };
};

/**
 * Validate + normalize a declared contract (plan set/add/editStep). Throws a
 * clear per-step error on a malformed declaration.
 */
export function validateContractDefinition(stepTitle: string, output: unknown): StepOutputContract {
	if (!output || typeof output !== "object" || Array.isArray(output)) {
		throw new Error(`Step "${stepTitle}" has an invalid output contract (expected an object like { format: "json" })`);
	}
	const raw = output as StepOutputContractInput;
	if (raw.format !== "json") {
		throw new Error(`Step "${stepTitle}" has output format "${String(raw.format)}" (v1 supports only "json")`);
	}
	const contract: StepOutputContract = { format: "json" };
	if (raw.schema !== undefined) {
		if (typeof raw.schema !== "object" || Array.isArray(raw.schema)) {
			throw new Error(`Step "${stepTitle}" has an invalid output schema (expected an object)`);
		}
		const schema: OutputContractSchema = {};
		if (raw.schema.required !== undefined) {
			if (!Array.isArray(raw.schema.required) || raw.schema.required.some((key) => typeof key !== "string" || key.trim().length === 0)) {
				throw new Error(`Step "${stepTitle}" has output schema.required that is not a list of non-empty key names`);
			}
			schema.required = (raw.schema.required as string[]).map((key) => key.trim());
		}
		if (raw.schema.description !== undefined) {
			if (typeof raw.schema.description !== "string" || raw.schema.description.trim().length === 0) {
				throw new Error(`Step "${stepTitle}" has an invalid output schema.description (expected a non-empty string)`);
			}
			schema.description = raw.schema.description.trim();
		}
		if (schema.required !== undefined || schema.description !== undefined) contract.schema = schema;
	}
	return contract;
}

/**
 * The effective output contract of a step: the declared contract wins; a
 * review-kind step without one falls back to the implicit verdict/issues
 * contract (PLAN.md 2.2). "work"/"research"/unspecified → no contract.
 */
export function resolveOutputContract(step: Pick<PlanStep, "kind" | "output">): ResolvedOutputContract | undefined {
	if (step.output) return { kind: "json", schema: step.output.schema };
	if (step.kind === "review") return { kind: "verdict" };
	return undefined;
}

/** Parse the final message as JSON: direct, then fenced block, then {...} span. */
function parseJsonReport(text: string): { value?: unknown; error?: string } {
	const trimmed = text.trim();
	const attempts: string[] = [trimmed];
	const fence = trimmed.match(/```(?:json)?\s*\n([\s\S]*?)```/);
	if (fence) attempts.push(fence[1].trim());
	const start = trimmed.indexOf("{");
	const end = trimmed.lastIndexOf("}");
	if (start >= 0 && end > start) attempts.push(trimmed.slice(start, end + 1));
	for (const candidate of attempts) {
		if (!candidate) continue;
		try {
			return { value: JSON.parse(candidate) };
		} catch {
			/* try the next candidate */
		}
	}
	return { error: "the final message does not parse as JSON" };
}

/**
 * Validate one final message against the contract. Returns the list of
 * problems (empty list = the message satisfies the contract).
 */
export function validateOutput(text: string, contract: ResolvedOutputContract): string[] {
	if (contract.kind === "verdict") return validateVerdictOutput(text);
	return validateJsonOutput(text, contract.schema);
}

/** JSON contract: parseable document, object at the top level, required keys present. */
function validateJsonOutput(text: string, schema?: OutputContractSchema): string[] {
	const { value, error } = parseJsonReport(text);
	if (value === undefined) {
		return [`The final message is not a valid JSON document (${error}). It must be a single JSON object.`];
	}
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		const got = Array.isArray(value) ? "an array" : value === null ? "null" : `a ${typeof value}`;
		return [`The JSON document must be an object at the top level (got ${got}).`];
	}
	const problems: string[] = [];
	for (const key of schema?.required ?? []) {
		if (!Object.prototype.hasOwnProperty.call(value, key)) problems.push(`The JSON object is missing the required key "${key}".`);
	}
	return problems;
}

/** Verdict contract (review kind): first line "Verdict: pass|fail" + an issues list. */
function validateVerdictOutput(text: string): string[] {
	const problems: string[] = [];
	const lines = text.split("\n");
	const firstLine = lines.map((line) => line.trim()).find((line) => line.length > 0) ?? "";
	const verdict = firstLine.match(/^[-*]?\s*\*{0,2}verdict\s*:\s*\*{0,2}\s*(pass|fail)\b/i);
	if (!verdict) {
		problems.push('The first non-empty line must be the verdict: "Verdict: pass" or "Verdict: fail" (exactly this form, on its own line).');
	}
	const hasIssuesHeading = /^#{2,3}\s*issues\b/im.test(text);
	const hasNone = /^\s*\*{0,2}none\*{0,2}\s*$/im.test(text) || /\bfound nothing\b/i.test(text);
	if (!hasIssuesHeading && !hasNone) {
		problems.push('The report must carry an issues list: a "## Issues" section (numbered), or the word "none" when the review found nothing.');
	}
	return problems;
}

/** Prompt section lines describing the contract (rendered before "## Reporting"). */
export function contractPromptLines(contract: ResolvedOutputContract): string[] {
	if (contract.kind === "verdict") {
		return [
			"## Output contract (validated)",
			"",
			"Your final message is machine-checked against this contract; a violation triggers",
			"one automatic retry with the validation error as feedback:",
			"",
			'- FIRST line: `Verdict: pass` or `Verdict: fail` (exactly this form, on its own line)',
			'- An `## Issues` section with a numbered list (file + description + severity),',
			"  or the word `none` when the review found nothing",
		];
	}
	const schema = contract.schema;
	return [
		"## Output contract (validated)",
		"",
		"Your FINAL message is machine-checked against this contract; a violation triggers",
		"one automatic retry with the validation error as feedback. Put your report content",
		"inside the JSON document:",
		"",
		'- Format: JSON — the final message must be a single valid JSON document (a fenced',
		"  ```json block is accepted)",
		...(schema?.required?.length ? [`- Required top-level keys: ${schema.required.map((key) => `"${key}"`).join(", ")}`] : []),
		...(schema?.description ? [`- What the output should contain: ${schema.description}`] : []),
	];
}

/** Cap for the contract-violation feedback carried into the retry prompt. */
const CONTRACT_FEEDBACK_CAP = 1500;

/** Failure-feedback text for a contract-violating retry (reuses the 1.3 machinery). */
export function contractViolationFeedback(contract: ResolvedOutputContract, problems: string[], attempt: number): string {
	const expectation =
		contract.kind === "verdict"
			? 'Expected: the first line "Verdict: pass" or "Verdict: fail", followed by a "## Issues" list (or "none").'
			: [
					'Expected: a single valid JSON document as the final message',
					...(contract.schema?.required?.length ? [`, with the top-level keys ${contract.schema.required.map((key) => `"${key}"`).join(", ")}`] : [""]),
					...(contract.schema?.description ? [`. ${contract.schema.description}`] : ["."]),
				].join("");
	const text = [
		`Output contract violated (attempt ${attempt}):`,
		"",
		...problems.map((problem) => `- ${problem}`),
		"",
		expectation,
		"",
		"Fix the output shape and return the full report again — do not redo the work itself.",
	].join("\n");
	return text.length > CONTRACT_FEEDBACK_CAP ? text.slice(0, CONTRACT_FEEDBACK_CAP - 1) + "…" : text;
}