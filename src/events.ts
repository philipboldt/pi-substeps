/**
 * Event bus (PLAN.md 3.6): emit `substeps:run_started|updated|settled` via
 * pi's shared extension event bus (`pi.events`), so other extensions (and
 * the wt watcher) can subscribe to step runs instead of scraping stderr.
 * `PI_SUBSTEPS_DEBUG` stays the debug path — the bus is additive: the
 * existing engine onUpdate/onEvent subscribers (viewer, progress, live
 * wiring) keep working untouched.
 *
 * The engine drives the bus from its existing emit points:
 * - run_started — a step run (worker or reviewer gate) was published.
 * - run_updated — every engine emit while the run is live (child progress,
 *   activity notes, revision bumps).
 * - run_settled — the run finished (done/error/aborted), exactly once per
 *   run handle, after its duration is final.
 *
 * Pure logic — the channel sink and the payload builder are injectable; no
 * pi dependency.
 */

import type { RunHandle, RunStatus, WatchdogStopReason } from "./engine/types.ts";
import type { UsageTotals } from "./usage.ts";

/** pi.events channel names (PLAN.md 3.6). */
export const SUBSTEPS_EVENT_RUN_STARTED = "substeps:run_started";
export const SUBSTEPS_EVENT_RUN_UPDATED = "substeps:run_updated";
export const SUBSTEPS_EVENT_RUN_SETTLED = "substeps:run_settled";

/** All three channel names, for documentation/tests. */
export const SUBSTEPS_EVENT_CHANNELS = [SUBSTEPS_EVENT_RUN_STARTED, SUBSTEPS_EVENT_RUN_UPDATED, SUBSTEPS_EVENT_RUN_SETTLED] as const;

/**
 * Payload of every bus event: a snapshot of the run handle. Subscribers get
 * everything needed to track a run without reaching into engine internals.
 */
export interface SubstepsRunEvent {
	stepId: string;
	stepTitle: string;
	status: RunStatus;
	/** Engine handle revision (bumped on every change; cheap change detection). */
	revision: number;
	startedAt: number;
	/** 1-based attempt number of this run (retries bump it). */
	attempt?: number;
	endedAt?: number;
	/** Run duration in ms; present once the run settled. */
	durationMs?: number;
	/** Set when a watchdog/limit stopped the run. */
	stopReason?: WatchdogStopReason;
	error?: string;
	/** LLM usage accumulated so far (PLAN.md 3.5); absent until the first message_end. */
	usage?: UsageTotals;
	/** Activity-log entries so far. */
	activityCount: number;
	/** Label of the most recent activity, when the log has any. */
	lastActivity?: string;
	/** OS pid of the managed child, when the factory exposes one. */
	childPid?: number;
}

/** The three engine-side emit methods (wrap pi.events channels). */
export interface SubstepsRunBus {
	runStarted(event: SubstepsRunEvent): void;
	runUpdated(event: SubstepsRunEvent): void;
	runSettled(event: SubstepsRunEvent): void;
}

/** The slice of pi's EventBus the wrapper needs (testable without pi). */
export interface EventBusLike {
	emit(channel: string, data: unknown): void;
}

/** Snapshot a run handle into a bus payload (defensive copies, no aliases). */
export function runEventPayload(handle: RunHandle): SubstepsRunEvent {
	const last = handle.activities[handle.activities.length - 1];
	return {
		stepId: handle.stepId,
		stepTitle: handle.stepTitle,
		status: handle.status,
		revision: handle.revision,
		startedAt: handle.startedAt,
		...(handle.attempt != null ? { attempt: handle.attempt } : {}),
		...(handle.endedAt != null ? { endedAt: handle.endedAt, durationMs: handle.endedAt - handle.startedAt } : {}),
		...(handle.stopReason ? { stopReason: handle.stopReason } : {}),
		...(handle.error ? { error: handle.error } : {}),
		...(handle.usage && handle.usage.messages > 0 ? { usage: { ...handle.usage } } : {}),
		activityCount: handle.activities.length,
		...(last ? { lastActivity: last.label } : {}),
		...(handle.childPid != null ? { childPid: handle.childPid } : {}),
	};
}

/**
 * Wrap a pi.events-style emitter into the engine's bus surface. Returns
 * undefined when no emitter is available (e.g. a bare test harness), so the
 * engine simply skips the bus.
 */
export function createSubstepsEventBus(events: EventBusLike | undefined): SubstepsRunBus | undefined {
	if (!events || typeof events.emit !== "function") return undefined;
	return {
		runStarted: (event) => events.emit(SUBSTEPS_EVENT_RUN_STARTED, event),
		runUpdated: (event) => events.emit(SUBSTEPS_EVENT_RUN_UPDATED, event),
		runSettled: (event) => events.emit(SUBSTEPS_EVENT_RUN_SETTLED, event),
	};
}

/**
 * Collect bus emissions for assertions (tests) or lightweight debugging.
 * Subscribes by wrapping the three emit methods; a plain recorder.
 */
export function recordingBus(): SubstepsRunBus & { events: Array<{ channel: string; event: SubstepsRunEvent }> } {
	const recorded: Array<{ channel: string; event: SubstepsRunEvent }> = [];
	const push = (channel: string) => (event: SubstepsRunEvent): void => {
		recorded.push({ channel, event });
	};
	return {
		events: recorded,
		runStarted: push(SUBSTEPS_EVENT_RUN_STARTED),
		runUpdated: push(SUBSTEPS_EVENT_RUN_UPDATED),
		runSettled: push(SUBSTEPS_EVENT_RUN_SETTLED),
	};
}