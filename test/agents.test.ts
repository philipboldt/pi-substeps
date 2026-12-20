/**
 * Agent-types tests (PLAN.md 2.4): the hand-rolled frontmatter parser, tool
 * list normalization, and .pi/agents resolution (file lookup, walk-up,
 * traversal guard, field extraction).
 */

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { findAgentFile, loadAgentFile, parseAgentFrontmatter, parseToolList, resolveAgent } from "../src/agents.ts";

/** Fresh temp dir per test group. */
function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "substeps-agents-"));
}

/** Write <dir>/.pi/agents/<name>.md (creating dirs) and return the path. */
function writeAgent(dir: string, name: string, content: string): string {
	const agentsDir = join(dir, ".pi", "agents");
	mkdirSync(agentsDir, { recursive: true });
	const filePath = join(agentsDir, `${name}.md`);
	writeFileSync(filePath, content, "utf-8");
	return filePath;
}

describe("parseAgentFrontmatter", () => {
	it("splits frontmatter from the body", () => {
		const { frontmatter, body } = parseAgentFrontmatter("---\nname: reviewer\ndescription: Reviews work\n---\nYou are a reviewer.\n");
		expect(frontmatter).toMatchObject({ name: "reviewer", description: "Reviews work" });
		expect(body.trim()).toBe("You are a reviewer.");
	});

	it("parses scalars, quotes, and empty bodies", () => {
		const { frontmatter, body } = parseAgentFrontmatter('---\nname: "quoted name"\nmodel: sonnet\n---\n');
		expect(frontmatter).toMatchObject({ name: "quoted name", model: "sonnet" });
		expect(body.trim()).toBe("");
	});

	it("parses inline lists and comma-separated strings (tools convention)", () => {
		const { frontmatter } = parseAgentFrontmatter("---\ntools: [read, grep, bash]\n---\nbody\n");
		expect(frontmatter.tools).toEqual(["read", "grep", "bash"]);

		const comma = parseAgentFrontmatter("---\ntools: read, grep, bash\n---\n");
		expect(comma.frontmatter.tools).toEqual(["read", "grep", "bash"]);
	});

	it("parses block lists (- item lines)", () => {
		const { frontmatter } = parseAgentFrontmatter("---\ntools:\n  - read\n  - grep\n  - bash\n---\n");
		expect(frontmatter.tools).toEqual(["read", "grep", "bash"]);
	});

	it("skips blank and comment lines inside the frontmatter", () => {
		const { frontmatter, body } = parseAgentFrontmatter("---\n# a comment\nname: x\n\nmodel: y\n---\nbody text\n");
		expect(frontmatter).toMatchObject({ name: "x", model: "y" });
		expect(body.trim()).toBe("body text");
	});

	it("keeps multi-line bodies verbatim (including --- inside)", () => {
		const content = "---\nname: x\n---\n# Heading\n\nText\n\n---\n\nMore text\n";
		const { frontmatter, body } = parseAgentFrontmatter(content);
		expect(frontmatter.name).toBe("x");
		expect(body).toContain("# Heading");
		expect(body).toContain("---");
		expect(body).toContain("More text");
	});

	it("handles CRLF line endings and a BOM", () => {
		const { frontmatter, body } = parseAgentFrontmatter("\uFEFF---\r\nname: x\r\nmodel: y\r\n---\r\nBody.\r\n");
		expect(frontmatter).toMatchObject({ name: "x", model: "y" });
		expect(body.trim()).toBe("Body.");
	});

	it("returns an empty frontmatter + full body without a frontmatter block", () => {
		const { frontmatter, body } = parseAgentFrontmatter("# Just markdown\n\nNo frontmatter here.\n");
		expect(frontmatter).toEqual({});
		expect(body).toBe("# Just markdown\n\nNo frontmatter here.\n");
	});

	it("treats an unterminated frontmatter block as body", () => {
		const { frontmatter, body } = parseAgentFrontmatter("---\nname: x\nmodel: y\n");
		expect(frontmatter).toEqual({});
		expect(body).toBe("---\nname: x\nmodel: y\n");
	});
});

describe("parseToolList", () => {
	it("normalizes arrays and comma strings", () => {
		expect(parseToolList(["read", " grep ", ""])).toEqual(["read", "grep"]);
		expect(parseToolList("read, grep")).toEqual(["read", "grep"]);
	});

	it("yields undefined for anything else", () => {
		expect(parseToolList(undefined)).toBeUndefined();
		expect(parseToolList(42)).toBeUndefined();
		expect(parseToolList([])).toBeUndefined();
		expect(parseToolList("  ")).toBeUndefined();
	});
});

describe("resolveAgent", () => {
	it("resolves <cwd>/.pi/agents/<name>.md with all frontmatter fields", () => {
		const root = tempDir();
		writeAgent(
			root,
			"reviewer",
			[
				"---",
				"name: reviewer",
				"description: Reviews work against the goal",
				"model: claude-sonnet-4-5",
				"thinking: high",
				"tools: read, grep, bash",
				"---",
				"You are a meticulous reviewer.",
				"",
			].join("\n"),
		);
		const agent = resolveAgent("reviewer", root);
		expect(agent).toBeDefined();
		expect(agent!.name).toBe("reviewer");
		expect(agent!.description).toBe("Reviews work against the goal");
		expect(agent!.model).toBe("claude-sonnet-4-5");
		expect(agent!.thinking).toBe("high");
		expect(agent!.tools).toEqual(["read", "grep", "bash"]);
		expect(agent!.systemPrompt).toBe("You are a meticulous reviewer.");
		expect(agent!.filePath.replace(/\\/g, "/")).toContain("/.pi/agents/reviewer.md");
	});

	it("walks up from cwd to a parent .pi/agents dir", () => {
		const root = tempDir();
		writeAgent(root, "worker", "---\nname: worker\n---\nBody.");
		const nested = join(root, "packages", "app");
		mkdirSync(nested, { recursive: true });
		const agent = resolveAgent("worker", nested);
		expect(agent?.name).toBe("worker");
		expect(agent?.systemPrompt).toBe("Body.");
	});

	it("returns undefined for a missing agent (and for traversal-ish names)", () => {
		const root = tempDir();
		writeAgent(root, "exists", "---\nname: exists\n---\n");
		expect(resolveAgent("missing", root)).toBeUndefined();
		expect(resolveAgent("", root)).toBeUndefined();
		expect(resolveAgent("../etc/passwd", root)).toBeUndefined();
		expect(findAgentFile("../../secret", root)).toBeUndefined();
	});

	it("falls back to the file basename when the frontmatter has no name", () => {
		const root = tempDir();
		const filePath = writeAgent(root, "scout", "---\ndescription: Finds things\n---\nPrompt.");
		const agent = loadAgentFile(filePath, "scout");
		expect(agent.name).toBe("scout");
		expect(agent.description).toBe("Finds things");
		expect(agent.systemPrompt).toBe("Prompt.");
	});

	it("an agent without a body still resolves (empty system prompt)", () => {
		const root = tempDir();
		writeAgent(root, "minimal", "---\nname: minimal\nmodel: haiku\n---\n");
		const agent = resolveAgent("minimal", root);
		expect(agent?.model).toBe("haiku");
		expect(agent?.systemPrompt).toBe("");
	});

	it("findAgentFile returns the resolved path, searching upward", () => {
		const root = tempDir();
		writeAgent(root, "deep", "---\n---\n");
		const childDir = join(root, "a", "b");
		mkdirSync(childDir, { recursive: true });
		expect(findAgentFile("deep", root)?.replace(/\\/g, "/")).toContain("/.pi/agents/deep.md");
		// From the nested dir, the walk-up finds the same file.
		expect(findAgentFile("deep", childDir)?.replace(/\\/g, "/")).toContain("/.pi/agents/deep.md");
		expect(findAgentFile("deep", dirname(root))).toBeUndefined();
	});
});