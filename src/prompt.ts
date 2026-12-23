/**
 * Prompt template handed to the child for a single step, plus the automatic
 * context handoff: prior step reports are collected by the engine and passed
 * in as `previousResults`, and literal {previous} / {steps.sN} placeholders in
 * task text are expanded before the spawn (subagents-ex convention).
 *
 * Step kinds (PLAN.md 2.2) shape the prompt: a review step gets the
 * reviewer role + a Verdict/Issues output contract (stew675/pi-orchestration
 * validator pattern); a research step is scoped to read-only + web tools.
 */

import type { StepKind } from "./plan.ts";
import { contractPromptLines, type ResolvedOutputContract } from "./output.ts";

/** Which earlier step reports the child prompt includes automatically. */
export type HandoffMode = "all" | "deps" | "none";

/** One prior step report handed to the child prompt. */
export interface HandoffSection {
	stepId: string;
	stepTitle: string;
	/** Report text (possibly truncated to the per-step share of the cap). */
	text: string;
	/** True when text was truncated to fit the handoff cap. */
	truncated?: boolean;
}

/** Total character budget of the handoff section (~12k, per PLAN.md 1.2). */
export const HANDOFF_TOTAL_CAP = 12_000;

export interface StepPrompt {
	goal: string;
	stepTitle: string;
	stepTask: string;
	stepNumber: number;
	stepCount: number;
	/** Plan overview lines with statuses, for orientation. */
	planOverview: string;
	/** Optional extra context from the parent (e.g. review notes from previous steps). */
	parentContext?: string;
	/** Reports of the steps this step depends on (automatic handoff). */
	previousResults?: HandoffSection[];
	/**
	 * Retry with failure feedback (substeps-ex pattern): a previous attempt of
	 * this step failed; the prompt carries its error/report as context so the
	 * fresh child can pick up where it left off.
	 */
	retryFeedback?: { attempt: number; reason: string };
	/** Step kind: work (default) | review | research. */
	stepKind?: StepKind;
	/**
	 * Effective structured output contract (PLAN.md 2.3): declared on the step
	 * or implicit for review kinds. Rendered as a validated "## Output
	 * contract" section; the engine validates the final message against it.
	 */
	output?: ResolvedOutputContract;
	/**
	 * Resolved agent type (PLAN.md 2.4): the step names an agent from
	 * .pi/agents. Its system prompt reaches the child via CreateChildOptions;
	 * the prompt only orients the child about its role/description.
	 */
	agent?: { name: string; description?: string };
}

export function buildStepPrompt(prompt: StepPrompt): string {
	const parts: string[] = [
		`# Subagent step ${prompt.stepNumber}/${prompt.stepCount}`,
		"",
		"You are a subagent executing exactly one step of a larger plan. You have a clean context:",
		"everything you need is in this message. Work autonomously until the step is complete,",
		"then finish. Your final message is read by the orchestrating agent, not the user.",
		"",
		`## Overall goal`,
		prompt.goal,
		"",
		`## Your step: ${prompt.stepTitle}`,
		prompt.stepTask,
	];

	if (prompt.stepKind === "review") {
		parts.push(
			"",
			"## Role: reviewer",
			"",
			"This is a review step: you evaluate the work handed to you against the overall goal.",
			"Inspect the code/workspace directly — you have read-only tools (plus bash for verification",
			"commands like tests). Do not fix issues yourself; report them.",
		);
	} else if (prompt.stepKind === "research") {
		parts.push(
			"",
			"## Role: researcher",
			"",
			"This is a read-only research step: gather and analyze information (read/grep/find/ls +",
			"web tools), then report findings. No files are written and bash is not available.",
		);
	}

	if (prompt.agent) {
		parts.push(
			"",
			`## Agent: ${prompt.agent.name}`,
			"",
			`This step runs as the "${prompt.agent.name}" agent type (resolved from the project's .pi/agents directory); its agent system prompt is installed as your system prompt.`,
			...(prompt.agent.description ? ["", prompt.agent.description] : []),
		);
	}

	if (prompt.output) {
		parts.push("", ...contractPromptLines(prompt.output));
	}

	if (prompt.parentContext && prompt.parentContext.trim().length > 0) {
		parts.push("", "## Context from the orchestrator", prompt.parentContext.trim());
	}

	if (prompt.retryFeedback) {
		parts.push(
			"",
			`## Previous attempt (attempt ${prompt.retryFeedback.attempt} failed)`,
			"",
			"A previous attempt failed with:",
			"",
			prompt.retryFeedback.reason,
			"",
			"Inspect the workspace and pick up where it left off — do not repeat completed side effects.",
		);
	}

	const sections = (prompt.previousResults ?? []).filter((section) => section.text.trim().length > 0);
	if (sections.length > 0) {
		parts.push("", "## Results of previous steps");
		for (const section of sections) {
			parts.push("", `### ${section.stepId} — ${section.stepTitle}`, "", section.text.trim());
			if (section.truncated) {
				parts.push("", `_(truncated — full report: substeps_result { step: "${section.stepId}" })_`);
			}
		}
	}

	parts.push("", "## Plan status", prompt.planOverview);

	parts.push(
		"",
		"## Reporting",
		...(prompt.output
			? [
					prompt.output.kind === "verdict"
						? "End with a concise review report that satisfies the output contract above:"
						: "Produce the report as JSON that satisfies the output contract above (what you did, files, tests, open questions go inside the document):",
				]
			: prompt.stepKind === "review"
			? [
					"End with a concise review report whose FIRST line is the verdict:",
					"",
					"- `Verdict: pass` or `Verdict: fail` (exactly this form, on its own line)",
					"- `## Issues` — a numbered list of concrete issues (file path + description +",
					"  severity); write `none` when the review found nothing",
					"- What you checked, and commands/tests run with their results",
			]
			: [
					"When done, end with a concise report:",
					"- What you did and what the outcome was",
					"- Files created/changed (paths)",
					"- Commands/tests run and their results",
					"- Open questions or issues the orchestrator should know about",
			]),
	);

	return parts.join("\n");
}

/** Cap for the worker report carried into a reviewer prompt (subagents-ex style bound). */
const REVIEW_REPORT_CAP = 8_000;

export interface ReviewPrompt {
	goal: string;
	stepTitle: string;
	stepTask: string;
	stepNumber: number;
	stepCount: number;
	/** Plan overview lines with statuses, for orientation. */
	planOverview: string;
	/** The worker's final report (engine caps it to REVIEW_REPORT_CAP). */
	report: string;
}

/**
 * Prompt for the auto-advance reviewer child (PLAN.md 1.6, review:"agent"):
 * a fresh clean-context child that gates one worker step. Same verdict/output
 * contract as a kind:"review" plan step (stew675/pi-orchestration pattern);
 * the verdict stays a prompt contract for v1 (no parsing yet).
 */
export function buildReviewPrompt(prompt: ReviewPrompt): string {
	const report = prompt.report.trim() || "(no final report from the worker subagent)";
	const capped = report.length > REVIEW_REPORT_CAP ? report.slice(0, REVIEW_REPORT_CAP) + "\n…(truncated)" : report;
	const parts: string[] = [
		`# Review of substep ${prompt.stepNumber}/${prompt.stepCount}: ${prompt.stepTitle}`,
		"",
		"You are a reviewer subagent gating one step of a larger plan. The worker step just",
		"settled; your job is to evaluate its output against the step's task and the overall",
		"goal before the sequence advances. You have a clean context: everything you need is",
		"in this message. Inspect the workspace directly (read-only tools, plus bash for",
		"verification commands like tests). Do not fix issues yourself; report them.",
		"",
		"## Overall goal",
		prompt.goal,
		"",
		"## The step you review",
		prompt.stepTask,
		"",
		"## Worker report",
		capped,
		"",
		"## Plan status",
		prompt.planOverview,
		"",
		"## Reporting",
		"End with a concise review report whose FIRST line is the verdict:",
		"",
		"- `Verdict: pass` or `Verdict: fail` (exactly this form, on its own line)",
		"- `## Issues` — a numbered list of concrete issues (file path + description +",
		"  severity); write `none` when the review found nothing",
		"- What you checked, and commands/tests run with their results",
	];
	return parts.join("\n");
}

export function buildPlanOverview(steps: Array<{ id: string; title: string; status: string; kind?: string; agent?: string; output?: unknown }>): string {
	return steps
		.map((step) => {
			const kind = step.kind && step.kind !== "work" ? ` [${step.kind}]` : "";
			const agent = step.agent ? ` @${step.agent}` : "";
			const contract = step.output ? " {json}" : "";
			return `- [${step.status}] ${step.id}: ${step.title}${kind}${agent}${contract}`;
		})
		.join("\n");
}

/** Literal placeholders in task text: {previous} and {steps.sN} / {steps.N}. */
const PLACEHOLDER_RE = /\{previous\}|\{steps\.(s?\d+)\}/g;

/** Quick check whether a template contains any known placeholder at all. */
export function hasTaskPlaceholder(template: string): boolean {
	return /\{previous\}|\{steps\.(s?\d+)\}/.test(template);
}

/**
 * One-pass literal placeholder substitution (subagents-ex expandTask pattern):
 * `{previous}` resolves with ref "previous", `{steps.sN}`/`{steps.N}` with the
 * raw ref ("sN"/"N"). Inserted content is never re-expanded. The resolver
 * throws when a referenced step has no result yet.
 */
export function expandTaskPlaceholders(template: string, resolve: (ref: string) => string): string {
	if (!hasTaskPlaceholder(template)) return template;
	return template.replace(PLACEHOLDER_RE, (match, n: string | undefined) =>
		resolve(match === "{previous}" ? "previous" : String(n)),
	);
}