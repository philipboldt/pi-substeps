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

import { spawn as nodeSpawn } from "node:child_process";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import type { ChildEvent, ChildFactory, ChildHandle, CreateChildOptions } from "./types.ts";
import { SUBSTEPS_TOOL_NAMES } from "./types.ts";
import { resolveCliPath } from "../cli-path.ts";
import { runsDir as configRunsDir, settleGraceMs as configSettleGraceMs } from "../config.ts";
import { defaultRunsDir, removePidRecord, writePidRecord } from "./records.ts";
import { defaultIsAlive, killTree } from "./process.ts";

export { resolveCliPath } from "../cli-path.ts";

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
	/** Grace period after agent_settled before the settle sweep; default config.settleGraceMs() (2 s). */
	settleGraceMs?: number;
}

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
		// Agent type system prompt (PLAN.md 2.4): the pi CLI's --system-prompt
		// flag replaces the base prompt with exactly this text.
		if (options.systemPrompt) args.push("--system-prompt", options.systemPrompt);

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
			settleGraceMs: opts.settleGraceMs ?? configSettleGraceMs(),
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

	const recordPath = ctx.pid != null ? writePidRecord(ctx.runsDir, ctx.pid, ctx.cwd) : undefined;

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
		steer: (message: string): Promise<void> => {
			// RPC `steer` command: delivered after the current assistant turn,
			// before the next LLM call. Fire-and-forget: the response ack is a
			// `response` record the stream parser already skips; EPIPE after
			// settle just means the child finished first.
			const line = JSON.stringify({ id: `substeps-steer-${++promptCounter}`, type: "steer", message }) + "\n";
			child.stdin?.write(line);
			return Promise.resolve();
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
			if (recordPath) removePidRecord(recordPath);
			if (ctx.pid != null) void ctx.kill(ctx.pid);
		},
		...(ctx.pid != null ? { pid: ctx.pid } : {}),
	};

	return handle;
}