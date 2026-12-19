// Demo: plan + one substep; subagent researches top 10 FC Bayern news via Google News RSS.
import { spawn } from "node:child_process";

const CLI = "C:/Users/phili/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js";
const EXT = "C:/Users/phili/pi_agent";

const child = spawn(process.execPath, [CLI, "--mode", "rpc", "--no-session", "-e", EXT], {
	stdio: ["pipe", "pipe", "pipe"],
});

const toolCalls = [];
let pending = "";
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
		if (rec.type === "tool_execution_start" || rec.type === "tool_execution_end" || rec.type?.startsWith("turn_")) {
			console.log(`[substeps] ${rec.type} ${rec.toolName ?? ""}`);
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
child.stderr.on("data", (c) => process.stderr.write(`[stderr] ${c}`.slice(0, 400)));

let finished = false;
function finish(why) {
	if (finished) return;
	finished = true;
	clearTimeout(deadline);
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
		'2. Call substeps_step with step: 1 and watch: "window".',
		"3. Print the subagent's final report verbatim and stop. No other tools.",
	].join("\n"),
}) + "\n");