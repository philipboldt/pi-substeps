/**
 * substeps_run tool tests: the auto-advance loop as a tool — default
 * review:parent (one step per call), review:none aggregate, review:agent
 * gating, live progress channels (TUI inline / RPC notify), renderResult.
 */

import { visibleWidth } from "@earendil-works/pi-tui";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ChildHandle } from "../../src/child/types.ts";
import { StepEngine } from "../../src/engine.ts";
import { PlanStore } from "../../src/plan.ts";
import { createSubstepsRunTool } from "../../src/tools/run.ts";
import { fakeCtx, fakeTuiCtx, mockPi } from "../helpers/mock-pi.ts";

/** Auto-settling fake child; failStep marks a child whose prompt rejects. */
function makeRunTool(opts: { failChild?: (index: number) => boolean; steps?: number; resultsDir?: string } = {}) {
	const { pi, tools } = mockPi();
	const plan = new PlanStore();
	plan.setPlan(
		"Ship it",
		Array.from({ length: opts.steps ?? 3 }, (_, i) => ({ title: `Step ${i + 1}`, task: `Do thing ${i + 1}` })),
	);
	const children: Array<{ handle: ChildHandle; prompts: string[]; disposed: number }> = [];
	const engine = new StepEngine({
		plan,
		...(opts.resultsDir ? { resultsDir: opts.resultsDir, getSessionId: () => "runtool" } : {}),
		createChild: async () => {
			const prompts: string[] = [];
			const listeners = new Set<(event: { type: string; [key: string]: unknown }) => void>();
			const index = children.length;
			const fail = opts.failChild?.(index) === true;
			const handle: ChildHandle = {
				async prompt(text) {
					prompts.push(text);
					queueMicrotask(() => {
						for (const l of listeners) l({ type: "tool_execution_start", toolName: "bash", args: { command: "npm test" } });
						for (const l of listeners) l({ type: "agent_settled" });
					});
					if (fail) throw new Error(`boom ${index}`);
				},
				async abort() {},
				getLastAssistantText() {
					return "Fake report.";
				},
				subscribe(listener) {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
				dispose() {},
			};
			const record = { handle, prompts, disposed: 0 };
			children.push(record);
			return handle;
		},
	});
	pi.registerTool(createSubstepsRunTool({ plan, engine, persist: () => {} }) as never);
	return { tool: tools.get("substeps_run")!.definition, engine, plan, children };
}

describe("substeps_run tool", () => {
	it("errors cleanly without a plan", async () => {
		const { pi, tools } = mockPi();
		const plan = new PlanStore();
		const engine = new StepEngine({ plan, createChild: async () => ({ prompt: async () => {}, abort: async () => {}, getLastAssistantText: () => undefined, subscribe: () => () => {}, dispose: () => {} }) });
		pi.registerTool(createSubstepsRunTool({ plan, engine, persist: () => {} }) as never);
		const { ctx } = fakeCtx();
		const result = await tools.get("substeps_run")!.definition.execute("tc1", {}, undefined, undefined, ctx);
		expect(result.isError).toBe(true);
		expect(result.details.error).toContain("No plan set");
	});

	it("defaults to review:parent — one step per call, with the next-step hint", async () => {
		const { tool, children } = makeRunTool();
		const { ctx, notifications } = fakeCtx({ mode: "print" });

		const first = await tool.execute("tc1", {}, undefined, undefined, ctx);
		const text = first.content[0].text;
		expect(text).toContain("Step s1 — Step 1");
		expect(text).toContain("Subagent report:");
		expect(text).toContain("substeps_run (next: s2)");
		expect(first.details.next).toBe("s2");
		expect(first.details.review).toBe("parent");
		// RPC progress lines flowed for the step.
		expect(notifications.some((n) => n.message.startsWith("s1 · "))).toBe(true);

		const second = await tool.execute("tc2", {}, undefined, undefined, ctx);
		expect(second.content[0].text).toContain("Step s2 — Step 2");
		expect(second.details.next).toBe("s3");
		expect(children).toHaveLength(2);
	});

	it("review:none runs the whole range and returns the aggregate with per-step lines", async () => {
		const { tool, children } = makeRunTool();
		const { ctx } = fakeCtx({ mode: "print" });

		const result = await tool.execute("tc1", { review: "none" }, undefined, undefined, ctx);
		const text = result.content[0].text;
		expect(text).toContain("Substeps run — review: none");
		expect(text).toContain("3 steps");
		expect(text).toContain("✓ s1 — Step 1");
		expect(text).toContain("✓ s3 — Step 3");
		expect(result.details.stepCount).toBe(3);
		expect(result.details.doneCount).toBe(3);
		expect(children).toHaveLength(3);
	});

	it("review:none stops on the first failed step and reports it", async () => {
		const { tool } = makeRunTool({ failChild: (i) => i === 1 });
		const { ctx } = fakeCtx({ mode: "print" });

		const result = await tool.execute("tc1", { review: "none" }, undefined, undefined, ctx);
		const text = result.content[0].text;
		expect(text).toContain("stopped at s2 (error)");
		expect(text).toContain("2 steps");
		expect(result.details.stoppedAt).toEqual({ stepId: "s2", reason: "error" });
		expect(result.details.doneCount).toBe(1);
	});

	it("review:agent gates each step: two children per step, review lines in the summary", async () => {
		const resultsDir = mkdtempSync(join(tmpdir(), "substeps-runtool-results-"));
		const { tool, children } = makeRunTool({ resultsDir });
		const { ctx } = fakeCtx({ mode: "print" });

		const result = await tool.execute("tc1", { review: "agent" }, undefined, undefined, ctx);
		expect(children).toHaveLength(6);
		expect(children[1].prompts[0]).toContain("# Review of substep 1/3");
		expect(result.content[0].text).toContain("review: agent");
		expect(result.content[0].text).toContain("✓ review");
		for (const step of result.details.steps) {
			expect(step.review).toBeDefined();
			expect(step.review.status).toBe("done");
			// Durable reviewer artifact per gated step, surfaced in the details.
			expect(step.review.artifactPath).toBe(join(resultsDir, "runtool", `${step.stepId}-review.md`));
			expect(existsSync(step.review.artifactPath)).toBe(true);
		}
	});

	it("from/until bound the run", async () => {
		const { tool, children } = makeRunTool();
		const { ctx } = fakeCtx({ mode: "print" });
		const result = await tool.execute("tc1", { from: 2, until: 3, review: "none" }, undefined, undefined, ctx);
		expect(result.content[0].text).toContain("✓ s2 — Step 2");
		expect(result.content[0].text).not.toContain("s1 —");
		expect(children).toHaveLength(2);
	});

	it("defaults to watch:'overlay' — no watch param opens the live overlay in TUI mode", async () => {
		const { tool } = makeRunTool();
		const { ctx, customOpens, notifications } = fakeTuiCtx();

		const result = await tool.execute("tc1", { review: "none" }, undefined, undefined, ctx);

		// openViewer() goes through ctx.ui.custom(..., { overlay: true }) — the
		// default watch:'overlay' must open it exactly once without a param.
		expect(customOpens()).toBe(1);
		expect(notifications).toEqual([]);
		expect(result.details.doneCount).toBe(3);
	});

	it("TUI mode streams live progress inline (no chat notify spam)", async () => {
		const { tool } = makeRunTool();
		const { ctx, notifications } = fakeTuiCtx();
		const updates: Array<{ details: Record<string, unknown> }> = [];

		await tool.execute("tc1", { review: "none", watch: "auto" }, undefined, (u: { details: Record<string, unknown> }) => updates.push(u), ctx);

		expect(notifications).toEqual([]);
		expect(updates.length).toBeGreaterThan(0);
		expect(updates.every((u) => u.details.inlineLive === true)).toBe(true);
	});

	it("renderResult is ANSI-safe for aggregate and single-step details", async () => {
		const { tool } = makeRunTool();
		const { ctx } = fakeCtx({ mode: "print" });
		const result = await tool.execute("tc1", { review: "agent" }, undefined, undefined, ctx);

		const rendered = (tool as { renderResult: Function }).renderResult(result, { expanded: true }, {
			fg: (_color: string, text: string) => text,
		});
		const lines: string[] = rendered.render(80);
		expect(lines.length).toBeGreaterThan(0);
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(80);
		}
		expect(lines[0]).toContain("substeps run");
	});
});