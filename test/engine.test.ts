import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChildEvent, ChildFactory, ChildHandle } from "../src/child/types.ts";
import { StepEngine } from "../src/engine.ts";
import { MAX_STEP_ATTEMPTS, PlanStore } from "../src/plan.ts";
import { DEFAULT_IDLE_TIMEOUT_MS } from "../src/config.ts";
import { HANDOFF_TOTAL_CAP } from "../src/prompt.ts";

/** Fake child: records prompts, emits scripted events, returns canned text. */
class FakeChild implements ChildHandle {
	prompts: string[] = [];
	aborted = 0;
	disposed = 0;
	text = "Fake final report.";
	/** Steering messages delivered via steer() (substeps_steer). */
	steers: string[] = [];
	/** Set to simulate a managed child process exposing its OS pid. */
	pid?: number;
	#listeners = new Set<(event: ChildEvent) => void>();
	#gate: Promise<void>;
	#release!: () => void;
	failWith?: Error;
	script: (emit: (event: ChildEvent) => void) => void = () => {};

	constructor(options?: { autoRelease?: boolean }) {
		this.#gate = new Promise((resolve) => {
			this.#release = resolve;
		});
		if (options?.autoRelease !== false) queueMicrotask(() => this.#release());
	}

	prompt(text: string): Promise<void> {
		this.prompts.push(text);
		for (const emit of this.#listeners) this.#emitScripted(emit);
		return this.#gate.then(() => {
			if (this.failWith) throw this.failWith;
		});
	}

	#emitScripted(emit: (event: ChildEvent) => void): void {
		this.script((event) => emit(event));
	}

	async abort(): Promise<void> {
		this.aborted += 1;
		this.#release();
	}

	async steer(message: string): Promise<void> {
		this.steers.push(message);
	}

	getLastAssistantText(): string | undefined {
		return this.text;
	}

	subscribe(listener: (event: ChildEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	dispose(): void {
		this.disposed += 1;
	}

	/** Test helper: emit an event to current listeners. */
	emit(event: ChildEvent): void {
		for (const listener of this.#listeners) listener(event);
	}

	release(): void {
		this.#release();
	}
}

function makeEngine(opts?: {
	autoRelease?: boolean;
	script?: (emit: (e: ChildEvent) => void) => void;
	engineDeps?: ConstructorParameters<typeof StepEngine>[0];
}) {
	const plan = new PlanStore();
	plan.setPlan("Goal", [
		{ title: "Step one", task: "Do the first thing" },
		{ title: "Step two", task: "Do the second thing" },
	]);
	const children: FakeChild[] = [];
	let lastChild: FakeChild | undefined;
	const createChild: ChildFactory = async () => {
		const child = new FakeChild({ autoRelease: opts?.autoRelease ?? true });
		if (opts?.script) child.script = opts.script;
		children.push(child);
		lastChild = child;
		return child;
	};
	// engineDeps may carry a `plan` for type completeness; the store built here always wins.
	const { plan: _ignoredPlan, ...restDeps } = opts?.engineDeps ?? {};
	const engine = new StepEngine({ plan, createChild, ...restDeps });
	return { engine, plan, children, lastChild: () => lastChild };
}

describe("StepEngine.runStep", () => {
	it("runs a step, captures the report, marks the plan done", async () => {
		const { engine, plan } = makeEngine();
		const result = await engine.runStep(1);

		expect(result.status).toBe("done");
		expect(result.stepId).toBe("s1");
		expect(result.text).toBe("Fake final report.");
		expect(plan.step("s1")?.status).toBe("done");
		expect(plan.step("s1")?.attempts).toBe(1);
		expect(plan.step("s2")?.status).toBe("pending");
		expect(engine.active).toBeUndefined();
		expect(engine.last?.stepId).toBe("s1");
	});

	it("sends a structured step prompt", async () => {
		const { engine, children } = makeEngine();
		await engine.runStep(2, { context: "Use tabs, not spaces." });

		const prompt = children[0].prompts[0];
		expect(prompt).toContain("# Subagent step 2/2");
		expect(prompt).toContain("Do the second thing");
		expect(prompt).toContain("Context from the orchestrator");
		expect(prompt).toContain("Use tabs, not spaces.");
		expect(prompt).toContain("[pending] s1: Step one");
		expect(prompt).toContain("[running] s2: Step two");
	});

	it("allows task override", async () => {
		const { engine, children } = makeEngine();
		await engine.runStep("s1", { task: "Custom task text" });
		expect(children[0].prompts[0]).toContain("Custom task text");
		expect(children[0].prompts[0]).not.toContain("Do the first thing");
	});

	it("records tool and text activities", async () => {
		const { engine } = makeEngine({
			script: (emit) => {
				emit({ type: "tool_execution_start", toolName: "bash", args: { command: "npm test" } });
				emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Hello " } });
				emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "world" } });
				emit({ type: "tool_execution_end", toolName: "bash" });
			},
		});
		const result = await engine.runStep(1);

		const kinds = result.activities.map((a) => a.kind);
		expect(kinds).toContain("tool_start");
		expect(kinds).toContain("text");
		const textActivity = result.activities.find((a) => a.kind === "text");
		expect(textActivity?.label).toBe("Hello world");
		expect(result.activities.some((a) => a.label === "$ npm test")).toBe(true);
	});

	it("records thinking, streamed tool args, and tool result previews", async () => {
		const { engine } = makeEngine({
			script: (emit) => {
				emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "hmm " } });
				emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "let me search" } });
				emit({ type: "message_update", assistantMessageEvent: { type: "toolcall_delta", delta: '{"query":' } });
				emit({ type: "message_update", assistantMessageEvent: { type: "toolcall_delta", delta: ' "bayern"}' } });
				emit({ type: "tool_execution_start", toolName: "pi_search", args: { query: "bayern" } });
				emit({
					type: "tool_execution_end",
					toolName: "pi_search",
					isError: false,
					result: { content: [{ type: "text", text: "Ten blue-and-red headlines" }] },
				});
			},
		});
		const result = await engine.runStep(1);

		const thinking = result.activities.filter((a) => a.kind === "thinking");
		expect(thinking.map((a) => a.label).join("")).toBe("hmm let me search");
		const args = result.activities.filter((a) => a.kind === "toolargs");
		expect(args.map((a) => a.label).join("")).toBe('{"query": "bayern"}');
		const end = result.activities.find((a) => a.kind === "tool_end");
		expect(end?.label).toContain("pi_search");
		expect(end?.label).toContain("Ten blue-and-red headlines");
	});

	it("mirrors child events into an eventSink", async () => {
		const { engine } = makeEngine({
			script: (emit) => {
				emit({ type: "tool_execution_start", toolName: "pi_search", args: { query: "bayern" } });
				emit({ type: "tool_execution_end", toolName: "pi_search" });
				emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "hi" } });
				emit({ type: "agent_settled" });
			},
		});
		const lines: string[] = [];
		await engine.runStep(1, { eventSink: (line) => lines.push(line) });
		expect(lines.some((l) => l.includes("tool_start pi_search"))).toBe(true);
		expect(lines.some((l) => l.includes("tool_end pi_search"))).toBe(true);
		expect(lines.some((l) => l.includes('text "hi"'))).toBe(true);
		expect(lines.some((l) => l.includes("agent_settled"))).toBe(true);
	});

	it("enforces a single active step", async () => {
		const { engine, lastChild } = makeEngine({ autoRelease: false });
		const first = engine.runStep(1);
		// Let the child get created and prompted.
		await vi_waitFor(() => lastChild() !== undefined);

		const second = engine.runStep(2);
		await expect(second).rejects.toThrow(/still running/);

		lastChild()!.release();
		expect((await first).status).toBe("done");
	});

	it("marks error status when the child fails", async () => {
		const { engine, plan, children } = makeEngine({ autoRelease: false });
		const run = engine.runStep(1);
		await vi_waitFor(() => children.length === 1);
		children[0].failWith = new Error("model exploded");
		children[0].release();

		const result = await run;
		expect(result.status).toBe("error");
		expect(result.error).toContain("model exploded");
		expect(plan.step("s1")?.status).toBe("error");
	});

	it("aborts via external signal", async () => {
		const { engine, plan, children } = makeEngine({ autoRelease: false });
		const controller = new AbortController();
		const run = engine.runStep(1, { signal: controller.signal });
		await vi_waitFor(() => children.length === 1);

		controller.abort();
		await vi_waitFor(() => children[0].aborted > 0);
		children[0].release();

		const result = await run;
		expect(result.status).toBe("aborted");
		expect(plan.step("s1")?.status).toBe("aborted");
	});

	it("disposes the child even on error", async () => {
		const { engine, children } = makeEngine({ autoRelease: false });
		const run = engine.runStep(1);
		await vi_waitFor(() => children.length === 1);
		children[0].failWith = new Error("boom");
		children[0].release();
		await run;
		expect(children[0].disposed).toBe(1);
	});

	it("propagates childPid from the child handle onto the run handle", async () => {
		const plan = new PlanStore();
		plan.setPlan("Goal", [{ title: "Step one", task: "Do it" }]);
		const child = new FakeChild();
		child.pid = 9876;
		const engine = new StepEngine({ plan, createChild: async () => child });

		const seen: Array<number | undefined> = [];
		engine.onUpdate((handle) => seen.push(handle.childPid));

		const result = await engine.runStep(1);
		expect(result.status).toBe("done");
		expect(engine.last?.childPid).toBe(9876);
		expect(seen).toContain(9876);
	});

	it("leaves childPid undefined for children without a pid", async () => {
		const { engine } = makeEngine();
		await engine.runStep(1);
		expect(engine.last?.childPid).toBeUndefined();
	});

	it("throws helpful errors without a plan or unknown step", async () => {
		const plan = new PlanStore();
		const engine = new StepEngine({ plan, createChild: async () => new FakeChild() });
		await expect(engine.runStep(1)).rejects.toThrow(/No plan set/);

		plan.setPlan("g", [{ title: "t", task: "k" }]);
		await expect(engine.runStep("s9")).rejects.toThrow(/Unknown step/);
	});

	it("notifies listeners during a run", async () => {
		const { engine } = makeEngine();
		const seen: string[] = [];
		engine.onUpdate((handle) => seen.push(`${handle.status}:${handle.activities.length}`));
		await engine.runStep(1);
		expect(seen.some((s) => s.startsWith("running:"))).toBe(true);
		expect(seen.some((s) => s.startsWith("done:"))).toBe(true);
	});

	it("notPlanChanged fires on plan mutations", async () => {
		const plan = new PlanStore();
		plan.setPlan("g", [{ title: "t", task: "k" }]);
		const changes: number[] = [];
		const engine = new StepEngine({
			plan,
			createChild: async () => new FakeChild(),
			onPlanChanged: () => changes.push(Date.now()),
		});
		await engine.runStep(1);
		expect(changes.length).toBe(2); // markRunning + markStatus
	});
});

async function vi_waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
		// Under fake timers (watchdog tests) plain setTimeout never fires: pump
		// the clock in 1 ms steps instead, which also flushes microtasks.
		if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(1);
		else await new Promise((resolve) => setTimeout(resolve, 1));
	}
}
describe("StepEngine.onEvent", () => {
	it("delivers every child event to onEvent listeners", async () => {
		const { engine } = makeEngine({
			script: (emit) => {
				emit({ type: "tool_execution_start", toolName: "bash", args: { command: "ls" } });
				emit({ type: "agent_settled" });
			},
		});
		const seen: string[] = [];
		engine.onEvent((_handle, event) => seen.push(event.type));
		await engine.runStep(1);
		expect(seen).toEqual(["tool_execution_start", "agent_settled"]);
	});
});

describe("automatic context handoff", () => {
	function makeHandoffEngine(
		opts: {
			steps?: Array<{ title: string; task: string; dependsOn?: string[] }>;
			resultsDir?: string;
			handoffMode?: "all" | "deps" | "none";
			childText?: (index: number) => string;
		} = {},
	) {
		const plan = new PlanStore();
		plan.setPlan(
			"Goal",
			opts.steps ?? [
				{ title: "Step one", task: "Do the first thing" },
				{ title: "Step two", task: "Do the second thing" },
			],
		);
		const children: FakeChild[] = [];
		const createChild: ChildFactory = async () => {
			const child = new FakeChild();
			child.text = opts.childText ? opts.childText(children.length) : `Report number ${children.length + 1}.`;
			children.push(child);
			return child;
		};
		const engine = new StepEngine({
			plan,
			createChild,
			...(opts.resultsDir ? { resultsDir: opts.resultsDir } : {}),
			...(opts.handoffMode ? { handoffMode: opts.handoffMode } : {}),
		});
		return { engine, plan, children };
	}

	it("s2's prompt carries s1's report by default (deps mode)", async () => {
		const { engine, children } = makeHandoffEngine();
		await engine.runStep(1);
		await engine.runStep(2);

		expect(children[0].prompts[0]).not.toContain("Results of previous steps");
		const prompt = children[1].prompts[0];
		expect(prompt).toContain("## Results of previous steps");
		expect(prompt).toContain("### s1 — Step one");
		expect(prompt).toContain("Report number 1.");
	});

	it("handoffMode none omits the section", async () => {
		const { engine, children } = makeHandoffEngine({ handoffMode: "none" });
		await engine.runStep(1);
		await engine.runStep(2);
		expect(children[1].prompts[0]).not.toContain("Results of previous steps");
	});

	it("per-run handoff override beats the engine default", async () => {
		const { engine, children } = makeHandoffEngine();
		await engine.runStep(1);
		await engine.runStep(2, { handoff: "none" });
		expect(children[1].prompts[0]).not.toContain("Results of previous steps");
	});

	it("all mode includes every settled earlier step", async () => {
		const { engine, children } = makeHandoffEngine({
			steps: [
				{ title: "A", task: "a" },
				{ title: "B", task: "b" },
				{ title: "C", task: "c" },
			],
		});
		await engine.runStep(1);
		await engine.runStep(2);
		await engine.runStep(3, { handoff: "all" });

		const prompt = children[2].prompts[0];
		expect(prompt).toContain("Report number 1.");
		expect(prompt).toContain("Report number 2.");
	});

	it("deps mode honors explicit dependsOn (skips non-deps)", async () => {
		const { engine, children } = makeHandoffEngine({
			steps: [
				{ title: "A", task: "a" },
				{ title: "B", task: "b" },
				{ title: "C", task: "c", dependsOn: ["s1"] },
			],
		});
		await engine.runStep(1);
		await engine.runStep(2);
		await engine.runStep(3);

		const prompt = children[2].prompts[0];
		expect(prompt).toContain("Report number 1.");
		expect(prompt).not.toContain("Report number 2.");
	});

	it("expands {previous} and {steps.sN} placeholders before the spawn", async () => {
		const { engine, children, plan } = makeHandoffEngine({
			steps: [
				{ title: "Build", task: "Build it" },
				{ title: "Review", task: "Review with {previous} and {steps.s1} inline." },
			],
		});
		await engine.runStep(1);
		await engine.runStep(2);

		const prompt = children[1].prompts[0];
		expect(prompt).toContain("Review with Report number 1. and Report number 1. inline.");
		expect(prompt).not.toContain("{previous}");
		expect(prompt).not.toContain("{steps.s1}");
		expect(plan.step("s2")).toBeDefined();
	});

	it("a placeholder without a result yet fails with a clear error (before markRunning)", async () => {
		const { engine, children, plan } = makeHandoffEngine({
			steps: [
				{ title: "Build", task: "Build it" },
				{ title: "Review", task: "Review with {steps.s1}." },
			],
		});
		await expect(engine.runStep(2)).rejects.toThrow(/without a result yet/);
		expect(children.length).toBe(0);
		expect(plan.step("s2")!.status).toBe("pending");
	});

	it("reads reports from stored artifacts (fresh engine, no in-memory state)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "substeps-handoff-"));
		const { engine: first, children } = makeHandoffEngine({ resultsDir: dir });
		await first.runStep(1);
		expect(children[0].text.length > 0).toBe(true);

		// Simulate a session reload: a brand-new engine over the same plan store
		// and results dir must still hand off s1's report (read from disk).
		const plan = first.plan;
		const secondChildren: FakeChild[] = [];
		const second = new StepEngine({
			plan,
			resultsDir: dir,
			getSessionId: () => "current",
			createChild: async () => {
				const child = new FakeChild();
				child.text = "Second report.";
				secondChildren.push(child);
				return child;
			},
		});
		await second.runStep(2);
		expect(secondChildren[0].prompts[0]).toContain("## Results of previous steps");
		expect(secondChildren[0].prompts[0]).toContain("Report number 1.");
	});

	it("truncates long reports per step to the handoff cap", async () => {
		const long = "L".repeat(20_000);
		const { engine, children } = makeHandoffEngine({ childText: (index) => (index === 0 ? long : "Short.") });
		await engine.runStep(1);
		await engine.runStep(2);

		const prompt = children[1].prompts[0];
		// One section → per-step cap = HANDOFF_TOTAL_CAP chars.
		expect(prompt).toContain("truncated — full report: substeps_result");
		expect(prompt).toContain("L".repeat(HANDOFF_TOTAL_CAP));
		expect(prompt).not.toContain("L".repeat(HANDOFF_TOTAL_CAP + 1));
	});
});

describe("retry with failure feedback", () => {
	it("re-runs a failed step with the previous error as prompt feedback", async () => {
		const { engine, plan, children } = makeEngine({ autoRelease: false });
		const first = engine.runStep(1);
		await vi_waitFor(() => children.length === 1);
		children[0].failWith = new Error("model exploded");
		children[0].release();
		const failed = await first;
		expect(failed.status).toBe("error");
		expect(failed.attempt).toBe(1);
		expect(plan.step("s1")!.attempts).toBe(1);

		const retried = engine.runStep(1, { retry: true });
		await vi_waitFor(() => children.length === 2);
		children[1].release();
		const result = await retried;

		expect(result.status).toBe("done");
		expect(result.attempt).toBe(2);
		expect(plan.step("s1")!.attempts).toBe(2);
		const prompt = children[1].prompts[0];
		expect(prompt).toContain("A previous attempt failed with:");
		expect(prompt).toContain("model exploded");
		expect(prompt).toContain("do not repeat completed side effects");
	});

	it("refuses retry when the step never failed", async () => {
		const { engine, children } = makeEngine();
		await engine.runStep(1); // done
		await expect(engine.runStep(1, { retry: true })).rejects.toThrow(/not retryable/);
		expect(children.length).toBe(1);
	});

	it("caps attempts at MAX_STEP_ATTEMPTS", async () => {
		const { engine, plan, children } = makeEngine({ autoRelease: false });
		// Three failing attempts: 1 normal + 2 retries.
		for (let i = 0; i < MAX_STEP_ATTEMPTS; i++) {
			const run = engine.runStep(1, i > 0 ? { retry: true } : {});
			await vi_waitFor(() => children.length === i + 1);
			children[i].failWith = new Error(`boom ${i + 1}`);
			children[i].release();
			expect((await run).status).toBe("error");
		}
		expect(plan.step("s1")!.attempts).toBe(MAX_STEP_ATTEMPTS);
		await expect(engine.runStep(1, { retry: true })).rejects.toThrow(new RegExp(`already used ${MAX_STEP_ATTEMPTS} of ${MAX_STEP_ATTEMPTS} attempts`));
		expect(children.length).toBe(MAX_STEP_ATTEMPTS);
	});

	it("falls back to the stored report when no error was recorded (aborted retry)", async () => {
		const { engine, children } = makeEngine({ autoRelease: false });
		const run = engine.runStep(1);
		await vi_waitFor(() => children.length === 1);
		children[0].release(); // settles normally → done
		await run;
		// Force a failed retryable state: abort via signal on the next run.
		const controller = new AbortController();
		const second = engine.runStep(1, { signal: controller.signal });
		await vi_waitFor(() => children.length === 2);
		controller.abort();
		await vi_waitFor(() => children[1].aborted > 0);
		children[1].release();
		expect((await second).status).toBe("aborted");

		const third = engine.runStep(1, { retry: true });
		await vi_waitFor(() => children.length === 3);
		children[2].release();
		await third;
		const prompt = children[2].prompts[0];
		expect(prompt).toContain("A previous attempt failed with:");
		expect(prompt).toContain(children[1].getLastAssistantText() ?? "");
	});
});

describe("watchdog + limits", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("idle watchdog aborts after the window without child events", async () => {
		vi.useFakeTimers();
		const { engine, plan, children } = makeEngine({ autoRelease: false });
		const run = engine.runStep(1);
		await vi.waitFor(() => expect(children.length).toBe(1));

		await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_TIMEOUT_MS / 2);
		expect(engine.active?.status).toBe("running");
		await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_TIMEOUT_MS + 1000);

		expect(children[0].aborted).toBe(1);
		expect((await run).status).toBe("aborted");
		expect(plan.step("s1")!.status).toBe("aborted");
	});

	it("records the watchdog note activity and stopReason", async () => {
		vi.useFakeTimers();
		const { engine, children } = makeEngine({ autoRelease: false });
		const run = engine.runStep(1);
		await vi.waitFor(() => expect(children.length).toBe(1));
		await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_TIMEOUT_MS + 1000);
		const result = await run;
		expect(result.status).toBe("aborted");
		expect(result.stopReason).toBe("idle");
		expect(result.activities.some((a) => a.kind === "note" && a.label.includes("idle watchdog"))).toBe(true);
		expect(children[0].disposed).toBe(1);
	});

	it("resets the idle watchdog on every child event", async () => {
		vi.useFakeTimers();
		const { engine, children } = makeEngine({ autoRelease: false });
		const run = engine.runStep(1);
		await vi.waitFor(() => expect(children.length).toBe(1));

		for (let round = 0; round < 3; round++) {
			await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_TIMEOUT_MS / 2);
			children[0].emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "still alive" } });
		}
		expect(engine.active?.status).toBe("running");
		await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_TIMEOUT_MS + 1000);
		expect((await run).stopReason).toBe("idle");
	});

	it("per-run idleTimeoutMs override (0 disables the watchdog)", async () => {
		vi.useFakeTimers();
		const { engine, children } = makeEngine({ autoRelease: false, engineDeps: { plan: new PlanStore(), idleTimeoutMs: 0 } });
		const run = engine.runStep(1);
		await vi.waitFor(() => expect(children.length).toBe(1));
		await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_TIMEOUT_MS * 2);
		children[0].release();
		expect((await run).status).toBe("done");
	});

	it("timeoutSec aborts the step after the hard deadline", async () => {
		vi.useFakeTimers();
		const { engine, children } = makeEngine({ autoRelease: false, engineDeps: { plan: new PlanStore(), timeoutSec: 90 } });
		const run = engine.runStep(1);
		await vi.waitFor(() => expect(children.length).toBe(1));

		await vi.advanceTimersByTimeAsync(45_000);
		expect(engine.active?.status).toBe("running");
		await vi.advanceTimersByTimeAsync(46_000);
		const result = await run;
		expect(result.status).toBe("aborted");
		expect(result.stopReason).toBe("timeout");
		expect(children[0].aborted).toBe(1);
	});

	it("maxTurns aborts once the turn budget is reached", async () => {
		const { engine, children } = makeEngine({
			engineDeps: { plan: new PlanStore(), maxTurns: 2 },
			script: (emit) => {
				emit({ type: "turn_end" });
				emit({ type: "turn_end" });
				emit({ type: "turn_end" }); // over budget → abort
				emit({ type: "agent_settled" });
			},
		});
		const result = await engine.runStep(1);
		expect(result.status).toBe("aborted");
		expect(result.stopReason).toBe("max_turns");
		expect(children[0].aborted).toBe(1);
		expect(result.activities.some((a) => a.label.includes("Turn budget reached (2 turns)"))).toBe(true);
	});
});

describe("steering", () => {
	it("steers the running step and notes the activity", async () => {
		const { engine, children } = makeEngine({ autoRelease: false });
		const run = engine.runStep(1);
		await vi_waitFor(() => children.length === 1);

		await engine.steer(1, "Wrap up and report now.");
		expect(children[0].steers).toEqual(["Wrap up and report now."]);
		expect(engine.active?.activities.some((a) => a.kind === "note" && a.label === "Steered: Wrap up and report now.")).toBe(true);

		children[0].release();
		expect((await run).status).toBe("done");
	});

	it("throws when no step is running", async () => {
		const { engine } = makeEngine();
		await expect(engine.steer(1, "anything")).rejects.toThrow(/not running/);
	});

	it("throws when the ref is a different step than the running one", async () => {
		const { engine } = makeEngine({ autoRelease: false });
		void engine.runStep(1);
		await vi_waitFor(() => engine.active !== undefined);
		await expect(engine.steer(2, "wrong step")).rejects.toThrow(/is not the running step/);
	});

	it("throws a clear error for a factory without steer support", async () => {
		const plan = new PlanStore();
		plan.setPlan("Goal", [{ title: "Step one", task: "Do it" }]);
		const child = new FakeChild({ autoRelease: false });
		const steerless = child as unknown as { steer?: (m: string) => Promise<void> };
		const savedSteer = steerless.steer;
		steerless.steer = undefined;
		const engine = new StepEngine({ plan, createChild: async () => child });
		const run = engine.runStep(1);
		await vi_waitFor(() => engine.active !== undefined);
		await expect(engine.steer(1, "hello")).rejects.toThrow(/does not support steering/);
		steerless.steer = savedSteer;
		child.release();
		await run;
	});

	it("rejects an empty steering message", async () => {
		const { engine } = makeEngine();
		await expect(engine.steer(1, "   ")).rejects.toThrow(/must not be empty/);
	});
});

describe("step kinds (2.2)", () => {
	/** Engine whose createChild records the CreateChildOptions it receives. */
	function makeKindEngine(kind: "work" | "review" | "research") {
		const plan = new PlanStore();
		plan.setPlan("Goal", [
			{ title: "Build", task: "Do it", kind: "work" },
			{ title: "Review pass", task: "Review it", kind: "review" },
			{ title: "Research pass", task: "Research it", kind: "research" },
		]);
		const options: import("../src/child/types.ts").CreateChildOptions[] = [];
		const children: FakeChild[] = [];
		const engine = new StepEngine({
			plan,
			createChild: async (opts) => {
				options.push(opts);
				const child = new FakeChild();
				children.push(child);
				return child;
			},
		});
		return { engine, plan, options, children };
	}

	it("review steps hand the child the read-only tool default and the reviewer prompt", async () => {
		const { engine, options, children } = makeKindEngine("review");
		await engine.runStep(2);
		expect(options[0].tools).toEqual(["read", "grep", "find", "ls", "bash"]);
		const prompt = children[0].prompts[0];
		expect(prompt).toContain("## Role: reviewer");
		expect(prompt).toContain("Verdict: pass");
		// The plan overview shows the kind badge.
		expect(prompt).toContain("[running] s2: Review pass [review]");
	});

	it("research steps get read+web tools without bash", async () => {
		const { engine, options, children } = makeKindEngine("research");
		await engine.runStep(3);
		expect(options[0].tools).toEqual(["read", "ls", "find", "grep", "web_search", "web_fetch"]);
		expect(options[0].tools).not.toContain("bash");
		expect(children[0].prompts[0]).toContain("## Role: researcher");
	});

	it("work steps keep pi's default tool selection (no allowlist)", async () => {
		const { engine, options } = makeKindEngine("work");
		await engine.runStep(1);
		expect(options[0].tools).toBeUndefined();
	});

	it("an explicit per-run tools allowlist overrides the kind default", async () => {
		const { engine, options } = makeKindEngine("review");
		await engine.runStep(2, { tools: ["read", "bash"] });
		expect(options[0].tools).toEqual(["read", "bash"]);
	});

	it("resetStepResult drops the cached report so later handoffs stay fresh", async () => {
		const { engine, children } = makeEngine();
		await engine.runStep(1); // s1 done → its report is cached for the handoff
		await engine.runStep(2);
		expect(children[1].prompts[0]).toContain("Results of previous steps");

		engine.resetStepResult("s1");
		await engine.runStep(2); // s2 depends on s1; cache gone → no stale section
		expect(children[2].prompts[0]).not.toContain("Results of previous steps");
	});
});

describe("per-step config + agent types (1.5/2.4)", () => {
	/** Engine over a one-step plan with the given step input; records CreateChildOptions. */
	function makeConfigEngine(
		stepInput: Record<string, unknown>,
		engineDeps: Record<string, unknown> = {},
	) {
		const plan = new PlanStore();
		plan.setPlan("Goal", [{ title: "Do it", task: "Do the thing", ...stepInput } as never]);
		const options: import("../src/child/types.ts").CreateChildOptions[] = [];
		const children: FakeChild[] = [];
		const engine = new StepEngine({
			plan,
			createChild: async (opts) => {
				options.push(opts);
				const child = new FakeChild();
				children.push(child);
				return child;
			},
			...engineDeps,
		} as ConstructorParameters<typeof StepEngine>[0]);
		return { engine, plan, options, children };
	}

	/** Write <root>/.pi/agents/<name>.md and return the root. */
	function withAgentFile(root: string, name: string, content: string): string {
		const agentsDir = join(root, ".pi", "agents");
		mkdirSync(agentsDir, { recursive: true });
		writeFileSync(join(agentsDir, `${name}.md`), content, "utf-8");
		return root;
	}

	it("passes the engine defaults through when nothing overrides", async () => {
		const root = mkdtempSync(join(tmpdir(), "substeps-cfg-"));
		const { engine, options } = makeConfigEngine({ title: "Do it", task: "Do the thing" }, { model: "default-model", thinkingLevel: "low", cwd: root });
		await engine.runStep(1);
		expect(options[0].model).toBe("default-model");
		expect(options[0].thinkingLevel).toBe("low");
		expect(options[0].cwd).toBe(root);
		expect(options[0].systemPrompt).toBeUndefined();
	});

	it("plan step fields beat engine defaults (model, thinking, tools, cwd)", async () => {
		const root = mkdtempSync(join(tmpdir(), "substeps-cfg-"));
		const { engine, options } = makeConfigEngine(
			{ title: "Do it", task: "Do the thing", model: "step-model", thinking: "high", tools: ["read"] },
			{ model: "default-model", thinkingLevel: "low", cwd: root },
		);
		await engine.runStep(1);
		expect(options[0].model).toBe("step-model");
		expect(options[0].thinkingLevel).toBe("high");
		expect(options[0].tools).toEqual(["read"]);
		expect(options[0].cwd).toBe(root);
	});

	it("run params beat plan step fields (full precedence chain)", async () => {
		const root = mkdtempSync(join(tmpdir(), "substeps-cfg-"));
		const { engine, options } = makeConfigEngine({ title: "Do it", task: "Do the thing", model: "step-model", thinking: "high" }, { model: "default-model" });
		await engine.runStep(1, { model: "run-model", thinking: "medium", tools: ["bash"], cwd: root });
		expect(options[0].model).toBe("run-model");
		expect(options[0].thinkingLevel).toBe("medium");
		expect(options[0].tools).toEqual(["bash"]);
		expect(options[0].cwd).toBe(root);
	});

	it("agent fields sit between step fields and engine defaults", async () => {
		const root = withAgentFile(
			mkdtempSync(join(tmpdir(), "substeps-agent-")),
			"reviewer",
			"---\nname: reviewer\nmodel: agent-model\nthinking: xhigh\ntools: read, grep\n---\nAgent system prompt.\n",
		);
		// Agent beats engine default ...
		const a = makeConfigEngine({ title: "Review", task: "Review it", agent: "reviewer" }, { model: "default-model", thinkingLevel: "low", cwd: root });
		await a.engine.runStep(1);
		expect(a.options[0].model).toBe("agent-model");
		expect(a.options[0].thinkingLevel).toBe("xhigh");
		expect(a.options[0].tools).toEqual(["read", "grep"]);

		// ... but a plan step field beats the agent.
		const b = makeConfigEngine({ title: "Review", task: "Review it", agent: "reviewer", model: "step-model" }, { cwd: root });
		await b.engine.runStep(1);
		expect(b.options[0].model).toBe("step-model");
		// tools fall through to the agent (step has none).
		expect(b.options[0].tools).toEqual(["read", "grep"]);
	});

	it("installs the agent system prompt and orients the prompt", async () => {
		const root = withAgentFile(
			mkdtempSync(join(tmpdir(), "substeps-agent-")),
			"reviewer",
			"---\nname: reviewer\ndescription: Reviews against the goal\n---\nYou are a meticulous reviewer.\n",
		);
		const { engine, options, children } = makeConfigEngine({ title: "Review", task: "Review it", agent: "reviewer" }, { cwd: root });
		await engine.runStep(1);
		expect(options[0].systemPrompt).toBe("You are a meticulous reviewer.");
		expect(children[0].prompts[0]).toContain("## Agent: reviewer");
		expect(children[0].prompts[0]).toContain("Reviews against the goal");
	});

	it("an agent without a body keeps the built-in prompt (no system prompt)", async () => {
		const root = withAgentFile(mkdtempSync(join(tmpdir(), "substeps-agent-")), "plain", "---\nname: plain\nmodel: m\n---\n");
		const { engine, options, children } = makeConfigEngine({ title: "Do it", task: "Do the thing", agent: "plain" }, { cwd: root });
		await engine.runStep(1);
		expect(options[0].model).toBe("m");
		expect(options[0].systemPrompt).toBeUndefined();
		expect(children[0].prompts[0]).toContain("## Agent: plain");
	});

	it("agent tools yield to the kind default order: run > step > agent > kind", async () => {
		const root = withAgentFile(mkdtempSync(join(tmpdir(), "substeps-agent-")), "worker", "---\nname: worker\ntools: read\n---\n");
		// Agent on a review step: agent tools beat the kind default.
		const a = makeConfigEngine({ title: "Review", task: "Review it", kind: "review", agent: "worker" }, { cwd: root });
		await a.engine.runStep(1);
		expect(a.options[0].tools).toEqual(["read"]);
		// No agent, review kind: the kind default applies.
		const b = makeConfigEngine({ title: "Review", task: "Review it", kind: "review" }, {});
		await b.engine.runStep(1);
		expect(b.options[0].tools).toEqual(["read", "grep", "find", "ls", "bash"]);
	});

	it("an agent named on the step but missing on disk rejects before the spawn, with a clear error", async () => {
		const { engine, options, plan } = makeConfigEngine({ title: "Do it", task: "Do the thing", agent: "ghost" }, { cwd: mkdtempSync(join(tmpdir(), "substeps-agent-")) });
		// Pre-spawn rejection: no attempt consumed, step stays pending, tool result carries the message.
		await expect(engine.runStep(1)).rejects.toThrow('names agent "ghost"');
		await expect(engine.runStep(1)).rejects.toThrow(".pi/agents/ghost.md");
		expect(plan.step("s1")?.status).toBe("pending");
		expect(plan.step("s1")?.attempts).toBe(0);
		expect(options).toHaveLength(0);
	});

	it("resolveAgent searches from the step's cwd (run param cwd)", async () => {
		const root = withAgentFile(mkdtempSync(join(tmpdir(), "substeps-agent-")), "elsewhere", "---\nname: elsewhere\nmodel: found\n---\n");
		const other = mkdtempSync(join(tmpdir(), "substeps-other-"));
		const { engine, options } = makeConfigEngine({ title: "Do it", task: "Do the thing", agent: "elsewhere" }, { cwd: other });
		await engine.runStep(1, { cwd: root });
		expect(options[0].model).toBe("found");
	});
});

describe("runSequence — auto-advance loop (1.6)", () => {
	function makeSeqEngine(
		stepCount = 3,
		opts: { failChild?: (index: number) => boolean; autoRelease?: boolean; resultsDir?: string } = {},
	) {
		const plan = new PlanStore();
		plan.setPlan(
			"Seq goal",
			Array.from({ length: stepCount }, (_, i) => ({ title: `Step ${i + 1}`, task: `Do thing ${i + 1}` })),
		);
		const children: FakeChild[] = [];
		const createChild: ChildFactory = async () => {
			const child = new FakeChild({ autoRelease: opts.autoRelease });
			const index = children.length;
			if (opts.failChild?.(index)) child.failWith = new Error(`boom ${index}`);
			children.push(child);
			return child;
		};
		const engine = new StepEngine({
			plan,
			createChild,
			...(opts.resultsDir ? { resultsDir: opts.resultsDir, getSessionId: () => "seqsession" } : {}),
		});
		return { engine, plan, children };
	}

	it("review:none runs the whole range in plan order, one child per step", async () => {
		const { engine, plan, children } = makeSeqEngine(3);
		const result = await engine.runSequence({ review: "none" });

		expect(result.review).toBe("none");
		expect(result.outcomes.map((o) => o.stepId)).toEqual(["s1", "s2", "s3"]);
		expect(result.outcomes.every((o) => o.status === "done")).toBe(true);
		expect(result.stoppedAt).toBeUndefined();
		expect(children).toHaveLength(3);
		expect(plan.getPlan()!.steps.every((s) => s.status === "done")).toBe(true);
		// Each child got its own step prompt; later steps carry the handoff.
		expect(children[0].prompts[0]).toContain("# Subagent step 1/3");
		expect(children[0].prompts[0]).toContain("Do thing 1");
		expect(children[1].prompts[0]).toContain("# Subagent step 2/3");
		expect(children[1].prompts[0]).toContain("Results of previous steps");
	});

	it("review:none breaks on the first failed step (later steps stay pending)", async () => {
		const { engine, plan, children } = makeSeqEngine(3, { failChild: (i) => i === 1 });
		const result = await engine.runSequence({ review: "none" });

		expect(result.outcomes).toHaveLength(2);
		expect(result.outcomes[0].status).toBe("done");
		expect(result.outcomes[1]).toMatchObject({ stepId: "s2", status: "error" });
		expect(result.outcomes[1].error).toContain("boom 1");
		expect(result.stoppedAt).toEqual({ stepId: "s2", reason: "error" });
		expect(children).toHaveLength(2);
		expect(plan.step("s3")?.status).toBe("pending");
	});

	it("the default `from` skips settled steps; a re-run over a done plan is empty", async () => {
		const { engine } = makeSeqEngine(2);
		await engine.runStep(1);
		const result = await engine.runSequence({ review: "none" });
		expect(result.outcomes.map((o) => o.stepId)).toEqual(["s2"]);
		const again = await engine.runSequence({ review: "none" });
		expect(again.outcomes).toEqual([]);
	});

	it("from/until bound the range; unknown refs and inverted ranges fail clearly", async () => {
		const { engine, children } = makeSeqEngine(4);
		const result = await engine.runSequence({ from: 2, until: 3, review: "none" });
		expect(result.outcomes.map((o) => o.stepId)).toEqual(["s2", "s3"]);
		expect(children).toHaveLength(2);

		await expect(engine.runSequence({ from: "s9" })).rejects.toThrow('unknown step "s9"');
		await expect(engine.runSequence({ from: 3, until: 2 })).rejects.toThrow("empty range");
	});

	it("review:parent runs exactly ONE step per call and reports the next step", async () => {
		const { engine, plan } = makeSeqEngine(3);
		const first = await engine.runSequence({ review: "parent" });
		expect(first.outcomes).toHaveLength(1);
		expect(first.single?.stepId).toBe("s1");
		expect(first.single?.status).toBe("done");
		expect(first.next).toBe("s2");

		const second = await engine.runSequence({ review: "parent" });
		expect(second.single?.stepId).toBe("s2");
		expect(second.next).toBe("s3");

		const third = await engine.runSequence({ review: "parent" });
		expect(third.single?.stepId).toBe("s3");
		expect(third.next).toBeUndefined();
		expect(plan.getPlan()!.steps.every((s) => s.status === "done")).toBe(true);

		const fourth = await engine.runSequence({ review: "parent" });
		expect(fourth.outcomes).toEqual([]);
		expect(fourth.single).toBeUndefined();
	});

	it("review:parent reports a failed step and its stoppedAt", async () => {
		const { engine } = makeSeqEngine(2, { failChild: (i) => i === 0 });
		const result = await engine.runSequence({ review: "parent" });
		expect(result.single?.status).toBe("error");
		expect(result.stoppedAt).toEqual({ stepId: "s1", reason: "error" });
		expect(result.next).toBe("s2");
	});

	it("review:agent gates every worker: worker settles → reviewer child → next worker", async () => {
		const { engine, children } = makeSeqEngine(2);
		const result = await engine.runSequence({ review: "agent" });

		// 2 workers + 2 reviewers, in strict alternation.
		expect(children).toHaveLength(4);
		expect(children[0].prompts[0]).toContain("# Subagent step 1/2");
		expect(children[1].prompts[0]).toContain("# Review of substep 1/2");
		expect(children[2].prompts[0]).toContain("# Subagent step 2/2");
		expect(children[3].prompts[0]).toContain("# Review of substep 2/2");
		// The reviewer sees the worker's report + verdict contract.
		expect(children[1].prompts[0]).toContain("Fake final report.");
		expect(children[1].prompts[0]).toContain("Verdict: pass");
		expect(result.outcomes.map((o) => o.stepId)).toEqual(["s1", "s2"]);
		for (const outcome of result.outcomes) {
			expect(outcome.status).toBe("done");
			expect(outcome.review?.status).toBe("done");
			expect(outcome.review?.textPreview).toContain("Fake final report.");
		}
	});

	it("review:agent persists a durable reviewer artifact per gated step", async () => {
		const resultsDir = mkdtempSync(join(tmpdir(), "substeps-seq-results-"));
		const { engine } = makeSeqEngine(2, { resultsDir });
		const result = await engine.runSequence({ review: "agent" });

		for (const outcome of result.outcomes) {
			const path = outcome.review?.artifactPath;
			expect(path).toBe(join(resultsDir, "seqsession", `${outcome.stepId}-review.md`));
			expect(existsSync(path!)).toBe(true);
			const content = readFileSync(path!, "utf8");
			expect(content).toContain(`# Substeps review result: ${outcome.stepId}`);
			expect(content).toContain("- review: true");
			expect(content).toContain("Fake final report.");
		}
		// Worker artifacts and review artifacts coexist in the session dir.
		const names = readdirSync(join(resultsDir, "seqsession")).sort();
		expect(names).toEqual(["s1-1.md", "s1-review.md", "s2-1.md", "s2-review.md"]);
	});

	it("review:agent skips the reviewer when the worker failed, and stops the sequence", async () => {
		const { engine, children } = makeSeqEngine(3, { failChild: (i) => i === 2 });
		const result = await engine.runSequence({ review: "agent" });

		// w1(0), r1(1), w2(2, fails) — no reviewer for the failed worker.
		expect(children).toHaveLength(3);
		expect(children[1].prompts[0]).toContain("# Review of substep 1/3");
		expect(result.outcomes.map((o) => o.status)).toEqual(["done", "error"]);
		expect(result.outcomes[0].review?.status).toBe("done");
		expect(result.outcomes[1].review).toBeUndefined();
		expect(result.stoppedAt).toEqual({ stepId: "s2", reason: "error" });
	});

	it("review:agent stops the sequence when a reviewer fails (gating)", async () => {
		const { engine, children } = makeSeqEngine(3, { failChild: (i) => i === 1 });
		const result = await engine.runSequence({ review: "agent" });

		// w1(0), r1(1, fails) — s2/s3 never run.
		expect(children).toHaveLength(2);
		expect(result.outcomes).toHaveLength(1);
		expect(result.outcomes[0].review?.status).toBe("error");
		expect(result.stoppedAt).toEqual({ stepId: "s1", reason: "review" });
	});

	it("the single-active guard covers a sequence in flight", async () => {
		const { engine } = makeSeqEngine(3, { autoRelease: false });
		const step = engine.runStep(1);
		await Promise.resolve(); // let the child spawn + gate stay pending
		await expect(engine.runSequence({ review: "none" })).rejects.toThrow("still running");
		// Release the gate so the run settles.
		await engine.abortActive();
		await step;
	});
});

describe("structured output contracts (2.3)", () => {
	/** Engine over a one-step plan; each spawned child returns the next scripted text. */
	function makeContractEngine(stepInput: Record<string, unknown>, texts: string[], opts: { hold?: boolean } = {}) {
		const plan = new PlanStore();
		plan.setPlan("Goal", [{ title: "Do it", task: "Do the thing", ...stepInput } as never]);
		const children: FakeChild[] = [];
		let spawned = 0;
		const engine = new StepEngine({
			plan,
			createChild: async () => {
				const child = new FakeChild({ autoRelease: !opts.hold });
				child.text = texts[Math.min(spawned, texts.length - 1)];
				spawned += 1;
				children.push(child);
				return child;
			},
		});
		return { engine, plan, children };
	}

	const jsonContract = { format: "json", schema: { required: ["summary", "files"] } };
	const validJson = '{"summary": "done", "files": ["a.ts"]}';
	const badJson = '{"summary": "done"}';

	it("embeds the contract in the prompt and validates a conforming report", async () => {
		const { engine, children } = makeContractEngine({ output: jsonContract }, [validJson]);
		const result = await engine.runStep(1);
		expect(result.status).toBe("done");
		expect(result.attempt).toBe(1);
		expect(result.outputViolations).toBeUndefined();
		expect(children).toHaveLength(1);
		const prompt = children[0].prompts[0];
		expect(prompt).toContain("## Output contract (validated)");
		expect(prompt).toContain('"summary", "files"');
		expect(prompt).toContain("Produce the report as JSON");
	});

	it("retries once with the validation error as feedback, then settles", async () => {
		const { engine, plan, children } = makeContractEngine({ output: jsonContract }, [badJson, validJson]);
		const result = await engine.runStep(1);
		expect(result.status).toBe("done");
		expect(result.attempt).toBe(2);
		expect(plan.step("s1")!.attempts).toBe(2);
		expect(result.outputViolations).toBeUndefined();
		expect(children).toHaveLength(2);
		// The retry prompt carries the contract + the violation feedback.
		const prompt = children[1].prompts[0];
		expect(prompt).toContain("## Output contract (validated)");
		expect(prompt).toContain("Output contract violated (attempt 1)");
		expect(prompt).toContain('missing the required key "files"');
		expect(prompt).toContain("do not redo the work itself");
		// The retry attempt's own trace still records its prompt + settle.
		expect(result.activities.some((a) => a.kind === "note" && a.label.startsWith("Prompt sent"))).toBe(true);
	});

	it("a second violation marks the violation on the result (no third attempt)", async () => {
		const { engine, plan, children } = makeContractEngine({ output: jsonContract }, [badJson, "not json at all"]);
		const result = await engine.runStep(1);
		expect(result.status).toBe("done");
		expect(result.attempt).toBe(2);
		expect(plan.step("s1")!.attempts).toBe(2);
		expect(children).toHaveLength(2);
		expect(result.outputViolations).toEqual(["The final message is not a valid JSON document (the final message does not parse as JSON). It must be a single JSON object."]);
	});

	it("accepts a fenced ```json block as a conforming report", async () => {
		const { engine, children } = makeContractEngine({ output: jsonContract }, [`Sure:\n\`\`\`json\n${validJson}\n\`\`\``]);
		const result = await engine.runStep(1);
		expect(result.status).toBe("done");
		expect(result.outputViolations).toBeUndefined();
		expect(children).toHaveLength(1);
	});

	it("review kinds get the implicit verdict contract (2.2)", async () => {
		const goodVerdict = "Verdict: pass\n\n## Issues\n\nnone\n";
		// Violating report first, then a conforming one.
		const { engine, children } = makeContractEngine({ kind: "review" }, ["Fake final report.", goodVerdict]);
		const result = await engine.runStep(1);
		expect(result.status).toBe("done");
		expect(result.attempt).toBe(2);
		expect(children).toHaveLength(2);
		const prompt = children[0].prompts[0];
		expect(prompt).toContain("## Output contract (validated)");
		expect(prompt).toContain("Verdict: pass");
		expect(children[1].prompts[0]).toContain("first non-empty line must be the verdict");
	});

	it("a review step whose report already conforms needs no retry", async () => {
		const { engine, children } = makeContractEngine({ kind: "review" }, ["Verdict: fail\n\n## Issues\n\n1. src/a.ts — bug (high)"]);
		const result = await engine.runStep(1);
		expect(result.status).toBe("done");
		expect(result.attempt).toBe(1);
		expect(children).toHaveLength(1);
	});

	it("an aborted run skips the contract check (no retry)", async () => {
		const { engine, children } = makeContractEngine({ output: jsonContract }, [badJson, validJson], { hold: true });
		const controller = new AbortController();
		const run = engine.runStep(1, { signal: controller.signal });
		await vi_waitFor(() => children.length === 1);
		controller.abort();
		await vi_waitFor(() => children[0].aborted > 0);
		children[0].release();
		const result = await run;
		expect(result.status).toBe("aborted");
		expect(result.outputViolations).toBeUndefined();
		expect(children).toHaveLength(1);
	});

	it("no automatic retry when the attempt cap is already reached", async () => {
		const { engine, plan, children } = makeContractEngine({ output: jsonContract }, [badJson, validJson]);
		// Pre-consume one attempt so the violation lands on the cap (3).
		plan.step("s1")!.attempts = 2;
		const result = await engine.runStep(1);
		expect(result.status).toBe("done");
		expect(result.attempt).toBe(3);
		expect(children).toHaveLength(1);
		expect(result.outputViolations).toHaveLength(1);
		expect(result.outputViolations![0]).toContain('missing the required key "files"');
	});

	it("a declared contract on a work step beats the (absent) implicit one", async () => {
		const { engine, children } = makeContractEngine({ kind: "work", output: jsonContract }, [validJson]);
		const result = await engine.runStep(1);
		expect(result.status).toBe("done");
		expect(children[0].prompts[0]).toContain('"summary", "files"');
		expect(children[0].prompts[0]).not.toContain("## Output contract (validated)\n\nYour final message is machine-checked against this contract; a violation triggers\none automatic retry with the validation error as feedback:\n\n- FIRST line");
	});
});

describe("usage accounting (3.5)", () => {
	/** A message_end event carrying assistant usage (what pi's children stream). */
	function usageEvent(input: number, output: number, cost: number): ChildEvent {
		return {
			type: "message_end",
			message: {
				role: "assistant",
				usage: { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost: { total: cost } },
			},
		};
	}

	it("sums message_end usage onto the step result", async () => {
		const { engine } = makeEngine({
			script: (emit) => {
				emit(usageEvent(1000, 250, 0.01));
				emit(usageEvent(2000, 500, 0.02));
			},
		});
		const result = await engine.runStep(1);
		expect(result.usage).toEqual({ input: 3000, output: 750, cacheRead: 0, cacheWrite: 0, totalTokens: 3750, cost: 0.03, messages: 2 });
	});

	it("leaves usage absent when the child emits none", async () => {
		const { engine } = makeEngine();
		const result = await engine.runStep(1);
		expect(result.usage).toBeUndefined();
		expect(engine.usageReport().plan.messages).toBe(0);
	});

	it("rolls usage across retries and steps into usageReport()", async () => {
		// Every child emits one usage message; the failed attempt's usage counts too.
		const { engine, children } = makeEngine({ autoRelease: false, script: (emit) => emit(usageEvent(100, 50, 0.001)) });
		// Attempt 1: fails after emitting usage.
		const first = engine.runStep(1);
		await vi_waitFor(() => children.length === 1);
		children[0].failWith = new Error("boom");
		children[0].release();
		expect((await first).status).toBe("error");

		// Retry: succeeds with its own usage.
		const second = engine.runStep(1, { retry: true });
		await vi_waitFor(() => children.length === 2);
		children[1].release();
		const retried = await second;
		expect(retried.usage).toEqual({ input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: 0.001, messages: 1 });

		// Second step runs too.
		const third = engine.runStep(2);
		await vi_waitFor(() => children.length === 3);
		children[2].release();
		await third;

		const report = engine.usageReport();
		// s1: failed attempt + successful retry both count.
		expect(report.steps.s1).toEqual({ input: 200, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 300, cost: 0.002, messages: 2 });
		expect(report.steps.s2).toEqual({ input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: 0.001, messages: 1 });
		expect(report.plan).toEqual({ input: 300, output: 150, cacheRead: 0, cacheWrite: 0, totalTokens: 450, cost: 0.003, messages: 3 });
	});

	it("resets step usage with resetStepResult", async () => {
		const { engine } = makeEngine({ script: (emit) => emit(usageEvent(100, 50, 0.001)) });
		await engine.runStep(1);
		engine.resetStepResult("s1");
		expect(engine.usageReport().steps.s1).toBeUndefined();
		expect(engine.usageReport().plan.messages).toBe(0);
	});

	it("sequence results carry per-outcome usage and a totalUsage sum", async () => {
		const { engine } = makeEngine({
			script: (emit) => {
				emit(usageEvent(100, 40, 0.001));
				emit(usageEvent(60, 20, 0.0005));
			},
		});
		const result = await engine.runSequence({ review: "none" });
		expect(result.outcomes).toHaveLength(2);
		expect(result.outcomes[0].usage?.messages).toBe(2);
		expect(result.totalUsage).toEqual({ input: 320, output: 120, cacheRead: 0, cacheWrite: 0, totalTokens: 440, cost: 0.003, messages: 4 });
	});
});
