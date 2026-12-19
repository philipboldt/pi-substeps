import { EventEmitter } from "node:events";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChildEvent } from "../src/child.ts";
import { killTree, resolveCliPath, rpcChildFactory, type KillRunner } from "../src/child-rpc.ts";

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