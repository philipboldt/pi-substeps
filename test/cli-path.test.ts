import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveCliPath } from "../src/cli-path.ts";

describe("resolveCliPath", () => {
	it("resolves the pi CLI bundle from the consumer tree", () => {
		const cli = resolveCliPath();
		expect(cli).toBeTruthy();
		expect(existsSync(cli)).toBe(true);
		expect(cli.replace(/\\/g, "/")).toMatch(/pi-coding-agent[\\/]dist[\\/]bundle[\\/]cli\.js$/);
	});

	describe("PI_SUBSTEPS_CLI override", () => {
		let saved: string | undefined;
		const dirs: string[] = [];

		afterEach(() => {
			if (saved === undefined) delete process.env.PI_SUBSTEPS_CLI;
			else process.env.PI_SUBSTEPS_CLI = saved;
			for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
			dirs.length = 0;
		});

		function makeFakeCli(): string {
			saved = process.env.PI_SUBSTEPS_CLI;
			const dir = mkdtempSync(join(tmpdir(), "pi-substeps-cli-"));
			dirs.push(dir);
			const fake = join(dir, "cli.js");
			writeFileSync(fake, "// fake cli bundle\n");
			return fake;
		}

		it("wins when set to an existing file", () => {
			const fake = makeFakeCli();
			process.env.PI_SUBSTEPS_CLI = fake;
			expect(resolveCliPath()).toBe(fake);
		});
		it("is trimmed before use", () => {
			const fake = makeFakeCli();
			process.env.PI_SUBSTEPS_CLI = `  ${fake}  `;
			expect(resolveCliPath()).toBe(fake);
		});
		it("throws a clear error when the override is missing", () => {
			saved = process.env.PI_SUBSTEPS_CLI;
			process.env.PI_SUBSTEPS_CLI = join(tmpdir(), "pi-substeps", "nope", "cli.js");
			expect(() => resolveCliPath()).toThrow(/PI_SUBSTEPS_CLI points at a missing file/);
		});
		it("blank override falls through to normal resolution", () => {
			saved = process.env.PI_SUBSTEPS_CLI;
			process.env.PI_SUBSTEPS_CLI = "   ";
			expect(existsSync(resolveCliPath())).toBe(true);
		});
	});
});