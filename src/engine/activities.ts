/**
 * Activity-log handling for the step engine: child events are mapped to a
 * compact activity list (text/thinking/tool_start/tool_end/notes) that both
 * the tool result and the live viewer render. Streaming deltas coalesce into
 * the last activity of the same kind.
 */

import type { ChildEvent } from "../child/types.ts";
import { formatToolCall, resultPreview } from "../format.ts";
import type { RunHandle, StepActivity } from "./types.ts";

/** Cap for streamed tool-argument deltas (the watch window uses the same). */
export const TOOL_ARGS_MAX = 600;

/** Append one activity entry and notify listeners (handle changed). */
export function addActivity(handle: RunHandle, kind: StepActivity["kind"], label: string, emit?: () => void): void {
	handle.activities.push({ at: Date.now(), kind, label });
	emit?.();
}

/**
 * Map one child event onto the activity log. The caller bumps the handle
 * revision and fans the event out to its own event listeners (see
 * StepEngine#recordActivity); this function only touches the activities.
 */
export function recordChildEvent(handle: RunHandle, event: ChildEvent, hooks: { emit: () => void }): void {
	switch (event.type) {
		case "message_update": {
			const update = event.assistantMessageEvent as { type?: string; delta?: string } | undefined;
			if (update?.delta) {
				switch (update.type) {
					case "text_delta":
						appendStreaming(handle, "text", update.delta, hooks.emit);
						return;
					case "thinking_delta":
						appendStreaming(handle, "thinking", update.delta, hooks.emit);
						return;
					case "toolcall_delta":
						appendStreaming(handle, "toolargs", update.delta, hooks.emit, TOOL_ARGS_MAX);
						return;
				}
			}
			return;
		}
		case "tool_execution_start": {
			const label = formatToolCall(String(event.toolName ?? "tool"), event.args ?? event.input);
			addActivity(handle, "tool_start", label, hooks.emit);
			return;
		}
		case "tool_execution_end": {
			// Mark the most recent matching tool_start as ended; include a short result preview.
			const name = String(event.toolName ?? event.toolCallId ?? "tool");
			const preview = resultPreview(event.result);
			addActivity(
				handle,
				"tool_end",
				preview ? `${event.isError === true ? "✗" : "✓"} ${name}: ${preview}` : name,
				hooks.emit,
			);
			return;
		}
		case "agent_settled":
		case "auto_retry_start": {
			if (event.type === "auto_retry_start") {
				addActivity(handle, "note", `Retry ${String(event.attempt)}/${String(event.maxAttempts)}: ${String(event.errorMessage)}`, hooks.emit);
			}
			return;
		}
		default:
			return;
	}
}

/** Coalesce streaming deltas into the last activity of the same kind (optional char cap). */
function appendStreaming(handle: RunHandle, kind: "text" | "thinking" | "toolargs", delta: string, emit: () => void, cap?: number): void {
	const last = handle.activities[handle.activities.length - 1];
	if (last && last.kind === kind) {
		if (cap === undefined || last.label.length + delta.length <= cap || last.label.length < cap) {
			last.label = cap === undefined ? last.label + delta : (last.label + delta).slice(0, cap);
		}
		emit();
	} else {
		addActivity(handle, kind, cap === undefined ? delta : delta.slice(0, cap), emit);
	}
}