import { describe, expect, it } from "vitest";
import { kindDefaultTools, PlanStore } from "../src/plan.ts";

function makeStore(): PlanStore {
	const store = new PlanStore();
	store.setPlan("Build a feature", [
		{ title: "Scout", task: "Map the codebase" },
		{ title: "Implement", task: "Write the code" },
		{ title: "Review", task: "Review the diff" },
	]);
	return store;
}

describe("PlanStore", () => {
	it("sets a plan with generated ids", () => {
		const store = makeStore();
		const plan = store.getPlan()!;
		expect(plan.goal).toBe("Build a feature");
		expect(plan.steps.map((s) => s.id)).toEqual(["s1", "s2", "s3"]);
		expect(plan.steps.every((s) => s.status === "pending")).toBe(true);
	});

	it("rejects invalid input", () => {
		const store = new PlanStore();
		expect(() => store.setPlan("", [{ title: "a", task: "b" }])).toThrow(/goal/i);
		expect(() => store.setPlan("goal", [])).toThrow(/at least one/);
		expect(() => store.setPlan("goal", [{ title: "", task: "b" }])).toThrow(/title/i);
		expect(() => store.setPlan("goal", [{ title: "a", task: "  " }])).toThrow(/task/i);
	});

	it("resolves steps by id and by 1-based and 0-based number", () => {
		const store = makeStore();
		expect(store.step("s2")?.title).toBe("Implement");
		expect(store.step("S2")?.title).toBe("Implement");
		expect(store.step(2)?.title).toBe("Implement");
		expect(store.step(1)?.title).toBe("Scout");
		// 0 falls through to index 0
		expect(store.step(0)?.title).toBe("Scout");
		expect(store.step("s9")).toBeUndefined();
		expect(store.step(99)).toBeUndefined();
	});

	it("tracks running and finished statuses", () => {
		const store = makeStore();
		store.markRunning(1);
		expect(store.step(1)?.status).toBe("running");
		expect(store.step(1)?.attempts).toBe(1);

		store.markRunning(1);
		expect(store.step(1)?.attempts).toBe(2);

		store.markStatus("s1", "done");
		expect(store.step("s1")?.status).toBe("done");
		expect(store.isFinished()).toBe(false);

		store.markStatus("s2", "done");
		store.markStatus("s3", "error");
		expect(store.isFinished()).toBe(true);
	});

	it("throws on unknown step refs for mutations", () => {
		const store = makeStore();
		expect(() => store.markRunning("nope")).toThrow(/Unknown step/);
	});

	it("finds the next pending step", () => {
		const store = makeStore();
		expect(store.nextPending()?.id).toBe("s1");
		store.markStatus("s1", "done");
		expect(store.nextPending()?.id).toBe("s2");
	});

	it("recovers running steps to pending", () => {
		const store = makeStore();
		store.markRunning(1);
		store.markRunning(2);
		store.recover();
		expect(store.step("s1")?.status).toBe("pending");
		expect(store.step("s2")?.status).toBe("pending");
	});

	it("serializes and restores", () => {
		const store = makeStore();
		store.markRunning(1);
		store.markStatus("s1", "done");
		const json = store.toJSON();

		const restored = PlanStore.restore(json);
		expect(restored.getPlan()?.goal).toBe("Build a feature");
		expect(restored.step("s1")?.status).toBe("done");
		expect(restored.step("s1")?.attempts).toBe(1);
		expect(restored.step("s2")?.status).toBe("pending");
	});

	it("toJSON detaches from live state", () => {
		const store = makeStore();
		const json = store.toJSON();
		store.markStatus("s1", "done");
		expect(json.steps[0].status).toBe("pending");
	});

	it("restore tolerates garbage", () => {
		expect(PlanStore.restore(undefined).getPlan()).toBeUndefined();
		expect(PlanStore.restore({ goal: 42 }).getPlan()).toBeUndefined();
		expect(PlanStore.restore({ goal: "g", steps: [] }).getPlan()).toBeUndefined();
	});
});
describe("dependsOn / effectiveDependencies", () => {
	it("defaults dependsOn to the previous step (first step: none)", () => {
		const store = makeStore();
		const steps = store.getPlan()!.steps;
		expect(steps[0].dependsOn).toEqual([]);
		expect(steps[1].dependsOn).toEqual(["s1"]);
		expect(steps[2].dependsOn).toEqual(["s2"]);
	});

	it("resolves explicit refs (ids and 1-based numbers) and dedupes", () => {
		const store = new PlanStore();
		store.setPlan("g", [
			{ title: "a", task: "a" },
			{ title: "b", task: "b" },
			{ title: "c", task: "c", dependsOn: ["1", "s2", "s1"] },
		]);
		expect(store.step("s3")!.dependsOn).toEqual(["s1", "s2"]);
	});

	it("keeps an explicit empty list (no default to previous)", () => {
		const store = new PlanStore();
		store.setPlan("g", [
			{ title: "a", task: "a" },
			{ title: "b", task: "b", dependsOn: [] },
		]);
		expect(store.step("s2")!.dependsOn).toEqual([]);
		expect(store.effectiveDependencies("s2")).toEqual([]);
	});

	it("rejects unknown and self references", () => {
		const store = new PlanStore();
		expect(() =>
			store.setPlan("g", [
				{ title: "a", task: "a" },
				{ title: "b", task: "b", dependsOn: ["s9"] },
			]),
		).toThrow(/unknown step "s9"/);
		expect(() =>
			store.setPlan("g", [
				{ title: "a", task: "a" },
				{ title: "b", task: "b", dependsOn: ["2"] },
			]),
		).toThrow(/depends on itself/);
	});

	it("effectiveDependencies falls back to the previous step for legacy plans", () => {
		// Legacy persistence: no dependsOn field at all.
		const store = PlanStore.restore({
			goal: "g",
			steps: [
				{ id: "s1", title: "a", task: "a", status: "done", attempts: 1 },
				{ id: "s2", title: "b", task: "b", status: "pending", attempts: 0 },
			],
			createdAt: 1,
			updatedAt: 1,
		});
		expect(store.effectiveDependencies("s1")).toEqual([]);
		expect(store.effectiveDependencies("s2")).toEqual(["s1"]);
		expect(store.effectiveDependencies("nope")).toEqual([]);
	});

	it("serializes and restores dependsOn", () => {
		const store = makeStore();
		const restored = PlanStore.restore(store.toJSON());
		expect(restored.getPlan()!.steps.map((s) => s.dependsOn)).toEqual([[], ["s1"], ["s2"]]);
	});
});

describe("plan editing ops (2.1)", () => {
	it("add appends steps with continuing ids and resolves deps against existing steps", () => {
		const store = makeStore();
		const added = store.add([
			{ title: "Ship", task: "Publish it", dependsOn: ["s2", "1"] },
			{ title: "Celebrate", task: "Party" },
		]);
		expect(added.steps.map((s) => s.id)).toEqual(["s1", "s2", "s3", "s4", "s5"]);
		expect(store.step("s4")!.dependsOn).toEqual(["s2", "s1"]);
		// Default dependsOn for a new step without refs: the plan predecessor.
		expect(store.step("s5")!.dependsOn).toEqual(["s4"]);
		expect(store.getPlan()!.version).toBe(2);
	});

	it("add requires an existing plan and at least one step", () => {
		const store = new PlanStore();
		expect(() => store.add([{ title: "a", task: "b" }])).toThrow(/No plan set/);
		const store2 = makeStore();
		expect(() => store2.add([])).toThrow(/at least one/);
	});

	it("remove keeps survivor ids stable and strips removed ids from dependsOn", () => {
		const store = makeStore();
		store.markStatus("s2", "done");
		const removed = store.remove(["s2"]);
		expect(removed.steps.map((s) => s.id)).toEqual(["s1", "s3"]);
		expect(store.step("s3")!.dependsOn).toEqual([]);
		// Numeric refs still resolve by position after removal.
		expect(store.step(2)!.id).toBe("s3");
		expect(store.getPlan()!.version).toBe(2);
	});

	it("remove rejects unknown refs, empty lists, and the last step", () => {
		const store = makeStore();
		expect(() => store.remove([])).toThrow(/at least one/);
		expect(() => store.remove(["s9"])).toThrow(/Unknown step/);
		expect(() => store.remove(["s1", "s2", 3])).toThrow(/every step/);
	});

	it("reorder permutes steps; ids travel with their step", () => {
		const store = makeStore();
		store.markStatus("s1", "done");
		const reordered = store.reorder([3, 1, 2]);
		expect(reordered.steps.map((s) => s.id)).toEqual(["s3", "s1", "s2"]);
		// Statuses stay attached to their step.
		expect(store.step("s1")!.status).toBe("done");
	});

	it("reorder validates count and duplicates", () => {
		const store = makeStore();
		expect(() => store.reorder([1, 2])).toThrow(/exactly 3/);
		expect(() => store.reorder([1, 1, 2])).toThrow(/more than once/);
		expect(() => store.reorder([1, 2, "s9"])).toThrow(/Unknown step/);
	});

	it("editStep patches fields and reports the result-reset flag", () => {
		const store = makeStore();
		store.markStatus("s1", "done");
		store.markStatus("s2", "pending");

		const done = store.editStep("s1", { title: "Scout v2", kind: "review" });
		expect(done.step.title).toBe("Scout v2");
		expect(done.step.kind).toBe("review");
		expect(done.step.status).toBe("done");
		expect(done.resetResult).toBe(false);

		const pending = store.editStep(2, { task: "New task text" });
		expect(pending.step.task).toBe("New task text");
		expect(pending.resetResult).toBe(true);
	});

	it("editStep validates patch, kind, and dependsOn refs", () => {
		const store = makeStore();
		expect(() => store.editStep("s1", {})).toThrow(/at least one/);
		expect(() => store.editStep("s1", { title: "  " })).toThrow(/title/i);
		expect(() => store.editStep("s1", { task: "" })).toThrow(/task/i);
		expect(() => store.editStep("s1", { kind: "nope" as never })).toThrow(/Unknown step kind/);
		expect(() => store.editStep("s1", { dependsOn: ["s1"] })).toThrow(/depends on itself/);
		expect(() => store.editStep("s1", { dependsOn: ["s9"] })).toThrow(/unknown step/);
		const outcome = store.editStep("s1", { dependsOn: ["3", "s2"] });
		expect(outcome.step.dependsOn).toEqual(["s3", "s2"]);
	});

	it("clear drops the plan and returns a tombstone", () => {
		const store = makeStore();
		const tombstone = store.clear();
		expect(store.getPlan()).toBeUndefined();
		expect(tombstone.steps).toEqual([]);
		expect(tombstone.version).toBe(2);
		// A tombstone restores to no plan; a fresh setPlan restarts at s1.
		expect(PlanStore.restore(tombstone).getPlan()).toBeUndefined();
		store.setPlan("New", [{ title: "A", task: "a" }]);
		expect(store.getPlan()!.steps.map((s) => s.id)).toEqual(["s1"]);
	});

	it("bumps the version on every content mutation (not on status marks)", () => {
		const store = makeStore();
		expect(store.getPlan()!.version).toBe(1);
		store.markRunning(1);
		store.markStatus("s1", "done");
		expect(store.getPlan()!.version).toBe(1);
		store.editStep("s1", { title: "x" });
		expect(store.getPlan()!.version).toBe(2);
	});

	it("adopt restores a snapshot verbatim (ids, statuses, version, counter)", () => {
		const source = makeStore();
		source.remove(["s2"]);
		source.markStatus("s1", "done");
		const snapshot = source.toJSON();

		const target = new PlanStore();
		target.adopt(snapshot);
		expect(target.getPlan()!.steps.map((s) => s.id)).toEqual(["s1", "s3"]);
		expect(target.step("s1")!.status).toBe("done");
		expect(target.getPlan()!.version).toBe(snapshot.version);
		// The id counter continues after the highest existing id (s3 → next is s4).
		target.add([{ title: "E", task: "e" }]);
		expect(target.step("s4")!.title).toBe("E");
		expect(() => target.adopt({ goal: "g", steps: [], createdAt: 1, updatedAt: 1 })).toThrow(/without steps/);
	});

	it("serializes and restores kinds and version", () => {
		const store = makeStore();
		store.editStep("s3", { kind: "research" });
		const restored = PlanStore.restore(store.toJSON());
		expect(restored.getPlan()!.version).toBe(store.getPlan()!.version);
		expect(restored.step("s3")!.kind).toBe("research");
		expect(restored.step("s1")!.kind).toBeUndefined();
	});
});

describe("step kinds (2.2)", () => {
	it("kindDefaultTools: review keeps bash, research has no bash, work has none", () => {
		expect(kindDefaultTools(undefined)).toBeUndefined();
		expect(kindDefaultTools("work")).toBeUndefined();
		expect(kindDefaultTools("review")).toEqual(["read", "grep", "find", "ls", "bash"]);
		expect(kindDefaultTools("research")).toEqual(["read", "ls", "find", "grep", "web_search", "web_fetch"]);
		expect(kindDefaultTools("research")).not.toContain("bash");
	});
});

describe("per-step config fields (1.5) + agent (2.4)", () => {
	it("setPlan/add carry model, thinking, tools, and agent onto steps", () => {
		const store = new PlanStore();
		store.setPlan("Goal", [
			{ title: "Scout", task: "Map", model: "m1", thinking: "high", tools: ["read"], agent: "scout" },
			{ title: "Build", task: "Build" },
		]);
		store.add([{ title: "Review", task: "Review", agent: "reviewer", thinking: "low" }]);
		const s1 = store.step("s1")!;
		expect(s1).toMatchObject({ model: "m1", thinking: "high", tools: ["read"], agent: "scout" });
		expect(store.step("s2")).not.toHaveProperty("model");
		expect(store.step("s2")).not.toHaveProperty("agent");
		expect(store.step("s3")).toMatchObject({ agent: "reviewer", thinking: "low" });
	});

	it("editStep patches config fields and validates them", () => {
		const store = new PlanStore();
		store.setPlan("Goal", [{ title: "Do it", task: "Do" }]);
		const outcome = store.editStep(1, { agent: " reviewer ", model: "m", thinking: "medium", tools: ["read", "bash"] });
		expect(outcome.step).toMatchObject({ agent: "reviewer", model: "m", thinking: "medium", tools: ["read", "bash"] });
		expect(() => store.editStep(1, { thinking: "bogus" as never })).toThrow(/unknown thinking level/);
		expect(() => store.editStep(1, { agent: "  " })).toThrow(/non-empty agent/);
		expect(() => store.editStep(1, { model: " " })).toThrow(/non-empty model/);
		expect(() => store.editStep(1, { tools: ["read", ""] })).toThrow(/invalid tools/);
	});

	it("setPlan validates config fields on input", () => {
		const store = new PlanStore();
		expect(() => store.setPlan("Goal", [{ title: "A", task: "a", thinking: "MAX" as never }])).toThrow(/unknown thinking level/);
		expect(() => store.setPlan("Goal", [{ title: "A", task: "a", agent: " " }])).toThrow(/non-empty agent/);
	});

	it("config fields survive serialize/restore (adopt)", () => {
		const store = new PlanStore();
		store.setPlan("Goal", [{ title: "A", task: "a", agent: "reviewer", model: "m", thinking: "low", tools: ["read"] }]);
		const restored = PlanStore.restore(store.toJSON());
		expect(restored.step("s1")).toMatchObject({ agent: "reviewer", model: "m", thinking: "low", tools: ["read"] });
	});
});

describe("structured output contracts (2.3)", () => {
	it("setPlan carries the normalized output contract onto the step", () => {
		const store = new PlanStore();
		const plan = store.setPlan("Goal", [
			{ title: "Report", task: "Do it", output: { format: "json", schema: { required: [" summary ", "issues"], description: " The verdict. " } } },
		]);
		expect(plan.steps[0].output).toEqual({ format: "json", schema: { required: ["summary", "issues"], description: "The verdict." } });
	});

	it("add carries output; a step without one stays undefined", () => {
		const store = new PlanStore();
		store.setPlan("Goal", [{ title: "A", task: "a" }]);
		const plan = store.add([{ title: "B", task: "b", output: { format: "json" } }]);
		expect(plan.steps[0].output).toBeUndefined();
		expect(plan.steps[1].output).toEqual({ format: "json" });
	});

	it("setPlan/add validate the contract declaration", () => {
		const store = new PlanStore();
		store.setPlan("Goal", [{ title: "Seed", task: "s" }]);
		expect(() => store.setPlan("Goal", [{ title: "A", task: "a", output: { format: "yaml" } as never }])).toThrow('output format "yaml"');
		expect(() => store.add([{ title: "B", task: "b", output: "json" as never }])).toThrow("invalid output contract");
	});

	it("editStep sets and clears the contract (null drops it)", () => {
		const store = new PlanStore();
		store.setPlan("Goal", [{ title: "A", task: "a", output: { format: "json", schema: { required: ["x"] } } }]);
		const cleared = store.editStep("s1", { output: null });
		expect(cleared.step.output).toBeUndefined();
		const set = store.editStep("s1", { output: { format: "json", schema: { description: "d" } } });
		expect(set.step.output).toEqual({ format: "json", schema: { description: "d" } });
	});

	it("the contract survives serialize/restore (adopt)", () => {
		const store = new PlanStore();
		store.setPlan("Goal", [{ title: "A", task: "a", output: { format: "json", schema: { required: ["x"] } } }]);
		const restored = PlanStore.restore(store.toJSON());
		expect(restored.step("s1")!.output).toEqual({ format: "json", schema: { required: ["x"] } });
	});
});
