/**
 * Renders substeps event-log lines (as produced by describeChildEvent) into an
 * ANSI stream:
 *   - thinking      streamed dim
 *   - tool calls    header + args as they are generated
 *   - tool runs     ⚙ line + result preview
 *   - text          streamed raw (the report builds up live)
 * Shared by the watch window (bin/watch.mjs) and inline runs (the demo feeds
 * the engine's stderr mirror through it).
 */

export function createStreamRenderer({ write, width = 100, onSettled }) {
	/** Current streaming mode: "thinking" | "toolcall" | null. */
	let mode = null;
	let toolcallChars = 0;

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

	/** Feed one line (the leading `[substeps] ` prefix is stripped if present). */
	function feed(raw) {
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
			write(`\n\x1b[1;36m⚙ \x1b[0m${line.slice("tool_start ".length).slice(0, width - 4)}\n`);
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
				(err ? "\x1b[1;31m✗ " : "\x1b[32m✓ ") + head.slice(0, width - 4) + "\x1b[0m" +
				(preview ? `\n\x1b[2m  ↳ ${preview.slice(0, width - 6)}\x1b[0m` : "") + "\n",
			);
			return;
		}
		if (line === "agent_settled") {
			closeMode();
			write("\n\x1b[32m■ settled\x1b[0m");
			onSettled?.();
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

	/** Close an open stream (thinking/args) before e.g. printing a summary. */
	function close() {
		closeMode();
	}

	return { feed, close };
}