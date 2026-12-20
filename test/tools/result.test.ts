/**
 * substeps_result tool tests: the step tool persists the artifact and the
 * result tool reads it back — write/read round trip through the engine with
 * a fake child factory, offset pagination, and error envelopes. No pi, no
 * model.
 */

import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ChildEvent, ChildHandle } from "../../src/child/types.ts";
import { StepEngine } from "../../src/engine.ts";
import { PlanStore } from "../../src/plan.ts";
import { resultFilePath } from "../../src/results.ts";
import { createSubstepsResultTool } from "../../src/tools/result.ts";
import { fakeCtx, mockPi } from "../helpers/mock-pi.ts";

/** Fake child that emits a couple of events, settles, and returns canned text. */
function makeChild(report: string): ChildHandle {
	const listeners = new Set<(event: ChildEvent) => void>();
	const events: ChildEvent[] = [
		{ type: "tool_execution_start", toolName: "bash", args: { command: "npm test" } },
		{ type: "tool_execution_end", toolName: "bash", isError: false, result: { content: [{ type: "text", text: "all green" }] } },
	];
	return {
		async prompt() {
			for (const e of events) for (const l of listeners) l(e);
			for (const l of listeners) l({ type: "agent_settled" });
		},
		async abort() {},
		getLastAssistantText() {
			return report;
		},
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		dispose() {},
	};
}

const SESSION = "test-session-1";

function setup(report: string) {
	const { pi, tools } = mockPi();
	const resultsDir = mkdtempSync(join(tmpdir(), "substeps-result-tool-"));
	const plan = new PlanStore();
	plan.setPlan("Ship it", [{ title: "Top news", task: "Research" }]);
	const engine = new StepEngine({ plan, createChild: async () => makeChild(report), resultsDir, getSessionId: () => SESSION });

	const deps = { plan, engine, persist: (): void => {}, resultsDir, getSessionId: () => SESSION };
	pi.registerTool(createSubstepsResultTool(deps) as never);
	return { tools, plan, engine, resultsDir };
}

describe("substeps_result tool", () => {
	it("reads back the artifact the step run wrote, paginated by byte offsets", async () => {
		const report = "R".repeat(20_000) + " THE END";
		const { tools, engine, resultsDir } = setup(report);

		// Run a step through the engine (same path substeps_step takes).
		const result = await engine.runStep(1);
		expect(result.artifactPath).toBe(resultFilePath(resultsDir, SESSION, "s1", 1));
		expect(readFileSync(result.artifactPath!, "utf8")).toContain("THE END");

		const tool = tools.get("substeps_result")!.definition;
		const page1 = await tool.execute("tc1", { step: 1, limit: 4096 }, undefined, undefined, fakeCtx().ctx);
		const text1 = page1.content[0].text as string;
		expect(text1).toContain("Step s1 · attempt 1 · bytes 0–4096/");
		expect(text1).toContain("continued — read the next page");
		expect(page1.details.nextOffset).toBe(4096);
		expect(page1.details.path).toBe(result.artifactPath);

		// Walk all pages to the end.
		let offset: number | undefined = 4096;
		let pages = 1;
		for (;;) {
			const page: { isError?: true; details: { nextOffset?: number } } = await tool.execute(`tc${pages + 1}`, { step: 1, offset, limit: 4096 }, undefined, undefined, fakeCtx().ctx);
			expect(page.isError).toBeUndefined();
			pages += 1;
			if ((page.details as { nextOffset?: number }).nextOffset == null) break;
			offset = (page.details as { nextOffset?: number }).nextOffset;
			expect(pages).toBeLessThan(100);
		}
		expect(pages).toBeGreaterThan(1);
	});

	it("resolves step references (number and id) to the latest attempt", async () => {
		const { tools, engine, resultsDir } = setup("first attempt report");
		await engine.runStep(1);
		await engine.runStep(1); // second attempt (retry) overwrites nothing: attempt 2 file

		const tool = tools.get("substeps_result")!.definition;
		const byId = await tool.execute("tc1", { step: "s1" }, undefined, undefined, fakeCtx().ctx);
		expect(byId.isError).toBeUndefined();
		expect((byId.details as { attempt: number }).attempt).toBe(2);
		expect((byId.details as { path: string }).path).toBe(resultFilePath(resultsDir, SESSION, "s1", 2));

		const byAttempt = await tool.execute("tc2", { step: "s1", attempt: 1 }, undefined, undefined, fakeCtx().ctx);
		expect((byAttempt.details as { attempt: number }).attempt).toBe(1);
		expect((byAttempt.content[0] as { text: string }).text).toContain("first attempt report");
	});

	it("errors cleanly for a step without a stored result", async () => {
		const { tools } = setup("report");
		const tool = tools.get("substeps_result")!.definition;
		const out = await tool.execute("tc1", { step: 1 }, undefined, undefined, fakeCtx().ctx);
		expect(out.isError).toBe(true);
		expect((out.content[0] as { text: string }).text).toContain("No stored result for s1");
	});
});