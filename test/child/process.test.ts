import { describe, expect, it, vi } from "vitest";
import { killTree, type KillRunner } from "../../src/child/process.ts";

describe("killTree", () => {
	it("win32: taskkill /pid <pid> /T /F, hidden, with timeout", async () => {
		vi.spyOn(process, "platform", "get").mockReturnValue("win32");
		const runner = vi.fn() as unknown as KillRunner;

		await killTree(9876, runner);

		expect(runner).toHaveBeenCalledTimes(1);
		expect(runner).toHaveBeenCalledWith("taskkill", ["/pid", "9876", "/T", "/F"], {
			stdio: "ignore",
			windowsHide: true,
			timeout: 2_000,
		});
	});

	it("posix: kill -TERM -<pid> (process group), no SIGKILL when already dead", async () => {
		vi.spyOn(process, "platform", "get").mockReturnValue("linux");
		const calls: string[][] = [];
		const runner: KillRunner = (command, args) => {
			calls.push([command, ...args]);
		};
		const isAlive = vi.fn(() => false);

		await killTree(1234, runner, isAlive);

		expect(calls).toEqual([["kill", "-TERM", "-1234"]]);
		expect(isAlive).not.toHaveBeenCalled();
	});

	it("posix: SIGKILL after the grace period when the group is still alive", async () => {
		vi.useFakeTimers();
		vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
		const calls: string[][] = [];
		const runner: KillRunner = (command, args) => {
			calls.push([command, ...args]);
		};
		const isAlive = vi.fn(() => true);

		await killTree(1234, runner, isAlive);
		expect(calls).toEqual([["kill", "-TERM", "-1234"]]);

		vi.advanceTimersByTime(5_000);
		expect(calls).toEqual([
			["kill", "-TERM", "-1234"],
			["kill", "-KILL", "-1234"],
		]);
	});

	it("never throws when the runner throws", async () => {
		vi.spyOn(process, "platform", "get").mockReturnValue("win32");
		const runner: KillRunner = () => {
			throw new Error("taskkill missing");
		};
		await expect(killTree(55, runner)).resolves.toBeUndefined();
	});
});