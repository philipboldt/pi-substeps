/**
 * openViewer wrapper tests (src/ui/viewer.ts): the auto-close-on-finish logic.
 *
 * Regression guard: the step tool opens the viewer BEFORE engine.runStep, so
 * engine.active is undefined at open time. The old snapshot
 * `autoCloseOnFinish = !!engine.active` was therefore always false and the
 * overlay stayed open over the editor, swallowing every keystroke.
 */

import { visibleWidth } from "@earendil-works/pi-tui";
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
	let customOptions: { overlay?: boolean; overlayOptions?: Record<string, unknown> } | undefined;
	let renderedComponent: { render(w: number): string[]; handleInput(d: string): void; dispose?(): void } | undefined;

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
			custom: (
				factory: (tui: unknown, theme: unknown, keybindings: unknown, done: () => void) => {
					render(w: number): string[];
					handleInput(d: string): void;
					dispose?(): void;
				},
				options?: { overlay?: boolean; overlayOptions?: Record<string, unknown> },
			) => {
				customOptions = options;
				const tui = { requestRender: () => (renderCalls += 1) };
				const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
				const keybindings = { matches: (_data: string, _action: string) => false };
				renderedComponent = factory(tui, theme, keybindings, () => (doneCalls += 1));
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
		customOptions: () => customOptions,
		component: () => renderedComponent,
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

	it("opens as a true floating overlay (overlay: true) with bottom margin so it never replaces the input line", () => {
		const h = harness();
		const opts = h.customOptions();
		expect(opts?.overlay).toBe(true);
		const margin = opts?.overlayOptions?.margin as { bottom?: number } | undefined;
		expect(margin?.bottom).toBeGreaterThanOrEqual(5);

		const lines = h.component()!.render(80);
		expect(lines[0]).toMatch(/^╭─+╮$/);
		expect(lines[lines.length - 1]).toMatch(/^╰─+╯$/);
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(80);
		}
	});
});