// E2E: one managed child process for one step — OS process-list verification.
//
// Spawns pi in RPC mode with the pi-substeps extension loaded, prompts a
// trivial step ("Reply with exactly: pong" — no tools needed), and polls the
// OS process list WHILE the step runs (tasklist /FI on win32, ps on posix):
//
//   - exactly ONE additional node process beyond the baseline (parent pi)
//   - its pid matches the pid the extension reports (tool result details.pid
//     and the "child pid N" line in the activity trace)
//   - the pid record file <tmpdir>/pi-substeps/runs/child-<pid>.pid exists
//     while the step runs
//
// After settle: no orphan child remains (polled for a few seconds) and the
// pid record file is gone.
//
// Usage: node test/e2e-managed-child.mjs   (exit 0 = PASS, 1 = FAIL)
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveCliPath } from "../src/cli-path.ts"; // node type-stripping; honors PI_SUBSTEPS_CLI

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const TIMEOUT_MS = Number(process.env.PI_E2E_TIMEOUT ?? 240_000);
const POLL_INTERVAL_MS = 400;
const RUNS_DIR = join(tmpdir(), "pi-substeps", "runs");

// --- OS process-list polling -------------------------------------------------

/** Pids of all node processes (win32: tasklist, posix: ps). */
function nodePids() {
	const pids = new Set();
	if (process.platform === "win32") {
		const out = spawnSync("tasklist", ["/FI", "IMAGENAME eq node.exe", "/FO", "CSV", "/NH"], {
			encoding: "utf8",
			windowsHide: true,
			timeout: 5_000,
		});
		for (const line of (out.stdout ?? "").split("\n")) {
			const cols = line.split(",");
			if ((cols[0] ?? "").replace(/"/g, "").trim().toLowerCase() === "node.exe") {
				const pid = Number((cols[1] ?? "").replace(/"/g, "").trim());
				if (Number.isFinite(pid) && pid > 0) pids.add(pid);
			}
		}
		return pids;
	}
	const out = spawnSync("ps", ["-eo", "pid=,comm="], { encoding: "utf8", timeout: 5_000 });
	for (const line of (out.stdout ?? "").split("\n")) {
		const m = line.trim().match(/^(\d+)\s+(.+)$/);
		if (m && /(^|\/)node(\d+(\.\d+)*)?$/.test(m[2].trim())) pids.add(Number(m[1]));
	}
	return pids;
}

function pidAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function pidRecordPath(pid) {
	return join(RUNS_DIR, `child-${pid}.pid`);
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

// --- provider preflight --------------------------------------------------------
// The smoke prompts a real model through the managed child; a machine without
// a logged-in pi provider (e.g. CI runners, which only get node_modules) can
// never settle and would burn the full timeout. Skip cleanly unless forced —
// e.g. a self-hosted runner with credentials provisioned.
function agentDir() {
	return process.env.PI_CODING_AGENT_DIR ?? process.env.TAU_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}
if (!existsSync(join(agentDir(), "auth.json")) && process.env.PI_E2E_REQUIRE_PROVIDER !== "1") {
	console.log(`[e2e] SKIP: no provider auth.json in ${agentDir()} — the child could never settle. Set PI_E2E_REQUIRE_PROVIDER=1 to force.`);
	process.exit(0);
}

// --- spawn the parent pi session (RPC + extension) ---------------------------

const cli = resolveCliPath();
const extDir = dirname(TEST_DIR);
const parent = spawn(process.execPath, [cli, "--mode", "rpc", "--no-session", "-e", extDir, "--no-mcp"], {
	stdio: ["pipe", "pipe", "pipe"],
	cwd: extDir,
});

const observations = {
	baseline: new Set(),
	maxExtraCount: 0,
	observedExtras: new Set(),
	recordsSeen: new Set(), // pids whose pid record file existed during the run
	reportedPid: undefined,
	stepResultText: "",
	toolCalls: [],
};
let settled = false;
let finished = false;
let stdoutPending = "";
let stderrPending = "";

const promptText = [
	"E2E smoke test of the managed child process. Do exactly this:",
	"1. Call substeps_plan with goal 'E2E managed child' and one step: title 'Pong', task 'Reply with exactly: pong and nothing else. Do not use any tools.'",
	"2. Call substeps_step with step: 1. (Pass no watch parameter — RPC mode resolves to none.)",
	"3. Report the subagent result briefly and stop. No other tools.",
].join("\n");

// --- process-list poller (runs while the parent pi session is alive) ---------

const pollTimer = setInterval(() => {
	try {
		const extra = new Set([...nodePids()].filter((pid) => !observations.baseline.has(pid)));
		if (extra.size > observations.maxExtraCount) observations.maxExtraCount = extra.size;
		for (const pid of extra) {
			observations.observedExtras.add(pid);
			if (existsSync(pidRecordPath(pid))) observations.recordsSeen.add(pid);
		}
	} catch {
		/* polling must never kill the run */
	}
}, POLL_INTERVAL_MS);

// --- RPC stdout parsing --------------------------------------------------------

parent.stdout.on("data", (chunk) => {
	stdoutPending += chunk.toString();
	const lines = stdoutPending.split("\n");
	stdoutPending = lines.pop() ?? "";
	for (const line of lines) {
		if (!line.trim()) continue;
		let rec;
		try { rec = JSON.parse(line); } catch { continue; }
		if (rec.type === "tool_execution_start" && rec.toolName?.startsWith("substeps_")) {
			observations.toolCalls.push(rec.toolName);
			console.log(`[tool] ${rec.toolName} ${JSON.stringify(rec.args ?? {}).slice(0, 160)}`);
		}
		if (rec.type === "tool_execution_end" && rec.toolName?.startsWith("substeps_")) {
			const isError = rec.isError ?? false;
			const text = (rec.result?.content ?? []).filter((b) => b?.type === "text").map((b) => b.text).join("\n");
			console.log(`[tool-end] ${rec.toolName} isError=${isError} (${text.length} chars)`);
			if (rec.toolName === "substeps_step" && text) {
				observations.stepResultText = text;
				const detailsPid = rec.result?.details?.pid;
				const textPid = text.match(/child pid (\d+)/)?.[1];
				if (typeof detailsPid === "number") observations.reportedPid ??= detailsPid;
				else if (textPid) observations.reportedPid ??= Number(textPid);
				// The step result may already be in: snapshot extras right now.
				const extra = [...nodePids()].filter((pid) => !observations.baseline.has(pid));
				if (extra.length > observations.maxExtraCount) observations.maxExtraCount = extra.length;
				for (const pid of extra) {
					observations.observedExtras.add(pid);
					if (existsSync(pidRecordPath(pid))) observations.recordsSeen.add(pid);
				}
			}
		}
		if (rec.type === "message_update" && rec.assistantMessageEvent?.type === "text_delta") {
			process.stdout.write(rec.assistantMessageEvent.delta);
		}
		if (rec.type === "agent_settled" && !settled) {
			settled = true;
			void finish("settled");
		}
	}
});

parent.stderr.on("data", (chunk) => {
	stderrPending += chunk.toString();
	const lines = stderrPending.split("\n");
	stderrPending = lines.pop() ?? "";
	for (const line of lines) {
		if (/substeps|error|warn/i.test(line)) console.error(`[stderr] ${line.slice(0, 300)}`);
	}
});

const deadline = setTimeout(() => void finish("timeout"), TIMEOUT_MS);

// --- settle: assert no orphan child, no pid-file leak --------------------------

async function finish(why) {
	if (finished) return;
	finished = true;
	clearTimeout(deadline);
	clearInterval(pollTimer);

	// Settle grace: the engine disposes the child at step end, but give the
	// tree-kill a few seconds and poll for the extra process(es) to disappear.
	let extraAfter = new Set([...nodePids()].filter((pid) => !observations.baseline.has(pid)));
	const graceDeadline = Date.now() + 6_000;
	while (extraAfter.size > 0 && Date.now() < graceDeadline) {
		await sleep(500);
		extraAfter = new Set([...nodePids()].filter((pid) => !observations.baseline.has(pid)));
	}

	const reported = observations.reportedPid;
	const checks = [
		["substeps_plan was called", observations.toolCalls.includes("substeps_plan")],
		["substeps_step was called", observations.toolCalls.includes("substeps_step")],
		["extension reported a child pid", reported != null],
		["exactly one extra node process observed during the step", observations.maxExtraCount === 1],
		[
			"reported pid was observed in the OS process list",
			reported != null && observations.observedExtras.has(reported),
		],
		[
			"pid record file existed while the child ran",
			reported != null && observations.recordsSeen.has(reported),
		],
		[
			"no orphan child remains after settle",
			!extraAfter.has(reported) && extraAfter.size === 0,
		],
		[
			"pid record file is gone after settle",
			reported == null || !existsSync(pidRecordPath(reported)),
		],
		[
			"no child-*.pid record files leak for observed pids",
			![...observations.observedExtras].some((pid) => existsSync(pidRecordPath(pid))),
		],
	];

	console.log(`\n\n=== e2e-managed-child: ${why} ===`);
	console.log(`tools: ${observations.toolCalls.join(", ") || "(none)"}`);
	console.log(`baseline node pids: ${[...observations.baseline].join(", ") || "(none)"}`);
	console.log(`observed extra pids during step: ${[...observations.observedExtras].join(", ") || "(none)"}`);
	console.log(`reported child pid: ${reported ?? "(none)"}`);
	console.log(`pid records seen during run: ${[...observations.recordsSeen].join(", ") || "(none)"}`);
	console.log(`extra pids after settle: ${[...extraAfter].join(", ") || "(none)"}`);
	if (observations.stepResultText) {
		const trace = observations.stepResultText.split("## Subagent activity")[1];
		if (trace) console.log(`\n--- activity trace (first 12 lines) ---\n${trace.split("\n").slice(0, 12).join("\n")}`);
	}
	const leftover = existsSync(RUNS_DIR) ? readdirSync(RUNS_DIR).filter((n) => /^child-\d+\.pid$/.test(n)) : [];
	if (leftover.length > 0) console.log(`note: leftover pid records in runs dir: ${leftover.join(", ")}`);

	console.log("");
	let pass = why === "settled";
	for (const [label, ok] of checks) {
		console.log(`${ok ? "✓" : "✗"} ${label}`);
		if (!ok) pass = false;
	}
	console.log(`\nRESULT: ${pass ? "PASS" : "FAIL"}`);

	parent.stdin.end();
	await sleep(1_000);
	parent.kill();
	process.exit(pass ? 0 : 1);
}

parent.on("exit", (code) => {
	if (!finished) {
		console.log(`\n=== parent exited (${code}) before settle ===`);
		void finish("parent-exit");
	}
});

// --- go ------------------------------------------------------------------------

observations.baseline = nodePids();
parent.stdin.write(JSON.stringify({ id: "p1", type: "prompt", message: promptText }) + "\n");
console.log(`[e2e] cli=${cli}`);
console.log(`[e2e] extension=${extDir}`);
console.log(`[e2e] baseline node pids: ${[...observations.baseline].join(", ") || "(none)"}`);
console.log(`[e2e] prompt sent (${promptText.length} chars), polling every ${POLL_INTERVAL_MS}ms, timeout ${Math.round(TIMEOUT_MS / 1000)}s`);