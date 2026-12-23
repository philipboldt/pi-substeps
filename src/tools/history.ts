/**
 * substeps_history tool (PLAN.md 3.1): lists recent settled runs across the
 * stored result artifacts — step, title, status, duration, usage, and the
 * artifact path — newest first, optionally filtered to one session. Backed
 * purely by the Phase 1.1 artifacts (list dirs, read manifest heads); the
 * engine state is not consulted.
 */

import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resultsDir as configResultsDir } from "../config.ts";
import { formatDuration } from "../format.ts";
import { listResultHistory, type ResultRunEntry } from "../results.ts";
import type { SubstepsToolContext } from "./context.ts";

/** Default number of runs listed by substeps_history. */
export const HISTORY_DEFAULT_LIMIT = 20;

/** Maximum number of runs listable in one call. */
export const HISTORY_MAX_LIMIT = 100;

/** Glyph per stored status; unknown/missing renders as "·". */
function statusIcon(status: string | undefined): string {
	switch (status) {
		case "done":
			return "✓";
		case "error":
			return "✗";
		case "aborted":
			return "⊘";
		case "running":
			return "▶";
		default:
			return "·";
	}
}

/** "2026-02-14T09:33:00.000Z" → "2026-02-14 09:33" (UTC, minute precision). */
function formatTime(ms: number): string {
	return new Date(ms).toISOString().replace("T", " ").slice(0, 16);
}

/** One-line rendering of a run entry. */
export function renderHistoryEntry(entry: ResultRunEntry): string {
	const parts = [
		`${statusIcon(entry.status)} ${entry.stepId}`,
		entry.title ?? "",
		entry.status ?? "?",
		entry.durationMs != null ? formatDuration(entry.durationMs) : undefined,
		entry.usage,
		entry.review ? "review gate" : `attempt ${entry.attempt}`,
		entry.startedAt != null ? formatTime(entry.startedAt) : undefined,
	];
	if (entry.session) parts.push(entry.session);
	return `${parts.filter((part) => part !== "").join(" · ")} · ${entry.path}`;
}

export function createSubstepsHistoryTool(deps: SubstepsToolContext) {
	return defineTool({
		name: "substeps_history",
		label: "Substeps: run history",
		description:
			"List recent settled runs from the stored result artifacts (across sessions): step, title, status, duration, usage, and artifact path — newest first. " +
			"Filter with session (results/<sessionId> dir segment); limit defaults to " +
			`${HISTORY_DEFAULT_LIMIT} (max ${HISTORY_MAX_LIMIT}). Read a report with substeps_result.`,
		parameters: Type.Object({
			session: Type.Optional(Type.String({ description: "Only runs of this session (the results/<sessionId> dir segment); default: all sessions" })),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: HISTORY_MAX_LIMIT, description: `Max runs to list, newest first; default ${HISTORY_DEFAULT_LIMIT}` })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
			const dir = deps.resultsDir ?? configResultsDir();
			const limit = params.limit ?? HISTORY_DEFAULT_LIMIT;
			const entries = listResultHistory(dir, { session: params.session, limit });
			if (entries.length === 0) {
				const scope = params.session ? ` for session "${params.session}"` : "";
				return {
					content: [{ type: "text", text: `No stored runs found in ${dir}${scope} yet. Run a step with substeps_step first.` }],
					details: { runs: [] },
				};
			}
			const scope = params.session ? ` (session "${params.session}")` : "";
			const lines = [`Run history — ${entries.length} run${entries.length === 1 ? "" : "s"}${scope}, newest first:`, ""];
			for (const entry of entries) lines.push(renderHistoryEntry(entry));
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { runs: entries },
			};
		},
	});
}