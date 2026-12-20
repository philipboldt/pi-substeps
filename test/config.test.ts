import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	childBackend,
	DEFAULT_IDLE_TIMEOUT_MS,
	DEFAULT_PROGRESS_MAX_LINES,
	DEFAULT_PROGRESS_THROTTLE_MS,
	DEFAULT_SETTLE_GRACE_MS,
	defaultRunsDir,
	idleTimeoutMs,
	progressMaxLines,
	progressThrottleMs,
	runsDir,
	settleGraceMs,
	stepMaxTurns,
	stepTimeoutSec,
} from "../src/config.ts";

const ENV_KEYS = [
	"PI_SUBSTEPS_CHILD",
	"PI_SUBSTEPS_RUNS_DIR",
	"PI_SUBSTEPS_SETTLE_GRACE_MS",
	"PI_SUBSTEPS_PROGRESS_THROTTLE_MS",
	"PI_SUBSTEPS_PROGRESS_MAX_LINES",
	"PI_SUBSTEPS_IDLE_TIMEOUT_MS",
	"PI_SUBSTEPS_TIMEOUT_SEC",
	"PI_SUBSTEPS_MAX_TURNS",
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
	describe("idleTimeoutMs", () => {
		it("defaults to 10 minutes", () => {
			expect(DEFAULT_IDLE_TIMEOUT_MS).toBe(600_000);
			expect(idleTimeoutMs()).toBe(600_000);
		});
		it("PI_SUBSTEPS_IDLE_TIMEOUT_MS overrides", () => {
			process.env.PI_SUBSTEPS_IDLE_TIMEOUT_MS = "5000";
			expect(idleTimeoutMs()).toBe(5_000);
		});
		it("0 disables the watchdog", () => {
			process.env.PI_SUBSTEPS_IDLE_TIMEOUT_MS = "0";
			expect(idleTimeoutMs()).toBe(0);
		});
		it("invalid values fall back to the default", () => {
			for (const raw of ["abc", "-3", "2.5", ""]) {
				process.env.PI_SUBSTEPS_IDLE_TIMEOUT_MS = raw;
				expect(idleTimeoutMs()).toBe(DEFAULT_IDLE_TIMEOUT_MS);
			}
		});
		it("accepts an explicit env record (DI)", () => {
			expect(idleTimeoutMs({})).toBe(DEFAULT_IDLE_TIMEOUT_MS);
			expect(idleTimeoutMs({ PI_SUBSTEPS_IDLE_TIMEOUT_MS: "1" })).toBe(1);
		});
	});

	describe("stepTimeoutSec / stepMaxTurns", () => {
		it("default off (undefined)", () => {
			expect(stepTimeoutSec()).toBeUndefined();
			expect(stepMaxTurns()).toBeUndefined();
		});
		it("PI_SUBSTEPS_TIMEOUT_SEC sets the default timeout", () => {
			process.env.PI_SUBSTEPS_TIMEOUT_SEC = "120";
			expect(stepTimeoutSec()).toBe(120);
		});
		it("non-positive/invalid timeout falls back to off", () => {
			for (const raw of ["0", "-5", "soon"]) {
				process.env.PI_SUBSTEPS_TIMEOUT_SEC = raw;
				expect(stepTimeoutSec()).toBeUndefined();
			}
		});
		it("PI_SUBSTEPS_MAX_TURNS sets the turn budget", () => {
			process.env.PI_SUBSTEPS_MAX_TURNS = "25";
			expect(stepMaxTurns()).toBe(25);
		});
		it("non-positive/invalid turn budget falls back to off", () => {
			for (const raw of ["0", "2.5", "many"]) {
				process.env.PI_SUBSTEPS_MAX_TURNS = raw;
				expect(stepMaxTurns()).toBeUndefined();
			}
		});
	});
});
