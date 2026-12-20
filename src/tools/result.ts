/**
 * substeps_result tool: reads a stored step-result artifact back without
 * re-running the step. Bounded, byte-offset-paginated pages (subagents-ex
 * pattern): default 4096 bytes, follow `nextOffset` until absent. Defaults
 * to the latest attempt of the step; an explicit attempt reads older ones.
 */

import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resultsDir as configResultsDir } from "../config.ts";
import {
	RESULT_PAGE_DEFAULT_BYTES,
	RESULT_PAGE_MAX_BYTES,
	readResultPage,
} from "../results.ts";
import { errorResult } from "../ui/render.ts";
import type { SubstepsToolContext } from "./context.ts";

export function createSubstepsResultTool(deps: SubstepsToolContext) {
	const { plan } = deps;

	return defineTool({
		name: "substeps_result",
		label: "Substeps: read step result",
		description:
			"Read a stored step report (full text + activity log) without re-running the step. Paginated by UTF-8 byte offsets: default page is " +
			`${RESULT_PAGE_DEFAULT_BYTES} bytes, max ${RESULT_PAGE_MAX_BYTES}. Follow nextOffset in the details until absent. Defaults to the latest attempt of the step; review: true reads the reviewer-gate artifact (<stepId>-review.md) instead.`,
		parameters: Type.Object({
			step: Type.Union([Type.Number(), Type.String()], { description: "Step id (s1, s2, ...) or number (1-based index)" }),
			attempt: Type.Optional(Type.Integer({ minimum: 1, description: "Specific attempt; default: the latest stored one" })),
			review: Type.Optional(Type.Boolean({ description: "Read the reviewer-gate artifact (<stepId>-review.md, substeps_run review 'agent') instead of the step artifact." })),
			offset: Type.Optional(Type.Integer({ minimum: 0, description: "UTF-8 byte offset to read from; default 0" })),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: RESULT_PAGE_MAX_BYTES, description: `Page size in bytes (1–${RESULT_PAGE_MAX_BYTES}); default ${RESULT_PAGE_DEFAULT_BYTES}` })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const sessionId =
				deps.getSessionId?.() ??
				(ctx.sessionManager as { getSessionId?: () => string } | undefined)?.getSessionId?.() ??
				"current";
			const dir = deps.resultsDir ?? configResultsDir();
			const stepId = plan.step(params.step)?.id ?? String(params.step).trim().toLowerCase();
			try {
				const page = readResultPage(dir, sessionId, stepId, {
					attempt: params.attempt,
					review: params.review,
					offset: params.offset,
					limit: params.limit,
				});
				const end = page.offset + Buffer.byteLength(page.text, "utf8");
				const paging =
					page.nextOffset != null
						? `\n(continued — read the next page with substeps_result { step: "${page.stepId}", offset: ${page.nextOffset}${page.review ? ", review: true" : ""} })`
						: "";
				const header = `${page.review ? "Review" : "Step"} ${page.stepId} · ${page.review ? "review gate" : `attempt ${page.attempt}`} · bytes ${page.offset}–${end}/${page.totalBytes} · ${page.path}\n\n`;
				return {
					content: [{ type: "text", text: `${header}${page.text}${paging}` }],
					details: {
						stepId: page.stepId,
						attempt: page.attempt,
						...(page.review ? { review: true } : {}),
						offset: page.offset,
						totalBytes: page.totalBytes,
						...(page.nextOffset != null ? { nextOffset: page.nextOffset } : {}),
						path: page.path,
					},
				};
			} catch (error) {
				return errorResult(error instanceof Error ? error.message : String(error));
			}
		},
	});
}