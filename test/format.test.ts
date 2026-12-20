import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { describeChildEvent, formatDuration, formatToolCall, renderSubstepWidgetLines, statusIcon, truncateText } from "../src/format.ts";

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

	it("formats unknown tools with semantic keys first, then first string arg", () => {
		expect(formatToolCall("websearch", { query: "pi docs", limit: 5 })).toBe("websearch pi docs");
		expect(formatToolCall("pi_search", { language: "de", query: "FC Bayern news" })).toBe("pi_search FC Bayern news");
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

describe("describeChildEvent deltas", () => {
	it("carries thinking and toolcall deltas", () => {
		expect(describeChildEvent({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "hmm" } })).toBe('thinking "hmm"');
		expect(describeChildEvent({ type: "message_update", assistantMessageEvent: { type: "toolcall_delta", delta: "{\"q\"" } })).toBe('toolcall "{\\"q\\""');
	});
	it("names toolcall_start and marks toolcall_end", () => {
		expect(describeChildEvent({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", toolName: "pi_search" } })).toBe("toolcall_start pi_search");
		expect(describeChildEvent({ type: "message_update", assistantMessageEvent: { type: "toolcall_end" } })).toBe("toolcall_end");
	});
	it("adds a result preview to tool_execution_end", () => {
		const line = describeChildEvent({
			type: "tool_execution_end",
			toolName: "pi_search",
			result: { content: [{ type: "text", text: "found 10 results about bayern" }] },
		});
		expect(line).toContain("tool_end pi_search");
		expect(line).toContain("found 10 results");
	});
});

describe("renderSubstepWidgetLines", () => {
	const theme = { fg: (_c: string, t: string) => t };
	const base = {
		stepId: "s1",
		stepTitle: "News research",
		status: "running" as const,
		activities: [
			{ kind: "tool_start" as const, label: "$ curl …" },
			{ kind: "text" as const, label: "x".repeat(200) },
			{ kind: "note" as const, label: "Prompt sent" },
		],
		startedAt: Date.now() - 5000,
	};
	it("renders a header with step, title and elapsed", () => {
		const lines = renderSubstepWidgetLines(base, theme, 100);
		expect(lines[0]).toContain("substep s1");
		expect(lines[0]).toContain("News research");
		expect(lines[0]).toMatch(/▶/);
	});
	it("shows at most the last 4 activities and truncates long text", () => {
		const lines = renderSubstepWidgetLines(base, theme, 100);
		expect(lines).toHaveLength(4);
		expect(lines[2]).toContain("…");
		expect(lines[2].length).toBeLessThanOrEqual(100);
	});
	it("done status switches the icon", () => {
		const lines = renderSubstepWidgetLines({ ...base, status: "done", endedAt: base.startedAt + 1000 }, theme, 100);
		expect(lines[0]).toMatch(/✓/);
	});
	it("shows the managed child pid in the header when present", () => {
		const lines = renderSubstepWidgetLines({ ...base, childPid: 4321 }, theme, 120);
		expect(lines[0]).toContain("pid 4321");
	});
	it("omits the pid segment when the child exposes none", () => {
		const lines = renderSubstepWidgetLines(base, theme, 120);
		expect(lines[0]).not.toContain("pid");
	});
	it("preserves full visible width with ANSI colors and never leaks unclosed codes", () => {
		const ansiTheme = { fg: (_c: string, t: string) => `\x1b[38;2;140;140;140m${t}\x1b[39m` };
		const longEnd = "TAIL_MARKER_END";
		const lines = renderSubstepWidgetLines(
			{
				...base,
				activities: [
					{ kind: "tool_start", label: "pi_search FC Bayern news" },
					{ kind: "tool_end", label: "✓ pi_search: found ten headlines" },
					{ kind: "thinking", label: "line1\nline2\n" + "a".repeat(120) + longEnd },
					{ kind: "text", label: "first line\nsecond line " + "b".repeat(120) + longEnd },
				],
			},
			ansiTheme,
			80,
		);
		expect(lines).toHaveLength(5);
		for (const line of lines) {
			expect(line).not.toContain("\n");
			expect(visibleWidth(line)).toBeLessThanOrEqual(80);
		}
		// No wide-glyph overlap on tool_start and no double checkmark on tool_end.
		expect(lines[1]).toContain("›");
		expect(lines[2]).toContain("↳");
		expect(lines[2]).not.toContain("✓ ✓");
		// Live tail of both thinking and text stays visible right up to the edge.
		expect(lines[3]).toContain(longEnd);
		expect(lines[4]).toContain(longEnd);
	});
	it("skips whitespace-only activities so blank rows are never rendered", () => {
		const lines = renderSubstepWidgetLines(
			{
				...base,
				activities: [
					{ kind: "note", label: "Prompt sent" },
					{ kind: "text", label: "\n   \t\n" },
				],
			},
			theme,
			100,
		);
		expect(lines).toHaveLength(2);
		expect(lines[1]).toContain("Prompt sent");
	});
});
