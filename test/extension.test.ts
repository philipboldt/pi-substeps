/**
 * Extension wiring tests: tool/command/shortcut registration, the
 * /substeps command, session_start plan restore + orphan reconciliation,
 * and the factory-selection / watch-coercion helpers. Tool behaviour lives
 * in test/tools/*.test.ts; pure rendering in test/ui/render.test.ts.
 */

import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sdkChildFactory } from "../src/child/sdk.ts";
import { coerceWatchValue } from "../src/config.ts";
import substepsExtension, { resolveChildFactory } from "../src/extension.ts";
import { fakeCtx, fakeTuiCtx, mockPi } from "./helpers/mock-pi.ts";

/** Fresh temp directory (for pid-record / log-fs tests). */
function tempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

describe("substeps extension wiring", () => {
	it("registers the tools, the command, and the shortcut", () => {
		const { pi, tools, commands, shortcuts } = mockPi();
		substepsExtension(pi);

		expect([...tools.keys()].sort()).toEqual(["substeps_history", "substeps_plan", "substeps_result", "substeps_run", "substeps_status", "substeps_steer", "substeps_step"]);
		expect(commands.has("substeps")).toBe(true);
		expect(shortcuts.some((s) => s.shortcut === "alt+w")).toBe(true);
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

	it("/substeps clear resets the plan and persists it", async () => {
		const { pi, tools, commands, entries } = mockPi();
		substepsExtension(pi);
		const { ctx } = fakeCtx();
		await tools.get("substeps_plan")!.definition.execute(
			"tc-plan",
			{ goal: "G", steps: [{ title: "Only", task: "Do it" }] },
			undefined,
			undefined,
			ctx,
		);

		const { ctx: clearCtx, notifications } = fakeTuiCtx();
		await commands.get("substeps").handler("clear", clearCtx);

		expect(notifications[0].message).toContain("Plan cleared");
		const status = await tools.get("substeps_status")!.definition.execute("tc-status", {}, undefined, undefined, clearCtx);
		expect(status.content[0].text).toContain("No plan set");
		// Tombstone entry persisted: steps: [] so a later restore yields no plan.
		const planEntries = entries.filter((e) => e.customType === "substeps-plan");
		expect(planEntries.length).toBeGreaterThanOrEqual(2);
		const tombstone = planEntries[planEntries.length - 1].data as { steps: unknown[] };
		expect(tombstone.steps).toEqual([]);
	});

	it("session_start restores a persisted plan", async () => {
		const branch = [
			{ type: "custom", customType: "substeps-plan", data: { goal: "Old", steps: [{ id: "s1", title: "A", task: "a", status: "done", attempts: 1 }], createdAt: 1, updatedAt: 1 } },
		];
		const ctx = { sessionManager: { getBranch: () => branch } } as never;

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
		// Legacy 'window' is kept verbatim (no breaking change); the mode switch
		// in step.ts/run.ts treats it exactly like 'auto' (inline in TUI, none in RPC).
		expect(coerceWatchValue("window")).toBe("window");
		expect(coerceWatchValue(false)).toBe(false);
		expect(coerceWatchValue(true)).toBe(true);
		expect(coerceWatchValue(undefined)).toBeUndefined();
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
describe("session_start plan restore: versions + verbatim adopt (2.1)", () => {
	async function restoreFrom(branch: unknown[], options: Parameters<typeof substepsExtension>[1] = {}) {
		const fresh = mockPi();
		substepsExtension(fresh.pi, { runsDir: tempDir("substeps-ext-ver-"), ...options });
		const ctx = { sessionManager: { getBranch: () => branch } } as never;
		for (const handler of fresh.sessionStartHandlers) await handler({}, ctx);
		const status = await fresh.tools.get("substeps_status")!.definition.execute("tc", {}, undefined, undefined, fakeCtx().ctx);
		return status.content[0].text as string;
	}

	it("adopts a snapshot verbatim: non-sequential ids, dependsOn, kinds, statuses survive", async () => {
		const text = await restoreFrom([
			{
				type: "custom",
				customType: "substeps-plan",
				data: {
					goal: "G",
					steps: [
						{ id: "s1", title: "A", task: "a", status: "done", attempts: 1 },
						{ id: "s3", title: "B", task: "b", status: "pending", attempts: 0, dependsOn: ["s1"], kind: "review" },
					],
					createdAt: 1,
					updatedAt: 2,
					version: 4,
				},
			},
		]);
		expect(text).toContain("[s1] A");
		expect(text).toContain("[s3] B [review]");
		// The s1 mark is preserved (no rebuild through setPlan).
		expect(text).toContain("✓ 1.");
	});

	it("prefers the entry with the highest version over branch position", async () => {
		const entry = (version: number, goal: string) => ({
			type: "custom",
			customType: "substeps-plan",
			data: { goal, steps: [{ id: "s1", title: goal, task: "t", status: "pending", attempts: 0 }], createdAt: 1, updatedAt: 1, version },
		});
		// Stale v5 entry sits AFTER the fresher v7 entry in branch order.
		const text = await restoreFrom([entry(5, "Older"), entry(7, "Fresher"), entry(5, "Stale tail")]);
		expect(text).toContain("Goal: Fresher");
		expect(text).not.toContain("Goal: Older");
	});

	it("legacy entries without a version still restore (version 0)", async () => {
		const text = await restoreFrom([
			{ type: "custom", customType: "substeps-plan", data: { goal: "Legacy", steps: [{ id: "s1", title: "L", task: "l", status: "pending", attempts: 0 }], createdAt: 1, updatedAt: 1 } },
		]);
		expect(text).toContain("Goal: Legacy");
	});
});
