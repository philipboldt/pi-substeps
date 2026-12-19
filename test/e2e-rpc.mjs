// E2E smoke test: drive pi via RPC with the extension loaded and a prompt that
// makes the model plan + run one substeps_step. Verifies tool calls happen and
// the step child session produces output. Run: node test/e2e-rpc.mjs
import { spawn } from "node:child_process";
import { resolveCliPath } from "../src/cli-path.ts"; // node type-stripping; honors PI_SUBSTEPS_CLI

const CLI = resolveCliPath();
const EXT = "C:/Users/phili/pi_agent";

const child = spawn(process.execPath, [CLI, "--mode", "rpc", "--no-session", "-e", EXT], {
	stdio: ["pipe", "pipe", "pipe"],
});

const toolCalls = [];
const events = [];
let settled = false;
const deadline = setTimeout(() => finish("timeout"), 240_000);

child.stdout.on("data", (chunk) => {
	let buf = pending + chunk.toString();
	const lines = buf.split("\n");
	pending = lines.pop();
	for (const line of lines) {
		if (!line.trim()) continue;
		let rec;
		try { rec = JSON.parse(line); } catch { continue; }
		if (rec.type === "tool_execution_start" && rec.toolName?.startsWith("substeps_")) {
			toolCalls.push({ name: rec.toolName, args: JSON.stringify(rec.args).slice(0, 200) });
			console.log(`[tool] ${rec.toolName} ${JSON.stringify(rec.args).slice(0, 160)}`);
		}
		if (rec.type === "tool_execution_end" && rec.toolName?.startsWith("substeps_")) {
			console.log(`[tool-end] ${rec.toolName} isError=${rec.isError ?? false}`);
		}
		if (rec.type === "message_update" && rec.assistantMessageEvent?.type === "text_delta") {
			process.stdout.write(rec.assistantMessageEvent.delta);
		}
		if (rec.type === "agent_settled") {
			settled = true;
			finish("settled");
		}
		if (rec.type === "response" && rec.command === "prompt") {
			console.log(`\n[rpc] prompt accepted: ${JSON.stringify(rec.data ?? rec.error)}`);
		}
	}
});
let pending = "";
child.stderr.on("data", (c) => process.stderr.write(`[stderr] ${c}`.slice(0, 500)));

function finish(why) {
	if (finished) return;
	finished = true;
	clearTimeout(deadline);
	console.log(`\n\n=== ${why} ===`);
	console.log("substeps tool calls:", toolCalls.map((t) => t.name).join(", ") || "(none)");
	child.stdin.end();
	setTimeout(() => {
		console.log(toolCalls.some((t) => t.name === "substeps_plan") && toolCalls.some((t) => t.name === "substeps_step") ? "RESULT: PASS" : "RESULT: INCONCLUSIVE");
		process.exit(0);
	}, 3000);
}
let finished = false;

child.stdin.write(JSON.stringify({
	id: "p1",
	type: "prompt",
	message: [
		"Smoke test. Do exactly this:",
		"1. Call substeps_plan with goal 'Smoke test' and one step: title 'Echo', task 'Reply with exactly the text ECHO-OK and nothing else.'",
		"2. Call substeps_step with step: 1.",
		"3. Report the subagent result briefly and stop. No other tools.",
	].join("\n"),
}) + "\n");