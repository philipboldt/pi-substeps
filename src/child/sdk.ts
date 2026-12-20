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
		model: options.model as never,
		thinkingLevel: options.thinkingLevel,
		tools: options.tools,
		excludeTools: [...(options.excludeTools ?? []), ...SUBSTEPS_TOOL_NAMES],
	});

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