/**
 * Agent types via .pi/agents frontmatter (PLAN.md 2.4, the ecosystem
 * standard: pi core's examples/extensions/subagent, tintinweb/pi-subagents).
 *
 * A plan step may name `agent: "reviewer"`; resolution loads
 * <cwd>/.pi/agents/<name>.md (walking up from the step's cwd) and reads a
 * small YAML frontmatter block:
 *
 *     ---
 *     name: reviewer
 *     description: Reviews work against the goal
 *     model: claude-sonnet-4-5
 *     thinking: high
 *     tools: read, grep, bash        # or tools: [read, grep, bash]
 *     ---
 *     The markdown body below the frontmatter is the agent's system prompt.
 *
 * The parser is a hand-rolled mini-YAML (top-level `key: value` scalars,
 * inline `[a, b]` lists, comma-separated strings, and `- item` block lists)
 * with no dependencies — enough for the frontmatter conventions in the wild.
 */

import { readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

/** Config dir segment of the agents path: <dir>/.pi/agents (pi CONFIG_DIR_NAME/agents). */
const CONFIG_DIR_NAME = ".pi";
const AGENTS_SUBDIR = "agents";

/** Safe shape for agent names (no path traversal, no separators). */
const AGENT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Parsed agent file: frontmatter fields plus the markdown body. */
export interface AgentDefinition {
	/** Agent name (frontmatter `name`, else the file basename). */
	name: string;
	description?: string;
	/** Tool allowlist (frontmatter `tools`). */
	tools?: string[];
	/** Model name/pattern (frontmatter `model`). */
	model?: string;
	/** Thinking level (frontmatter `thinking`). */
	thinking?: string;
	/** Markdown body below the frontmatter: the agent's system prompt. Empty when absent. */
	systemPrompt: string;
	/** Absolute path of the loaded file. */
	filePath: string;
}

export interface FrontmatterParseResult {
	frontmatter: Record<string, unknown>;
	body: string;
}

/**
 * Mini frontmatter parser (no deps). Splits a leading `---` delimited block
 * from the body; parses top-level `key: value` pairs. Supported value forms:
 * plain scalars (quotes stripped), inline lists `[a, b]`, comma-separated
 * strings (the `tools:` convention), and block lists of `- item` lines.
 * Everything else (blank lines, `#` comment lines, deeper indentation) is
 * skipped; a document without a frontmatter block parses to `{}` + full body.
 */
export function parseAgentFrontmatter(content: string): FrontmatterParseResult {
	const text = content.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
	const lines = text.split("\n");

	// Frontmatter block: first non-empty line must be exactly `---`.
	let start = -1;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i].trim();
		if (line.length === 0) continue;
		start = line === "---" ? i : -1;
		break;
	}
	if (start === -1) return { frontmatter: {}, body: content };

	// Find the closing `---` (or `...`).
	let end = -1;
	for (let i = start + 1; i < lines.length; i++) {
		const line = lines[i].trim();
		if (line === "---" || line === "...") {
			end = i;
			break;
		}
	}
	if (end === -1) return { frontmatter: {}, body: content };

	const frontmatter: Record<string, unknown> = {};
	let i = start + 1;
	while (i < end) {
		const line = lines[i];
		const trimmed = line.trim();
		if (trimmed.length === 0 || trimmed.startsWith("#")) {
			i += 1;
			continue;
		}
		const match = /^([A-Za-z0-9_-]+):(?:[ \t]+(.*))?$/.exec(line);
		if (!match) {
			i += 1; // unsupported top-level syntax: skip the line
			continue;
		}
		const key = match[1];
		const raw = (match[2] ?? "").trim();
		if (raw.length === 0) {
			// Block list: subsequent (deeper-)indented `- item` lines.
			const items: string[] = [];
			let j = i + 1;
			while (j < end) {
				const next = lines[j];
				const itemMatch = /^[ \t]+-[ \t]+(.*)$/.exec(next);
				if (!itemMatch) break;
				const item = itemMatch[1].trim();
				if (item.length > 0) items.push(item);
				j += 1;
			}
			frontmatter[key] = items.length > 0 ? items : "";
			i = j;
			continue;
		}
		frontmatter[key] = parseScalarOrList(raw);
		i += 1;
	}

	return { frontmatter, body: lines.slice(end + 1).join("\n").replace(/^\n+/, "") };
}

/** Scalar or list value from the right-hand side of a `key:` line. */
function parseScalarOrList(raw: string): string | string[] {
	// Inline list: [a, b, c]
	if (raw.startsWith("[") && raw.endsWith("]")) {
		return splitListItems(raw.slice(1, -1));
	}
	// Comma-separated string (tools convention): a, b, c
	if (raw.includes(",")) {
		return splitListItems(raw);
	}
	// Plain scalar: strip one layer of matching quotes.
	if ((raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) || (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2)) {
		return raw.slice(1, -1);
	}
	return raw;
}

function splitListItems(raw: string): string[] {
	return raw
		.split(",")
		.map((item) => item.trim().replace(/^["']|["']$/g, ""))
		.filter((item) => item.length > 0);
}

/**
 * Normalize a frontmatter `tools` value to a tool-name list. Both spellings
 * are valid and in use in the wild (`tools: read, bash` and `tools: [read, bash]`);
 * anything else yields undefined rather than throwing.
 */
export function parseToolList(value: unknown): string[] | undefined {
	const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
	const tools = raw
		.filter((t): t is string => typeof t === "string")
		.map((t) => t.trim())
		.filter(Boolean);
	return tools.length > 0 ? tools : undefined;
}

/** Absolute path of <cwd>/.pi/agents/<name>.md, or undefined when nowhere. */
export function findAgentFile(name: string, cwd?: string): string | undefined {
	if (!AGENT_NAME_RE.test(name)) return undefined;
	let currentDir = cwd ?? process.cwd();
	for (;;) {
		const candidate = join(currentDir, CONFIG_DIR_NAME, AGENTS_SUBDIR, `${name}.md`);
		if (isFile(candidate)) return candidate;
		const parentDir = dirname(currentDir);
		if (parentDir === currentDir) return undefined;
		currentDir = parentDir;
	}
}

function isFile(p: string): boolean {
	try {
		return statSync(p).isFile();
	} catch {
		return false;
	}
}

/**
 * Load one agent definition: resolve <cwd>/.pi/agents/<name>.md (walking up)
 * and parse it. Returns undefined when no file exists (the engine then falls
 * back to the built-in step behavior — or errors when the step names the agent
 * explicitly and the caller wants the miss surfaced).
 */
export function resolveAgent(name: string, cwd?: string): AgentDefinition | undefined {
	const trimmed = name.trim();
	if (!trimmed) return undefined;
	const filePath = findAgentFile(trimmed, cwd);
	if (!filePath) return undefined;
	return loadAgentFile(filePath, trimmed);
}

/** Parse one agent file; `fallbackName` is used when the frontmatter has no name. */
export function loadAgentFile(filePath: string, fallbackName: string): AgentDefinition {
	let content: string;
	try {
		content = readFileSync(filePath, "utf-8");
	} catch {
		return { name: fallbackName, systemPrompt: "", filePath };
	}
	const { frontmatter, body } = parseAgentFrontmatter(content);
	const fileBase = filePath.replace(/\\/g, "/").split("/").pop() ?? fallbackName;
	const name = typeof frontmatter.name === "string" && frontmatter.name.trim() ? frontmatter.name.trim() : fileBase.replace(/\.md$/, "");
	const description = typeof frontmatter.description === "string" ? frontmatter.description.trim() : undefined;
	const model = typeof frontmatter.model === "string" && frontmatter.model.trim() ? frontmatter.model.trim() : undefined;
	const thinking = typeof frontmatter.thinking === "string" && frontmatter.thinking.trim() ? frontmatter.thinking.trim() : undefined;
	const tools = parseToolList(frontmatter.tools);
	return {
		name,
		...(description ? { description } : {}),
		...(tools ? { tools } : {}),
		...(model ? { model } : {}),
		...(thinking ? { thinking } : {}),
		systemPrompt: body.trim(),
		filePath,
	};
}