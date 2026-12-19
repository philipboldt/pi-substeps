// Orchestrator driver: runs pi in RPC mode with the pi-substeps extension in a
// PERSISTENT session (--session-id), so the plan survives across invocations.
//
// Usage:
//   node test/plan-driver.mjs plan                 # set the plan from orchestration-plan.json
//   node test/plan-driver.mjs run <N> [ctxFile]    # run step N (1-based), optional context file
//   node test/plan-driver.mjs prompt <file>        # send an arbitrary prompt to the session
//
// The inner pi session is the "parent": it calls substeps_plan / substeps_step.
// This driver only feeds prompts, mirrors substeps_* tool events, prints the
// substeps progress-notify lines and progressive tool updates LIVE as they
// arrive (so `tail -f` IS the live view — no sleep polling), and prints the
// step report (from the tool_execution_end result) for the OUTER orchestrator.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolveCliPath } from "../src/cli-path.ts"; // node type-stripping; honors PI_SUBSTEPS_CLI
import { liveToolUpdateText, progressNotifyText } from "./driver-lines.mjs";

const CLI = resolveCliPath();
const EXT = "C:/Users/phili/pi_agent";
const SESSION_ID = "pi-substeps-driver";
const TIMEOUT_MS = Number(process.env.PI_DRIVER_TIMEOUT ?? 30 * 60_000);

const [cmd, arg1, arg2] = process.argv.slice(2);

function buildPrompt() {
	if (cmd === "plan") {
		const plan = JSON.parse(readFileSync(new URL("./orchestration-plan.json", import.meta.url), "utf8"));
		const lines = plan.steps.map((s, i) => `${i + 1}. title: "${s.title}"\n   task: ${s.task}`);
		return [
			"Use the substeps extension. Do exactly this:",
			`1. Call substeps_plan with goal: ${JSON.stringify(plan.goal)} and these ${plan.steps.length} steps (in this order):`,
			...lines,
			"2. Reply with 'Plan set.' and stop. Do not run any step yet. No other tools.",
		].join("\n");
	}
	if (cmd === "run") {
		const n = Number(arg1);
		const plan = JSON.parse(readFileSync(new URL("./orchestration-plan.json", import.meta.url), "utf8"));
		const context = arg2 ? readFileSync(arg2, "utf8") : undefined;
		const parts = [
			`Use the substeps extension. Do exactly this:`,
			`1. Call substeps_plan with goal: ${JSON.stringify(plan.goal)} and these ${plan.steps.length} steps (in this order, titles and tasks verbatim):`,
			...plan.steps.map((s, i) => `${i + 1}. title: "${s.title}"\n   task: ${s.task}`),
			`2. Call substeps_step with step: ${n}. (Pass no watch parameter — RPC mode resolves to none.)`,
		];
		if (context) {
			parts.push(
				`   Pass this text as the context parameter (review notes from the orchestrator):`,
				`""\"`,
				context.trim(),
				`""\"`,
			);
		}
		parts.push(
			`3. The tool returns the subagent's report. Reply with the report verbatim (trimmed) and stop. No other tools.`,
		);
		return parts.join("\n");
	}
	if (cmd === "prompt") {
		return readFileSync(arg1, "utf8");
	}
	console.error("Usage: plan-driver.mjs plan | run <N> [contextFile] | prompt <file>");
	process.exit(2);
}

const promptText = buildPrompt();
const child = spawn(
	process.execPath,
	[CLI, "--mode", "rpc", "--session-id", SESSION_ID, "-e", EXT, "--no-mcp"],
	{ stdio: ["pipe", "pipe", "pipe"], cwd: "C:/Users/phili/pi_agent" },
);

const toolCalls = [];
let lastResult = "";
let assistantText = "";
let stderrPending = "";
let stdoutPending = "";
let finished = false;

const deadline = setTimeout(() => finish("timeout"), TIMEOUT_MS);

function finish(why) {
	if (finished) return;
	finished = true;
	clearTimeout(deadline);
	console.log(`\n=== driver: ${why} ===`);
	console.log(`=== tools: ${toolCalls.join(", ") || "(none)"} ===`);
	if (lastResult) {
		console.log("\n=== TOOL RESULT ===\n");
		console.log(lastResult);
	}
	if (assistantText) {
		console.log("\n=== PARENT FINAL TEXT ===\n");
		console.log(assistantText.slice(0, 3000));
	}
	child.stdin.end();
	setTimeout(() => process.exit(0), 2000);
}

child.stdout.on("data", (chunk) => {
	stdoutPending += chunk.toString();
	const lines = stdoutPending.split("\n");
	stdoutPending = lines.pop() ?? "";
	for (const line of lines) {
		if (!line.trim()) continue;
		let rec;
		try { rec = JSON.parse(line); } catch { continue; }
		if (rec.type === "tool_execution_start" && rec.toolName?.startsWith("substeps_")) {
			toolCalls.push(rec.toolName);
			const args = JSON.stringify(rec.args ?? {}).slice(0, 200);
			console.log(`[tool] ${rec.toolName} ${args}`);
		}
		// Live progress channel: forward the manager's substeps progress lines
		// (extension_ui_request notify) and progressive tool content as they arrive.
		const progress = progressNotifyText(rec);
		if (progress) console.log(`[progress] ${progress}`);
		const live = liveToolUpdateText(rec);
		if (live) console.log(`[live] ${live}`);
		if (rec.type === "tool_execution_end" && rec.toolName?.startsWith("substeps_")) {
			const text = (rec.result?.content ?? [])
				.filter((b) => b?.type === "text")
				.map((b) => b.text)
				.join("\n");
			console.log(`[tool-end] ${rec.toolName} isError=${rec.isError ?? false} (${text.length} chars)`);
			if (rec.toolName === "substeps_step" && text) lastResult = text;
		}
		if (rec.type === "message_update" && rec.assistantMessageEvent?.type === "text_delta") {
			assistantText += rec.assistantMessageEvent.delta;
		}
		if (rec.type === "agent_settled") finish("settled");
	}
});

child.stderr.on("data", (chunk) => {
	stderrPending += chunk.toString();
	const lines = stderrPending.split("\n");
	stderrPending = lines.pop() ?? "";
	for (const line of lines) {
		if (!line.trim()) continue;
		// Keep stderr quiet-ish: only interesting lines.
		if (/substeps|error|warn/i.test(line)) console.error(`[stderr] ${line.slice(0, 300)}`);
	}
});

child.on("exit", (code) => {
	if (!finished) {
		console.log(`\n=== child exited (${code}) ===`);
		if (lastResult) console.log(`\n=== TOOL RESULT ===\n${lastResult}`);
	}
});

child.stdin.write(JSON.stringify({ id: "p1", type: "prompt", message: promptText }) + "\n");
console.log(`[driver] sent prompt (${promptText.length} chars), session ${SESSION_ID}, timeout ${Math.round(TIMEOUT_MS / 60000)}m`);