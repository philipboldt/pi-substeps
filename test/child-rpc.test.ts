import { EventEmitter } from "node:events";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChildEvent } from "../src/child.ts";
import {
	killTree,
	pruneRunLogs,
	reconcileOrphans,
	resolveCliPath,
	rpcChildFactory,
	WATCH_LOG_MAX_AGE_MS,
	type KillRunner,
} from "../src/child-rpc.ts";

/** EventEmitter-based fake child process (stdout via .emitLine). */
class FakeStdin {
	writes: string[] = [];
	write(data: string): boolean {
		this.writes.push(data);
		return true;
	}
	on(_event: string, _listener: (...args: unknown[]) => void): this {
		return this;
	}
}

class FakeChildProcess extends EventEmitter {
	pid = 4321;
	stdin = new FakeStdin();
	stdout = new EventEmitter();
	stderr = new EventEmitter();
	killSignals: Array<NodeJS.Signals | number> = [];

	kill(signal?: NodeJS.Signals | number): boolean {
		this.killSignals.push(signal ?? 0);
		return true;
	}

	/** Feed one NDJSON line (object or raw string) into stdout. */
	emitLine(rec: unknown): void {
		const line = typeof rec === "string" ? rec : JSON.stringify(rec);
		this.stdout.emit("data", Buffer.from(line + "\n"));
	}

	exit(code: number | null = 0): void {
		this.emit("exit", code, null);
	}
}

function makeFactory(overrides?: { isAlive?: (pid: number) => boolean }) {
	const children: FakeChildProcess[] = [];
	const spawnCalls: Array<{ command: string; args: string[]; options: SpawnOptions }> = [];
	const killed: number[] = [];
	const runsDir = mkdtempSync(join(tmpdir(), "substeps-child-rpc-"));

	const factory = rpcChildFactory({
		runsDir,
		cliPath: "/fake/pi-cli.js",
		kill: async (pid: number) => {
			killed.push(pid);
		},
		isAlive: overrides?.isAlive ?? (() => true),
		spawn: (command: string, args: string[], options: SpawnOptions) => {
			spawnCalls.push({ command, args, options });
			const child = new FakeChildProcess();
			children.push(child);
			return child as unknown as ChildProcess;
		},
	});

	return { factory, children, spawnCalls, killed, runsDir };
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe("rpcChildFactory", () => {
	it("spawns node <cli> with rpc flags, hidden + detached, and the given cwd", async () => {
		const { factory, spawnCalls } = makeFactory();
		await factory({ cwd: "C:/work/project" });

		expect(spawnCalls).toHaveLength(1);
		const { command, args, options } = spawnCalls[0];
		expect(command).toBe(process.execPath);
		expect(args[0]).toBe("/fake/pi-cli.js");
		expect(args).toContain("--mode");
		expect(args).toContain("rpc");
		expect(args).toContain("--no-session");
		expect(args).toContain("--exclude-tools");
		expect(args[args.indexOf("--exclude-tools") + 1]).toBe("substeps_plan,substeps_status,substeps_step");
		expect(options.windowsHide).toBe(true);
		expect(options.detached).toBe(true);
		expect(options.stdio).toEqual(["pipe", "pipe", "pipe"]);
		expect(options.cwd).toBe("C:/work/project");
	});

	it("writes a pid record on spawn and exposes the pid on the handle", async () => {
		const { factory, children, runsDir } = makeFactory();
		const child = await factory({});

		expect(child.pid).toBe(4321);
		const recordPath = join(runsDir, "child-4321.pid");
		expect(existsSync(recordPath)).toBe(true);
		const record = JSON.parse(readFileSync(recordPath, "utf8"));
		expect(record.pid).toBe(4321);
		expect(typeof record.startedAt).toBe("number");
		expect(children[0].pid).toBe(4321);

		child.dispose();
		rmSync(runsDir, { recursive: true, force: true });
	});

	it("prompt writes an NDJSON prompt line to stdin and resolves on agent_settled", async () => {
		const { factory, children, runsDir } = makeFactory();
		const child = await factory({});
		const fake = children[0];

		const run = child.prompt("do the thing");
		expect(fake.stdin.writes).toHaveLength(1);
		const rec = JSON.parse(fake.stdin.writes[0]);
		expect(rec.type).toBe("prompt");
		expect(rec.message).toBe("do the thing");
		expect(typeof rec.id).toBe("string");
		expect(rec.id.length).toBeGreaterThan(0);

		fake.emitLine({ type: "agent_started" });
		fake.emitLine({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "he" } });
		fake.emitLine({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "llo" } });
		fake.emitLine({ type: "agent_settled" });
		await run;

		child.dispose();
		rmSync(runsDir, { recursive: true, force: true });
	});

	it("prompt ids are unique across prompts", async () => {
		const { factory, children, runsDir } = makeFactory();
		const child = await factory({});
		const fake = children[0];

		const first = child.prompt("one");
		fake.emitLine({ type: "agent_settled" });
		await first;
		const second = child.prompt("two");
		fake.emitLine({ type: "agent_settled" });
		await second;

		const ids = fake.stdin.writes.map((line) => JSON.parse(line).id);
		expect(new Set(ids).size).toBe(2);

		child.dispose();
		rmSync(runsDir, { recursive: true, force: true });
	});

	it("subscribers receive the filtered event sequence (response records dropped)", async () => {
		const { factory, children, runsDir } = makeFactory();
		const child = await factory({});
		const fake = children[0];
		const events: ChildEvent[] = [];
		child.subscribe((event) => events.push(event));

		fake.emitLine({ type: "agent_started" });
		fake.emitLine({ type: "response", text: "ack of a stdin write" }); // dropped
		fake.emitLine("not json at all"); // dropped
		fake.emitLine({ noType: true }); // dropped
		fake.emitLine([1, 2, 3]); // dropped
		fake.emitLine({ type: "tool_execution_start", toolName: "bash" });
		fake.emitLine({ type: "agent_settled" });

		expect(events.map((event) => event.type)).toEqual(["agent_started", "tool_execution_start", "agent_settled"]);

		child.dispose();
		rmSync(runsDir, { recursive: true, force: true });
	});

	it("getLastAssistantText accumulates text_delta records only", async () => {
		const { factory, children, runsDir } = makeFactory();
		const child = await factory({});
		const fake = children[0];

		expect(child.getLastAssistantText()).toBeUndefined();

		const run = child.prompt("go");
		fake.emitLine({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "hmm" } });
		fake.emitLine({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Report: " } });
		fake.emitLine({ type: "message_update", assistantMessageEvent: { type: "toolcall_delta", delta: "ls" } });
		fake.emitLine({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "all done." } });
		fake.emitLine({ type: "agent_settled" });
		await run;

		expect(child.getLastAssistantText()).toBe("Report: all done.");

		child.dispose();
		rmSync(runsDir, { recursive: true, force: true });
	});

	it("prompt rejects when the child exits before settling", async () => {
		const { factory, children, runsDir } = makeFactory();
		const child = await factory({});
		const fake = children[0];

		const run = child.prompt("go");
		fake.exit(3);

		await expect(run).rejects.toThrow(/exit code 3/);

		child.dispose();
		rmSync(runsDir, { recursive: true, force: true });
	});

	it("dispose is idempotent: kills once and removes the pid record", async () => {
		const { factory, children, killed, runsDir } = makeFactory();
		const child = await factory({});
		const fake = children[0];
		const recordPath = join(runsDir, `child-${fake.pid}.pid`);
		expect(existsSync(recordPath)).toBe(true);

		child.dispose();
		child.dispose();
		child.dispose();

		expect(killed).toEqual([4321]);
		expect(existsSync(recordPath)).toBe(false);

		// Events after dispose no longer reach subscribers (listeners cleared).
		const events: ChildEvent[] = [];
		child.subscribe((event) => events.push(event));
		fake.emitLine({ type: "agent_started" });
		expect(events).toHaveLength(0);

		rmSync(runsDir, { recursive: true, force: true });
	});

	it("abort kills the child tree", async () => {
		const { factory, killed, runsDir } = makeFactory();
		const child = await factory({});

		await child.abort();

		expect(killed).toEqual([4321]);

		child.dispose();
		rmSync(runsDir, { recursive: true, force: true });
	});
});

describe("rpcChildFactory settle sweep", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("sweeps after the grace period: disposes and force-kills a still-alive child", async () => {
		vi.useFakeTimers();
		const { factory, children, killed, runsDir } = makeFactory({ isAlive: () => true });
		const child = await factory({});
		const fake = children[0];
		const recordPath = join(runsDir, `child-${fake.pid}.pid`);

		const run = child.prompt("go");
		fake.emitLine({ type: "agent_settled" });
		await run;

		// Settled, but nobody disposed yet: nothing killed during the grace.
		expect(killed).toEqual([]);

		vi.advanceTimersByTime(2_000);
		// Sweep: dispose (tree-kill + record cleanup) + force kill (still alive).
		expect(killed).toEqual([4321, 4321]);
		expect(existsSync(recordPath)).toBe(false);

		rmSync(runsDir, { recursive: true, force: true });
	});

	it("single kill when the process died within the grace period", async () => {
		vi.useFakeTimers();
		const { factory, children, killed, runsDir } = makeFactory({ isAlive: () => false });
		const child = await factory({});
		const fake = children[0];

		const run = child.prompt("go");
		fake.emitLine({ type: "agent_settled" });
		await run;

		vi.advanceTimersByTime(2_000);
		expect(killed).toEqual([4321]); // dispose kill only; probe says dead

		rmSync(runsDir, { recursive: true, force: true });
	});

	it("skips the sweep when the handle was disposed before the grace elapsed", async () => {
		vi.useFakeTimers();
		const { factory, children, killed, runsDir } = makeFactory();
		const child = await factory({});
		const fake = children[0];

		const run = child.prompt("go");
		fake.emitLine({ type: "agent_settled" });
		await run;
		child.dispose(); // e.g. the engine's finally block

		vi.advanceTimersByTime(5_000);
		expect(killed).toEqual([4321]); // dispose kill only, no sweep double-kill

		rmSync(runsDir, { recursive: true, force: true });
	});

	it("skips the sweep when the child process exited on its own", async () => {
		vi.useFakeTimers();
		const { factory, children, killed, runsDir } = makeFactory();
		const child = await factory({});
		const fake = children[0];

		const run = child.prompt("go");
		fake.emitLine({ type: "agent_settled" });
		await run;
		fake.exit(0);

		vi.advanceTimersByTime(5_000);
		expect(killed).toEqual([]);

		rmSync(runsDir, { recursive: true, force: true });
	});
});

describe("killTree", () => {
	it("win32: taskkill /pid <pid> /T /F, hidden, with timeout", async () => {
		vi.spyOn(process, "platform", "get").mockReturnValue("win32");
		const runner = vi.fn() as unknown as KillRunner;

		await killTree(9876, runner);

		expect(runner).toHaveBeenCalledTimes(1);
		expect(runner).toHaveBeenCalledWith("taskkill", ["/pid", "9876", "/T", "/F"], {
			stdio: "ignore",
			windowsHide: true,
			timeout: 2_000,
		});
	});

	it("posix: kill -TERM -<pid> (process group), no SIGKILL when already dead", async () => {
		vi.spyOn(process, "platform", "get").mockReturnValue("linux");
		const calls: string[][] = [];
		const runner: KillRunner = (command, args) => {
			calls.push([command, ...args]);
		};
		const isAlive = vi.fn(() => false);

		await killTree(1234, runner, isAlive);

		expect(calls).toEqual([["kill", "-TERM", "-1234"]]);
		expect(isAlive).not.toHaveBeenCalled();
	});

	it("posix: SIGKILL after the grace period when the group is still alive", async () => {
		vi.useFakeTimers();
		vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
		const calls: string[][] = [];
		const runner: KillRunner = (command, args) => {
			calls.push([command, ...args]);
		};
		const isAlive = vi.fn(() => true);

		await killTree(1234, runner, isAlive);
		expect(calls).toEqual([["kill", "-TERM", "-1234"]]);

		vi.advanceTimersByTime(5_000);
		expect(calls).toEqual([
			["kill", "-TERM", "-1234"],
			["kill", "-KILL", "-1234"],
		]);
	});

	it("never throws when the runner throws", async () => {
		vi.spyOn(process, "platform", "get").mockReturnValue("win32");
		const runner: KillRunner = () => {
			throw new Error("taskkill missing");
		};
		await expect(killTree(55, runner)).resolves.toBeUndefined();
	});
});

describe("resolveCliPath", () => {
	it("resolves the pi CLI bundle from the consumer tree", () => {
		const cli = resolveCliPath();
		expect(cli).toBeTruthy();
		expect(existsSync(cli)).toBe(true);
		expect(cli.replace(/\\/g, "/")).toMatch(/pi-coding-agent[\\/]dist[\\/]bundle[\\/]cli\.js$/);
	});
});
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
