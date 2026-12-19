/**
 * Formatting helpers: one-line tool call summaries (like pi's transcript) and
 * text truncation for results and the viewer.
 */

export function formatToolCall(name: string, args: unknown): string {
	const a = (args ?? {}) as Record<string, unknown>;
	const str = (key: string): string => (typeof a[key] === "string" ? (a[key] as string) : "");
	const firstLine = (text: string): string => {
		const line = text.split("\n")[0].trim();
		return line.length > 100 ? `${line.slice(0, 97)}...` : line;
	};

	switch (name) {
		case "bash": {
			const command = firstLine(str("command"));
			return command ? `$ ${command}` : "$ bash";
		}
		case "read": {
			const path = str("path") || str("file_path");
			return path ? `read ${path}` : "read";
		}
		case "edit": {
			const path = str("path") || str("file_path");
			return path ? `edit ${path}` : "edit";
		}
		case "write": {
			const path = str("path") || str("file_path");
			return path ? `write ${path}` : "write";
		}
		case "grep":
		case "find": {
			const pattern = str("pattern") || str("query");
			return pattern ? `${name} ${pattern}` : name;
		}
		case "ls":
			return str("path") ? `ls ${str("path")}` : "ls";
		default: {
			// Generic: first string-ish argument, truncated.
			for (const value of Object.values(a)) {
				if (typeof value === "string" && value.trim().length > 0) return `${name} ${firstLine(value)}`;
			}
			return name;
		}
	}
}

/** Truncate text to a max number of characters and lines (from the end kept is the head). */
export function truncateText(text: string, maxChars = 2000, maxLines = 40): string {
	const lines = text.split("\n");
	const clipped = lines.length > maxLines ? [...lines.slice(0, maxLines), `... (${lines.length - maxLines} more lines)`] : lines;
	let result = clipped.join("\n");
	if (result.length > maxChars) result = `${result.slice(0, maxChars - 3)}...`;
	return result;
}

export function formatDuration(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	return `${minutes}m ${seconds % 60}s`;
}

export function statusIcon(status: "pending" | "running" | "done" | "error" | "aborted"): string {
	switch (status) {
		case "pending":
			return "○";
		case "running":
			return "⏳";
		case "done":
			return "✓";
		case "error":
			return "✗";
		case "aborted":
			return "⊘";
	}
}