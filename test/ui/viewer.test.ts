/**
 * openViewer wrapper tests (src/ui/viewer.ts): the auto-close-on-finish logic.
 *
 * Regression guard: the step tool opens the viewer BEFORE engine.runStep, so
 * engine.active is undefined at open time. The old snapshot
 * `autoCloseOnFinish = !!engine.active` was therefore always false and the
 * overlay stayed open over the editor, swallowing every keystroke.
 */

import { describe, expect, it } from "vitest";
import { openViewer } from "../../src/ui/viewer.ts";

interface Emitted {
	status: string;
	revision: number;
}

function harness() {
	const listeners = new Set<(handle: Emitted) => void>();
	let doneCalls = 0;
	let renderCalls = 0;

	const engine = {
		active: undefined as { status: string } | undefined,
		last: undefined as { status: string } | undefined,
		onUpdate(listener: (handle: Emitted) => void): () => void {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
	const plan = { getPlan: () => ({ goal: "G" }) } as never;
	const ctx = {
		ui: {
			custom: (factory: (tui: unknown, theme: unknown, keybindings: unknown, done: () => void) => unknown) => {
				const tui = { requestRender: () => (renderCalls += 1) };
				const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
				const keybindings = { matches: (_data: string, _action: string) => false };
				factory(tui, theme, keybindings, () => (doneCalls += 1));
				return Promise.resolve(undefined);
			},
		},
	} as never;

	// ViewerEngine wants the full RunHandle; the wrapper only reads .active/.last/.onUpdate.
	openViewer(engine as never, plan, ctx);

	return {
		engine,
		emit(status: string) {
			for (const listener of [...listeners]) listener({ status, revision: 1 });
		},
		doneCalls: () => doneCalls,
		renderCalls: () => renderCalls,
		listenerCount: () => listeners.size,
	};
}

describe("openViewer (live overlay wrapper)", () => {
	it("does not close on running updates", () => {
		const h = harness();
		h.emit("running");
		h.emit("running");
		expect(h.doneCalls()).toBe(0);
		expect(h.renderCalls()).toBeGreaterThan(0);
	});

	it("does not close on a terminal update while a run is still active", () => {
		const h = harness();
		h.engine.active = { status: "done" };
		h.emit("done");
		expect(h.doneCalls()).toBe(0);
	});

	it("auto-closes when the run finishes and is no longer active", () => {
		const h = harness();
		h.emit("running");
		h.engine.active = { status: "done" };
		h.emit("done");
		// Engine clears #active, then emits the final update (engine.runStep finally).
		h.engine.active = undefined;
		h.emit("done");
		expect(h.doneCalls()).toBe(1);
		// Closed: listener unsubscribed.
		expect(h.listenerCount()).toBe(0);
	});

	it("closes even when opened before the run started (no active at open time)", () => {
		// The exact regression: openViewer ran while engine.active was undefined
		// (step.ts opens the viewer before engine.runStep).
		const h = harness();
		expect(h.engine.active).toBeUndefined();
		h.emit("running");
		h.emit("done"); // still active-cleared path (active was never set)
		expect(h.doneCalls()).toBe(1);
	});

	it("stays open for an idle watch (no updates fire)", () => {
		const h = harness();
		// /substeps watch on a finished run: no update arrives until something changes.
		expect(h.doneCalls()).toBe(0);
		expect(h.listenerCount()).toBe(1);
	});
});