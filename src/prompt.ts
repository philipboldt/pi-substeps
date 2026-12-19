/**
 * Prompt template handed to the child for a single step.
 */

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

	if (prompt.parentContext && prompt.parentContext.trim().length > 0) {
		parts.push("", "## Context from the orchestrator", prompt.parentContext.trim());
	}

	parts.push("", "## Plan status", prompt.planOverview);

	parts.push(
		"",
		"## Reporting",
		"When done, end with a concise report:",
		"- What you did and what the outcome was",
		"- Files created/changed (paths)",
		"- Commands/tests run and their results",
		"- Open questions or issues the orchestrator should know about",
	);

	return parts.join("\n");
}

export function buildPlanOverview(steps: Array<{ id: string; title: string; status: string }>): string {
	return steps.map((step) => `- [${step.status}] ${step.id}: ${step.title}`).join("\n");
}