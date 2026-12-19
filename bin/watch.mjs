#!/usr/bin/env node
/**
 * pi-substeps watch window.
 * Tails a substeps event log (written by the parent extension during a step)
 * and reconstructs the subagent's live stream:
 *   - thinking      streamed dim
 *   - tool calls    header + args as they are generated
 *   - tool runs     ⚙ line + result preview
 *   - text          streamed raw (the report builds up live)
 * Exits after the agent settles and the log goes quiet, or on Ctrl-C / q.
 *
 * Usage: node watch.mjs <event-log> [--stay]
 */
import { readFileSync, statSync } from "node:fs";

const logPath = process.argv[2];
const stay = process.argv.includes("--stay");
if (!logPath) {
	console.error("usage: watch.mjs <event-log> [--stay]");
	process.exit(1);
}

const WIDTH = Math.min(process.stdout.columns ?? 100, 120);
let offset = 0;
let settled = false;
let lastEvent = Date.now();

/** Current streaming mode: "thinking" | "toolcall" | null. */
let mode = null;
let toolcallChars = 0;

function write(s) {
	process.stdout.write(s);
}

function closeMode(suffix = "\n") {
	if (mode === "thinking") write("\x1b[0m\n");
	else if (mode === "toolcall") write("\x1b[0m\n");
	mode = null;
}

/** Parse `<kind> "<json string>"` delta lines. */
function delta(line) {
	const m = line.match(/^(text|thinking|toolcall) ("(?:[^"\\]|\\.)*")\s*$/);
	if (!m) return null;
	try {
		return { kind: m[1], value: JSON.parse(m[2]) };
	} catch {
		return { kind: m[1], value: m[2] };
	}
}

function handleLine(raw) {
	lastEvent = Date.now();
	const line = raw.replace(/^\[substeps\] /, "");
	if (!line.trim()) return;

	// --- streamed deltas -------------------------------------------------
	const d = delta(line);
	if (d) {
		if (d.kind === "thinking") {
			if (mode !== "thinking") {
				closeMode();
				mode = "thinking";
				write("\n\x1b[2m\x1b[3m┊ thinking \x1b[0m\x1b[2m");
			}
			write(d.value);
			return;
		}
		if (d.kind === "toolcall") {
			if (mode !== "toolcall") {
				closeMode();
				mode = "toolcall";
				toolcallChars = 0;
				write("\n\x1b[36m┊ args \x1b[0m\x1b[2m");
			}
			if (toolcallChars < 600) {
				write(d.value);
				toolcallChars += d.value.length;
			}
			return;
		}
		// text: raw stream, close any open mode
		closeMode();
		write(d.value);
		return;
	}

	// --- structural events ------------------------------------------------
	if (line === "thinking_start") return;
	if (line === "thinking_end") { closeMode(); return; }
	if (line === "text_start") return;
	if (line === "text_end") { closeMode(); return; }
	if (line.startsWith("toolcall_start")) {
		closeMode();
		const name = line.slice("toolcall_start".length).trim();
		mode = "toolcall";
		toolcallChars = 0;
		write(`\n\x1b[1;36m▶ ${name || "tool"}\x1b[0m `);
		// args stream header is written on first delta
		return;
	}
	if (line === "toolcall_end") { closeMode(); return; }

	if (line.startsWith("tool_start ")) {
		closeMode();
		write(`\n\x1b[1;36m⚙ \x1b[0m${line.slice("tool_start ".length).slice(0, WIDTH - 4)}\n`);
		return;
	}
	if (line.startsWith("tool_end ")) {
		const body = line.slice("tool_end ".length);
		const err = body.includes("isError=true");
		const previewMatch = body.match(/\s"((?:[^"\\]|\\.)*)"\s*$/);
		let preview = "";
		if (previewMatch) {
			try {
				preview = JSON.parse(previewMatch[1]);
			} catch {
				preview = previewMatch[1];
			}
		}
		const head = body.replace(/\s"((?:[^"\\]|\\.)*)"\s*$/, "");
		write(
			(err ? "\x1b[1;31m✗ " : "\x1b[32m✓ ") + head.slice(0, WIDTH - 4) + "\x1b[0m" +
			(preview ? `\n\x1b[2m  ↳ ${preview.slice(0, WIDTH - 6)}\x1b[0m` : "") + "\n",
		);
		return;
	}
	if (line === "agent_settled") {
		closeMode();
		settled = true;
		write("\n\x1b[32m■ settled\x1b[0m");
		return;
	}
	if (line.startsWith("retry ")) {
		closeMode();
		write(`\n\x1b[33m↻ ${line.slice(6)}\x1b[0m\n`);
		return;
	}
	if (line === "agent_start") {
		write("\x1b[2m— agent start —\x1b[0m\n");
		return;
	}
	// turn_*/message_start/message_end/etc: noise, skip
}

console.log("\x1b[1mpi-substeps watch\x1b[0m \x1b[2m" + logPath + "\x1b[0m");
console.log("\x1b[2mStreaming subagent activity… (Ctrl-C to detach, q quits)\x1b[0m\n");

let buffer = "";
function drain() {
	let stat;
	try { stat = statSync(logPath); } catch { return; }
	if (stat.size < offset) offset = 0; // log truncated/rewritten
	if (stat.size === offset) return;
	const chunk = readFileSync(logPath, "utf8").slice(offset);
	offset = stat.size;
	buffer += chunk;
	const lines = buffer.split("\n");
	buffer = lines.pop() ?? "";
	for (const l of lines) handleLine(l);
}

drain();

process.stdin.setRawMode?.(true);
process.stdin.resume();
process.stdin.on("data", (buf) => {
	if (buf.toString() === "q" || buf[0] === 3) {
		process.stdout.write("\n");
		process.exit(0);
	}
});

const timer = setInterval(() => {
	drain();
	if (settled && !stay && Date.now() - lastEvent > 2500) {
		clearInterval(timer);
		write("\n\x1b[2m— done (log idle; window can close) —\x1b[0m\n");
		process.exit(0);
	}
}, 150);