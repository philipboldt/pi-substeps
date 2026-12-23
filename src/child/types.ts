/**
 * Child runner types: the boundary between the engine and however a
 * subagent session is created. The default factory uses the pi SDK
 * in-process (fresh in-memory session = clean context per step); the rpc
 * factory spawns a managed child process. Tests inject fakes.
 */

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { HandoffMode } from "../prompt.ts";

/** Minimal event shape the engine cares about; real events are richer. */
export interface ChildEvent {
	type: string;
	[key: string]: unknown;
}

export interface ChildHandle {
	/** Send the step prompt; resolves when the run finishes. */
	prompt(text: string): Promise<void>;
	abort(): Promise<void>;
	/**
	 * Deliver a steering message while the run is active (substeps_steer).
	 * Optional: factories whose backend cannot steer omit it; the engine then
	 * reports a clear error instead.
	 */
	steer?(message: string): Promise<void>;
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
	/**
	 * Agent system prompt (PLAN.md 2.4, resolved from .pi/agents frontmatter):
	 * replaces the child's base system prompt. Omitted = pi's default prompt.
	 */
	systemPrompt?: string;
	/** Which prior step reports the step prompt carries (informational for factories). */
	handoff?: HandoffMode;
}

export type ChildFactory = (options: CreateChildOptions) => Promise<ChildHandle>;

/** Tools this extension registers; children get them excluded to avoid recursion. */
export const SUBSTEPS_TOOL_NAMES = ["substeps_plan", "substeps_status", "substeps_step", "substeps_run", "substeps_result", "substeps_steer", "substeps_history"];