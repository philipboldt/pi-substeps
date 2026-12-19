/**
 * Child runner: the boundary between the engine and however a subagent
 * session is created. The default factory uses the pi SDK in-process
 * (fresh in-memory session = clean context per step). Tests inject fakes.
 *
 * The SDK import is dynamic so engine tests never need to resolve
 * @earendil-works/pi-coding-agent.
 */

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";

/** Minimal event shape the engine cares about; real events are richer. */
export interface ChildEvent {
	type: string;
	[key: string]: unknown;
}

export interface ChildHandle {
	/** Send the step prompt; resolves when the run finishes. */
	prompt(text: string): Promise<void>;
	abort(): Promise<void>;
	getLastAssistantText(): string | undefined;
	subscribe(listener: (event: ChildEvent) => void): () => void;
	dispose(): void;
	/** OS pid of the child, when the child is a managed process (rpc factory). */
	pid?: number;
}

export interface CreateChildOptions {
	cwd?: string;
	model?: unknown;
	thinkingLevel?: ThinkingLevel;
	/** Tool allowlist for the child (names/patterns). Omitted = pi default. */
	tools?: string[];
	/** Tool names to disable, e.g. our own substeps tools to avoid recursion. */
	excludeTools?: string[];
}

export type ChildFactory = (options: CreateChildOptions) => Promise<ChildHandle>;

/** Tools this extension registers; children get them excluded to avoid recursion. */
export const SUBSTEPS_TOOL_NAMES = ["substeps_plan", "substeps_status", "substeps_step"];

/** Default factory: in-process pi SDK session with a fresh in-memory history. */
export const sdkChildFactory: ChildFactory = async (options) => {
	const { createAgentSession, SessionManager } = await import("@earendil-works/pi-coding-agent");

	const { session } = await createAgentSession({
		cwd: options.cwd,
		sessionManager: SessionManager.inMemory(),
		model: options.model as never,
		thinkingLevel: options.thinkingLevel,
		tools: options.tools,
		excludeTools: [...(options.excludeTools ?? []), ...SUBSTEPS_TOOL_NAMES],
	});

	return {
		prompt: (text) => session.prompt(text),
		abort: () => session.abort(),
		getLastAssistantText: () => session.getLastAssistantText(),
		subscribe: (listener) =>
			session.subscribe((event) => {
				listener(event as ChildEvent);
			}),
		dispose: () => session.dispose(),
	};
};

/** Prompt template handed to the child for a single step. */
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