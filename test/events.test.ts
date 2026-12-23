/**
 * Event bus tests (PLAN.md 3.6): the payload builder + bus wrapper (unit),
 * the engine's started/updated/settled emissions with a fake child, the
 * reviewer gate, and the pi.events wiring through the extension.
 */

import { describe, expect, it } from "vitest";
import type { ChildEvent, ChildFactory, ChildHandle } from "../src/child/types.ts";
import { StepEngine } from "../src/engine.ts";
import {
	SUBSTEPS_EVENT_CHANNELS,
	SUBSTEPS_EVENT_RUN_SETTLED,
	SUBSTEPS_EVENT_RUN_STARTED,
	SUBSTEPS_EVENT_RUN_UPDATED,
	createSubstepsEventBus,
	recordingBus,
	runEventPayload,
	type SubstepsRunEvent,
} from "../src/events.ts";
import { PlanStore } from "../src/plan.ts";
import { makeExtension } from "./helpers/fake-child.ts";
import { fakeCtx } from "./helpers/mock-pi.ts";

/** Fake child: scripted events inside prompt(), then settles (canned report). */
class FakeChild implements ChildHandle {
	prompts: string[] = [];
	text = "Fake final report.";
	failWith?: Error;
	script: (emit: (event: ChildEvent) => void) => void = () => {};
	#listeners = new Set<(event: ChildEvent) => void>();

	prompt(text: string): Promise<void> {
		this.prompts.push(text);
		for (const emit of this.#listeners) this.script(emit);
		if (this.failWith) throw this.failWith;
		return Promise.resolve();
	}
	async abort(): Promise<void> {}
	getLastAssistantText(): string | undefined {
		return this.text;
	}
	subscribe(listener: (event: ChildEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}
	dispose(): void {}
}

/** A message_end event carrying assistant usage (what pi's children stream). */
function usageEvent(input: number, output: number, cost: number): ChildEvent {
	return {
		type: "message_end",
		message: { role: "assistant", usage: { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost: { total: cost } } },
	};
}

function makeEngine(script?: (emit: (e: ChildEvent) => void) => void, extraDeps: Record<string, unknown> = {}) {
	const plan = new PlanStore();
	plan.setPlan("Bus goal", [
		{ title: "Step one", task: "Do the first thing" },
		{ title: "Step two", task: "Do the second thing" },
	]);
	const bus = recordingBus();
	const children: FakeChild[] = [];
	const createChild: ChildFactory = async () => {
		const child = new FakeChild();
		if (script) child.script = script;
		children.push(child);
		return child;
	};
	const engine = new StepEngine({ plan, createChild, events: bus, ...extraDeps });
	return { engine, plan, bus, children };
}

const channels = (bus: ReturnType<typeof recordingBus>): string[] => bus.events.map((e) => e.channel);

describe("events.ts (unit)", () => {
	it("names the three channels", () => {
		expect(SUBSTEPS_EVENT_CHANNELS).toEqual(["substeps:run_started", "substeps:run_updated", "substeps:run_settled"]);
		expect(SUBSTEPS_EVENT_RUN_STARTED).toBe("substeps:run_started");
		expect(SUBSTEPS_EVENT_RUN_UPDATED).toBe("substeps:run_updated");
		expect(SUBSTEPS_EVENT_RUN_SETTLED).toBe("substeps:run_settled");
	});

	it("runEventPayload snapshots a handle", () => {
		const payload = runEventPayload({
			stepId: "s1",
			stepTitle: "Step one",
			task: "Do it",
			status: "done",
			activities: [{ at: 1, kind: "note", label: "Prompt sent" }, { at: 2, kind: "note", label: "Finished" }],
			startedAt: 1000,
			endedAt: 2500,
			revision: 7,
			attempt: 2,
			stopReason: "idle",
			error: "boom",
			usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: 0.01, messages: 1 },
			childPid: 4242,
		});
		expect(payload).toEqual({
			stepId: "s1",
			stepTitle: "Step one",
			status: "done",
			revision: 7,
			startedAt: 1000,
			attempt: 2,
			endedAt: 2500,
			durationMs: 1500,
			stopReason: "idle",
			error: "boom",
			usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: 0.01, messages: 1 },
			activityCount: 2,
			lastActivity: "Finished",
			childPid: 4242,
		});
	});

	it("runEventPayload omits optional fields and never aliases usage", () => {
		const usage = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: 0, messages: 1 };
		const payload = runEventPayload({
			stepId: "s1",
			stepTitle: "T",
			task: "task",
			status: "running",
			activities: [],
			startedAt: 10,
			revision: 0,
			usage,
		});
		expect(payload.durationMs).toBeUndefined();
		expect(payload.attempt).toBeUndefined();
		expect(payload.error).toBeUndefined();
		expect(payload.lastActivity).toBeUndefined();
		expect(payload.activityCount).toBe(0);
		expect(payload.usage).toEqual(usage);
		expect(payload.usage).not.toBe(usage);
	});

	it("createSubstepsEventBus maps each method onto its channel", () => {
		const emitted: Array<{ channel: string; data: unknown }> = [];
		const bus = createSubstepsEventBus({ emit: (channel, data) => emitted.push({ channel, data }) });
		expect(bus).toBeDefined();
		const event = { stepId: "s1", stepTitle: "T", status: "running", revision: 0, startedAt: 1, activityCount: 0 } as SubstepsRunEvent;
		bus!.runStarted(event);
		bus!.runUpdated(event);
		bus!.runSettled(event);
		expect(emitted.map((e) => e.channel)).toEqual([...SUBSTEPS_EVENT_CHANNELS]);
		expect(emitted.every((e) => e.data === event)).toBe(true);
	});

	it("createSubstepsEventBus returns undefined without an emitter", () => {
		expect(createSubstepsEventBus(undefined)).toBeUndefined();
		expect(createSubstepsEventBus({} as never)).toBeUndefined();
	});
});

describe("StepEngine bus emissions (3.6)", () => {
	it("emits started once, updated while live, settled once for a done run", async () => {
		const { engine, bus } = makeEngine((emit) => {
			emit({ type: "tool_execution_start", toolName: "bash" });
			emit({ type: "tool_execution_end", toolName: "bash", isError: false });
			emit({ type: "turn_end" });
		});
		const result = await engine.runStep(1);

		expect(result.status).toBe("done");
		const ch = channels(bus);
		expect(ch.filter((c) => c === SUBSTEPS_EVENT_RUN_STARTED)).toHaveLength(1);
		expect(ch.filter((c) => c === SUBSTEPS_EVENT_RUN_SETTLED)).toHaveLength(1);
		expect(ch.filter((c) => c === SUBSTEPS_EVENT_RUN_UPDATED).length).toBeGreaterThan(0);
		// Order: started first, settled last.
		expect(ch[0]).toBe(SUBSTEPS_EVENT_RUN_STARTED);
		expect(ch[ch.length - 1]).toBe(SUBSTEPS_EVENT_RUN_SETTLED);
	});

	it("the started payload describes the live run, the settled one carries the final state", async () => {
		const { engine, bus } = makeEngine((emit) => emit(usageEvent(100, 50, 0.01)));
		await engine.runStep("s1");

		const started = bus.events.find((e) => e.channel === SUBSTEPS_EVENT_RUN_STARTED)!;
		expect(started.event).toMatchObject({ stepId: "s1", stepTitle: "Step one", status: "running" });
		expect(started.event.durationMs).toBeUndefined();

		const settled = bus.events.find((e) => e.channel === SUBSTEPS_EVENT_RUN_SETTLED)!;
		expect(settled.event.stepId).toBe("s1");
		expect(settled.event.status).toBe("done");
		expect(typeof settled.event.durationMs).toBe("number");
		expect(settled.event.durationMs!).toBeGreaterThanOrEqual(0);
		expect(settled.event.usage).toEqual({ input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: 0.01, messages: 1 });
		expect(settled.event.lastActivity).toBe("Finished");
	});

	it("updated payloads ride the child events with a monotonic revision", async () => {
		const { engine, bus } = makeEngine((emit) => {
			emit({ type: "tool_execution_start", toolName: "bash" });
			emit({ type: "tool_execution_end", toolName: "bash", isError: false });
			emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "a" } });
			emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "b" } });
		});
		await engine.runStep(1);

		const revisions = bus.events.filter((e) => e.channel === SUBSTEPS_EVENT_RUN_UPDATED).map((e) => e.event.revision);
		expect(revisions.length).toBeGreaterThanOrEqual(3);
		for (let i = 1; i < revisions.length; i++) expect(revisions[i]).toBeGreaterThan(revisions[i - 1]!);
	});

	it("settles an error run with status error and the message", async () => {
		const bus = recordingBus();
		const plan = new PlanStore();
		plan.setPlan("Bus goal", [{ title: "Step one", task: "Do the first thing" }]);
		const engine = new StepEngine({
			plan,
			events: bus,
			createChild: async () => {
				const child = new FakeChild();
				child.failWith = new Error("child exploded");
				return child;
			},
		});
		const result = await engine.runStep(1);
		expect(result.status).toBe("error");
		const settled = bus.events.filter((e) => e.channel === SUBSTEPS_EVENT_RUN_SETTLED);
		expect(settled).toHaveLength(1);
		expect(settled[0]!.event.status).toBe("error");
		expect(settled[0]!.event.error).toBe("child exploded");
	});

	it("emits no bus events without a bus", async () => {
		const plan = new PlanStore();
		plan.setPlan("Bus goal", [{ title: "Step one", task: "Do the first thing" }]);
		const engine = new StepEngine({ plan, createChild: async () => new FakeChild() });
		const result = await engine.runStep(1);
		expect(result.status).toBe("done");
	});

	it("a broken bus never breaks the run", async () => {
		const plan = new PlanStore();
		plan.setPlan("Bus goal", [{ title: "Step one", task: "Do the first thing" }]);
		const engine = new StepEngine({
			plan,
			createChild: async () => new FakeChild(),
			events: {
				runStarted: () => {
					throw new Error("bus down");
				},
				runUpdated: () => {
					throw new Error("bus down");
				},
				runSettled: () => {
					throw new Error("bus down");
				},
			},
		});
		const result = await engine.runStep(1);
		expect(result.status).toBe("done");
	});

	it("the reviewer gate emits its own started/settled pair", async () => {
		const plan = new PlanStore();
		plan.setPlan("Bus goal", [{ title: "Step one", task: "Do the first thing" }]);
		const bus = recordingBus();
		const engine = new StepEngine({ plan, createChild: async () => new FakeChild(), events: bus });
		const result = await engine.runSequence({ review: "agent" });

		expect(result.outcomes[0]?.review?.status).toBe("done");
		const pairs = bus.events
			.filter((e) => e.event.stepTitle.endsWith("(review)"))
			.map((e) => ({ channel: e.channel, status: e.event.status }));
		expect(pairs.filter((p) => p.channel === SUBSTEPS_EVENT_RUN_STARTED)).toHaveLength(1);
		const settled = pairs.filter((p) => p.channel === SUBSTEPS_EVENT_RUN_SETTLED);
		expect(settled).toHaveLength(1);
		expect(settled[0]!.status).toBe("done");
		// Worker + reviewer both settle exactly once.
		expect(channels(bus).filter((c) => c === SUBSTEPS_EVENT_RUN_SETTLED)).toHaveLength(2);
	});
});

describe("extension wiring (pi.events)", () => {
	it("wires the engine bus onto pi.events channels", async () => {
		const { tools, busEvents } = makeExtension();
		const { ctx } = fakeCtx();
		await tools.get("substeps_plan")!.definition.execute(
			"tc-plan",
			{ goal: "Ship it", steps: [{ title: "Only step", task: "Do it" }] },
			undefined,
			undefined,
			ctx,
		);
		await tools.get("substeps_step")!.definition.execute("tc-step", { step: 1, watch: false }, undefined, undefined, ctx);

		const chans = busEvents.map((e) => e.channel);
		expect(chans).toContain(SUBSTEPS_EVENT_RUN_STARTED);
		expect(chans).toContain(SUBSTEPS_EVENT_RUN_UPDATED);
		expect(chans.filter((c) => c === SUBSTEPS_EVENT_RUN_SETTLED)).toHaveLength(1);
		const settled = busEvents.find((e) => e.channel === SUBSTEPS_EVENT_RUN_SETTLED)!;
		expect(settled.data).toMatchObject({ stepId: "s1", status: "done" });
	});
});