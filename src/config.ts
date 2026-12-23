/**
 * Typed env access + defaults — the single doc point for PI_SUBSTEPS_* config.
 *
 * Every value is a plain function reading `process.env` at call time (no
 * module-level caching), so swapping process.env between calls takes effect.
 * Each function also accepts an explicit env record for DI-style tests.
 *
 * Known variables:
 *   PI_SUBSTEPS_CHILD                     inprocess | rpc (default rpc)
 *   PI_SUBSTEPS_RUNS_DIR                  pid-record dir (default tmpdir/pi-substeps/runs)
 *   PI_SUBSTEPS_RESULTS_DIR               step-result artifact dir (default <runs-dir root>/results)
 *   PI_SUBSTEPS_SETTLE_GRACE_MS           settle sweep grace (default 2000)
 *   PI_SUBSTEPS_PROGRESS_THROTTLE_MS      progress line throttle (default 1500)
 *   PI_SUBSTEPS_PROGRESS_MAX_LINES        progress line cap per run (default 120)
 *   PI_SUBSTEPS_IDLE_TIMEOUT_MS           idle watchdog window (default 600000 = 10 min; 0 = off)
 *   PI_SUBSTEPS_TIMEOUT_SEC               per-step hard timeout (default off)
 *   PI_SUBSTEPS_MAX_TURNS                 per-step turn budget (default off)
 *   PI_SUBSTEPS_CLI                       pi CLI bundle path (see cli-path.ts)
 *   PI_SUBSTEPS_DEBUG                     1 → mirror child events to stderr (engine.ts)
 */

import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** Which child backend runs a step: managed RPC process (default) or in-process SDK. */
export type ChildBackend = "rpc" | "inprocess";

/**
 * Child factory selection: `PI_SUBSTEPS_CHILD=inprocess` selects the in-process
 * SDK session (escape hatch / test mode); anything else (unset included) is rpc.
 */
export function childBackend(env: Record<string, string | undefined> = process.env): ChildBackend {
	return env.PI_SUBSTEPS_CHILD === "inprocess" ? "inprocess" : "rpc";
}

/** Default runs directory when PI_SUBSTEPS_RUNS_DIR is unset: tmpdir/pi-substeps/runs. */
export function defaultRunsDir(): string {
	return join(tmpdir(), "pi-substeps", "runs");
}

/** Directory for child pid records (orphan reconciliation input); PI_SUBSTEPS_RUNS_DIR overrides. */
export function runsDir(env: Record<string, string | undefined> = process.env): string {
	const override = env.PI_SUBSTEPS_RUNS_DIR?.trim();
	return override ? override : defaultRunsDir();
}

/** Default results directory: tmpdir/pi-substeps/results. */
export function defaultResultsDir(): string {
	return join(tmpdir(), "pi-substeps", "results");
}

/**
 * Directory for durable step-result artifacts. PI_SUBSTEPS_RESULTS_DIR
 * overrides; otherwise a sibling of the runs dir (<runs-dir root>/results),
 * mirroring the runs/ layout: results/<sessionId>/<stepId>-<attempt>.md.
 */
export function resultsDir(env: Record<string, string | undefined> = process.env): string {
	const override = env.PI_SUBSTEPS_RESULTS_DIR?.trim();
	return override ? override : join(dirname(runsDir(env)), "results");
}

/** Parse a positive-integer env override; unset/blank/invalid falls back to `fallback`. */
function envPositiveInt(env: Record<string, string | undefined>, name: string, fallback: number): number {
	const raw = env[name]?.trim();
	if (!raw) return fallback;
	const n = Number(raw);
	return Number.isInteger(n) && n > 0 ? n : fallback;
}

/** Default grace period after `agent_settled` before the settle sweep force-kills. */
export const DEFAULT_SETTLE_GRACE_MS = 2_000;

/** Grace period after `agent_settled` before the settle sweep forces a kill. */
export function settleGraceMs(env: Record<string, string | undefined> = process.env): number {
	return envPositiveInt(env, "PI_SUBSTEPS_SETTLE_GRACE_MS", DEFAULT_SETTLE_GRACE_MS);
}

/** Default throttle window of the live progress channel: 1500 ms. */
export const DEFAULT_PROGRESS_THROTTLE_MS = 1_500;

/** Throttle window: max ~1 progress line per this many ms. */
export function progressThrottleMs(env: Record<string, string | undefined> = process.env): number {
	return envPositiveInt(env, "PI_SUBSTEPS_PROGRESS_THROTTLE_MS", DEFAULT_PROGRESS_THROTTLE_MS);
}

/** Default hard cap of progress lines per run: 120. */
export const DEFAULT_PROGRESS_MAX_LINES = 120;

/** Hard cap of emitted progress lines per run. */
export function progressMaxLines(env: Record<string, string | undefined> = process.env): number {
	return envPositiveInt(env, "PI_SUBSTEPS_PROGRESS_MAX_LINES", DEFAULT_PROGRESS_MAX_LINES);
}

/**
 * Default idle watchdog window: 10 minutes without a single child event →
 * the engine aborts the child (subagents-ex stall semantics).
 */
export const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60_000;

/**
 * Idle watchdog window: abort a step when the child emits nothing for this
 * long (any child event resets it). 0 disables the watchdog.
 * PI_SUBSTEPS_IDLE_TIMEOUT_MS overrides (default 600000).
 */
export function idleTimeoutMs(env: Record<string, string | undefined> = process.env): number {
	const raw = env.PI_SUBSTEPS_IDLE_TIMEOUT_MS?.trim();
	if (!raw) return DEFAULT_IDLE_TIMEOUT_MS;
	const n = Number(raw);
	return Number.isInteger(n) && n >= 0 ? n : DEFAULT_IDLE_TIMEOUT_MS;
}

/**
 * Per-step hard timeout in seconds (default: off). PI_SUBSTEPS_TIMEOUT_SEC
 * sets the process-wide default; per-run overrides go through RunStepOptions.
 */
export function stepTimeoutSec(env: Record<string, string | undefined> = process.env): number | undefined {
	const raw = env.PI_SUBSTEPS_TIMEOUT_SEC?.trim();
	if (!raw) return undefined;
	const n = Number(raw);
	return Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * Per-step turn budget (default: off). The engine counts `turn_end` child
 * events; reaching the budget aborts the child. PI_SUBSTEPS_MAX_TURNS sets
 * the process-wide default.
 */
export function stepMaxTurns(env: Record<string, string | undefined> = process.env): number | undefined {
	const raw = env.PI_SUBSTEPS_MAX_TURNS?.trim();
	if (!raw) return undefined;
	const n = Number(raw);
	return Number.isInteger(n) && n > 0 ? n : undefined;
}

/**
 * Normalise the `watch` tool param before the mode switch. The parent model
 * sometimes serialises booleans as strings ("False"/"True" seen in driver
 * sessions): coerce those, keep anything else as-is.
 *
 * "window" is a legacy value from when it opened an external terminal watch
 * window. The window watcher is gone, so the mode switch in step.ts/run.ts
 * treats "window" exactly like "auto" (live trace inline in the TUI chat
 * window, 'none' in RPC/print); it is still accepted and returned verbatim
 * so no caller breaks.
 */
export function coerceWatchValue(value: unknown): "auto" | "overlay" | "window" | boolean {
	if (typeof value === "string") {
		const lowered = value.trim().toLowerCase();
		if (lowered === "false") return false;
		if (lowered === "true") return true;
	}
	return value as "auto" | "overlay" | "window" | boolean;
}