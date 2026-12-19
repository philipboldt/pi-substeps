import { createAgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
const { session } = await createAgentSession({
	cwd: "C:/Users/phili/pi_agent",
	sessionManager: SessionManager.inMemory(),
	excludeTools: ["substeps_plan", "substeps_status", "substeps_step"],
});
console.log("child tools:", session.getActiveToolNames().join(", "));
await session.dispose?.();