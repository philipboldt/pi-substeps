import { describe, expect, it } from "vitest";
import { PlanStore } from "../src/plan.ts";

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
