/**
 * OS process utilities for managed children: tree-kill, liveness probe,
 * and the ppid-ancestor walk that protects nested pi-in-pi families from
 * orphan reconciliation. Never throws; everything is injectable for tests.
 */

import { spawn as nodeSpawn, spawnSync } from "node:child_process";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { readFileSync } from "node:fs";

/** Grace period before escalating SIGTERM → SIGKILL on posix. */
const KILL_GRACE_MS = 5_000;

/** Injectable kill command runner (spawn-shaped); tests assert the command shape. */
export type KillRunner = (
	command: string,
	args: string[],
	options?: { stdio: "ignore"; windowsHide: boolean; timeout: number },
) => void;

/** Liveness probe: does `pid` exist? Default: signal-0 probe. */
export function defaultIsAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/**
 * Parent pid of an arbitrary process: posix via /proc/<pid>/stat, win32 via
 * a CIM query. Null when indeterminate (process gone / no access / timeout).
 */
function parentPidOf(pid: number): number | null {
	if (process.platform !== "win32") {
		try {
			const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
			// "pid (comm) state ppid ..." — comm may contain spaces/parens.
			const afterComm = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
			const ppid = Number(afterComm[1]);
			return Number.isInteger(ppid) && ppid > 0 ? ppid : null;
		} catch {
			return null;
		}
	}
	try {
		const out = spawnSync(
			"powershell.exe",
			[
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				`(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").ParentProcessId`,
			],
			{ encoding: "utf8", windowsHide: true, timeout: 3_000 },
		);
		const n = Number(String(out.stdout ?? "").trim());
		return Number.isInteger(n) && n > 0 ? n : null;
	} catch {
		return null;
	}
}

/** Max ancestor-chain hops when walking up from this process. */
const ANCESTOR_WALK_LIMIT = 25;

/**
 * True when `candidate` is one of OUR ancestor pids. Critical for nested
 * pi processes: a step child that itself runs a pi with the extension
 * loaded (e2e tests, pi-in-pi) would otherwise reconcile the RECORD OF ITS
 * OWN ANCESTOR (startedAt older, pid alive) and taskkill its own family.
 * Indeterminate lookups are treated as "possibly an ancestor" (conservative:
 * leave the orphan for the next boot rather than risk killing a live one).
 */
export function defaultIsAncestor(candidate: number): boolean {
	let pid = process.ppid;
	for (let depth = 0; depth < ANCESTOR_WALK_LIMIT && pid > 1; depth += 1) {
		if (pid === candidate) return true;
		const parent = parentPidOf(pid);
		if (parent == null) return true; // indeterminate → conservative skip
		if (parent === pid) return false;
		pid = parent;
	}
	return false;
}

const defaultKillRunner: KillRunner = (command, args, options) => {
	if (command === "taskkill") {
		const spawned = nodeSpawn(command, args, options as SpawnOptions);
		(spawned as ChildProcess).on("error", () => {
			/* taskkill itself failing is not our problem — never throws */
		});
		(spawned as ChildProcess).unref();
		return;
	}
	if (command === "kill") {
		const signal = args[0] === "-KILL" ? "SIGKILL" : "SIGTERM";
		const target = Math.abs(Number(args[1] ?? ""));
		if (Number.isFinite(target) && target > 0) process.kill(target, signal);
	}
};

/**
 * Tree-kill a process group. win32: `taskkill /pid <pid> /T /F`.
 * posix: `kill -TERM -<pid>` (negative = process group, we spawn detached),
 * then SIGKILL after a 5 s grace if the group is still alive. Never throws.
 */
export function killTree(
	pid: number,
	runner: KillRunner = defaultKillRunner,
	isAlive: (pid: number) => boolean = defaultIsAlive,
): Promise<void> {
	try {
		if (process.platform === "win32") {
			runner("taskkill", ["/pid", String(pid), "/T", "/F"], {
				stdio: "ignore",
				windowsHide: true,
				timeout: 2_000,
			});
			return Promise.resolve();
		}
		runner("kill", ["-TERM", `-${pid}`]);
		const timer = setTimeout(() => {
			if (isAlive(pid)) {
				try {
					runner("kill", ["-KILL", `-${pid}`]);
				} catch {
					/* never throws */
				}
			}
		}, KILL_GRACE_MS);
		timer.unref?.();
	} catch {
		/* killTree must never throw */
	}
	return Promise.resolve();
}