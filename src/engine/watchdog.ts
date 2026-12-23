/**
 * Per-run watchdog/limits (subagents-ex semantics): a hard timeout, an idle
 * watchdog reset by EVERY child event, and an optional turn budget. Any
 * trigger stops the run (the engine flips it into aborted and tree-kills the
 * child via its handle); an external abort signal stops it without a
 * stopReason.
 */

import type { WatchdogStopReason } from "./types.ts";

export interface RunWatchdogOptions {
	/** Idle window in ms; any child event resets it (0/undefined = off). */
	idleMs: number;
	/** Hard timeout in seconds, armed once when the first prompt is sent (0/undefined = off). */
	timeoutSec: number | undefined;
	/** Turn budget for the run (0/undefined = off). */
	maxTurns: number | undefined;
	/** External abort signal (e.g. the parent tool call's signal). */
	signal?: AbortSignal;
	/**
	 * A stop trigger fired. reason undefined = external abort (no stopReason);
	 * a message is added as an activity note when present. The engine flips the
	 * run into aborted and tree-kills the child in the handler.
	 */
	onStop: (reason: WatchdogStopReason | undefined, message?: string) => void;
}

export class RunWatchdog {
	#idleMs: number;
	#timeoutSec: number | undefined;
	#maxTurns: number | undefined;
	#signal: AbortSignal | undefined;
	#onStop: (reason: WatchdogStopReason | undefined, message?: string) => void;
	#turns = 0;
	#idleTimer: ReturnType<typeof setTimeout> | undefined;
	#hardTimer: ReturnType<typeof setTimeout> | undefined;
	#onAbortListener: (() => void) | undefined;

	constructor(options: RunWatchdogOptions) {
		this.#idleMs = options.idleMs;
		this.#timeoutSec = options.timeoutSec;
		this.#maxTurns = options.maxTurns;
		this.#signal = options.signal;
		this.#onStop = options.onStop;
		if (options.signal) {
			this.#onAbortListener = () => this.#stop();
			if (options.signal.aborted) this.#onAbortListener();
			else options.signal.addEventListener("abort", this.#onAbortListener, { once: true });
		}
	}

	/** One turn ended: count it against the turn budget. */
	noteTurn(): void {
		if (this.#maxTurns) {
			this.#turns += 1;
			if (this.#turns >= this.#maxTurns) this.#stop("max_turns", `Turn budget reached (${this.#maxTurns} turns) — aborting`);
		}
	}

	/** Start the idle window (also armed once right after the prompt is sent). */
	armIdle(): void {
		if (!this.#idleMs) return;
		if (this.#idleTimer) clearTimeout(this.#idleTimer);
		this.#idleTimer = setTimeout(
			() => this.#stop("idle", `No child events for ${Math.round(this.#idleMs / 1000)}s — idle watchdog abort`),
			this.#idleMs,
		);
		(this.#idleTimer as { unref?: () => void }).unref?.();
	}

	/** Arm the hard timeout once (set from the first prompt). */
	armHardTimeout(): void {
		if (!this.#timeoutSec || this.#hardTimer) return;
		this.#hardTimer = setTimeout(
			() => this.#stop("timeout", `Step exceeded its ${this.#timeoutSec}s timeout — aborting`),
			this.#timeoutSec * 1000,
		);
		(this.#hardTimer as { unref?: () => void }).unref?.();
	}

	/** A trigger fired: hand it to the engine (which aborts the child). */
	#stop(reason?: WatchdogStopReason, message?: string): void {
		this.#onStop(reason, message);
	}

	/** Clear timers and detach the signal listener. */
	dispose(): void {
		if (this.#idleTimer) clearTimeout(this.#idleTimer);
		if (this.#hardTimer) clearTimeout(this.#hardTimer);
		if (this.#signal && this.#onAbortListener) this.#signal.removeEventListener("abort", this.#onAbortListener);
	}
}