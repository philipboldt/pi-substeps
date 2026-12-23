import { afterEach, describe, expect, it, vi } from "vitest";
import { RunWatchdog } from "../src/engine/watchdog.ts";
import type { WatchdogStopReason } from "../src/engine/types.ts";

/** Build a watchdog recording every onStop call. */
function makeWatchdog(overrides: { idleMs?: number; timeoutSec?: number; maxTurns?: number; signal?: AbortSignal } = {}) {
	const stops: Array<{ reason: WatchdogStopReason | undefined; message?: string }> = [];
	const watchdog = new RunWatchdog({
		idleMs: overrides.idleMs ?? 0,
		timeoutSec: overrides.timeoutSec,
		maxTurns: overrides.maxTurns,
		signal: overrides.signal,
		onStop: (reason, message) => stops.push({ reason, message }),
	});
	return { watchdog, stops };
}

afterEach(() => {
	vi.useRealTimers();
});

describe("RunWatchdog — turn budget", () => {
	it("stops with max_turns when the budget is reached", () => {
		const { watchdog, stops } = makeWatchdog({ maxTurns: 2 });
		watchdog.noteTurn();
		expect(stops).toHaveLength(0);
		watchdog.noteTurn();
		expect(stops).toHaveLength(1);
		expect(stops[0].reason).toBe("max_turns");
		expect(stops[0].message).toContain("2 turns");
	});

	it("off when maxTurns is undefined", () => {
		const { watchdog, stops } = makeWatchdog({});
		watchdog.noteTurn();
		watchdog.noteTurn();
		watchdog.noteTurn();
		expect(stops).toHaveLength(0);
	});
});

describe("RunWatchdog — idle window", () => {
	it("stops after idleMs without activity, and an armIdle() resets the window", async () => {
		vi.useFakeTimers();
		const { watchdog, stops } = makeWatchdog({ idleMs: 100 });
		watchdog.armIdle();
		await vi.advanceTimersByTimeAsync(60);
		watchdog.armIdle(); // any child event resets the window
		await vi.advanceTimersByTimeAsync(60);
		expect(stops).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(40);
		expect(stops).toHaveLength(1);
		expect(stops[0].reason).toBe("idle");
		expect(stops[0].message).toContain("No child events");
	});

	it("off when idleMs is 0", async () => {
		vi.useFakeTimers();
		const { watchdog, stops } = makeWatchdog({ idleMs: 0 });
		watchdog.armIdle();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(stops).toHaveLength(0);
	});
});

describe("RunWatchdog — hard timeout", () => {
	it("stops once after timeoutSec and re-arming is a no-op", async () => {
		vi.useFakeTimers();
		const { watchdog, stops } = makeWatchdog({ timeoutSec: 1 });
		watchdog.armHardTimeout();
		watchdog.armHardTimeout();
		await vi.advanceTimersByTimeAsync(1000);
		expect(stops).toHaveLength(1);
		expect(stops[0].reason).toBe("timeout");
		expect(stops[0].message).toContain("1s timeout");
	});

	it("off when timeoutSec is undefined", async () => {
		vi.useFakeTimers();
		const { watchdog, stops } = makeWatchdog({});
		watchdog.armHardTimeout();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(stops).toHaveLength(0);
	});
});

describe("RunWatchdog — external signal", () => {
	it("stops without a reason when the signal aborts", () => {
		const controller = new AbortController();
		const { watchdog, stops } = makeWatchdog({ signal: controller.signal });
		controller.abort();
		expect(stops).toHaveLength(1);
		expect(stops[0].reason).toBeUndefined();
		expect(stops[0].message).toBeUndefined();
	});

	it("stops immediately when the signal is already aborted at construction", () => {
		const controller = new AbortController();
		controller.abort();
		const { watchdog, stops } = makeWatchdog({ signal: controller.signal });
		expect(stops).toHaveLength(1);
		expect(stops[0].reason).toBeUndefined();
	});

	it("dispose() detaches the listener", () => {
		const controller = new AbortController();
		const { watchdog, stops } = makeWatchdog({ signal: controller.signal });
		watchdog.dispose();
		controller.abort();
		expect(stops).toHaveLength(0);
	});
});