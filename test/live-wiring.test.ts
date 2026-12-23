/**
 * Unit tests for the shared live-watch wiring (src/live-wiring.ts).
 * Focus: the mode computation. The full wiring (openViewer, emitter, tick,
 * cleanup) is covered end-to-end by test/tools/step.test.ts and
 * test/tools/run.test.ts.
 */

import { describe, expect, it } from "vitest";
import { computeLiveWatchMode } from "../src/live-wiring.ts";

describe("computeLiveWatchMode", () => {
	it("watch:false is always 'none' (TUI and RPC)", () => {
		expect(computeLiveWatchMode(false, "tui")).toBe("none");
		expect(computeLiveWatchMode(false, "print")).toBe("none");
	});

	it("'overlay' opens the full-screen overlay in the TUI only", () => {
		expect(computeLiveWatchMode("overlay", "tui")).toBe("overlay");
		expect(computeLiveWatchMode("overlay", "print")).toBe("none");
	});

	it("'auto' shows the inline live trace in the TUI, none in RPC", () => {
		expect(computeLiveWatchMode("auto", "tui")).toBe("inline");
		expect(computeLiveWatchMode("auto", "print")).toBe("none");
	});

	it("legacy 'window' behaves exactly like 'auto'", () => {
		expect(computeLiveWatchMode("window", "tui")).toBe(computeLiveWatchMode("auto", "tui"));
		expect(computeLiveWatchMode("window", "print")).toBe(computeLiveWatchMode("auto", "print"));
		expect(computeLiveWatchMode("window", "tui")).toBe("inline");
		expect(computeLiveWatchMode("window", "print")).toBe("none");
	});
});