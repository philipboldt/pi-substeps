/**
 * Live progress channel: forwards a step's child events as ONE notify line
 * per meaningful moment, so the manager sees the subagent WITHOUT polling.
 *
 * The manager process already receives every child event push-based over the
 * RPC stdout NDJSON pipe (src/child-rpc.ts). This emitter turns that stream
 * into human-readable progress lines:
 *
 *   s3 · ⏳ bash ($ npm test)
 *   s3 · ✓ bash done
 *   s3 · 🧠 thinking…
 *   s3 · ❯ …the tail of what the subagent just wrote
 *   s3 · ↻ turn 2 done
 *
 * The extension feeds each line to ctx.ui.notify: in TUI it shows as a
 * notification; in RPC/chat mode pi turns it into an `extension_ui_request`
 * record (method=notify) on the manager's stdout stream, which the driver (or
 * any RPC client) prints live — no sleep polling needed.
 *
 * Rules (per spec): tool_start/tool_end/turn_end queue an IMMEDIATE line;
 * text/thinking deltas are BATCHED and flushed on a throttle window; global
 * throttle of max ~1 line per PROGRESS_THROTTLE_MS; hard cap of
 * PROGRESS_MAX_LINES lines per run. flush() drains whatever is pending when
 * the run ends (bypassing the throttle).
 *
 * Pure logic — timers, clock, and emit are injectable; no pi dependency.
 */

import type { ChildEvent } from "./child/types.ts";
import {
	DEFAULT_PROGRESS_MAX_LINES,
	DEFAULT_PROGRESS_THROTTLE_MS,
	progressMaxLines,
	progressThrottleMs,
} from "./config.ts";
import { formatToolCall } from "./format.ts";

/** Max one progress line per this many milliseconds (default; env: PI_SUBSTEPS_PROGRESS_THROTTLE_MS). */
export const PROGRESS_THROTTLE_MS = DEFAULT_PROGRESS_THROTTLE_MS;

/** Hard cap of progress lines per run (default; env: PI_SUBSTEPS_PROGRESS_MAX_LINES). */
export const PROGRESS_MAX_LINES = DEFAULT_PROGRESS_MAX_LINES;

/** Batched text is truncated to this tail (chars) for the notify line. */
const TEXT_TAIL_CHARS = 80;

export interface ProgressSchedule {
	cancel(): void;
}

export interface ProgressEmitterOptions {
	/** Step id for the line prefix (e.g. "s3"); resolved lazily per event. */
	getStepId: () => string;
	/** Line sink (the extension wires this to ctx.ui.notify). */
	emit: (line: string) => void;
	/** Throttle window; default PROGRESS_THROTTLE_MS (1500). */
	throttleMs?: number;
	/** Cap of emitted lines per run; default PROGRESS_MAX_LINES (120). */
	maxLines?: number;
	/** Clock; default Date.now (tests fake it). */
	now?: () => number;
	/** Timer factory; default setTimeout (tests fake it or inject). */
	schedule?: (fn: () => void, ms: number) => ProgressSchedule;
}

export interface ProgressEmitter {
	/** Feed one child event (engine.onEvent listener shape). */
	onEvent(event: ChildEvent): void;
	/** Drain pending lines immediately (call when the run ends). */
	flush(): void;
	/** Lines emitted so far (tests/assertions). */
	lineCount(): number;
}

const defaultSchedule: NonNullable<ProgressEmitterOptions["schedule"]> = (fn, ms) => {
	const timer = setTimeout(fn, ms);
	(timer as { unref?: () => void }).unref?.();
	return { cancel: () => clearTimeout(timer) };
};

/** Flatten whitespace and keep the tail (streams grow forward). */
function textTail(text: string): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > TEXT_TAIL_CHARS ? `…${flat.slice(-TEXT_TAIL_CHARS)}` : flat;
}

export function createProgressEmitter(opts: ProgressEmitterOptions): ProgressEmitter {
	const throttleMs = opts.throttleMs ?? progressThrottleMs();
	const maxLines = opts.maxLines ?? progressMaxLines();
	const now = opts.now ?? Date.now;
	const schedule = opts.schedule ?? defaultSchedule;

	/** Immediate lines (tool_start/tool_end/turn_end), FIFO. */
	const queue: string[] = [];
	/** Batched streaming deltas (coalesced into one line per window). */
	let pendingText = "";
	let pendingThinkingChars = 0;
	let turns = 0;
	let lastEmitAt = Number.NEGATIVE_INFINITY;
	let lines = 0;
	let timer: ProgressSchedule | undefined;
	let stopped = false;

	function hasPending(): boolean {
		return queue.length > 0 || pendingText.length > 0 || pendingThinkingChars > 0;
	}

	function hasWork(): boolean {
		return !stopped && hasPending();
	}

	function emitLine(line: string): void {
		if (lines >= maxLines) return;
		lines += 1;
		lastEmitAt = now();
		try {
			opts.emit(line);
		} catch {
			/* the sink must never break the run */
		}
	}

	function queueLine(line: string): void {
		if (stopped || lines + queue.length >= maxLines) return;
		queue.push(line);
	}

	/** One drain pass: wait out the throttle, then emit at most one line. */
	function drain(): void {
		timer = undefined;
		if (!hasWork()) return;
		const wait = throttleMs - (now() - lastEmitAt);
		if (wait > 0) {
			timer = schedule(drain, wait);
			return;
		}
		if (queue.length > 0) {
			emitLine(queue.shift()!);
		} else if (pendingText.length > 0) {
			const tail = textTail(pendingText);
			pendingText = "";
			if (tail) emitLine(`${opts.getStepId()} · ❯ ${tail}`);
		} else if (pendingThinkingChars > 0) {
			pendingThinkingChars = 0;
			emitLine(`${opts.getStepId()} · 🧠 thinking…`);
		}
		if (hasWork()) timer = schedule(drain, throttleMs);
	}

	function ensureScheduled(): void {
		if (!timer && !stopped && hasWork()) timer = schedule(drain, Math.max(0, throttleMs - (now() - lastEmitAt)));
	}

	return {
		onEvent(event: ChildEvent): void {
			if (stopped) return;
			const stepId = opts.getStepId();
			switch (event.type) {
				case "tool_execution_start": {
					const name = String(event.toolName ?? "tool");
					const preview = formatToolCall(name, event.args ?? event.input);
					queueLine(`${stepId} · ⏳ ${name} (${preview})`);
					ensureScheduled();
					return;
				}
				case "tool_execution_end": {
					const name = String(event.toolName ?? event.toolCallId ?? "tool");
					const failed = event.isError === true;
					queueLine(`${stepId} · ${failed ? "✗" : "✓"} ${name} ${failed ? "failed" : "done"}`);
					ensureScheduled();
					return;
				}
				case "turn_end": {
					turns += 1;
					queueLine(`${stepId} · ↻ turn ${turns} done`);
					ensureScheduled();
					return;
				}
				case "message_update": {
					const update = event.assistantMessageEvent as { type?: string; delta?: string } | undefined;
					if (update?.type === "text_delta" && typeof update.delta === "string" && update.delta.length > 0) {
						pendingText += update.delta;
						if (pendingText.length > TEXT_TAIL_CHARS * 4) pendingText = pendingText.slice(-TEXT_TAIL_CHARS * 4);
						ensureScheduled();
					} else if (update?.type === "thinking_delta" && typeof update.delta === "string" && update.delta.length > 0) {
						pendingThinkingChars += update.delta.length;
						ensureScheduled();
					}
					return;
				}
				default:
					return;
			}
		},
		flush(): void {
			timer?.cancel();
			timer = undefined;
			stopped = true;
			while (hasPending()) {
				if (queue.length > 0) {
					emitLine(queue.shift()!);
				} else if (pendingText.length > 0) {
					const tail = textTail(pendingText);
					pendingText = "";
					if (tail) emitLine(`${opts.getStepId()} · ❯ ${tail}`);
				} else if (pendingThinkingChars > 0) {
					pendingThinkingChars = 0;
					emitLine(`${opts.getStepId()} · 🧠 thinking…`);
				} else {
					break;
				}
			}
		},
		lineCount: () => lines,
	};
}