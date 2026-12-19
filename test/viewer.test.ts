import { describe, expect, it } from "vitest";
import type { RunHandle } from "../src/engine.ts";
import { SubstepViewer, createSubstepViewerComponent } from "../src/viewer.ts";

const theme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
};

const keybindings = {
	matches: (data: string, action: string) => {
		const map: Record<string, string> = {
			up: "tui.select.up",
			down: "tui.select.down",
			escape: "tui.select.cancel",
			end: "tui.select.pageDown",
		};
		return map[data] === action;
	},
};

function makeRun(overrides: Partial<RunHandle> = {}): RunHandle {
	return {
		stepId: "s1",
		stepTitle: "Step one",
		task: "Do it",
		status: "running",
		activities: [{ at: Date.now(), kind: "note", label: "Prompt sent (123 chars)" }],
		startedAt: Date.now() - 5000,
		revision: 1,
		...overrides,
	};
}

function makeViewer(run: RunHandle | undefined, height = 20) {
	let doneCalls = 0;
	const viewer = new SubstepViewer({
		getRun: () => run,
		getGoal: () => "The goal",
		theme,
		keybindings,
		requestRender: () => {},
		done: () => {
			doneCalls += 1;
		},
		height,
	});
	return { viewer, doneCalls: () => doneCalls };
}

describe("SubstepViewer", () => {
	it("renders header, activities, and footer within width", () => {
		const run = makeRun({
			activities: [
				{ at: 0, kind: "note", label: "Prompt sent" },
				{ at: 0, kind: "tool_start", label: "$ npm test" },
				{ at: 0, kind: "text", label: "Running the tests now" },
			],
		});
		const { viewer } = makeViewer(run, 15);
		const lines = viewer.renderLines(80);

		expect(lines.length).toBeGreaterThan(3);
		for (const line of lines) expect(line.length).toBeLessThanOrEqual(80);
		const joined = lines.join("\n");
		expect(joined).toContain("Substeps");
		expect(joined).toContain("s1");
		expect(joined).toContain("$ npm test");
		expect(joined).toContain("Esc/q close");
	});

	it("shows the final report when finished", () => {
		const run = makeRun({
			status: "done",
			endedAt: Date.now(),
			finalText: "All good.\n- changed a.ts",
			activities: [],
		});
		const { viewer } = makeViewer(run, 15);
		const joined = viewer.renderLines(80).join("\n");
		expect(joined).toContain("Final report");
		expect(joined).toContain("changed a.ts");
	});

	it("renders thinking, tool args, and tool result previews", () => {
		const run = makeRun({
			activities: [
				{ at: 0, kind: "thinking", label: "hmm let me search" },
				{ at: 0, kind: "toolargs", label: '{"query": "bayern"}' },
				{ at: 0, kind: "tool_end", label: "✓ pi_search: Ten blue-and-red headlines" },
			],
		});
		const { viewer } = makeViewer(run, 15);
		const joined = viewer.renderLines(80).join("\n");
		expect(joined).toContain("hmm let me search");
		expect(joined).toContain('{"query": "bayern"}');
		expect(joined).toContain("Ten blue-and-red headlines");
	});

	it("handles the no-run case", () => {
		const { viewer } = makeViewer(undefined);
		const joined = viewer.renderLines(60).join("\n");
		expect(joined).toContain("No run yet");
	});

	it("scrolls up disables auto-follow and back re-enables it", () => {
		const activities = Array.from({ length: 40 }, (_, i) => ({ at: 0, kind: "text" as const, label: `line ${i}` }));
		const run = makeRun({ activities });
		const { viewer } = makeViewer(run, 15);

		// Initial render: tail visible (auto-follow).
		expect(viewer.renderLines(80).join("\n")).toContain("line 39");
		expect(viewer.renderLines(80).join("\n")).toContain("following");

		// Scroll up three lines.
		viewer.handleInput("up");
		viewer.handleInput("up");
		viewer.handleInput("up");
		const scrolled = viewer.renderLines(80).join("\n");
		expect(scrolled).not.toContain("following");
		expect(scrolled).toContain("of 40");

		// End jumps back to the tail.
		viewer.handleInput("end");
		expect(viewer.renderLines(80).join("\n")).toContain("following");
	});

	it("closes on escape and on q", () => {
		const a = makeViewer(makeRun());
		a.viewer.handleInput("escape");
		expect(a.viewer.closed).toBe(true);
		expect(a.doneCalls()).toBe(1);

		const b = makeViewer(makeRun());
		b.viewer.handleInput("q");
		expect(b.viewer.closed).toBe(true);
	});

	it("ignores unrelated input", () => {
		const { viewer } = makeViewer(makeRun());
		viewer.handleInput("x");
		expect(viewer.closed).toBe(false);
	});

	it("re-renders when the run revision changes", () => {
		const run = makeRun();
		const { viewer } = makeViewer(run, 40);
		expect(viewer.renderLines(80).join("\n")).not.toContain("tool-one");

		run.activities.push({ at: 0, kind: "tool_start", label: "$ tool-one" });
		run.revision += 1;
		expect(viewer.renderLines(80).join("\n")).toContain("$ tool-one");
	});

	it("shows the child pid in the run header", () => {
		const { viewer } = makeViewer(makeRun({ childPid: 4321 }), 15);
		expect(viewer.renderLines(80).join("\n")).toContain("pid 4321");
	});

	it("omits the pid segment when the child exposes none", () => {
		const { viewer } = makeViewer(makeRun(), 15);
		expect(viewer.renderLines(80).join("\n")).not.toContain("pid");
	});

	it("coalesces long labels", () => {
		const run = makeRun({
			activities: [{ at: 0, kind: "text", label: "y".repeat(600) }],
		});
		const { viewer } = makeViewer(run, 40);
		// Wide viewport so pi-tui's truncateToWidth does not clip before our maxChars truncation.
		const lines = viewer.renderLines(600);
		expect(lines.some((l) => l.endsWith("..."))).toBe(true);
	});
});

describe("createSubstepViewerComponent", () => {
	it("exposes render/handleInput/invalidate", () => {
		let doneCalls = 0;
		const run = makeRun();
		const component = createSubstepViewerComponent({
			getRun: () => run,
			getGoal: () => "g",
			theme,
			keybindings,
			requestRender: () => {},
			done: () => {
				doneCalls += 1;
			},
		});

		const lines = component.render(80);
		expect(lines.length).toBeGreaterThan(0);
		component.handleInput("escape");
		expect(doneCalls).toBe(1);
		component.invalidate();
		expect(component.render(100).length).toBeGreaterThan(0);
	});
});