/**
 * Watch window: opens a new terminal window (wt.exe) running bin/watch.mjs
 * on a fresh event log. Returns the event sink the engine mirrors child
 * events into. Falls back to a stderr log if wt is unavailable.
 */

import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { pruneRunLogs } from "../child/records.ts";

/**
 * Open a watch window for the current run. Returns the event sink the engine
 * mirrors child events into. Falls back to a log-only run if wt is missing.
 */
export function openWatcherWindow(ctx: Pick<ExtensionContext, "ui">): (line: string) => void {
	const dir = join(tmpdir(), "pi-substeps");
	mkdirSync(dir, { recursive: true });
	// Prune watch logs older than 7 days (best-effort, never throws).
	pruneRunLogs(dir);
	const logFile = join(dir, `run-${Date.now()}.jsonl`);
	const sink = (line: string): void => {
		try {
			appendFileSync(logFile, line + "\n");
		} catch {
			/* never break the run */
		}
	};

	const watchScript = fileURLToPath(new URL("../../bin/watch.mjs", import.meta.url));
	try {
		const win = spawn("wt.exe", ["-w", "0", "new-tab", "--title", "pi-substeps watch", process.execPath, watchScript, logFile], {
			detached: true,
			stdio: "ignore",
			shell: false,
		});
		win.on("error", (err) => {
			ctx.ui.notify(`Could not open watch window (${String(err.message ?? err)}); events fall back to the log only`, "warning");
		});
		win.unref();
		ctx.ui.notify(`Substep running — watch window open (log: ${logFile})`, "info");
	} catch (err) {
		ctx.ui.notify(`Watch window failed to spawn (${String(err)}); events go to the log only`, "warning");
	}
	return sink;
}