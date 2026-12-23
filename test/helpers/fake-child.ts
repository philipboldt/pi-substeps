/**
 * Shared test helpers: an auto-settling fake child handle (no model, no
 * process) and an extension wired to it, so tool-level tests can run steps
 * without spawning anything.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildHandle } from "../../src/child/types.ts";
import substepsExtension from "../../src/extension.ts";
import { mockPi } from "./mock-pi.ts";

/** Auto-settling fake child (no model, no process): records prompts + dispose.
 * Optionally exposes a pid and replays canned child events before settling. */
export class FakeStepChild implements ChildHandle {
	prompts: string[] = [];
	disposed = 0;
	pid?: number;
	#events: Array<{ type: string; [key: string]: unknown }>;
	#listeners = new Set<(event: { type: string }) => void>();

	constructor(options: { pid?: number; events?: Array<{ type: string; [key: string]: unknown }> } = {}) {
		this.pid = options.pid;
		this.#events = options.events ?? [];
	}

	prompt(text: string): Promise<void> {
		this.prompts.push(text);
		queueMicrotask(() => {
			for (const event of this.#events) {
				for (const listener of this.#listeners) listener(event);
			}
			for (const listener of this.#listeners) listener({ type: "agent_settled" });
		});
		return Promise.resolve();
	}
	abort(): Promise<void> {
		return Promise.resolve();
	}
	getLastAssistantText(): string | undefined {
		return "Fake report.";
	}
	subscribe(listener: (event: { type: string }) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}
	dispose(): void {
		this.disposed += 1;
	}
}

/** Extension wired to a fake child factory; returns everything the tests assert on. */
export function makeExtension(childPid?: number, childEvents?: Array<{ type: string; [key: string]: unknown }>, options: { resultsDir?: string; sessionId?: string } = {}) {
	const { pi, tools, commands, busEvents } = mockPi();
	const children: FakeStepChild[] = [];
	substepsExtension(pi, {
		createChild: async () => {
			const child = new FakeStepChild({ pid: childPid, events: childEvents });
			children.push(child);
			return child;
		},
		runsDir: mkdtempSync(join(tmpdir(), "substeps-ext-runs-")),
		...(options.resultsDir != null ? { resultsDir: options.resultsDir } : {}),
		...(options.sessionId != null ? { sessionId: options.sessionId } : {}),
	});
	return { pi, tools, commands, children, busEvents };
}