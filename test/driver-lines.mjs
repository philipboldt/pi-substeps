// Classification of manager RPC stdout records for the live driver view.
//
// The manager (pi --mode rpc with the pi-substeps extension) forwards child
// progress two ways on its stdout stream:
//
//   1. extension_ui_request {method: "notify", message: "s3 · …"} — the
//      progress emitter's lines (pi-substeps src/progress.ts), matched by the
//      "sN · " prefix so other notifications (watch hints etc.) stay quiet.
//   2. tool_execution_update on substeps_step — the progressive tool result
//      (live status line inside the tool call itself).
//
// The driver prints both live, so `tail -f` IS the live view — no sleep
// polling. Split out of plan-driver.mjs so vitest can test the filter.

/** Progress-notify line text, when this record is a substeps progress line. */
export function progressNotifyText(rec) {
	if (!rec || typeof rec !== "object") return undefined;
	if (rec.type !== "extension_ui_request" || rec.method !== "notify") return undefined;
	if (typeof rec.message !== "string") return undefined;
	return /^s\d+ · /.test(rec.message) ? rec.message : undefined;
}

/** Flattened live content line from a substeps_step progressive update. */
export function liveToolUpdateText(rec) {
	if (!rec || typeof rec !== "object") return undefined;
	if (rec.type !== "tool_execution_update") return undefined;
	if (typeof rec.toolName !== "string" || !rec.toolName.startsWith("substeps_")) return undefined;
	const content = rec.partialResult?.content;
	if (!Array.isArray(content)) return undefined;
	const text = content
		.filter((block) => block && typeof block === "object" && block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join(" ")
		.replace(/\s+/g, " ")
		.trim();
	return text ? text.slice(0, 160) : undefined;
}