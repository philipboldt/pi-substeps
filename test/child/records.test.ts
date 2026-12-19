import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	pruneRunLogs,
	reconcileOrphans,
	WATCH_LOG_MAX_AGE_MS,
} from "../../src/child/records.ts";

describe("reconcileOrphans", () => {
	const cleanupDirs: string[] = [];
	afterEach(() => {
		for (const dir of cleanupDirs) rmSync(dir, { recursive: true, force: true });
		cleanupDirs.length = 0;
	});

	function makeRunsDir(): string {
		const dir = mkdtempSync(join(tmpdir(), "substeps-reconcile-"));
		cleanupDirs.push(dir);
		return dir;
	}

	it("tree-kills a stale live pid and removes its record", async () => {
		const runsDir = makeRunsDir();
		const recordPath = join(runsDir, "child-4321.pid");
		writeFileSync(recordPath, JSON.stringify({ pid: 4321, startedAt: 1_000, cwd: "C:/work" }));
		const killed: number[] = [];

		const result = await reconcileOrphans(runsDir, {
			now: 60_000,
			isAncestor: () => false,
			aliveProbe: (pid) => pid === 4321,
			kill: (pid) => {
				killed.push(pid);
			},
		});

		expect(killed).toEqual([4321]);
		expect(result).toEqual([4321]);
		expect(existsSync(recordPath)).toBe(false);
	});

	it("keeps a record created during this session (startedAt >= now)", async () => {
		const runsDir = makeRunsDir();
		const recordPath = join(runsDir, "child-4321.pid");
		writeFileSync(recordPath, JSON.stringify({ pid: 4321, startedAt: 60_000 }));
		const killed: number[] = [];

		await reconcileOrphans(runsDir, {
			now: 60_000,
			aliveProbe: () => true,
			kill: (pid) => {
				killed.push(pid);
			},
		});

		expect(killed).toEqual([]);
		expect(existsSync(recordPath)).toBe(true);
	});

	it("ignores dead pids (injected probe) without touching the record", async () => {
		const runsDir = makeRunsDir();
		const recordPath = join(runsDir, "child-4321.pid");
		writeFileSync(recordPath, JSON.stringify({ pid: 4321, startedAt: 1_000 }));
		const killed: number[] = [];

		const result = await reconcileOrphans(runsDir, {
			now: 60_000,
			aliveProbe: () => false,
			kill: (pid) => {
				killed.push(pid);
			},
		});

		expect(killed).toEqual([]);
		expect(result).toEqual([]);
		expect(existsSync(recordPath)).toBe(true);
	});

	it("only reconciles records older than now, mixing fresh and stale", async () => {
		const runsDir = makeRunsDir();
		writeFileSync(join(runsDir, "child-1.pid"), JSON.stringify({ pid: 1, startedAt: 10 }));
		writeFileSync(join(runsDir, "child-2.pid"), JSON.stringify({ pid: 2, startedAt: 60_000 }));
		const killed: number[] = [];

		await reconcileOrphans(runsDir, {
			now: 60_000,
			isAncestor: () => false,
			aliveProbe: () => true,
			kill: (pid) => {
				killed.push(pid);
			},
		});

		expect(killed).toEqual([1]);
		expect(existsSync(join(runsDir, "child-1.pid"))).toBe(false);
		expect(existsSync(join(runsDir, "child-2.pid"))).toBe(true);
	});

	it("never reconciles our own pid record away (self-exclusion)", async () => {
		// A managed child loads this extension too; its boot sweep must not
		// taskkill its own tree via the pid record its parent wrote.
		const runsDir = makeRunsDir();
		writeFileSync(join(runsDir, "child-4242.pid"), JSON.stringify({ pid: 4242, startedAt: 10 }));
		writeFileSync(join(runsDir, "child-7.pid"), JSON.stringify({ pid: 7, startedAt: 10 }));
		const killed: number[] = [];

		const result = await reconcileOrphans(runsDir, {
			now: 60_000,
			selfPid: 4242,
			isAncestor: () => false,
			aliveProbe: () => true,
			kill: (pid) => {
				killed.push(pid);
			},
		});

		expect(result).toEqual([7]);
		expect(killed).toEqual([7]);
		// Our own record stays on disk; the foreign orphan's record is removed.
		expect(existsSync(join(runsDir, "child-4242.pid"))).toBe(true);
		expect(existsSync(join(runsDir, "child-7.pid"))).toBe(false);
	});

	it("never reconciles an ancestor's record (nested pi-in-pi)", async () => {
		// A step child running an e2e test spawns pi WITH the extension loaded;
		// that grandchild must not taskkill the record of its own ancestor.
		const runsDir = makeRunsDir();
		writeFileSync(join(runsDir, "child-99.pid"), JSON.stringify({ pid: 99, startedAt: 10 }));
		const killed: number[] = [];
		const seen: number[] = [];

		const kept = await reconcileOrphans(runsDir, {
			now: 60_000,
			isAncestor: (pid) => {
				seen.push(pid);
				return pid === 99;
			},
			aliveProbe: () => true,
			kill: (pid) => {
				killed.push(pid);
			},
		});

		expect(kept).toEqual([]);
		expect(killed).toEqual([]);
		expect(seen).toEqual([99]);
		expect(existsSync(join(runsDir, "child-99.pid"))).toBe(true);
	});

	it("still kills a stale live non-ancestor", async () => {
		const runsDir = makeRunsDir();
		writeFileSync(join(runsDir, "child-55.pid"), JSON.stringify({ pid: 55, startedAt: 10 }));
		const killed: number[] = [];

		const result = await reconcileOrphans(runsDir, {
			now: 60_000,
			isAncestor: () => false,
			aliveProbe: () => true,
			kill: (pid) => {
				killed.push(pid);
			},
		});

		expect(result).toEqual([55]);
		expect(killed).toEqual([55]);
		expect(existsSync(join(runsDir, "child-55.pid"))).toBe(false);
	});

	it("skips the ancestor check when the pid is already dead", async () => {
		const runsDir = makeRunsDir();
		writeFileSync(join(runsDir, "child-55.pid"), JSON.stringify({ pid: 55, startedAt: 10 }));
		const isAncestor = vi.fn(() => true);

		await reconcileOrphans(runsDir, {
			now: 60_000,
			isAncestor,
			aliveProbe: () => false,
			kill: () => {},
		});

		// Dead pid: record left alone, ancestor walk never needed.
		expect(isAncestor).not.toHaveBeenCalled();
		expect(existsSync(join(runsDir, "child-55.pid"))).toBe(true);
	});

	it("is bounded by the record limit", async () => {
		const runsDir = makeRunsDir();
		writeFileSync(join(runsDir, "child-1.pid"), JSON.stringify({ pid: 1, startedAt: 10 }));
		writeFileSync(join(runsDir, "child-2.pid"), JSON.stringify({ pid: 2, startedAt: 20 }));
		const killed: number[] = [];

		await reconcileOrphans(runsDir, {
			now: 60_000,
			limit: 1,
			isAncestor: () => false,
			aliveProbe: () => true,
			kill: (pid) => {
				killed.push(pid);
			},
		});

		expect(killed).toHaveLength(1);
	});

	it("never throws on a missing dir, garbage records, or a throwing probe", async () => {
		const runsDir = makeRunsDir();
		writeFileSync(join(runsDir, "child-broken.pid"), "{not json");
		writeFileSync(join(runsDir, "child-noPid.pid"), JSON.stringify({ startedAt: 1 }));
		writeFileSync(join(runsDir, "notes.txt"), "ignored");

		const result = await reconcileOrphans(join(runsDir, "missing"), {
			now: 60_000,
			aliveProbe: () => true,
			kill: () => {},
		});
		expect(result).toEqual([]);

		const result2 = await reconcileOrphans(runsDir, {
			now: 60_000,
			aliveProbe: () => {
				throw new Error("probe boom");
			},
			kill: () => {},
		});
		expect(result2).toEqual([]);
		// Garbage records are left alone.
		expect(existsSync(join(runsDir, "child-broken.pid"))).toBe(true);
		expect(existsSync(join(runsDir, "child-noPid.pid"))).toBe(true);
	});
});

describe("pruneRunLogs", () => {
	const cleanupDirs: string[] = [];
	afterEach(() => {
		for (const dir of cleanupDirs) rmSync(dir, { recursive: true, force: true });
		cleanupDirs.length = 0;
	});

	function makeLogDir(): string {
		const dir = mkdtempSync(join(tmpdir(), "substeps-prune-"));
		cleanupDirs.push(dir);
		return dir;
	}

	it("deletes run-*.jsonl older than maxAgeMs and keeps recent ones", () => {
		const dir = makeLogDir();
		const now = 1_000_000_000_000;
		const oldFile = join(dir, "run-old.jsonl");
		const newFile = join(dir, "run-new.jsonl");
		const other = join(dir, "notes.txt");
		writeFileSync(oldFile, "{}\n");
		writeFileSync(newFile, "{}\n");
		writeFileSync(other, "x");
		// Age the old log beyond maxAgeMs, keep the new one fresh.
		const oldTime = (now - WATCH_LOG_MAX_AGE_MS - 1_000) / 1000;
		utimesSync(oldFile, oldTime, oldTime);
		utimesSync(newFile, now / 1000, now / 1000);

		const removed = pruneRunLogs(dir, { now, maxAgeMs: WATCH_LOG_MAX_AGE_MS });

		expect(removed).toEqual(["run-old.jsonl"]);
		expect(existsSync(oldFile)).toBe(false);
		expect(existsSync(newFile)).toBe(true);
		expect(existsSync(other)).toBe(true);
	});

	it("defaults to a 7-day age limit", () => {
		const dir = makeLogDir();
		const now = Date.now();
		const oldFile = join(dir, "run-old.jsonl");
		writeFileSync(oldFile, "{}\n");
		const oldTime = (now - WATCH_LOG_MAX_AGE_MS - 60_000) / 1000;
		utimesSync(oldFile, oldTime, oldTime);

		const removed = pruneRunLogs(dir, { now });

		expect(removed).toEqual(["run-old.jsonl"]);
		expect(existsSync(oldFile)).toBe(false);
	});

	it("never throws when the dir is missing", () => {
		const dir = makeLogDir();
		expect(pruneRunLogs(join(dir, "missing"), { now: Date.now() })).toEqual([]);
	});
});