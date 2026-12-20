import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ChildEvent, ChildFactory, ChildHandle } from "../src/child/types.ts";
import { StepEngine } from "../src/engine.ts";
import { PlanStore } from "../src/plan.ts";
import { HANDOFF_TOTAL_CAP } from "../src/prompt.ts";

/** Fake child: records prompts, emits scripted events, returns canned text. */
class FakeChild implements ChildHandle {
	prompts: string[] = [];
	aborted = 0;
	disposed = 0;
	text = "Fake final report.";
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

function makeEngine(opts?: { autoRelease?: boolean; script?: (emit: (e: ChildEvent) => void) => void }) {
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
	const engine = new StepEngine({ plan, createChild });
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
		await new Promise((resolve) => setTimeout(resolve, 1));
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
