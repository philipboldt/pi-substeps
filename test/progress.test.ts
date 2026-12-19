import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { liveToolUpdateText, progressNotifyText } from "./driver-lines.mjs";
import { createProgressEmitter, PROGRESS_MAX_LINES, PROGRESS_THROTTLE_MS, type ProgressEmitter } from "../src/progress.ts";

/** Emitter + recorded lines, with overridable options. */
function makeEmitter(overrides: Partial<Parameters<typeof createProgressEmitter>[0]> = {}): {
	emitter: ProgressEmitter;
	lines: string[];
} {
	const lines: string[] = [];
	const emitter = createProgressEmitter({
		getStepId: () => "s3",
		emit: (line) => lines.push(line),
		...overrides,
	});
	return { emitter, lines };
}

function toolStart(name: string, command: string): { type: string; [key: string]: unknown } {
	return { type: "tool_execution_start", toolName: name, args: { command } };
}

function toolEnd(name: string, isError = false): { type: string; [key: string]: unknown } {
	return { type: "tool_execution_end", toolName: name, isError };
}

function textDelta(delta: string): { type: string; [key: string]: unknown } {
	return { type: "message_update", assistantMessageEvent: { type: "text_delta", delta } };
}

function thinkingDelta(delta: string): { type: string; [key: string]: unknown } {
	return { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta } };
}

describe("progress emitter — line formats", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("tool_start emits '⏳ name (preview)' immediately", () => {
		const { emitter, lines } = makeEmitter();
		emitter.onEvent(toolStart("bash", "npm test"));
		vi.advanceTimersByTime(0);
		expect(lines).toEqual(["s3 · ⏳ bash ($ npm test)"]);
	});

	it("tool_end emits '✓ name done' / '✗ name failed'", () => {
		const { emitter, lines } = makeEmitter();
		emitter.onEvent(toolEnd("bash"));
		emitter.onEvent(toolEnd("bash", true));
		emitter.flush();
		expect(lines).toEqual(["s3 · ✓ bash done", "s3 · ✗ bash failed"]);
	});

	it("turn_end emits a '↻ turn N done' line", () => {
		const { emitter, lines } = makeEmitter();
		emitter.onEvent({ type: "turn_end" });
		emitter.onEvent({ type: "turn_end" });
		emitter.flush();
		expect(lines).toEqual(["s3 · ↻ turn 1 done", "s3 · ↻ turn 2 done"]);
	});

	it("text deltas batch into ONE '❯ …tail' line", () => {
		const { emitter, lines } = makeEmitter();
		emitter.onEvent(textDelta("hello "));
		emitter.onEvent(textDelta("world "));
		emitter.onEvent(textDelta("again"));
		vi.advanceTimersByTime(PROGRESS_THROTTLE_MS);
		expect(lines).toEqual(["s3 · ❯ hello world again"]);
		// Long streams keep only the tail.
		const long = makeEmitter();
		long.emitter.onEvent(textDelta("x".repeat(500)));
		long.emitter.flush();
		expect(long.lines).toHaveLength(1);
		expect(long.lines[0]).toBe(`s3 · ❯ …${"x".repeat(80)}`);
	});

	it("thinking deltas batch into a '🧠 thinking…' line", () => {
		const { emitter, lines } = makeEmitter();
		emitter.onEvent(thinkingDelta("hmm "));
		emitter.onEvent(thinkingDelta("let me think"));
		vi.advanceTimersByTime(PROGRESS_THROTTLE_MS);
		expect(lines).toEqual(["s3 · 🧠 thinking…"]);
	});

	it("non-progress events are ignored", () => {
		const { emitter, lines } = makeEmitter();
		emitter.onEvent({ type: "agent_start" });
		emitter.onEvent({ type: "message_update", assistantMessageEvent: { type: "toolcall_delta", delta: "{}" } });
		emitter.flush();
		expect(lines).toEqual([]);
	});
});

describe("progress emitter — throttling", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("emits at most one line per throttle window", () => {
		const { emitter, lines } = makeEmitter();
		emitter.onEvent(toolStart("bash", "npm test"));
		emitter.onEvent(toolEnd("bash"));
		emitter.onEvent({ type: "turn_end" });

		vi.advanceTimersByTime(0);
		expect(lines).toEqual(["s3 · ⏳ bash ($ npm test)"]); // first line: immediate

		vi.advanceTimersByTime(PROGRESS_THROTTLE_MS - 1);
		expect(lines).toHaveLength(1); // still inside the window

		vi.advanceTimersByTime(1);
		expect(lines).toEqual(["s3 · ⏳ bash ($ npm test)", "s3 · ✓ bash done"]);

		vi.advanceTimersByTime(PROGRESS_THROTTLE_MS);
		expect(lines).toHaveLength(3);
		expect(lines[2]).toBe("s3 · ↻ turn 1 done");
	});

	it("batched streams wait out the window between flushes", () => {
		const { emitter, lines } = makeEmitter();
		emitter.onEvent(textDelta("working…"));
		vi.advanceTimersByTime(0);
		expect(lines).toEqual(["s3 · ❯ working…"]); // first line: immediate
		emitter.onEvent(textDelta("more…"));
		vi.advanceTimersByTime(PROGRESS_THROTTLE_MS - 100);
		expect(lines).toHaveLength(1); // not due yet
		vi.advanceTimersByTime(100);
		expect(lines).toEqual(["s3 · ❯ working…", "s3 · ❯ more…"]);
	});

	it("flush() drains pending lines even inside the throttle window", () => {
		const { emitter, lines } = makeEmitter();
		emitter.onEvent(toolStart("bash", "npm test"));
		emitter.onEvent(textDelta("tail of the report"));
		// No timer advance: flush must drain both, in queue order.
		emitter.flush();
		expect(lines).toEqual(["s3 · ⏳ bash ($ npm test)", "s3 · ❯ tail of the report"]);
	});
});

describe("progress emitter — cap", () => {
	it("caps emitted lines per run", () => {
		const { emitter, lines } = makeEmitter({ maxLines: 3 });
		for (let i = 0; i < 10; i++) {
			emitter.onEvent(toolStart("bash", `cmd ${i}`));
			emitter.onEvent(toolEnd("bash"));
		}
		emitter.flush();
		expect(lines).toHaveLength(3);
		expect(lines[0]).toBe("s3 · ⏳ bash ($ cmd 0)");
		expect(emitter.lineCount()).toBe(3);
	});

	it("default cap is PROGRESS_MAX_LINES", () => {
		const { emitter, lines } = makeEmitter();
		for (let i = 0; i < PROGRESS_MAX_LINES + 20; i++) emitter.onEvent(toolEnd("bash"));
		emitter.flush();
		expect(lines).toHaveLength(PROGRESS_MAX_LINES);
	});

	it("events after the cap are dropped silently", () => {
		const { emitter, lines } = makeEmitter({ maxLines: 2 });
		// Two queued + one flushed → cap reached; a later flush drops new events.
		emitter.onEvent(toolEnd("bash"));
		emitter.flush();
		emitter.onEvent(toolEnd("read"));
		emitter.flush();
		expect(lines).toEqual(["s3 · ✓ bash done"]);
	});
});

describe("driver line filter (test/driver-lines.mjs)", () => {
	it("progressNotifyText picks up 'sN · ' notify lines only", () => {
		expect(progressNotifyText({ type: "extension_ui_request", method: "notify", message: "s3 · ✓ bash done" })).toBe(
			"s3 · ✓ bash done",
		);
		expect(progressNotifyText({ type: "extension_ui_request", method: "notify", message: "Substep running (no live watch)" })).toBe(
			undefined,
		);
		expect(progressNotifyText({ type: "extension_ui_request", method: "select", message: "s3 · ✓ bash done" })).toBeUndefined();
		expect(progressNotifyText({ type: "tool_execution_end", toolName: "substeps_step" })).toBeUndefined();
		expect(progressNotifyText(undefined)).toBeUndefined();
	});

	it("liveToolUpdateText extracts flattened partial content from substeps tools", () => {
		expect(
			liveToolUpdateText({
				type: "tool_execution_update",
				toolName: "substeps_step",
				partialResult: { content: [{ type: "text", text: "⏳  step s3  title \n· running" }] },
			}),
		).toBe("⏳ step s3 title · running");
		expect(liveToolUpdateText({ type: "tool_execution_update", toolName: "bash", partialResult: { content: [{ type: "text", text: "x" }] } })).toBeUndefined();
		expect(liveToolUpdateText({ type: "tool_execution_update", toolName: "substeps_step", partialResult: {} })).toBeUndefined();
		expect(liveToolUpdateText(null)).toBeUndefined();
	});
});