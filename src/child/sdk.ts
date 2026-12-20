/**
 * Default child factory: in-process pi SDK session with a fresh
 * in-memory history.
 *
 * The SDK import is dynamic so engine tests never need to resolve
 * @earendil-works/pi-coding-agent.
 */

import type { ChildEvent, ChildFactory } from "./types.ts";
import { SUBSTEPS_TOOL_NAMES } from "./types.ts";

/** Default factory: in-process pi SDK session with a fresh in-memory history. */
export const sdkChildFactory: ChildFactory = async (options) => {
	const { createAgentSession, SessionManager } = await import("@earendil-works/pi-coding-agent");

	const { session } = await createAgentSession({
		cwd: options.cwd,
		sessionManager: SessionManager.inMemory(),
		// options.model is the engine's opaque model spec (string ref from plan/
		// tool params, or pi Model); createAgentSession wants Model | undefined
		// and pi resolves string refs internally. The only untyped seam left.
		model: options.model as never,
		thinkingLevel: options.thinkingLevel,
		tools: options.tools,
		excludeTools: [...(options.excludeTools ?? []), ...SUBSTEPS_TOOL_NAMES],
	});

	// Agent system prompt (PLAN.md 2.4): AgentState replays system messages in
	// order, and a leading system message IS the base prompt — the fresh
	// in-memory session starts empty, so seeding one message replaces pi's
	// default prompt with the agent's.
	if (options.systemPrompt) {
		const state = (session as unknown as { agent: { state: { messages: unknown[] } } }).agent.state;
		state.messages = [{ role: "system", content: options.systemPrompt, timestamp: Date.now() }];
	}

	return {
		prompt: (text) => session.prompt(text),
		abort: () => session.abort(),
		steer: (message) => session.steer(message).then(() => {}),
		getLastAssistantText: () => session.getLastAssistantText(),
		subscribe: (listener) =>
			session.subscribe((event) => {
				listener(event as ChildEvent);
			}),
		dispose: () => session.dispose(),
	};
};