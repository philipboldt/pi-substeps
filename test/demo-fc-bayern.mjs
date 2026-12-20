// Demo: plan + one substep; subagent researches top 10 FC Bayern news via Google News.
// The subagent's live stream is rendered inline in this terminal (no watch window):
// the engine mirrors child events to stderr via PI_SUBSTEPS_DEBUG, and we feed
// those lines through the shared stream renderer (bin/stream-render.mjs).
import { spawn } from "node:child_process";
import { createStreamRenderer } from "../bin/stream-render.mjs";
import { resolveCliPath } from "../src/cli-path.ts"; // node type-stripping; honors PI_SUBSTEPS_CLI

const CLI = resolveCliPath();
const EXT = "C:/Users/phili/pi_agent";
const WIDTH = Math.min(process.stdout.columns ?? 100, 120);

// Terminal tab title while the demo runs (OSC 0; overrides the command line).
const setTitle = (title) => process.stdout.write(`\x1b]0;${title}\x07`);
setTitle("pi_agent running…");

const child = spawn(
	process.execPath,
	[CLI, "--mode", "rpc", "--no-session", "-e", EXT],
	{ stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, PI_SUBSTEPS_DEBUG: "1" } },
);

const toolCalls = [];
let pending = "";
const renderer = createStreamRenderer({
	write: (s) => process.stdout.write(s),
	width: WIDTH,
});
const deadline = setTimeout(() => finish("timeout"), 420_000);

child.stdout.on("data", (chunk) => {
	let buf = pending + chunk.toString();
	const lines = buf.split("\n");
	pending = lines.pop();
	for (const line of lines) {
		if (!line.trim()) continue;
		let rec;
		try { rec = JSON.parse(line); } catch { continue; }
		if (rec.type === "tool_execution_start" && rec.toolName?.startsWith("substeps_")) {
			toolCalls.push(rec.toolName);
			console.log(`\n[tool] ${rec.toolName}`);
			if (rec.toolName === "substeps_plan") {
				for (const s of rec.args.steps) console.log(`   - [${s.id ?? "?"}] ${s.title}: ${s.task.slice(0, 120)}...`);
			}
		}
		if (rec.type === "tool_execution_end" && rec.toolName?.startsWith("substeps_")) {
			console.log(`[tool-end] ${rec.toolName} isError=${rec.isError ?? false}`);
		}
		if (typeof rec.type === "string" && rec.type.startsWith("substep")) {
			console.log(String(rec));
		}
		if (rec.type === "message_update" && rec.assistantMessageEvent?.type === "text_delta") {
			process.stdout.write(rec.assistantMessageEvent.delta);
		}
		if (rec.type === "agent_settled") finish("settled");
	}
});

// The engine's debug mirror: one `[substeps] <event>` line per child event.
// Feed them into the inline renderer; anything else passes through.
let stderrPending = "";
child.stderr.on("data", (chunk) => {
	stderrPending += chunk.toString();
	const lines = stderrPending.split("\n");
	stderrPending = lines.pop() ?? "";
	for (const line of lines) {
		if (!line.trim()) continue;
		if (line.startsWith("[substeps] ")) renderer.feed(line);
		else process.stderr.write(`[stderr] ${line}\n`);
	}
});

let finished = false;
function finish(why) {
	if (finished) return;
	finished = true;
	clearTimeout(deadline);
	renderer.close();
	setTitle("pwsh"); // restore once we settle/timeout/finish
	console.log(`\n\n=== ${why} | tools: ${toolCalls.join(", ") || "(none)"} ===`);
	child.stdin.end();
	setTimeout(() => process.exit(0), 3000);
}

child.stdin.write(JSON.stringify({
	id: "p1",
	type: "prompt",
	message: [
		"Research task. Use the substeps extension. Do exactly this:",
		"1. Call substeps_plan with goal 'Top 10 news about FC Bayern' and one step:",
		'   title: "News research", task: "Find the top 10 most recent news items about FC Bayern (football). Use the pi_search or web_search tool to search the web. Report a numbered list with title, source and date, newest first."',
		"2. Call substeps_step with step: 1 and watch: 'window' (opens a live wt watch tab; falls back to log-only if wt is missing).",
		"3. Print the subagent's final report verbatim and stop. No other tools.",
	].join("\n"),
}) + "\n");