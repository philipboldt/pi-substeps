/**
 * Managed child process: the RPC-mode counterpart of `sdkChildFactory`.
 *
 * Each step gets ONE spawned `pi --mode rpc --no-session` child process
 * instead of an in-process SDK session:
 *
 *   node <cli.js> --mode rpc --no-session --exclude-tools <substeps tools>
 *
 * The factory maps the RPC NDJSON protocol onto the existing ChildHandle
 * contract (prompt/abort/getLastAssistantText/subscribe/dispose), so the
 * engine needs no changes for the swap. Lifecycle is manager-owned:
 *
 * - spawn with windowsHide + detached (own process group → clean tree kill)
 * - pid record file per child → consumed by orphan reconciliation (M3)
 * - prompt resolves on `agent_settled`; process exit before that rejects
 * - abort/dispose tree-kill the child (win32 taskkill /T /F, posix group kill)
 *
 * Spawn/kill/CLI-path are injectable so the whole module is unit-testable
 * without pi or a model.
 */

import { spawn as nodeSpawn, spawnSync } from "node:child_process";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ChildEvent, ChildFactory, ChildHandle, CreateChildOptions } from "./child.ts";
import { SUBSTEPS_TOOL_NAMES } from "./child.ts";

/** Grace period before escalating SIGTERM → SIGKILL on posix. */
const KILL_GRACE_MS = 5_000;

/** Injectable kill command runner (spawn-shaped); tests assert the command shape. */
export type KillRunner = (
	command: string,
	args: string[],
	options?: { stdio: "ignore"; windowsHide: boolean; timeout: number },
) => void;

function defaultIsAlive(pid: number): boolean {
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
function defaultIsAncestor(candidate: number): boolean {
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

/** Default runs directory for pid records (orphan reconciliation input). */
export function defaultRunsDir(): string {
	return join(tmpdir(), "pi-substeps", "runs");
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
			rmSync(recordPath, { force: true });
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

/**
 * Locate the pi CLI bundle (cli.js). The package `exports` map does not
 * expose dist/bundle/cli.js (and is import-only, so CJS createRequire can
 * not even resolve "."), so: try the exact subpath, then resolve the
 * package entry and walk to dist/bundle/cli.js, then walk up the directory
 * tree looking for node_modules/@earendil-works/pi-coding-agent, then accept
 * process.argv[1] if it IS the bundle. Throws a clear error otherwise.
 */
export function resolveCliPath(): string {
	const require_ = createRequire(import.meta.url);
	const candidates: string[] = [];
	try {
		candidates.push(require_.resolve("@earendil-works/pi-coding-agent/dist/bundle/cli.js"));
	} catch {
		/* not exported — fall through to the entry-based candidate */
	}
	try {
		const entry = require_.resolve("@earendil-works/pi-coding-agent");
		candidates.push(join(dirname(entry), "bundle", "cli.js"));
	} catch {
		/* package not resolvable from here (import-only exports) */
	}
	try {
		let dir = dirname(fileURLToPath(import.meta.url));
		for (let depth = 0; depth < 12 && dir !== dirname(dir); depth += 1, dir = dirname(dir)) {
			candidates.push(join(dir, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js"));
		}
	} catch {
		/* non-file URL — skip the walk */
	}
	for (const candidate of candidates) {
		if (candidate && existsSync(candidate)) return candidate;
	}
	const argv1 = process.argv[1];
	if (argv1 && /[\\/]pi-coding-agent[\\/]dist[\\/]bundle[\\/]cli\.js$/.test(argv1) && existsSync(argv1)) {
		return argv1;
	}
	throw new Error(
		"pi-substeps: could not locate the pi CLI bundle (dist/bundle/cli.js). " +
			"Install or link @earendil-works/pi-coding-agent so it is resolvable from this extension.",
	);
}

export interface RpcChildFactoryOptions {
	/** Injected for tests: (command, args, options) => fake child process. */
	spawn?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
	/** Tree-kill implementation; defaults to killTree(pid). */
	kill?: (pid: number) => Promise<void>;
	/** Directory for pid record files; default tmpdir/pi-substeps/runs. */
	runsDir?: string;
	/** CLI path override (tests); default resolveCliPath(). */
	cliPath?: string;
	/** Liveness probe for the settle sweep; default process.kill(pid, 0). */
	isAlive?: (pid: number) => boolean;
	/** Grace period after agent_settled before the settle sweep; default 2 s. */
	settleGraceMs?: number;
}

/** Grace period after `agent_settled` before the orphan sweep forces a kill. */
const SETTLE_GRACE_MS = 2_000;

/** Prompt ids must be unique per RPC session; a module counter is enough. */
let promptCounter = 0;

/**
 * Managed-child ChildFactory: one spawned `pi --mode rpc` process per
 * createChild() call, NDJSON-protocol mapped onto ChildHandle.
 */
export function rpcChildFactory(opts: RpcChildFactoryOptions = {}): ChildFactory {
	const spawnFn = opts.spawn ?? (nodeSpawn as unknown as NonNullable<RpcChildFactoryOptions["spawn"]>);
	const kill = opts.kill ?? ((pid: number) => killTree(pid));
	const runsDir = opts.runsDir ?? defaultRunsDir();

	return async (options: CreateChildOptions): Promise<ChildHandle> => {
		const cli = opts.cliPath ?? resolveCliPath();
		const args = [
			cli,
			"--mode",
			"rpc",
			"--no-session",
			"--exclude-tools",
			SUBSTEPS_TOOL_NAMES.join(","),
		];
		if (options.tools && options.tools.length > 0) args.push("--tools", options.tools.join(","));
		if (typeof options.model === "string" && options.model) args.push("--model", options.model);
		if (options.thinkingLevel) args.push("--thinking", String(options.thinkingLevel));

		const child = spawnFn(process.execPath, args, {
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
			detached: true,
			cwd: options.cwd,
		});

		return createRpcHandle(child, {
			pid: child.pid,
			kill,
			runsDir,
			cwd: options.cwd,
			isAlive: opts.isAlive ?? defaultIsAlive,
			settleGraceMs: opts.settleGraceMs ?? SETTLE_GRACE_MS,
		});
	};
}

function createRpcHandle(
	child: ChildProcess,
	ctx: {
		pid?: number;
		kill: (pid: number) => Promise<void>;
		runsDir: string;
		cwd?: string;
		isAlive: (pid: number) => boolean;
		settleGraceMs: number;
	},
): ChildHandle {
	const listeners = new Set<(event: ChildEvent) => void>();
	let buffer = "";
	let assistantText = "";
	let disposed = false;
	let exited = false;
	let sweepScheduled = false;
	let pending: { resolve: () => void; reject: (error: Error) => void } | undefined;

	const recordPath = ctx.pid != null ? join(ctx.runsDir, `child-${ctx.pid}.pid`) : undefined;
	if (recordPath) {
		try {
			mkdirSync(ctx.runsDir, { recursive: true });
			writeFileSync(recordPath, JSON.stringify({ pid: ctx.pid, startedAt: Date.now(), cwd: ctx.cwd }));
		} catch {
			/* pid records are best-effort */
		}
	}

	/**
	 * Settle hygiene: the child may outlive `agent_settled` briefly (stream
	 * flush, late tool cleanup). After a 2 s grace, dispose the handle (tree
	 * kill + pid-record cleanup) if nobody did yet; force-kill again if the
	 * process is somehow still alive. No orphans by design.
	 */
	const scheduleSettleSweep = (): void => {
		if (sweepScheduled || ctx.pid == null) return;
		sweepScheduled = true;
		const pid = ctx.pid;
		const timer = setTimeout(() => {
			if (disposed || exited) return;
			handle.dispose();
			if (ctx.isAlive(pid)) void ctx.kill(pid);
		}, ctx.settleGraceMs);
		timer.unref?.();
	};

	const onStdoutData = (chunk: Buffer | string): void => {
		buffer += typeof chunk === "string" ? chunk : chunk.toString();
		const lines = buffer.split("\n");
		buffer = lines.pop() ?? "";
		for (const line of lines) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			let parsed: unknown;
			try {
				parsed = JSON.parse(trimmed);
			} catch {
				continue; // unparsable line: skip
			}
			if (typeof parsed !== "object" || parsed === null) continue;
			const rec = parsed as {
				type?: unknown;
				assistantMessageEvent?: { type?: string; delta?: string };
			};
			// RPC responses acknowledge our stdin writes; engine activity only
			// comes from typed event records.
			if (typeof rec.type !== "string" || rec.type === "response") continue;

			if (
				rec.type === "message_update" &&
				rec.assistantMessageEvent?.type === "text_delta" &&
				typeof rec.assistantMessageEvent.delta === "string"
			) {
				assistantText += rec.assistantMessageEvent.delta;
			}

			const event = rec as ChildEvent;
			for (const listener of listeners) {
				try {
					listener(event);
				} catch {
					/* listeners must never break the stream */
				}
			}

			if (event.type === "agent_settled" && pending) {
				const settle = pending;
				pending = undefined;
				settle.resolve();
				scheduleSettleSweep();
			}
		}
	};

	const onExit = (code: number | null): void => {
		exited = true;
		if (pending) {
			const settle = pending;
			pending = undefined;
			settle.reject(new Error(`Child process exited before settling (exit code ${code ?? "?"})`));
		}
	};

	child.stdout?.on("data", onStdoutData);
	child.stdin?.on?.("error", () => {
		/* EPIPE after settle: the child is done, nothing to write anymore */
	});
	child.on("exit", onExit);

	const handle: ChildHandle & { pid?: number } = {
		prompt: (text: string): Promise<void> =>
			new Promise<void>((resolve, reject) => {
				pending = { resolve, reject };
				const line = JSON.stringify({ id: `substeps-prompt-${++promptCounter}`, type: "prompt", message: text }) + "\n";
				try {
					child.stdin?.write(line);
				} catch {
					/* EPIPE: child already exited; the exit handler rejects */
				}
			}),
		abort: async (): Promise<void> => {
			if (ctx.pid != null) await ctx.kill(ctx.pid);
		},
		getLastAssistantText: () => assistantText || undefined,
		subscribe: (listener: (event: ChildEvent) => void): (() => void) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		dispose: (): void => {
			if (disposed) return;
			disposed = true;
			listeners.clear();
			try {
				child.stdout?.removeListener("data", onStdoutData);
			} catch {
				/* fake streams may not support removeListener */
			}
			try {
				child.removeListener("exit", onExit);
			} catch {
				/* ignore */
			}
			if (recordPath) {
				try {
					rmSync(recordPath, { force: true });
				} catch {
					/* best-effort */
				}
			}
			if (ctx.pid != null) void ctx.kill(ctx.pid);
		},
		...(ctx.pid != null ? { pid: ctx.pid } : {}),
	};

	return handle;
}