/**
 * Shared test helpers: a minimal ExtensionAPI mock (records registrations,
 * lets tests drive tools/commands) plus context fakes for tool execution.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Minimal ExtensionAPI mock: records registrations and lets tests drive tools. */
export function mockPi() {
	const tools = new Map<string, { definition: any }>();
	const commands = new Map<string, any>();
	const shortcuts: Array<{ shortcut: string; options: any }> = [];
	const entries: Array<{ customType: string; data: unknown }> = [];
	const sessionStartHandlers: Array<(event: unknown, ctx: unknown) => Promise<void>> = [];
	/** pi.events bus events (PLAN 3.6 wiring tests). */
	const busEvents: Array<{ channel: string; data: unknown }> = [];

	const pi = {
		registerTool(definition: any) {
			tools.set(definition.name, { definition });
		},
		registerCommand(name: string, options: any) {
			commands.set(name, options);
		},
		registerShortcut(shortcut: string, options: any) {
			shortcuts.push({ shortcut, options });
		},
		appendEntry(customType: string, data: unknown) {
			entries.push({ customType, data });
		},
		on(event: string, handler: (e: unknown, ctx: unknown) => Promise<void>) {
			if (event === "session_start") sessionStartHandlers.push(handler);
		},
		events: {
			emit: (channel: string, data: unknown) => {
				busEvents.push({ channel, data });
			},
			on: () => () => {},
		},
	} as unknown as ExtensionAPI;

	return { pi, tools, commands, shortcuts, entries, sessionStartHandlers, busEvents };
}

/** Non-TUI context with notification recording (print mode default). */
export function fakeCtx(overrides: Record<string, unknown> = {}) {
	const notifications: Array<{ message: string; level?: string }> = [];
	return {
		notifications,
		ctx: {
			mode: "print",
			cwd: "C:/tmp/project",
			ui: {
				notify: (message: string, level?: string) => notifications.push({ message, level }),
				custom: () => Promise.resolve(undefined),
			},
			sessionManager: { getBranch: () => [] },
			...overrides,
		} as never,
	};
}

/** TUI-mode context that records widgets, overlay opens, and notifications. */
export function fakeTuiCtx() {
	const notifications: Array<{ message: string; level?: string }> = [];
	const widgets: string[] = [];
	let customOpens = 0;
	const ctx = {
		mode: "tui",
		cwd: "C:/tmp/project",
		ui: {
			notify: (message: string, level?: string) => notifications.push({ message, level }),
			setWidget: (id: string) => widgets.push(id),
			custom: () => {
				customOpens += 1;
				return Promise.resolve(undefined);
			},
		},
		sessionManager: { getBranch: () => [] },
	} as never;
	return { ctx, notifications, widgets, customOpens: () => customOpens };
}