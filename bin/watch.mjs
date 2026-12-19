#!/usr/bin/env node
/**
 * pi-substeps watch window.
 * Tails a substeps event log (written by the parent extension during a step)
 * and reconstructs the subagent's live stream via bin/stream-render.mjs.
 * Exits after the agent settles and the log goes quiet, or on Ctrl-C / q.
 *
 * Usage: node watch.mjs <event-log> [--stay]
 */
import { readFileSync, statSync } from "node:fs";
import { createStreamRenderer } from "./stream-render.mjs";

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

const renderer = createStreamRenderer({
	write: (s) => process.stdout.write(s),
	width: WIDTH,
	onSettled: () => {
		settled = true;
	},
});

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
	for (const l of lines) {
		lastEvent = Date.now();
		renderer.feed(l);
	}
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
		renderer.close();
		writeDone();
		process.exit(0);
	}
}, 150);

function writeDone() {
	process.stdout.write("\n\x1b[2m— done (log idle; window can close) —\x1b[0m\n");
}