/**
 * Pid records + runs-dir maintenance: the store behind orphan
 * reconciliation. Each managed child writes <runsDir>/child-<pid>.pid on
 * spawn; the manager's boot sweep (reconcileOrphans) tree-kills records
 * whose pid is still alive from an EARLIER session. pruneRunLogs cleans
 * aged watch logs. All operations are best-effort and never throw.
 */

import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resultsDir as configResultsDir, runsDir as configRunsDir } from "../config.ts";
import { defaultIsAlive, defaultIsAncestor, killTree } from "./process.ts";

/** Default runs directory for pid records (orphan reconciliation input); PI_SUBSTEPS_RUNS_DIR overrides. */
export function defaultRunsDir(): string {
	return configRunsDir();
}

/** Default results directory for step-result artifacts (same env/override pattern as runs). */
export function defaultResultsDir(): string {
	return configResultsDir();
}

/** Path of the pid record file for a pid within `runsDir`. */
export function pidRecordPath(runsDir: string, pid: number): string {
	return join(runsDir, `child-${pid}.pid`);
}

/**
 * Write the pid record for a freshly spawned child: { pid, startedAt, cwd }
 * in <runsDir>/child-<pid>.pid (dir created recursively). Best-effort —
 * never throws. Returns the record path.
 */
export function writePidRecord(runsDir: string, pid: number, cwd?: string): string {
	const recordPath = pidRecordPath(runsDir, pid);
	try {
		mkdirSync(runsDir, { recursive: true });
		writeFileSync(recordPath, JSON.stringify({ pid, startedAt: Date.now(), cwd }));
	} catch {
		/* pid records are best-effort */
	}
	return recordPath;
}

/** Remove a pid record (pidRecordPath result). Best-effort, never throws. */
export function removePidRecord(recordPath: string): void {
	try {
		rmSync(recordPath, { force: true });
	} catch {
		/* best-effort */
	}
}

/** Cap on pid records scanned per reconciliation (bounded boot sweep). */
const RECONCILE_SCAN_LIMIT = 200;

export interface ReconcileOrphansOptions {
	/** Session start time; records with startedAt >= now belong to this session and are kept. Default Date.now(). */
	now?: number;
	/** Liveness probe; default process.kill(pid, 0). */
	aliveProbe?: (pid: number) => boolean;
	/** Tree-kill per orphan; default killTree(pid). */
	kill?: (pid: number) => void | Promise<void>;
	/** Max pid records scanned (bounded); default 200. */
	limit?: number;
	/**
	 * Our own pid; a record pointing at it is skipped. Critical: a managed
	 * child ALSO loads this extension, and its boot sweep would otherwise find
	 * the pid record its parent wrote milliseconds earlier (startedAt < the
	 * child's session start) and taskkill its own tree. Default process.pid.
	 */
	selfPid?: number;
	/**
	 * Ancestor check; default walks our ppid chain. A record whose pid is one
	 * of our ancestors (e.g. a step child running an e2e test that loads the
	 * extension) is never reconciled. Default defaultIsAncestor.
	 */
	isAncestor?: (pid: number) => boolean;
}

/**
 * Orphan reconciliation (manager boot): scan <runsDir>/child-*.pid and,
 * for each record whose pid is still alive AND whose startedAt is older
 * than the current session start (records created during this session are
 * kept), tree-kill it and delete the record. Mirrors pi-jobs' "reconcile
 * stale pids on next start" pattern. Bounded, best-effort, never throws.
 * Returns the pids that were killed.
 */
export async function reconcileOrphans(runsDir: string, opts: ReconcileOrphansOptions = {}): Promise<number[]> {
	const killed: number[] = [];
	const now = opts.now ?? Date.now();
	const probe = opts.aliveProbe ?? defaultIsAlive;
	const kill = opts.kill ?? ((pid: number) => killTree(pid));
	const limit = opts.limit ?? RECONCILE_SCAN_LIMIT;

	let names: string[];
	try {
		names = readdirSync(runsDir)
			.filter((name) => /^child-\d+\.pid$/.test(name))
			.slice(0, limit);
	} catch {
		return killed; // no runs dir (yet): nothing to reconcile
	}

	for (const name of names) {
		const recordPath = join(runsDir, name);
		let pid: number | undefined;
		let startedAt: number | undefined;
		try {
			const parsed = JSON.parse(readFileSync(recordPath, "utf8")) as { pid?: unknown; startedAt?: unknown };
			if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) pid = parsed.pid;
			if (typeof parsed.startedAt === "number") startedAt = parsed.startedAt;
		} catch {
			continue; // unparsable record: leave it alone
		}
		if (pid == null) continue;
		// Our own record: never reconcile ourselves away (a managed child runs
		// this sweep too and would find the record its parent just wrote).
		const selfPid = opts.selfPid ?? process.pid;
		if (pid === selfPid) continue;
		// Records created at/after the session start belong to this session: keep.
		if (startedAt == null || startedAt >= now) continue;
		let alive = false;
		try {
			alive = probe(pid);
		} catch {
			continue;
		}
		if (!alive) continue;
		// An ancestor (nested pi-in-pi: our own parent/manager chain): keep it.
		const isAncestor = opts.isAncestor ?? defaultIsAncestor;
		try {
			if (isAncestor(pid)) continue;
		} catch {
			continue; // indeterminate → conservative: don't kill
		}
		try {
			await kill(pid);
			killed.push(pid);
			removePidRecord(recordPath);
		} catch {
			/* best-effort: never breaks session start */
		}
	}
	return killed;
}

/** Default age for watch logs before they get pruned: 7 days. */
export const WATCH_LOG_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Prune watch logs: delete sibling run-*.jsonl files in `dir` (tmpdir/pi-substeps)
 * older than maxAgeMs (default 7 days). Best-effort, never throws. Returns the
 * deleted file names.
 */
export function pruneRunLogs(dir: string, opts: { now?: number; maxAgeMs?: number } = {}): string[] {
	const removed: string[] = [];
	const now = opts.now ?? Date.now();
	const maxAgeMs = opts.maxAgeMs ?? WATCH_LOG_MAX_AGE_MS;
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return removed; // dir missing/unreadable: nothing to prune
	}
	for (const name of names) {
		if (!/^run-.+\.jsonl$/.test(name)) continue;
		const filePath = join(dir, name);
		try {
			const stat = statSync(filePath);
			if (now - stat.mtimeMs > maxAgeMs) {
				rmSync(filePath, { force: true });
				removed.push(name);
			}
		} catch {
			/* vanished mid-sweep or stat failed: fine */
		}
	}
	return removed;
}