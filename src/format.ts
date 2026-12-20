/**
 * Formatting helpers: one-line tool call summaries (like pi's transcript) and
 * text truncation for results and the viewer.
 */

import { truncateToWidth } from "@earendil-works/pi-tui";

/** Common semantic argument keys checked before falling back to arbitrary string values. */
const GENERIC_ARG_KEYS = ["query", "pattern", "command", "url", "path", "file_path", "prompt", "message", "task", "text"];

export function formatToolCall(name: string, args: unknown): string {
	const a = (args ?? {}) as Record<string, unknown>;
	const str = (key: string): string => (typeof a[key] === "string" ? (a[key] as string) : "");
	const firstLine = (text: string): string => {
		const line = text.split("\n")[0].trim();
		return line.length > 100 ? `${line.slice(0, 97)}...` : line;
	};

	switch (name) {
		case "bash": {
			const command = firstLine(str("command"));
			return command ? `$ ${command}` : "$ bash";
		}
		case "read": {
			const path = str("path") || str("file_path");
			return path ? `read ${path}` : "read";
		}
		case "edit": {
			const path = str("path") || str("file_path");
			return path ? `edit ${path}` : "edit";
		}
		case "write": {
			const path = str("path") || str("file_path");
			return path ? `write ${path}` : "write";
		}
		case "grep":
		case "find": {
			const pattern = str("pattern") || str("query");
			return pattern ? `${name} ${pattern}` : name;
		}
		case "ls":
			return str("path") ? `ls ${str("path")}` : "ls";
		default: {
			// Generic: prefer meaningful keys (query/url/path/...) over metadata like language.
			for (const key of GENERIC_ARG_KEYS) {
				const value = str(key);
				if (value.trim().length > 0) return `${name} ${firstLine(value)}`;
			}
			for (const value of Object.values(a)) {
				if (typeof value === "string" && value.trim().length > 0) return `${name} ${firstLine(value)}`;
			}
			return name;
		}
	}
}

/** Truncate text to a max number of characters and lines (from the end kept is the head). */
export function truncateText(text: string, maxChars = 2000, maxLines = 40): string {
	const lines = text.split("\n");
	const clipped = lines.length > maxLines ? [...lines.slice(0, maxLines), `... (${lines.length - maxLines} more lines)`] : lines;
	let result = clipped.join("\n");
	if (result.length > maxChars) result = `${result.slice(0, maxChars - 3)}...`;
	return result;
}

export function formatDuration(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	return `${minutes}m ${seconds % 60}s`;
}

export function statusIcon(status: "pending" | "running" | "done" | "error" | "aborted"): string {
	switch (status) {
		case "pending":
			return "○";
		case "running":
			return "⏳";
		case "done":
			return "✓";
		case "error":
			return "✗";
		case "aborted":
			return "⊘";
	}
}
/** Compact one-line description of a child session event (debug log / watchers). */
export function describeChildEvent<T extends { type: string }>(event: T): string {
	// Widened for callers passing a ChildEvent discriminated union member; the
	// branches below read their fields through local casts anyway.
	const e = event as { type: string; [key: string]: unknown };
	switch (e.type) {
		case "message_update": {
			const update = e.assistantMessageEvent as { type?: string; delta?: string; toolName?: string } | undefined;
			switch (update?.type) {
				case "text_delta":
					return update.delta ? `text ${JSON.stringify(update.delta)}` : "text_delta";
				case "thinking_delta":
					return update.delta ? `thinking ${JSON.stringify(update.delta)}` : "thinking_delta";
				case "toolcall_delta":
					return update.delta ? `toolcall ${JSON.stringify(update.delta)}` : "toolcall_delta";
				case "toolcall_start":
					return `toolcall_start ${update.toolName ?? ""}`.trimEnd();
				case "toolcall_end":
					return "toolcall_end";
				case "thinking_start":
				case "thinking_end":
				case "text_start":
				case "text_end":
					return update.type;
				default:
					return `message_update ${update?.type ?? "?"}`;
			}
		}
		case "tool_execution_start": {
			const args = JSON.stringify(e.args ?? e.input ?? {});
			return `tool_start ${String(e.toolName ?? "?")} ${args.length > 300 ? args.slice(0, 300) + "…" : args}`;
		}
		case "tool_execution_end": {
			const preview = resultPreview(e.result);
			return `tool_end ${String(e.toolName ?? "?")} isError=${String(e.isError ?? false)}${preview ? ` ${JSON.stringify(preview)}` : ""}`;
		}
		case "agent_settled":
			return "agent_settled";
		case "agent_start":
			return "agent_start";
		case "auto_retry_start":
			return `retry ${String(e.attempt)}/${String(e.maxAttempts)}`;
		default:
			return event.type;
	}
}

/** Best-effort short text preview of a tool result (for watch logs and the live viewer). */
export function resultPreview(result: unknown): string | undefined {
	if (!result || typeof result !== "object") return undefined;
	const content = (result as { content?: unknown }).content;
	if (!Array.isArray(content)) return undefined;
	for (const block of content) {
		if (block && typeof block === "object" && (block as { type?: string }).type === "text" && typeof (block as { text?: string }).text === "string") {
			const text = (block as { text: string }).text.replace(/\s+/g, " ").trim();
			return text.length > 240 ? text.slice(0, 240) + "…" : text;
		}
	}
	return undefined;
}

/** Renderable shape for the live widget (subset of RunHandle). */
export interface WidgetRun {
	stepId: string;
	stepTitle: string;
	status: "running" | "done" | "error" | "aborted";
	activities: Array<{ kind: string; label: string }>;
	startedAt: number;
	endedAt?: number;
	/** Managed child process pid, shown in the header when present. */
	childPid?: number;
}

/** Compact 1-cell-wide marker per activity kind for the widget. */
function widgetActivityMark(kind: string): string {
	switch (kind) {
		case "tool_start":
			return "›";
		case "tool_end":
			return "↳";
		case "text":
			return "❯";
		case "thinking":
			return "┊";
		case "toolargs":
			return "…";
		default:
			return "·";
	}
}

/** Render the live substeps widget: header line + last few activities. */
export function renderSubstepWidgetLines(
	run: WidgetRun,
	theme: { fg(color: string, text: string): string },
	width: number,
): string[] {
	const maxWidth = Math.max(0, width);
	const elapsed = formatDuration((run.endedAt ?? Date.now()) - run.startedAt);
	const icon = run.status === "running" ? "▶" : run.status === "done" ? "✓" : run.status === "error" ? "✗" : "⊘";
	const color = run.status === "running" ? "warning" : run.status === "error" ? "error" : "success";
	const lines = [
		`${theme.fg(color, icon)} ${theme.fg("accent", `substep ${run.stepId}`)} · ${run.stepTitle} · ${elapsed}` +
			(run.childPid != null ? ` · pid ${run.childPid}` : ""),
	];
	// Prefix is "  X " (4 visible cells). Size streaming tail previews to fit
	// the actual viewport width so the live tail is never chopped off at right.
	const avail = Math.max(10, maxWidth - 4);
	const nonEmpty = run.activities
		.map((act) => ({ kind: act.kind, flat: act.label.replace(/\s+/g, " ").trim() }))
		.filter((act) => act.flat.length > 0);
	for (const act of nonEmpty.slice(-4)) {
		const isStream = act.kind === "text" || act.kind === "thinking";
		const raw =
			isStream && act.flat.length > avail
				? `…${act.flat.slice(-(avail - 1))}`
				: act.flat.length > avail
					? `${act.flat.slice(0, avail - 1)}…`
					: act.flat;
		const mark = widgetActivityMark(act.kind);
		lines.push(`  ${theme.fg("dim", mark)} ${theme.fg("dim", raw)}`);
	}
	return lines.map((l) => truncateToWidth(l, maxWidth, "…"));
}
