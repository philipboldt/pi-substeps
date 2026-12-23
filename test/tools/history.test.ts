/**
 * substeps_history tool tests (PLAN.md 3.1): manifest parsing, cross-session
 * listing/sorting/filtering/limiting over stored artifacts, and the tool-level
 * round trip (step run → history lists it with status/duration/path).
 */

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { StepEngine } from "../../src/engine.ts";
import { PlanStore } from "../../src/plan.ts";
import { listResultHistory, parseResultManifest, resultFilePath, writeResultArtifact } from "../../src/results.ts";
import { createSubstepsHistoryTool, renderHistoryEntry } from "../../src/tools/history.ts";
import { fakeCtx, mockPi } from "../helpers/mock-pi.ts";
import { makeExtension } from "../helpers/fake-child.ts";

function writeArtifact(
	resultsDir: string,
	sessionId: string,
	stepId: string,
	opts: { attempt?: number; title?: string; status?: string; startedAt?: number; durationMs?: number; review?: boolean; usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number; cost: number; messages: number } } = {},
): string {
	const startedAt = opts.startedAt ?? 1_000_000;
	const path = writeResultArtifact({
		resultsDir,
		sessionId,
		stepId,
		stepTitle: opts.title ?? `Step ${stepId}`,
		task: "Do it",
		attempt: opts.attempt ?? 1,
		status: opts.status ?? "done",
		startedAt,
		endedAt: startedAt + (opts.durationMs ?? 5000),
		text: "Report.",
		activities: [],
		...(opts.review ? { review: true } : {}),
		...(opts.usage ? { usage: opts.usage } : {}),
	});
	if (path == null) throw new Error("artifact write failed");
	return path;
}

const USAGE = { input: 1200, output: 300, cacheRead: 0, cacheWrite: 0, totalTokens: 1500, cost: 0.0412, messages: 2 };

describe("parseResultManifest", () => {
	it("parses title, step, status, timestamps, duration, and usage", () => {
		const resultsDir = mkdtempSync(join(tmpdir(), "substeps-history-"));
		writeArtifact(resultsDir, "sess", "s1", { title: "Top news", usage: USAGE });
		const text = readFileSync(resultFilePath(resultsDir, "sess", "s1", 1), "utf8");
		const manifest = parseResultManifest(text);
		expect(manifest.stepId).toBe("s1");
		expect(manifest.title).toBe("Top news");
		expect(manifest.status).toBe("done");
		expect(manifest.startedAt).toBe(1_000_000);
		expect(manifest.durationMs).toBe(5000);
		expect(manifest.usage).toBe("1.5k tok · 1.2k in / 300 out · $0.04");
	});

	it("tolerates empty/garbage input", () => {
		expect(parseResultManifest("")).toEqual({});
		expect(parseResultManifest("# Substeps step result: s2 —\n\n- status:\n- durationMs: abc\n\n## Task\n")).toEqual({ stepId: "s2" });
	});
});

describe("listResultHistory", () => {
	it("sorts newest first, filters by session, and honors the limit", () => {
		const resultsDir = mkdtempSync(join(tmpdir(), "substeps-history-"));
		writeArtifact(resultsDir, "sess-a", "s1", { startedAt: 300 });
		writeArtifact(resultsDir, "sess-a", "s1", { attempt: 2, startedAt: 200, status: "error" });
		writeArtifact(resultsDir, "sess-a", "s2", { startedAt: 400 });
		writeArtifact(resultsDir, "sess-b", "s1", { startedAt: 500 });
		writeArtifact(resultsDir, "sess-b", "s3", { review: true, startedAt: 100 });

		const all = listResultHistory(resultsDir);
		expect(all.map((entry) => `${entry.session}/${entry.stepId}${entry.review ? "-review" : ""}`)).toEqual([
			"sess-b/s1",
			"sess-a/s2",
			"sess-a/s1",
			"sess-a/s1",
			"sess-b/s3-review",
		]);
		// Strict startedAt order: attempt 1 (t=300) before attempt 2 (t=200).
		expect(all[2].attempt).toBe(1);
		expect(all[3].attempt).toBe(2);

		const onlyB = listResultHistory(resultsDir, { session: "sess-b" });
		expect(onlyB.map((entry) => entry.stepId)).toEqual(["s1", "s3"]);

		expect(listResultHistory(resultsDir, { limit: 2 })).toHaveLength(2);
		expect(listResultHistory(join(resultsDir, "missing"), {})).toEqual([]);
	});

	it("falls back to filename-derived data for unreadable manifests", () => {
		const resultsDir = mkdtempSync(join(tmpdir(), "substeps-history-"));
		writeArtifact(resultsDir, "sess", "s4", { startedAt: 10 });
		// Blank the artifact: filename stays, manifest yields nothing.
		writeFileSync(resultFilePath(resultsDir, "sess", "s4", 1), "");
		const [entry] = listResultHistory(resultsDir);
		expect(entry.stepId).toBe("s4");
		expect(entry.attempt).toBe(1);
		expect(entry.status).toBeUndefined();
	});
});

describe("renderHistoryEntry", () => {
	it("joins the visible fields and always names the path", () => {
		const line = renderHistoryEntry({
			session: "sess",
			stepId: "s1",
			attempt: 2,
			title: "Top news",
			status: "done",
			durationMs: 12_300,
			usage: "1.5k tok",
			startedAt: Date.parse("2026-02-14T09:33:00Z"),
			path: "/x/sess/s1-2.md",
			mtimeMs: 0,
		});
		expect(line).toBe("✓ s1 · Top news · done · 12s · 1.5k tok · attempt 2 · 2026-02-14 09:33 · sess · /x/sess/s1-2.md");
	});
});

describe("substeps_history tool", () => {
	it("lists the runs of executed steps with status, duration, and path", async () => {
		const resultsDir = mkdtempSync(join(tmpdir(), "substeps-history-tool-"));
		const usageMessage = {
			type: "message_end",
			message: { role: "assistant", usage: { ...USAGE, messages: undefined } },
		};
		const { tools } = makeExtension(undefined, [usageMessage], { resultsDir, sessionId: "hist-sess" });
		const fake = fakeCtx().ctx;
		await tools.get("substeps_plan")!.definition.execute(
			"tc-plan",
			{ goal: "G", steps: [{ title: "Only", task: "Do it" }] },
			undefined,
			undefined,
			fake,
		);
		await tools.get("substeps_step")!.definition.execute("tc-step", { step: 1, watch: false }, undefined, undefined, fake);

		const result = await tools.get("substeps_history")!.definition.execute("tc-hist", {}, undefined, undefined, fake);
		const text = result.content[0].text;
		expect(text).toContain("Run history — 1 run");
		expect(text).toContain("✓ s1");
		expect(text).toContain("done");
		expect(text).toContain("attempt 1");
		expect(text).toContain("hist-sess");
		expect(text).toContain(join(resultsDir, "hist-sess", "s1-1.md"));
		expect(result.details.runs).toHaveLength(1);
		expect(result.details.runs[0]).toMatchObject({ session: "hist-sess", stepId: "s1", status: "done" });

		// Session filter matches (and a bogus one yields the empty envelope).
		const filtered = await tools.get("substeps_history")!.definition.execute("tc-hist2", { session: "hist-sess" }, undefined, undefined, fake);
		expect(filtered.content[0].text).toContain("1 run");
		const none = await tools.get("substeps_history")!.definition.execute("tc-hist3", { session: "nope" }, undefined, undefined, fake);
		expect(none.content[0].text).toContain("No stored runs found");
		expect(none.details.runs).toEqual([]);
	});

	it("reports the empty state with the results dir", async () => {
		const { pi, tools } = mockPi();
		const plan = new PlanStore();
		const engine = new StepEngine({ plan });
		const resultsDir = mkdtempSync(join(tmpdir(), "substeps-history-empty-"));
		pi.registerTool(createSubstepsHistoryTool({ plan, engine, persist: () => {}, resultsDir }) as never);
		const result = await tools.get("substeps_history")!.definition.execute("tc", {}, undefined, undefined, fakeCtx().ctx);
		expect(result.content[0].text).toContain("No stored runs found");
		expect(result.content[0].text).toContain(resultsDir);
	});
});