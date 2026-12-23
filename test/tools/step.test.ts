/**
 * substeps_step tool tests: TUI inline chat-window progress (nothing under
 * the input line, no external window, no chat notify spam), non-TUI RPC
 * progress channel, final details, and ANSI-safe renderResult output.
 */

import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import type { ChildEvent, ChildHandle } from "../../src/child/types.ts";
import { StepEngine } from "../../src/engine.ts";
import { PlanStore } from "../../src/plan.ts";
import { createSubstepsStepTool } from "../../src/tools/step.ts";
import { fakeCtx, fakeTuiCtx, mockPi } from "../helpers/mock-pi.ts";

/** Fake child that emits events synchronously inside prompt() before settling. */
function makeSyncChild(events: ChildEvent[], pid = 4321): ChildHandle {
	const listeners = new Set<(event: ChildEvent) => void>();
	return {
		pid,
		async prompt() {
			for (const e of events) {
				for (const l of listeners) l(e);
			}
			for (const l of listeners) l({ type: "agent_settled" });
		},
		async abort() {},
		getLastAssistantText() {
			return "Done report.";
		},
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		dispose() {},
	};
}

function makeStepTool(events: ChildEvent[], pid = 4321) {
	const { pi, tools } = mockPi();
	const plan = new PlanStore();
	plan.setPlan("Ship it", [{ title: "Top news", task: "Research" }]);
	const engine = new StepEngine({
		plan,
		createChild: async () => makeSyncChild(events, pid),
	});
	pi.registerTool(createSubstepsStepTool({ plan, engine, persist: () => {} }) as never);
	return { tool: tools.get("substeps_step")!.definition, engine, plan };
}

describe("substeps_step TUI vs non-TUI progress", () => {
	const sampleEvents: ChildEvent[] = [
		{ type: "tool_execution_start", toolName: "bash", args: { command: "npm test" } },
		{ type: "tool_execution_end", toolName: "bash", isError: false, result: { content: [{ type: "text", text: "all green" }] } },
		{ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "checking results" } },
		{ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Summary ready." } },
		{ type: "turn_end" },
	];

	it("in TUI auto mode, renders live progress inline in the chat window (no below-editor widget, no chat notify spam)", async () => {
		const { tool } = makeStepTool(sampleEvents, 25748);
		const notifications: Array<{ message: string; level?: string }> = [];
		const widgetOps: Array<{ key: string }> = [];
		const updates: Array<{ details: Record<string, unknown> }> = [];

		const ctx = {
			mode: "tui",
			cwd: "C:/tmp/project",
			ui: {
				notify: (message: string, level?: string) => notifications.push({ message, level }),
				setWidget: (key: string) => widgetOps.push({ key }),
				custom: () => Promise.resolve(undefined),
			},
		} as never;

		const result = await tool.execute(
			"tc1",
			{ step: 1, watch: "auto" },
			undefined,
			(update: { details: Record<string, unknown> }) => updates.push(update),
			ctx,
		);

		// Nothing mounted below the input line.
		expect(widgetOps).toEqual([]);
		// Zero ctx.ui.notify lines in TUI (no lingering 's1 · thinking...' in chat).
		expect(notifications).toEqual([]);
		// Progressive updates stream live trace inline in the chat window's tool block.
		expect(updates.length).toBeGreaterThan(0);
		expect(updates.every((u) => u.details.inlineLive === true)).toBe(true);
		// Final details retain stepTitle, pid, activityCount, and activities for Ctrl+O.
		expect(result.details.stepId).toBe("s1");
		expect(result.details.stepTitle).toBe("Top news");
		expect(result.details.pid).toBe(25748);
		expect(result.details.activityCount).toBeGreaterThan(0);
		expect(Array.isArray(result.details.activities)).toBe(true);
	});

	it("defaults to watch:'overlay' — no watch param opens the live overlay in TUI mode", async () => {
		const { tool } = makeStepTool(sampleEvents, 25748);
		const { ctx, customOpens, notifications } = fakeTuiCtx();

		const result = await tool.execute("tc1", { step: 1 }, undefined, undefined, ctx);

		// openViewer() goes through ctx.ui.custom(..., { overlay: true }) — the
		// default watch:'overlay' must open it exactly once without a param.
		expect(customOpens()).toBe(1);
		// Overlay mode: no inline streaming, no chat notify spam.
		expect(notifications).toEqual([]);
		expect(result.details.status).toBe("done");
		expect(result.details.stepId).toBe("s1");
	});

	it("in non-TUI (RPC/print) mode, still emits live progress notify lines", async () => {
		const { tool } = makeStepTool(sampleEvents, 25748);
		const { ctx, notifications } = fakeCtx({ mode: "rpc" });

		await tool.execute("tc1", { step: 1, watch: "auto" }, undefined, undefined, ctx);

		expect(notifications.some((n) => n.message.startsWith("s1 · "))).toBe(true);
		expect(notifications.some((n) => n.message.includes("bash"))).toBe(true);
	});

	it("never opens an external watch window or below-editor widget even for legacy watch:'window'", async () => {
		const { tool } = makeStepTool(sampleEvents, 25748);
		const notifications: Array<{ message: string; level?: string }> = [];
		const widgetOps: Array<{ key: string }> = [];
		const updates: Array<{ details: Record<string, unknown> }> = [];

		const ctx = {
			mode: "tui",
			cwd: "C:/tmp/project",
			ui: {
				notify: (message: string, level?: string) => notifications.push({ message, level }),
				setWidget: (key: string) => widgetOps.push({ key }),
				custom: () => Promise.resolve(undefined),
			},
		} as never;

		await tool.execute(
			"tc1",
			{ step: 1, watch: "window" },
			undefined,
			(update: { details: Record<string, unknown> }) => updates.push(update),
			ctx,
		);

		expect(widgetOps).toEqual([]);
		expect(notifications).toEqual([]);
		expect(updates.some((u) => u.details.inlineLive === true)).toBe(true);
	});
});

describe("substeps_step renderResult", () => {
	const ansiTheme = {
		fg: (_color: string, text: string) => `\x1b[38;2;160;160;160m${text}\x1b[39m`,
	};
	const plainTheme = {
		fg: (_color: string, text: string) => text,
	};

	it("renders live activities inline in the chat window while running (inlineLive: true)", () => {
		const { tool } = makeStepTool([]);
		const component = tool.renderResult(
			{
				content: [{ type: "text", text: "" }],
				details: {
					stepId: "s1",
					stepTitle: "Top news",
					status: "running",
					durationMs: 12_000,
					pid: 25748,
					activityCount: 3,
					inlineLive: true,
					activities: [
						{ kind: "note", label: "Prompt sent" },
						{ kind: "tool_start", label: "$ npm test" },
						{ kind: "text", label: "Running" },
					],
				},
			},
			{ expanded: false, isPartial: true },
			plainTheme,
		);

		const lines = component.render(120);
		expect(lines).toHaveLength(4);
		expect(lines[0]).toContain("substep s1 · Top news · running · 12s · pid 25748 (Ctrl+O to expand)");
		expect(lines[2]).toContain("› $ npm test");
		expect(lines[3]).toContain("❯ Running");
	});

	it("renders a single compact status line while running when watch:false (inlineLive: false)", () => {
		const { tool } = makeStepTool([]);
		const component = tool.renderResult(
			{
				content: [{ type: "text", text: "" }],
				details: {
					stepId: "s1",
					stepTitle: "Top news",
					status: "running",
					durationMs: 12_000,
					pid: 25748,
					activityCount: 3,
					inlineLive: false,
					activities: [{ kind: "tool_start", label: "$ npm test" }],
				},
			},
			{ expanded: false, isPartial: true },
			plainTheme,
		);

		const lines = component.render(120);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("substep s1 · Top news · running · 12s · 3 items · pid 25748 (Ctrl+O to expand)");
	});

	it("separates (Ctrl+O to expand) with a space and expands activities cleanly on Ctrl+O", () => {
		const { tool } = makeStepTool([]);
		const result = {
			content: [{ type: "text", text: "" }],
			details: {
				stepId: "s1",
				stepTitle: "Top news",
				status: "done",
				durationMs: 8_000,
				pid: 25748,
				activityCount: 2,
				activities: [
					{ kind: "tool_start", label: "pi_search FC Bayern" },
					{ kind: "tool_end", label: "✓ pi_search: found news" },
				],
			},
		};

		const collapsed = tool.renderResult(result, { expanded: false, isPartial: false }, plainTheme).render(120);
		expect(collapsed).toHaveLength(1);
		expect(collapsed[0]).toContain("8s · 2 items · pid 25748 (Ctrl+O to expand)");
		expect(collapsed[0]).not.toMatch(/8s\(Ctrl\+O/);

		const expanded = tool.renderResult(result, { expanded: true, isPartial: false }, plainTheme).render(120);
		expect(expanded).toHaveLength(3);
		expect(expanded[1]).toContain("› pi_search FC Bayern");
		expect(expanded[2]).toContain("↳ ✓ pi_search: found news");
	});

	it("truncates ANSI-styled lines by visible width and keeps streaming tail visible", () => {
		const { tool } = makeStepTool([]);
		const tail = "END_OF_STREAM";
		const component = tool.renderResult(
			{
				content: [{ type: "text", text: "" }],
				details: {
					stepId: "s1",
					stepTitle: "Top news",
					status: "running",
					durationMs: 5_000,
					inlineLive: true,
					activityCount: 1,
					activities: [{ kind: "text", label: "x".repeat(120) + tail }],
				},
			},
			{ expanded: false, isPartial: true },
			ansiTheme,
		);

		const lines = component.render(70);
		expect(lines).toHaveLength(2);
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(70);
		}
		expect(lines[1]).toContain(tail);
	});
});

describe("substeps_step retry", () => {
	/** Child that fails its first prompt ("model exploded") and succeeds after. */
	function makeFailingFirstChild() {
		const { pi, tools } = mockPi();
		const plan = new PlanStore();
		plan.setPlan("Ship it", [{ title: "Top news", task: "Research" }]);
		const prompts: string[] = [];
		let calls = 0;
		const engine = new StepEngine({
			plan,
			createChild: async () => ({
				async prompt(text: string) {
					prompts.push(text);
					calls += 1;
					if (calls === 1) throw new Error("model exploded");
				},
				async abort() {},
				getLastAssistantText: () => (calls > 1 ? "Done report." : ""),
				subscribe(listener) {
					return () => listeners_delete(listener);
				},
				dispose() {},
			}),
		});
		pi.registerTool(createSubstepsStepTool({ plan, engine, persist: () => {} }) as never);
		return { tool: tools.get("substeps_step")!.definition, plan, prompts };
	}
	function listeners_delete(_listener: unknown) {
		/* no-op unsubscribe */
	}

	it("retry:true re-runs a failed step and feeds the previous failure into the prompt", async () => {
		const { tool, plan, prompts } = makeFailingFirstChild();
		const { ctx } = fakeCtx();

		const failed = await tool.execute("tc1", { step: 1, watch: false }, undefined, undefined, ctx);
		expect(failed.details.status).toBe("error");
		expect(failed.details.attempt).toBe(1);
		expect(plan.step("s1")!.attempts).toBe(1);

		const retried = await tool.execute("tc2", { step: 1, retry: true, watch: false }, undefined, undefined, ctx);
		expect(retried.details.status).toBe("done");
		expect(retried.details.attempt).toBe(2);
		expect(plan.step("s1")!.attempts).toBe(2);
		expect(prompts[0]).not.toContain("A previous attempt failed with:");
		expect(prompts[1]).toContain("A previous attempt failed with:");
		expect(prompts[1]).toContain("model exploded");
		expect(prompts[1]).toContain("do not repeat completed side effects");
	});

	it("refuses retry when the step never failed", async () => {
		const { tool, plan } = makeFailingFirstChild();
		const { ctx } = fakeCtx();

		const first = await tool.execute("tc1", { step: 1, watch: false }, undefined, undefined, ctx);
		expect(first.details.status).toBe("error");
		// Retry succeeds.
		const retried = await tool.execute("tc2", { step: 1, retry: true, watch: false }, undefined, undefined, ctx);
		expect(retried.details.status).toBe("done");
		// Third attempt without retry → not retryable (status back to done).
		await expect(
			tool.execute("tc3", { step: 1, retry: true, watch: false }, undefined, undefined, ctx),
		).rejects.toThrow(/not retryable/);
	});
});

describe("substeps_step per-step config params (1.5)", () => {
	/** Tool wired over a child factory that records CreateChildOptions. */
	function makeConfigTool() {
		const { pi, tools } = mockPi();
		const plan = new PlanStore();
		plan.setPlan("Ship it", [{ title: "Top news", task: "Research" }]);
		const options: import("../../src/child/types.ts").CreateChildOptions[] = [];
		const engine = new StepEngine({ plan, createChild: async (opts) => { options.push(opts); return makeSyncChild([], 1); } });
		pi.registerTool(createSubstepsStepTool({ plan, engine, persist: () => {} }) as never);
		return { tool: tools.get("substeps_step")!.definition, options };
	}

	it("passes model/thinking/tools through to the child factory", async () => {
		const { tool, options } = makeConfigTool();
		const { ctx } = fakeCtx();
		const result = await tool.execute(
			"tc1",
			{ step: 1, watch: false, model: "m1", thinking: "high", tools: ["read", "grep"] },
			undefined,
			undefined,
			ctx,
		);
		expect(result.details.status).toBe("done");
		expect(options[0].model).toBe("m1");
		expect(options[0].thinkingLevel).toBe("high");
		expect(options[0].tools).toEqual(["read", "grep"]);
	});

	it("an explicit cwd param beats the parent ctx cwd", async () => {
		const { tool, options } = makeConfigTool();
		const { ctx } = fakeCtx();
		await tool.execute("tc1", { step: 1, watch: false, cwd: "C:/elsewhere" }, undefined, undefined, ctx);
		expect(options[0].cwd).toBe("C:/elsewhere");
		// Without the param, the parent's ctx.cwd applies.
		const second = makeConfigTool();
		await second.tool.execute("tc2", { step: 1, watch: false }, undefined, undefined, fakeCtx().ctx);
		expect(second.options[0].cwd).toBe("C:/tmp/project");
	});

	it("an unknown agent on the step surfaces as a tool error, not a crash", async () => {
		const { pi, tools } = mockPi();
		const plan = new PlanStore();
		plan.setPlan("Ship it", [{ title: "Top news", task: "Research", agent: "ghost-agent" }]);
		const engine = new StepEngine({ plan, createChild: async () => makeSyncChild([], 1) });
		pi.registerTool(createSubstepsStepTool({ plan, engine, persist: () => {} }) as never);
		const { ctx } = fakeCtx();
		// Pre-spawn rejection: pi surfaces a throwing tool execute as a tool error;
		// no attempt is consumed and the step stays pending.
		await expect(
			tools.get("substeps_step")!.definition.execute("tc1", { step: 1, watch: false }, undefined, undefined, ctx),
		).rejects.toThrow(/names agent "ghost-agent"/);
		expect(plan.step("s1")!.attempts).toBe(0);
		expect(plan.step("s1")!.status).toBe("pending");
	});
});
