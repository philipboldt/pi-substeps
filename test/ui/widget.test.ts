/**
 * Live below-editor widget wrapper tests (src/ui/widget.ts):
 * registration, live rendering, periodic elapsed-time ticks, and clean
 * unregister + disposal when the step settles.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChildEvent } from "../../src/child/types.ts";
import type { RunHandle } from "../../src/engine.ts";
import { startLiveWidget, type LiveWidgetEngine } from "../../src/ui/widget.ts";

function makeHarness() {
	const updateListeners = new Set<(handle: RunHandle) => void>();
	const eventListeners = new Set<(handle: RunHandle, event: ChildEvent) => void>();
	let renderRequests = 0;
	let activeComponent: { render(w: number): string[]; dispose?(): void } | undefined;
	const widgetCalls: Array<{ key: string; cleared: boolean; placement?: string }> = [];

	const engine: LiveWidgetEngine = {
		active: undefined,
		onUpdate(listener) {
			updateListeners.add(listener);
			return () => updateListeners.delete(listener);
		},
		onEvent(listener) {
			eventListeners.add(listener);
			return () => eventListeners.delete(listener);
		},
	};

	const theme = { fg: (_c: string, t: string) => t };
	const tui = { requestRender: () => (renderRequests += 1) };

	const ctx = {
		mode: "tui",
		ui: {
			setWidget(
				key: string,
				content: ((t: typeof tui, th: typeof theme) => { render(w: number): string[]; dispose?(): void }) | undefined,
				options?: { placement?: string },
			) {
				if (activeComponent?.dispose) activeComponent.dispose();
				if (content === undefined) {
					activeComponent = undefined;
					widgetCalls.push({ key, cleared: true });
					return;
				}
				activeComponent = content(tui, theme);
				widgetCalls.push({ key, cleared: false, placement: options?.placement });
			},
		},
	} as never;

	return {
		engine,
		ctx,
		widgetCalls,
		component: () => activeComponent,
		renderRequests: () => renderRequests,
		listenerCounts: () => ({ updates: updateListeners.size, events: eventListeners.size }),
		emitEvent(handle: RunHandle, event: ChildEvent) {
			for (const l of [...eventListeners]) l(handle, event);
		},
	};
}

describe("startLiveWidget", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("registers belowEditor, ticks elapsed time while active, and cleans up on stop()", () => {
		vi.useFakeTimers();
		const h = makeHarness();
		const stop = startLiveWidget(h.engine, h.ctx);

		expect(h.widgetCalls).toEqual([{ key: "substeps", cleared: false, placement: "belowEditor" }]);
		expect(h.listenerCounts()).toEqual({ updates: 1, events: 1 });
		// Nothing rendered before a run is active.
		expect(h.component()!.render(80)).toEqual([]);

		const startedAt = Date.now();
		h.engine.active = {
			stepId: "s1",
			stepTitle: "Scout",
			task: "Inspect",
			status: "running",
			activities: [{ at: startedAt, kind: "note", label: "Prompt sent" }],
			startedAt,
			childPid: 999,
			revision: 1,
		};

		const initial = h.component()!.render(80);
		expect(initial[0]).toContain("substep s1");
		expect(initial[0]).toContain("0s");
		expect(initial[0]).toContain("pid 999");

		// Quiet wait: 1s interval requests re-renders and elapsed advances.
		vi.advanceTimersByTime(3000);
		expect(h.renderRequests()).toBe(3);
		expect(h.component()!.render(80)[0]).toContain("3s");

		// Cleanup unregisters widget, disposes listeners, and stops interval ticks.
		stop();
		expect(h.widgetCalls[1]).toEqual({ key: "substeps", cleared: true });
		expect(h.component()).toBeUndefined();
		expect(h.listenerCounts()).toEqual({ updates: 0, events: 0 });

		const before = h.renderRequests();
		vi.advanceTimersByTime(5000);
		expect(h.renderRequests()).toBe(before);
	});

	it("is a no-op outside TUI mode", () => {
		const h = makeHarness();
		const nonTuiCtx = { mode: "print", ui: { setWidget: () => { throw new Error("should not call setWidget"); } } } as never;
		const stop = startLiveWidget(h.engine, nonTuiCtx);
		stop();
		expect(h.listenerCounts()).toEqual({ updates: 0, events: 0 });
	});
});
