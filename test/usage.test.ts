/**
 * Usage accounting (PLAN.md 3.5): extractUsage from child message_end
 * events, accumulation, and the format helpers behind the status/result
 * surfaces.
 */

import { describe, expect, it } from "vitest";
import { writeResultArtifact } from "../src/results.ts";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	addUsage,
	buildUsageReport,
	emptyUsage,
	extractUsage,
	formatCost,
	formatTokens,
	formatUsage,
	formatUsageTokens,
	sumUsage,
} from "../src/usage.ts";
import type { ChildEvent } from "../src/child/types.ts";

/** A message_end event with an assistant usage payload. */
function usageEvent(input: number, output: number, opts: { cacheRead?: number; cacheWrite?: number; cost?: number; role?: string; totalTokens?: number } = {}): ChildEvent {
	return {
		type: "message_end",
		message: {
			role: opts.role ?? "assistant",
			usage: {
				input,
				output,
				cacheRead: opts.cacheRead ?? 0,
				cacheWrite: opts.cacheWrite ?? 0,
				totalTokens: opts.totalTokens ?? input + output,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: opts.cost ?? 0 },
			},
		},
	};
}

describe("extractUsage", () => {
	it("extracts the usage of an assistant message_end event", () => {
		const usage = extractUsage(usageEvent(1000, 250, { cacheRead: 512, cacheWrite: 64, cost: 0.0312 }));
		expect(usage).toEqual({ input: 1000, output: 250, cacheRead: 512, cacheWrite: 64, totalTokens: 1250, cost: 0.0312, messages: 1 });
	});

	it("ignores non-assistant messages and other event types", () => {
		expect(extractUsage(usageEvent(10, 10, { role: "user" }))).toBeUndefined();
		expect(extractUsage(usageEvent(10, 10, { role: "toolResult" }))).toBeUndefined();
		// turn_end carries the same message — deliberately not counted.
		expect(extractUsage({ type: "turn_end", message: { role: "assistant", usage: { input: 5, output: 5, totalTokens: 10, cost: { total: 1 } } } })).toBeUndefined();
		expect(extractUsage({ type: "agent_end", messages: [{ role: "assistant", usage: { input: 5, output: 5, totalTokens: 10, cost: { total: 1 } } }] })).toBeUndefined();
		expect(extractUsage({ type: "tool_execution_end", toolName: "read" })).toBeUndefined();
	});

	it("treats missing/garbage usage as no usage", () => {
		expect(extractUsage({ type: "message_end", message: { role: "assistant" } })).toBeUndefined();
		expect(extractUsage({ type: "message_end", message: { role: "assistant", usage: "lots" } })).toBeUndefined();
		expect(extractUsage({ type: "message_end" })).toBeUndefined();
	});

	it("drops all-zero usage (nothing reportable)", () => {
		expect(extractUsage(usageEvent(0, 0))).toBeUndefined();
	});

	it("coerces garbage numbers to 0", () => {
		const usage = extractUsage({
			type: "message_end",
			message: { role: "assistant", usage: { input: 100, output: NaN, totalTokens: 100, cost: { total: null } } },
		});
		expect(usage).toEqual({ input: 100, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 100, cost: 0, messages: 1 });
	});
});

describe("addUsage / sumUsage", () => {
	it("sums fields and message counts", () => {
		const a = extractUsage(usageEvent(100, 50, { cost: 0.01 }));
		const b = extractUsage(usageEvent(200, 75, { cost: 0.02 }));
		const total = addUsage(a!, b!);
		expect(total.input).toBe(300);
		expect(total.output).toBe(125);
		expect(total.cost).toBeCloseTo(0.03);
		expect(total.messages).toBe(2);
	});

	it("addUsage with undefined b is a passthrough; sumUsage skips undefined", () => {
		const a = extractUsage(usageEvent(10, 10))!;
		expect(addUsage(a, undefined)).toBe(a);
		expect(sumUsage([a, undefined])).toEqual(a);
		expect(sumUsage([])).toEqual(emptyUsage());
	});
});

describe("buildUsageReport", () => {
	it("keeps only steps with usage and sums the plan", () => {
		const s1 = addUsage(extractUsage(usageEvent(100, 50))!, undefined);
		const report = buildUsageReport(
			new Map([
				["s1", s1],
				["s2", emptyUsage()],
			]),
		);
		expect(Object.keys(report.steps)).toEqual(["s1"]);
		expect(report.plan).toEqual(s1);
	});
});

describe("format helpers", () => {
	it("formatTokens", () => {
		expect(formatTokens(0)).toBe("0");
		expect(formatTokens(999)).toBe("999");
		expect(formatTokens(1234)).toBe("1.2k");
		expect(formatTokens(2_500_000)).toBe("2.5M");
	});

	it("formatCost keeps sub-cent precision visible", () => {
		expect(formatCost(0)).toBe("$0.00");
		expect(formatCost(0.0042)).toBe("$0.0042");
		expect(formatCost(0.5123)).toBe("$0.51");
	});

	it("formatUsage", () => {
		const usage = addUsage(extractUsage(usageEvent(1200, 300, { cost: 0.0412 }))!, undefined);
		expect(formatUsage(usage)).toBe("1.5k tok · 1.2k in / 300 out · $0.04");
		expect(formatUsage(usageEvent(5, 5) && emptyUsage())).toBeUndefined();
		expect(formatUsage(undefined)).toBeUndefined();
		// No cost → no cost segment.
		expect(formatUsage(extractUsage(usageEvent(100, 50))!)).toBe("150 tok · 100 in / 50 out");
	});

	it("formatUsageTokens is the dense variant", () => {
		expect(formatUsageTokens(extractUsage(usageEvent(1200, 300))!)).toBe("1.5k tok");
		expect(formatUsageTokens(undefined)).toBeUndefined();
		expect(formatUsageTokens(emptyUsage())).toBeUndefined();
	});
});

describe("artifact usage line", () => {
	it("writeResultArtifact records the usage meta line", () => {
		const dir = mkdtempSync(join(tmpdir(), "substeps-usage-"));
		const usage = extractUsage(usageEvent(1000, 250, { cost: 0.02 }));
		const path = writeResultArtifact({
			resultsDir: dir,
			sessionId: "test",
			stepId: "s1",
			stepTitle: "One",
			task: "Do it",
			attempt: 1,
			status: "done",
			startedAt: 0,
			endedAt: 1000,
			text: "Report.",
			activities: [],
			...(usage ? { usage } : {}),
		});
		expect(path).toBeDefined();
		const content = readFileSync(path!, "utf8");
		expect(content).toContain("- usage: 1.3k tok · 1.0k in / 250 out · $0.02");
	});

	it("writeResultArtifact omits the line without usage", () => {
		const dir = mkdtempSync(join(tmpdir(), "substeps-usage-"));
		const path = writeResultArtifact({
			resultsDir: dir,
			sessionId: "test",
			stepId: "s1",
			stepTitle: "One",
			task: "Do it",
			attempt: 1,
			status: "done",
			startedAt: 0,
			text: "Report.",
			activities: [],
		});
		expect(readFileSync(path!, "utf8")).not.toContain("- usage:");
	});
});