import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	childBackend,
	DEFAULT_PROGRESS_MAX_LINES,
	DEFAULT_PROGRESS_THROTTLE_MS,
	DEFAULT_SETTLE_GRACE_MS,
	defaultRunsDir,
	progressMaxLines,
	progressThrottleMs,
	runsDir,
	settleGraceMs,
} from "../src/config.ts";

const ENV_KEYS = [
	"PI_SUBSTEPS_CHILD",
	"PI_SUBSTEPS_RUNS_DIR",
	"PI_SUBSTEPS_SETTLE_GRACE_MS",
	"PI_SUBSTEPS_PROGRESS_THROTTLE_MS",
	"PI_SUBSTEPS_PROGRESS_MAX_LINES",
] as const;

describe("config", () => {
	/** Saved process.env values, restored after each test; env starts cleared. */
	let saved: Record<string, string | undefined>;

	beforeEach(() => {
		saved = {};
		for (const key of ENV_KEYS) {
			saved[key] = process.env[key];
			delete process.env[key];
		}
	});

	afterEach(() => {
		for (const key of ENV_KEYS) {
			if (saved[key] === undefined) delete process.env[key];
			else process.env[key] = saved[key];
		}
	});

	describe("childBackend", () => {
		it("defaults to rpc when unset", () => {
			expect(childBackend()).toBe("rpc");
		});
		it("PI_SUBSTEPS_CHILD=inprocess selects the sdk factory", () => {
			process.env.PI_SUBSTEPS_CHILD = "inprocess";
			expect(childBackend()).toBe("inprocess");
		});
		it("unknown values fall back to rpc", () => {
			process.env.PI_SUBSTEPS_CHILD = "nonsense";
			expect(childBackend()).toBe("rpc");
		});
		it("accepts an explicit env record (DI)", () => {
			expect(childBackend({})).toBe("rpc");
			expect(childBackend({ PI_SUBSTEPS_CHILD: "rpc" })).toBe("rpc");
			expect(childBackend({ PI_SUBSTEPS_CHILD: "inprocess" })).toBe("inprocess");
		});
	});

	describe("runsDir", () => {
		it("defaults to tmpdir/pi-substeps/runs", () => {
			expect(defaultRunsDir()).toBe(join(tmpdir(), "pi-substeps", "runs"));
			expect(runsDir()).toBe(defaultRunsDir());
		});
		it("PI_SUBSTEPS_RUNS_DIR overrides", () => {
			process.env.PI_SUBSTEPS_RUNS_DIR = "Z:\\somewhere\\runs";
			expect(runsDir()).toBe("Z:\\somewhere\\runs");
		});
		it("blank override falls back to the default", () => {
			process.env.PI_SUBSTEPS_RUNS_DIR = "   ";
			expect(runsDir()).toBe(defaultRunsDir());
		});
		it("accepts an explicit env record (DI)", () => {
			expect(runsDir({ PI_SUBSTEPS_RUNS_DIR: "/tmp/x" })).toBe("/tmp/x");
			expect(runsDir({})).toBe(defaultRunsDir());
		});
	});

	describe("settleGraceMs", () => {
		it("defaults to 2000", () => {
			expect(DEFAULT_SETTLE_GRACE_MS).toBe(2_000);
			expect(settleGraceMs()).toBe(2_000);
		});
		it("PI_SUBSTEPS_SETTLE_GRACE_MS overrides", () => {
			process.env.PI_SUBSTEPS_SETTLE_GRACE_MS = "5000";
			expect(settleGraceMs()).toBe(5_000);
		});
		it.each(["abc", "-3", "0", "2.5", ""] )("invalid value %j falls back to the default", (raw) => {
			process.env.PI_SUBSTEPS_SETTLE_GRACE_MS = raw;
			expect(settleGraceMs()).toBe(DEFAULT_SETTLE_GRACE_MS);
		});
	});

	describe("progressThrottleMs", () => {
		it("defaults to 1500", () => {
			expect(DEFAULT_PROGRESS_THROTTLE_MS).toBe(1_500);
			expect(progressThrottleMs()).toBe(1_500);
		});
		it("PI_SUBSTEPS_PROGRESS_THROTTLE_MS overrides", () => {
			process.env.PI_SUBSTEPS_PROGRESS_THROTTLE_MS = "250";
			expect(progressThrottleMs()).toBe(250);
		});
		it("invalid value falls back to the default", () => {
			process.env.PI_SUBSTEPS_PROGRESS_THROTTLE_MS = "soon";
			expect(progressThrottleMs()).toBe(DEFAULT_PROGRESS_THROTTLE_MS);
		});
	});

	describe("progressMaxLines", () => {
		it("defaults to 120", () => {
			expect(DEFAULT_PROGRESS_MAX_LINES).toBe(120);
			expect(progressMaxLines()).toBe(120);
		});
		it("PI_SUBSTEPS_PROGRESS_MAX_LINES overrides", () => {
			process.env.PI_SUBSTEPS_PROGRESS_MAX_LINES = "10";
			expect(progressMaxLines()).toBe(10);
		});
		it("invalid value falls back to the default", () => {
			process.env.PI_SUBSTEPS_PROGRESS_MAX_LINES = "-1";
			expect(progressMaxLines()).toBe(DEFAULT_PROGRESS_MAX_LINES);
		});
	});
});