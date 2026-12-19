import { describe, expect, it } from "vitest";
import { describeChildEvent, formatDuration, formatToolCall, statusIcon, truncateText } from "../src/format.ts";

describe("formatToolCall", () => {
	it("formats bash", () => {
		expect(formatToolCall("bash", { command: "npm test -- --run" })).toBe("$ npm test -- --run");
		expect(formatToolCall("bash", {})).toBe("$ bash");
	});

	it("formats file tools", () => {
		expect(formatToolCall("read", { path: "src/a.ts" })).toBe("read src/a.ts");
		expect(formatToolCall("edit", { file_path: "src/b.ts" })).toBe("edit src/b.ts");
		expect(formatToolCall("write", { path: "c.ts" })).toBe("write c.ts");
		expect(formatToolCall("grep", { pattern: "foo" })).toBe("grep foo");
		expect(formatToolCall("ls", { path: "src" })).toBe("ls src");
	});

	it("formats unknown tools with first string arg", () => {
		expect(formatToolCall("websearch", { query: "pi docs", limit: 5 })).toBe("websearch pi docs");
		expect(formatToolCall("mystery", {})).toBe("mystery");
	});

	it("truncates long first lines", () => {
		const long = "x".repeat(200);
		const out = formatToolCall("bash", { command: long });
		expect(out.length).toBeLessThanOrEqual(104);
		expect(out.endsWith("...")).toBe(true);
	});

	it("takes only the first line of multiline commands", () => {
		expect(formatToolCall("bash", { command: "line1\nline2" })).toBe("$ line1");
	});
});

describe("truncateText", () => {
	it("clips lines", () => {
		const text = Array.from({ length: 10 }, (_, i) => `line ${i}`).join("\n");
		const out = truncateText(text, 1000, 3);
		expect(out.split("\n")).toHaveLength(4);
		expect(out).toContain("... (7 more lines)");
	});

	it("clips chars", () => {
		const out = truncateText("a".repeat(100), 10);
		expect(out).toHaveLength(10);
		expect(out.endsWith("...")).toBe(true);
	});

	it("leaves short text alone", () => {
		expect(truncateText("hello")).toBe("hello");
	});
});

describe("formatDuration", () => {
	it("formats seconds and minutes", () => {
		expect(formatDuration(999)).toBe("1s");
		expect(formatDuration(45_000)).toBe("45s");
		expect(formatDuration(125_000)).toBe("2m 5s");
	});
});

describe("statusIcon", () => {
	it("maps statuses", () => {
		expect(statusIcon("pending")).toBe("○");
		expect(statusIcon("running")).toBe("⏳");
		expect(statusIcon("done")).toBe("✓");
		expect(statusIcon("error")).toBe("✗");
		expect(statusIcon("aborted")).toBe("⊘");
	});
});
describe("describeChildEvent", () => {
	it("describes text deltas", () => {
		expect(describeChildEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "hi" } })).toContain("text");
	});
	it("describes tool starts with args", () => {
		const line = describeChildEvent({ type: "tool_execution_start", toolName: "bash", args: { command: "ls" } });
		expect(line).toContain("tool_start bash");
		expect(line).toContain("ls");
	});
	it("describes tool ends and settles", () => {
		expect(describeChildEvent({ type: "tool_execution_end", toolName: "bash", isError: false })).toContain("tool_end bash");
		expect(describeChildEvent({ type: "agent_settled" })).toBe("agent_settled");
	});
	it("falls back to the event type", () => {
		expect(describeChildEvent({ type: "turn_start" })).toBe("turn_start");
	});
});
