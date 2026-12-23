/**
 * Durable step-result artifact tests (src/results.ts): write/read with
 * byte-offset pagination, attempt resolution, session-id sanitisation, and
 * 7-day pruning — all on tmpdirs, no pi, no model.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resultsDir as configResultsDir, defaultResultsDir } from "../src/config.ts";
import { defaultResultsDir as recordsResultsDir } from "../src/child/records.ts";
import {
	RESULT_ACTIVITY_LIMIT,
	extractReportSection,
	listResultFiles,
	listResultHistory,
	pruneResults,
	readResultPage,
	readResultReport,
	resultFilePath,
	sanitizeSessionId,
	writeResultArtifact,
} from "../src/results.ts";
import type { StepActivity } from "../src/engine.ts";

function tempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

function activities(count: number): StepActivity[] {
	return Array.from({ length: count }, (_, i) => ({ at: 1000 + i, kind: "tool_start" as const, label: `tool ${i}` }));
}

function write(input: Partial<Parameters<typeof writeResultArtifact>[0]> & { resultsDir: string; sessionId: string; stepId: string; attempt: number }) {
	return writeResultArtifact({
		stepTitle: "Test step",
		task: "Do the thing",
		status: "done",
		startedAt: 1000,
		endedAt: 2500,
		text: "Full final report.",
		activities: [],
		...input,
	});
}

describe("config/records results dir", () => {
	it("defaults to tmpdir/pi-substeps/results and a sibling of the runs dir root", () => {
		expect(defaultResultsDir()).toBe(join(tmpdir(), "pi-substeps", "results"));
		expect(configResultsDir({})).toBe(defaultResultsDir());
		expect(configResultsDir({ PI_SUBSTEPS_RUNS_DIR: join("C:/", "custom", "runs") })).toBe(join("C:/", "custom", "results"));
		expect(configResultsDir({ PI_SUBSTEPS_RESULTS_DIR: "C:/override" })).toBe("C:/override");
	});

	it("records.ts re-exports the same default", () => {
		expect(recordsResultsDir()).toBe(defaultResultsDir());
	});
});

describe("sanitizeSessionId", () => {
	it("keeps safe characters and falls back", () => {
		expect(sanitizeSessionId("abc-123_X.y")).toBe("abc-123_X.y");
		expect(sanitizeSessionId("we/ird name")).toBe("we_ird_name");
		expect(sanitizeSessionId("...")).toBe("current");
		expect(sanitizeSessionId("")).toBe("current");
	});
});

describe("writeResultArtifact", () => {
	it("writes <resultsDir>/<sessionId>/<stepId>-<attempt>.md with report + JSONL activity log", () => {
		const dir = tempDir("substeps-results-");
		const path = write({
			resultsDir: dir,
			sessionId: "sess-1",
			stepId: "s1",
			attempt: 2,
			text: "The complete report.\nSecond line.",
			activities: activities(3),
			childPid: 4321,
		});
		expect(path).toBe(resultFilePath(dir, "sess-1", "s1", 2));
		expect(existsSync(path!)).toBe(true);
		const content = readFileSync(path!, "utf8");
		expect(content).toContain("# Substeps step result: s1 — Test step");
		expect(content).toContain("- attempt: 2");
		expect(content).toContain("- status: done");
		expect(content).toContain("- childPid: 4321");
		expect(content).toContain("## Report");
		expect(content).toContain("The complete report.");
		expect(content).toContain("## Activity log");
		expect(content).toContain('{"at":1000,"kind":"tool_start","label":"tool 0"}');
	});

	it("includes the error section and an empty-report placeholder", () => {
		const dir = tempDir("substeps-results-");
		const path = write({ resultsDir: dir, sessionId: "s", stepId: "s2", attempt: 1, status: "error", text: "", error: "boom", activities: [] })!;
		const content = readFileSync(path, "utf8");
		expect(content).toContain("## Error");
		expect(content).toContain("boom");
		expect(content).toContain("(no final report from subagent)");
	});

	it("caps the embedded activity log at RESULT_ACTIVITY_LIMIT (most recent kept)", () => {
		const dir = tempDir("substeps-results-");
		const many = activities(RESULT_ACTIVITY_LIMIT + 50);
		const path = write({ resultsDir: dir, sessionId: "s", stepId: "s1", attempt: 1, activities: many })!;
		const lines = readFileSync(path, "utf8").split("\n").filter((line) => line.startsWith('{"at":'));
		expect(lines.length).toBe(RESULT_ACTIVITY_LIMIT);
		expect(lines[lines.length - 1]).toContain("tool 2049");
		expect(lines[0]).toContain("tool 50");
	});
});

describe("reviewer-gate artifacts", () => {
	it("writes <stepId>-review.md with a review header and lists it as a review file", () => {
		const dir = tempDir("substeps-results-");
		const path = write({ resultsDir: dir, sessionId: "sess-1", stepId: "s1", attempt: 1, review: true, text: "Verdict: pass." })!;
		expect(path).toBe(join(dir, "sess-1", "s1-review.md"));
		const content = readFileSync(path, "utf8");
		expect(content).toContain("# Substeps review result: s1");
		expect(content).toContain("- review: true");
		expect(content).not.toContain("- attempt:");
		const files = listResultFiles(dir, "sess-1");
		expect(files).toHaveLength(1);
		expect(files[0]).toMatchObject({ stepId: "s1", attempt: 0, review: true });
	});

	it("readResultPage review:true reads the review file; normal resolution skips it", () => {
		const dir = tempDir("substeps-results-");
		write({ resultsDir: dir, sessionId: "s", stepId: "s2", attempt: 1, text: "Worker report." });
		write({ resultsDir: dir, sessionId: "s", stepId: "s2", attempt: 1, review: true, text: "Verdict: pass." });
		const normal = readResultPage(dir, "s", "s2");
		expect(normal.text).toContain("Worker report.");
		expect(normal.review).toBeUndefined();
		const review = readResultPage(dir, "s", "s2", { review: true });
		expect(review.review).toBe(true);
		expect(review.text).toContain("Verdict: pass.");
	});

	it("throws clearly when a step has no review artifact yet", () => {
		const dir = tempDir("substeps-results-");
		write({ resultsDir: dir, sessionId: "s", stepId: "s3", attempt: 1 });
		expect(() => readResultPage(dir, "s", "s3", { review: true })).toThrow(/No stored review result for s3/);
	});

	it("prunes aged review artifacts too", () => {
		const dir = tempDir("substeps-results-");
		const now = Date.now();
		const path = write({ resultsDir: dir, sessionId: "s", stepId: "s4", attempt: 1, review: true })!;
		const t = new Date(now - 8 * 24 * 60 * 60 * 1000);
		utimesSync(path, t, t);
		expect(pruneResults(dir, { now })).toEqual([join("s", "s4-review.md")]);
	});
});

describe("readResultPage", () => {
	it("returns the full file when it fits in one page", () => {
		const dir = tempDir("substeps-results-");
		write({ resultsDir: dir, sessionId: "s", stepId: "s1", attempt: 1, text: "short report" });
		const page = readResultPage(dir, "s", "s1");
		expect(page.attempt).toBe(1);
		expect(page.offset).toBe(0);
		expect(page.nextOffset).toBeUndefined();
		expect(page.text).toContain("short report");
		expect(page.totalBytes).toBeGreaterThan(0);
	});

	it("paginates by UTF-8 byte offsets and nextOffset terminates", () => {
		const dir = tempDir("substeps-results-");
		const text = "x".repeat(5000); // ASCII: byte slices land on char boundaries
		write({ resultsDir: dir, sessionId: "s", stepId: "s1", attempt: 1, text });
		const fileBytes = readFileSync(resultFilePath(dir, "s", "s1", 1)).byteLength;
		let offset: number | undefined;
		let pages = 0;
		let assembled = "";
		for (;;) {
			const page = readResultPage(dir, "s", "s1", { offset, limit: 1024 });
			assembled += page.text;
			pages += 1;
			if (page.nextOffset == null) {
				expect(page.offset + Buffer.byteLength(page.text, "utf8")).toBe(page.totalBytes);
				break;
			}
			expect(page.nextOffset - (offset ?? 0)).toBe(1024);
			offset = page.nextOffset;
			expect(pages).toBeLessThan(100);
		}
		expect(pages).toBeGreaterThan(1);
		expect(assembled).toBe(readFileSync(resultFilePath(dir, "s", "s1", 1), "utf8"));
		// The header contains an em dash, so compare bytes, not chars.
		expect(fileBytes).toBe(Buffer.byteLength(assembled, "utf8"));
	});

	it("resolves the latest attempt by default and an explicit attempt when asked", () => {
		const dir = tempDir("substeps-results-");
		write({ resultsDir: dir, sessionId: "s", stepId: "s1", attempt: 1, text: "first attempt" });
		write({ resultsDir: dir, sessionId: "s", stepId: "s1", attempt: 3, text: "third attempt" });
		expect(readResultPage(dir, "s", "s1").text).toContain("third attempt");
		expect(readResultPage(dir, "s", "s1", { attempt: 1 }).text).toContain("first attempt");
		expect(() => readResultPage(dir, "s", "s1", { attempt: 2 })).toThrow(/attempt 2/);
	});

	it("throws helpful errors for unknown steps and bad offsets/limits", () => {
		const dir = tempDir("substeps-results-");
		write({ resultsDir: dir, sessionId: "s", stepId: "s1", attempt: 1 });
		expect(() => readResultPage(dir, "s", "s9")).toThrow(/No stored result for s9/);
		expect(() => readResultPage(dir, "s", "s1", { offset: -1 })).toThrow(/offset/);
		expect(() => readResultPage(dir, "s", "s1", { offset: 10 ** 9 })).toThrow(/exceeds file size/);
		expect(() => readResultPage(dir, "s", "s1", { limit: 0 })).toThrow(/limit/);
		expect(() => readResultPage(dir, "s", "s1", { limit: 999999 })).toThrow(/limit/);
	});

	it("lists files with newest attempt first", () => {
		const dir = tempDir("substeps-results-");
		write({ resultsDir: dir, sessionId: "s", stepId: "s1", attempt: 1 });
		write({ resultsDir: dir, sessionId: "s", stepId: "s1", attempt: 2 });
		write({ resultsDir: dir, sessionId: "s", stepId: "s2", attempt: 1 });
		const files = listResultFiles(dir, "s");
		expect(files.map((f) => `${f.stepId}-${f.attempt}`)).toEqual(["s1-2", "s1-1", "s2-1"]);
		expect(listResultFiles(dir, "missing")).toEqual([]);
	});
});

describe("pruneResults", () => {
	it("deletes artifacts older than maxAgeMs, keeps recent ones, drops empty session dirs", () => {
		const dir = tempDir("substeps-results-");
		const now = Date.now();
		const age = (path: string, ms: number): void => {
			const t = new Date(now - ms);
			utimesSync(path, t, t);
		};
		const oldSession = join(dir, "old-session");
		const mixedSession = join(dir, "mixed");
		mkdirSync(oldSession, { recursive: true });
		mkdirSync(mixedSession, { recursive: true });
		writeFileSync(join(oldSession, "s1-1.md"), "old");
		age(join(oldSession, "s1-1.md"), 8 * 24 * 60 * 60 * 1000);
		writeFileSync(join(mixedSession, "s1-1.md"), "old");
		age(join(mixedSession, "s1-1.md"), 8 * 24 * 60 * 60 * 1000);
		writeFileSync(join(mixedSession, "s1-2.md"), "new");
		age(join(mixedSession, "s1-2.md"), 60_000);
		// Non-artifact files are left alone (the session dir survives).
		writeFileSync(join(mixedSession, "notes.txt"), "keep me");
		age(join(mixedSession, "notes.txt"), 30 * 24 * 60 * 60 * 1000);

		const removed = pruneResults(dir, { now });
		expect(removed.sort()).toEqual([join("mixed", "s1-1.md"), join("old-session", "s1-1.md")]);
		expect(existsSync(join(oldSession, "s1-1.md"))).toBe(false);
		expect(existsSync(oldSession)).toBe(false); // empty session dir dropped
		expect(existsSync(join(mixedSession, "s1-2.md"))).toBe(true);
		expect(existsSync(join(mixedSession, "notes.txt"))).toBe(true);
		expect(existsSync(mixedSession)).toBe(true);
		expect(statSync(mixedSession).isDirectory()).toBe(true);
	});

	it("missing results dir prunes to nothing", () => {
		expect(pruneResults(join(tempDir("substeps-results-"), "nope"))).toEqual([]);
	});

	it("pruned artifacts drop out of substeps_history without a trace", () => {
		const dir = tempDir("substeps-results-");
		const now = Date.now();
		write({ resultsDir: dir, sessionId: "s", stepId: "s1", attempt: 1, text: "old run" });
		write({ resultsDir: dir, sessionId: "s", stepId: "s2", attempt: 1, text: "new run" });
		const t = new Date(now - 8 * 24 * 60 * 60 * 1000);
		utimesSync(resultFilePath(dir, "s", "s1", 1), t, t);
		expect(listResultHistory(dir)).toHaveLength(2);

		pruneResults(dir, { now });

		// The pruned artifact is gone: history lists only the survivor, no error.
		const entries = listResultHistory(dir);
		expect(entries).toHaveLength(1);
		expect(entries[0].stepId).toBe("s2");
	});
});
describe("extractReportSection / readResultReport", () => {
	it("extracts the report body between the Report and Activity sections", () => {
		expect(extractReportSection("no sections here")).toBe("");
		const dir = tempDir("substeps-report-");
		write({ resultsDir: dir, sessionId: "sess", stepId: "s1", attempt: 1, text: "The report.\n\nWith a tail." });
		const report = readResultReport(dir, "sess", "s1");
		expect(report.report).toBe("The report.\n\nWith a tail.");
		expect(report.stepId).toBe("s1");
		expect(report.attempt).toBe(1);
	});

	it("stops at the Error section when present", () => {
		const dir = tempDir("substeps-report-");
		write({ resultsDir: dir, sessionId: "sess", stepId: "s1", attempt: 2, text: "Partial output.", error: "boom" });
		expect(readResultReport(dir, "sess", "s1").report).toBe("Partial output.");
	});

	it("returns empty for an artifact without a report section", () => {
		const dir = tempDir("substeps-report-");
		mkdirSync(join(dir, "sess"), { recursive: true });
		writeFileSync(resultFilePath(dir, "sess", "s1", 1), "# Substeps step result: s1 — x\n\n## Task\n\nt\n");
		expect(readResultReport(dir, "sess", "s1").report).toBe("");
	});

	it("throws when the step has no stored artifact", () => {
		const dir = tempDir("substeps-report-");
		expect(() => readResultReport(dir, "sess", "s9")).toThrow(/No stored result/);
	});
});
