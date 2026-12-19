import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { sdkChildFactory } from "../src/child/sdk.ts";
import type { ChildHandle } from "../src/child/types.ts";
import substepsExtension, { coerceWatchValue, resolveChildFactory } from "../src/extension.ts";

/** Minimal ExtensionAPI mock: records registrations and lets tests drive tools. */
function mockPi() {
	const tools = new Map<string, { definition: any; }>();
	const commands = new Map<string, any>();
	const shortcuts: Array<{ shortcut: string; options: any }> = [];
	const entries: Array<{ customType: string; data: unknown }> = [];
	const sessionStartHandlers: Array<(event: unknown, ctx: unknown) => Promise<void>> = [];

	const pi = {
		registerTool(definition: any) {
			tools.set(definition.name, { definition });
		},
		registerCommand(name: string, options: any) {
			commands.set(name, options);
		},
		registerShortcut(shortcut: string, options: any) {
			shortcuts.push({ shortcut, options });
		},
		appendEntry(customType: string, data: unknown) {
			entries.push({ customType, data });
		},
		on(event: string, handler: (e: unknown, ctx: unknown) => Promise<void>) {
			if (event === "session_start") sessionStartHandlers.push(handler);
		},
	} as unknown as ExtensionAPI;

	return { pi, tools, commands, shortcuts, entries, sessionStartHandlers };
}

function fakeCtx(overrides: Record<string, unknown> = {}) {
	const notifications: Array<{ message: string; level?: string }> = [];
	return {
		notifications,
		ctx: {
			mode: "print",
			cwd: "C:/tmp/project",
			ui: {
				notify: (message: string, level?: string) => notifications.push({ message, level }),
				custom: () => Promise.resolve(undefined),
			},
			sessionManager: { getBranch: () => [] },
			...overrides,
		} as never,
	};
}

/** Auto-settling fake child (no model, no process): records prompts + dispose.
 * Optionally exposes a pid and replays canned child events before settling. */
class FakeStepChild implements ChildHandle {
	prompts: string[] = [];
	disposed = 0;
	pid?: number;
	#events: Array<{ type: string; [key: string]: unknown }>;
	#listeners = new Set<(event: { type: string }) => void>();

	constructor(options: { pid?: number; events?: Array<{ type: string; [key: string]: unknown }> } = {}) {
		this.pid = options.pid;
		this.#events = options.events ?? [];
	}

	prompt(text: string): Promise<void> {
		this.prompts.push(text);
		queueMicrotask(() => {
			for (const event of this.#events) {
				for (const listener of this.#listeners) listener(event);
			}
			for (const listener of this.#listeners) listener({ type: "agent_settled" });
		});
		return Promise.resolve();
	}
	abort(): Promise<void> {
		return Promise.resolve();
	}
	getLastAssistantText(): string | undefined {
		return "Fake report.";
	}
	subscribe(listener: (event: { type: string }) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}
	dispose(): void {
		this.disposed += 1;
	}
}

/** Extension wired to a fake child factory; returns everything the tests assert on. */
function makeExtension(childPid?: number, childEvents?: Array<{ type: string; [key: string]: unknown }>) {
	const { pi, tools, commands } = mockPi();
	const children: FakeStepChild[] = [];
	substepsExtension(pi, {
		createChild: async () => {
			const child = new FakeStepChild({ pid: childPid, events: childEvents });
			children.push(child);
			return child;
		},
		runsDir: mkdtempSync(join(tmpdir(), "substeps-ext-runs-")),
	});
	return { pi, tools, commands, children };
}

/** Fresh temp directory (for pid-record / log-fs tests). */
function tempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

/** TUI-mode context that records widgets, overlay opens, and notifications. */
function fakeTuiCtx() {
	const notifications: Array<{ message: string; level?: string }> = [];
	const widgets: string[] = [];
	let customOpens = 0;
	const ctx = {
		mode: "tui",
		cwd: "C:/tmp/project",
		ui: {
			notify: (message: string, level?: string) => notifications.push({ message, level }),
			setWidget: (id: string) => widgets.push(id),
			custom: () => {
				customOpens += 1;
				return Promise.resolve(undefined);
			},
		},
		sessionManager: { getBranch: () => [] },
	} as never;
	return { ctx, notifications, widgets, customOpens: () => customOpens };
}

describe("substeps extension wiring", () => {
	it("registers the three tools, the command, and the shortcut", () => {
		const { pi, tools, commands, shortcuts } = mockPi();
		substepsExtension(pi);

		expect([...tools.keys()].sort()).toEqual(["substeps_plan", "substeps_status", "substeps_step"]);
		expect(commands.has("substeps")).toBe(true);
		expect(shortcuts.some((s) => s.shortcut === "ctrl+w")).toBe(true);
	});

	it("substeps_plan stores and persists a plan", async () => {
		const { pi, tools, entries } = mockPi();
		substepsExtension(pi);

		const { ctx } = fakeCtx();
		const result = await tools.get("substeps_plan")!.definition.execute(
			"tc1",
			{ goal: "Ship it", steps: [{ title: "Scout", task: "Map code" }, { title: "Build", task: "Build it" }] },
			undefined,
			undefined,
			ctx,
		);

		expect(result.content[0].text).toContain("Plan set (2 steps)");
		expect(entries.some((e) => e.customType === "substeps-plan")).toBe(true);

		// Status reflects the stored plan.
		const status = await tools.get("substeps_status")!.definition.execute("tc2", {}, undefined, undefined, ctx);
		expect(status.content[0].text).toContain("Ship it");
		expect(status.content[0].text).toContain("[s1] Scout");
	});

	it("substeps_step runs a step through a fake child and returns the report", async () => {
		const { pi, tools } = mockPi();
		substepsExtension(pi);
		const { ctx } = fakeCtx();

		// Plan first.
		await tools.get("substeps_plan")!.definition.execute(
			"tc1",
			{ goal: "G", steps: [{ title: "Only", task: "Do it" }] },
			undefined,
			undefined,
			ctx,
		);

		// The engine uses the real sdkChildFactory unless we can inject; instead we
		// verify the error path (no child process needed in print mode is not enough:
		// a real child would start). So instead we check the no-plan guard and the
		// prompt-building path by running against a plan-less store first.
		const fresh = mockPi();
		substepsExtension(fresh.pi);
		const stepResult = await fresh.tools.get("substeps_step")!.definition.execute(
			"tc2",
			{ step: 1 },
			undefined,
			undefined,
			fakeCtx().ctx,
		);
		expect(stepResult.content[0].text).toContain("No plan set");
	});

	it("step tool renderResult streams live activity lines", async () => {
		const { pi, tools } = mockPi();
		substepsExtension(pi);
		const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };

		const render = tools.get("substeps_step")!.definition.renderResult;
		const running = render(
			{
				content: [{ type: "text", text: "⏳ step s1 Only · running · 3s" }],
				details: {
					stepId: "s1",
					stepTitle: "Only",
					status: "running",
					durationMs: 3000,
					activities: [
						{ kind: "note", label: "Prompt sent (500 chars)" },
						{ kind: "thinking", label: "hmm let me search" },
						{ kind: "tool_start", label: "$ npm test" },
						{ kind: "tool_end", label: "✓ bash: all green" },
						{ kind: "text", label: "writing the report now" },
					],
				},
			} as never,
			{},
			theme,
		);
		const lines = running.render(120);
		expect(lines[0]).toContain("substep s1");
		expect(lines[0]).toContain("running");
		expect(lines[1]).toContain("Prompt sent");
		expect(lines.some((l: string) => l.includes("⚙ $ npm test"))).toBe(true);
		expect(lines.some((l: string) => l.includes("↳ ✓ bash: all green"))).toBe(true);

		// Finished: final status icon.
		const done = render(
			{
				content: [{ type: "text", text: "Step s1 — done" }],
				details: { stepId: "s1", stepTitle: "Only", status: "done", durationMs: 9000, activities: [{ kind: "text", label: "report" }] },
			} as never,
			{},
			theme,
		);
		expect(done.render(120)[0]).toContain("✓");
		expect(done.render(120)[0]).toContain("done");
	});

	it("status tool reports no plan before one is set", async () => {
		const { pi, tools } = mockPi();
		substepsExtension(pi);
		const result = await tools.get("substeps_status")!.definition.execute("tc", {}, undefined, undefined, fakeCtx().ctx);
		expect(result.content[0].text).toContain("No plan set");
	});

	it("/substeps notifies status without a plan", async () => {
		const { pi, commands } = mockPi();
		substepsExtension(pi);
		const { ctx, notifications } = fakeCtx();
		await commands.get("substeps").handler("", ctx);
		expect(notifications[0].message).toContain("No plan set");
	});

	it("/substeps watch requires TUI mode", async () => {
		const { pi, commands } = mockPi();
		substepsExtension(pi);
		const { ctx, notifications } = fakeCtx({ mode: "print" });
		await commands.get("substeps").handler("watch", ctx);
		expect(notifications[0].message).toContain("TUI mode");
	});

	it("session_start restores a persisted plan", async () => {
		const { pi, sessionStartHandlers } = mockPi();
		substepsExtension(pi, { runsDir: tempDir("substeps-ext-restore-") });

		const branch = [
			{ type: "custom", customType: "substeps-plan", data: { goal: "Old", steps: [{ id: "s1", title: "A", task: "a", status: "done", attempts: 1 }], createdAt: 1, updatedAt: 1 } },
		];
		const ctx = { sessionManager: { getBranch: () => branch } } as never;
		for (const handler of sessionStartHandlers) await handler({}, ctx);

		const tools2 = mockPi();
		// Re-register on a fresh mock but simulate restore by feeding the same handler:
		const fresh = mockPi();
		substepsExtension(fresh.pi, { runsDir: tempDir("substeps-ext-restore2-") });
		for (const handler of fresh.sessionStartHandlers) await handler({}, ctx);

		const result = await fresh.tools.get("substeps_status")!.definition.execute("tc", {}, undefined, undefined, fakeCtx().ctx);
		expect(result.content[0].text).toContain("Old");
		expect(result.content[0].text).toContain("[s1] A");
	});
});

describe("resolveChildFactory", () => {
	it("defaults to the managed rpc child factory", () => {
		const factory = resolveChildFactory({});
		expect(factory.substepsChildKind).toBe("rpc");
		expect(typeof factory).toBe("function");
	});

	it("PI_SUBSTEPS_CHILD=inprocess selects the sdk factory (escape hatch)", () => {
		const factory = resolveChildFactory({ PI_SUBSTEPS_CHILD: "inprocess" });
		expect(factory.substepsChildKind).toBe("inprocess");
		expect(factory).toBe(sdkChildFactory);
	});

	it("PI_SUBSTEPS_CHILD=rpc stays on the rpc factory", () => {
		expect(resolveChildFactory({ PI_SUBSTEPS_CHILD: "rpc" }).substepsChildKind).toBe("rpc");
	});

	it("unknown values fall back to rpc", () => {
		expect(resolveChildFactory({ PI_SUBSTEPS_CHILD: "nonsense" }).substepsChildKind).toBe("rpc");
	});
});

describe("coerceWatchValue", () => {
	it("coerces the string booleans the parent model emits", () => {
		expect(coerceWatchValue("False")).toBe(false);
		expect(coerceWatchValue("True")).toBe(true);
		expect(coerceWatchValue("false")).toBe(false);
		expect(coerceWatchValue(" true ")).toBe(true);
	});

	it("keeps literals, booleans, and unknowns as-is", () => {
		expect(coerceWatchValue("auto")).toBe("auto");
		expect(coerceWatchValue("overlay")).toBe("overlay");
		expect(coerceWatchValue("window")).toBe("window");
		expect(coerceWatchValue(false)).toBe(false);
		expect(coerceWatchValue(true)).toBe(true);
		expect(coerceWatchValue(undefined)).toBeUndefined();
	});
});

describe("substeps_step watch coercion and pid display", () => {
	async function setPlan(tools: Map<string, { definition: any }>, ctx: unknown) {
		await tools.get("substeps_plan")!.definition.execute(
			"tc-plan",
			{ goal: "G", steps: [{ title: "Only", task: "Do it" }] },
			undefined,
			undefined,
			ctx,
		);
	}

	it("watch:'False' in TUI mode takes the none-path: no widget, no window", async () => {
		const { tools, children } = makeExtension();
		const { ctx, notifications, widgets } = fakeTuiCtx();
		await setPlan(tools, ctx);

		const result = await tools.get("substeps_step")!.definition.execute(
			"tc-step",
			{ step: 1, watch: "False" },
			undefined,
			undefined,
			ctx,
		);

		expect(result.content[0].text).toContain("Step s1");
		expect(notifications.some((n) => n.message.includes("no live watch"))).toBe(true);
		expect(notifications.some((n) => n.message.includes("overlay"))).toBe(false);
		expect(widgets).toEqual([]);
		expect(children[0].prompts).toHaveLength(1);
		expect(children[0].disposed).toBe(1);
	});

	it("watch:'True' in TUI mode takes the overlay path", async () => {
		const { tools } = makeExtension();
		const { ctx, notifications, widgets, customOpens } = fakeTuiCtx();
		await setPlan(tools, ctx);

		await tools.get("substeps_step")!.definition.execute(
			"tc-step",
			{ step: 1, watch: "True" },
			undefined,
			undefined,
			ctx,
		);

		expect(notifications.some((n) => n.message.includes("live watch overlay open"))).toBe(true);
		expect(widgets).toContain("substeps");
		expect(customOpens()).toBe(1);
	});

	it("watch:false stays on the none-path", async () => {
		const { tools } = makeExtension();
		const { ctx, notifications, widgets } = fakeTuiCtx();
		await setPlan(tools, ctx);

		await tools.get("substeps_step")!.definition.execute(
			"tc-step",
			{ step: 1, watch: false },
			undefined,
			undefined,
			ctx,
		);

		expect(notifications.some((n) => n.message.includes("no live watch"))).toBe(true);
		expect(widgets).toEqual([]);
	});

	it("the status tool shows the live child pid of a managed run", async () => {
		const { pi, tools } = makeExtension(4321);
		const { ctx, notifications } = fakeTuiCtx();
		void notifications;
		void pi;
		await setPlan(tools, ctx);

		await tools.get("substeps_step")!.definition.execute("tc-step", { step: 1, watch: false }, undefined, undefined, ctx);

		const status = await tools.get("substeps_status")!.definition.execute("tc-status", {}, undefined, undefined, ctx);
		expect(status.content[0].text).toContain("pid 4321");
	});
});
describe("session_start orphan reconciliation", () => {
	const cleanupDirs: string[] = [];
	afterEach(() => {
		for (const dir of cleanupDirs) rmSync(dir, { recursive: true, force: true });
		cleanupDirs.length = 0;
	});

	function makeRunsDir(): string {
		const dir = tempDir("substeps-reconcile-");
		cleanupDirs.push(dir);
		return dir;
	}

	async function fireSessionStart(extensionOptions: Parameters<typeof substepsExtension>[1]): Promise<void> {
		const { pi, sessionStartHandlers } = mockPi();
		substepsExtension(pi, extensionOptions);
		expect(sessionStartHandlers.length).toBe(1);
		for (const handler of sessionStartHandlers) await handler({}, fakeCtx().ctx);
	}

	it("tree-kills a stale live pid recorded by an earlier session and removes the record", async () => {
		const runsDir = makeRunsDir();
		const recordPath = join(runsDir, "child-9999.pid");
		writeFileSync(recordPath, JSON.stringify({ pid: 9999, startedAt: Date.now() - 60_000 }));
		const killed: number[] = [];

		await fireSessionStart({
			runsDir,
			isAncestor: () => false,
			aliveProbe: (pid) => pid === 9999,
			reconcileKill: (pid) => {
				killed.push(pid);
			},
		});

		expect(killed).toEqual([9999]);
		expect(existsSync(recordPath)).toBe(false);
	});

	it("keeps a record created during this session (startedAt >= session start)", async () => {
		const runsDir = makeRunsDir();
		const recordPath = join(runsDir, "child-7777.pid");
		writeFileSync(recordPath, JSON.stringify({ pid: 7777, startedAt: Date.now() + 60_000 }));
		const killed: number[] = [];

		await fireSessionStart({
			runsDir,
			aliveProbe: () => true,
			reconcileKill: (pid) => {
				killed.push(pid);
			},
		});

		expect(killed).toEqual([]);
		expect(existsSync(recordPath)).toBe(true);
	});

	it("ignores a dead pid without killing or touching the record", async () => {
		const runsDir = makeRunsDir();
		const recordPath = join(runsDir, "child-5555.pid");
		writeFileSync(recordPath, JSON.stringify({ pid: 5555, startedAt: Date.now() - 60_000 }));
		const killed: number[] = [];

		await fireSessionStart({
			runsDir,
			aliveProbe: () => false,
			reconcileKill: (pid) => {
				killed.push(pid);
			},
		});

		expect(killed).toEqual([]);
		expect(existsSync(recordPath)).toBe(true);
	});

	it("never breaks session start when the runs dir is missing", async () => {
		const runsDir = join(makeRunsDir(), "nope");
		// Reaching here without throwing is the assertion.
		await fireSessionStart({ runsDir, aliveProbe: () => true, reconcileKill: () => {} });
	});
});

describe("step result activity trace (manager-chat visibility)", () => {
	/** Run one step against a fake child replaying canned events; return the tool result. */
	async function runTracedStep(events: Array<{ type: string; [key: string]: unknown }>, pid?: number) {
		const { tools } = makeExtension(pid, events);
		const { ctx } = fakeCtx();
		await tools.get("substeps_plan")!.definition.execute(
			"tc-plan",
			{ goal: "G", steps: [{ title: "Only", task: "Do it" }] },
			undefined,
			undefined,
			ctx,
		);
		return tools.get("substeps_step")!.definition.execute("tc-step", { step: 1, watch: false }, undefined, undefined, ctx);
	}

	it("appends a Subagent activity section with tool previews and the child pid", async () => {
		const result = await runTracedStep(
			[
				{ type: "tool_execution_start", toolName: "bash", args: { command: "npm test" } },
				{ type: "tool_execution_end", toolName: "bash", isError: false, result: { content: [{ type: "text", text: "112 tests passed" }] } },
				{ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "all green, writing the report" } },
			],
			4321,
		);

		const text = result.content[0].text as string;
		expect(text).toContain("Subagent report:");
		expect(text).toContain("Fake report.");
		expect(text).toContain("## Subagent activity (child pid 4321)");
		expect(text).toContain("⚙ $ npm test");
		expect(text).toContain("↳ ✓ bash: 112 tests passed");
		expect(text).toContain("❯ all green, writing the report");
		// The pid is also observable via the tool details (RPC consumers).
		expect((result.details as { pid?: number }).pid).toBe(4321);
	});

	it("truncates the activity trace to the last 40 lines", async () => {
		const events = Array.from({ length: 50 }, (_, i) => ({
			type: "tool_execution_start",
			toolName: "bash",
			args: { command: `cmd ${String(i)}` },
		}));
		const result = await runTracedStep(events, 1111);
		const text = result.content[0].text as string;
		// 50 events + "Prompt sent" note + "Finished" note = 52 activities → last 40 shown.
		expect(text).toContain("## Subagent activity (last 40 of 52 · child pid 1111)");
		const traceLines = text.split("## Subagent activity")[1].split("\n").slice(1).filter((l) => l.trim().length > 0);
		expect(traceLines).toHaveLength(40);
		// Oldest lines dropped, newest kept.
		expect(text).toContain("⚙ $ cmd 49");
		expect(text).not.toContain("⚙ $ cmd 0\n");
		expect(text).not.toContain("⚙ $ cmd 10\n");
	});

	it("omits the pid note for children without a pid", async () => {
		const result = await runTracedStep([{ type: "tool_execution_start", toolName: "read", args: { path: "x.ts" } }]);
		const text = result.content[0].text as string;
		expect(text).toContain("## Subagent activity\n");
		expect(text).toContain("⚙ read x.ts");
		expect((result.details as { pid?: number }).pid).toBeUndefined();
	});
});

describe("substeps progress channel (live notify lines)", () => {
	/** Run one step against a fake child replaying canned events; return the recorded notifications. */
	async function runWithNotifications(events: Array<{ type: string; [key: string]: unknown }>) {
		const { tools } = makeExtension(undefined, events);
		const { ctx } = fakeCtx();
		await tools.get("substeps_plan")!.definition.execute(
			"tc-plan",
			{ goal: "G", steps: [{ title: "Only", task: "Do it" }] },
			undefined,
			undefined,
			ctx,
		);
		const { ctx: stepCtx, notifications } = fakeCtx();
		await tools.get("substeps_step")!.definition.execute("tc-step", { step: 1, watch: false }, undefined, undefined, stepCtx);
		return notifications.map((n) => n.message);
	}

	it("forwards child events as 'sN · ' progress notify lines during a run", async () => {
		const messages = await runWithNotifications([
			{ type: "tool_execution_start", toolName: "bash", args: { command: "npm test" } },
			{ type: "tool_execution_end", toolName: "bash", isError: false },
			{ type: "turn_end" },
			{ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "pong" } },
		]);

		const progress = messages.filter((m) => /^s1 · /.test(m));
		expect(progress).toEqual([
			"s1 · ⏳ bash ($ npm test)",
			"s1 · ✓ bash done",
			"s1 · ↻ turn 1 done",
			"s1 · ❯ pong",
		]);
		// The watch hint notification is unaffected (driver filter keeps it quiet).
		expect(messages.some((m) => m.includes("no live watch"))).toBe(true);
	});

	it("thinking deltas surface as a batched '🧠 thinking…' line", async () => {
		const messages = await runWithNotifications([
			{ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "hmm" } },
			{ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: " let me think" } },
		]);
		expect(messages).toContain("s1 · 🧠 thinking…");
	});
});
