/**
 * pi-substeps: plan-driven sequential substeps for pi.
 *
 * Flow: the main pi session plans, stores the plan with substeps_plan,
 * then runs one step at a time with substeps_step. Each step spawns a
 * fresh subagent session (clean context) via the SDK. The parent reviews
 * the result and launches the next step. A live overlay (/substeps watch)
 * shows what the subagent is doing.
 */

import { defineTool, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { pruneRunLogs, reconcileOrphans } from "./child/records.ts";
import { rpcChildFactory } from "./child/rpc.ts";
import { sdkChildFactory } from "./child/sdk.ts";
import type { ChildFactory } from "./child/types.ts";
import { childBackend, type ChildBackend, runsDir } from "./config.ts";
import { StepEngine, type StepResult } from "./engine.ts";
import { formatDuration, renderSubstepWidgetLines, statusIcon, truncateText } from "./format.ts";
import { PlanStore } from "./plan.ts";
import { createProgressEmitter } from "./progress.ts";
import { createSubstepViewerComponent } from "./viewer.ts";

const PLAN_ENTRY_TYPE = "substeps-plan";
/** Activity lines shown in the live tool-call rendering while a step runs. */
const LIVE_ACTIVITY_LIMIT = 10;

/** Activity trace lines appended to the finished step tool result. */
const ACTIVITY_TRACE_LIMIT = 40;

/** One-line status for the tool's live content while a step runs. */
function liveStatusLine(handle: { stepId: string; stepTitle: string; status: string; startedAt: number; endedAt?: number }): string {
	const icon = handle.status === "running" ? "⏳" : handle.status === "done" ? "✓" : handle.status === "error" ? "✗" : "⊘";
	return `${icon} step ${handle.stepId} ${handle.stepTitle} · ${handle.status} · ${formatDuration((handle.endedAt ?? Date.now()) - handle.startedAt)}`;
}

/** Compact marker per activity kind (mirrors the watch window's glyphs). */
function activityMark(kind: string): string {
	switch (kind) {
		case "tool_start": return "⚙";
		case "tool_end": return "↳";
		case "text": return "❯";
		case "thinking": return "┊";
		case "toolargs": return "…";
		default: return "·";
	}
}

/** Single-line preview of an activity label: head for short, tail for streams. */
function activityPreview(kind: string, label: string): string {
	const flat = label.replace(/\s+/g, " ").trim();
	if (flat.length <= 160) return flat;
	// Streaming text/thinking grows forward: the tail is the live part.
	return kind === "text" || kind === "thinking" ? `…${flat.slice(-157)}` : `${flat.slice(0, 157)}…`;
}

export type SubstepsChildKind = ChildBackend;

/**
 * Child factory selection: steps run as managed `pi --mode rpc` child
 * processes by default; `PI_SUBSTEPS_CHILD=inprocess` selects the in-process
 * SDK session (escape hatch / test mode). See config.ts.
 */
export function resolveChildFactory(
	env: Record<string, string | undefined> = process.env,
): ChildFactory & { substepsChildKind: SubstepsChildKind } {
	const kind: SubstepsChildKind = childBackend(env);
	const factory: ChildFactory = kind === "inprocess" ? sdkChildFactory : rpcChildFactory();
	return Object.assign(factory, { substepsChildKind: kind });
}

/**
 * Normalise the `watch` tool param before the mode switch. The parent model
 * sometimes serialises booleans as strings ("False"/"True" seen in driver
 * sessions): coerce those, keep anything else as-is.
 */
export function coerceWatchValue(value: unknown): "auto" | "overlay" | "window" | boolean {
	if (typeof value === "string") {
		const lowered = value.trim().toLowerCase();
		if (lowered === "false") return false;
		if (lowered === "true") return true;
	}
	return value as "auto" | "overlay" | "window" | boolean;
}

export interface SubstepsExtensionOptions {
	/** Child factory override (tests); default resolveChildFactory(process.env). */
	createChild?: ChildFactory;
	/** Directory with child pid records for orphan reconciliation; default tmpdir/pi-substeps/runs. */
	runsDir?: string;
	/** Liveness probe for orphan reconciliation (tests); default process.kill(pid, 0). */
	aliveProbe?: (pid: number) => boolean;
	/** Tree-kill used by orphan reconciliation (tests); default killTree(pid). */
	reconcileKill?: (pid: number) => void | Promise<void>;
	/** Ancestor check for orphan reconciliation (tests); default ppid-chain walk. */
	isAncestor?: (pid: number) => boolean;
}

export default function substepsExtension(pi: ExtensionAPI, options: SubstepsExtensionOptions = {}): void {
	const plan = new PlanStore();
	const engine = new StepEngine({
		plan,
		createChild: options.createChild ?? resolveChildFactory(),
		onPlanChanged: (store) => {
			try {
				pi.appendEntry(PLAN_ENTRY_TYPE, store.toJSON());
			} catch {
				// Persistence is best-effort (e.g. no session manager in tests).
			}
		},
	});

	// Restore the plan from the session branch (newest entry wins).
	pi.on("session_start", async (_event, ctx) => {
		const sessionStartedAt = Date.now();
		try {
			const entries = ctx.sessionManager.getBranch();
			for (let i = entries.length - 1; i >= 0; i--) {
				const entry = entries[i];
				if (entry.type === "custom" && entry.customType === PLAN_ENTRY_TYPE) {
					const restored = PlanStore.restore(entry.data);
					if (restored.getPlan()) {
						// Merge the restored store into the live one: replace contents.
						plan.setPlan(restored.getPlan()!.goal, restored.getPlan()!.steps.map((s) => ({ title: s.title, task: s.task })));
						for (const step of restored.getPlan()!.steps) {
							plan.markStatus(step.id, step.status);
						}
						break;
					}
				}
			}
			plan.recover();
		} catch {
			// Ignore restore failures; plan can be re-set.
		}

		// Orphan reconciliation (manager boot): tree-kill children left over
		// from earlier sessions (pid alive + record older than this session
		// start) and delete their pid records. Bounded, best-effort.
		try {
			await reconcileOrphans(options.runsDir ?? runsDir(), {
				now: sessionStartedAt,
				aliveProbe: options.aliveProbe,
				kill: options.reconcileKill,
				isAncestor: options.isAncestor,
			});
		} catch {
			// Reconciliation must never break session start.
		}
	});

	// --- substeps_plan -----------------------------------------------------

	const planTool = defineTool({
		name: "substeps_plan",
		label: "Substeps: set plan",
		description:
			"Store an ordered plan of steps for sequential subagents. Each step will later be executed by its own fresh subagent (clean context), one at a time. Call this once after planning; refine with new calls if needed (replaces the plan).",
		parameters: Type.Object({
			goal: Type.String({ description: "The overall goal all steps work toward" }),
			steps: Type.Array(
				Type.Object({
					title: Type.String({ description: "Short step title" }),
					task: Type.String({ description: "Full task description for the subagent executing this step" }),
				}),
				{ description: "Ordered steps, first runs first" },
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const planObject = plan.setPlan(params.goal, params.steps);
			pi.appendEntry(PLAN_ENTRY_TYPE, planObject);
			const summary = planObject.steps.map((s, i) => `${i + 1}. [${s.id}] ${s.title}`).join("\n");
			return {
				content: [{ type: "text", text: `Plan set (${planObject.steps.length} steps).\n\n${summary}\n\nRun step 1 with substeps_step, review the result, then continue.` }],
				details: { stepCount: planObject.steps.length },
			};
		},
	});

	// --- substeps_status ----------------------------------------------------

	const statusTool = defineTool({
		name: "substeps_status",
		label: "Substeps: status",
		description: "Show the current plan, step statuses, and the active/last run.",
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, _signal, _onUpdate, _ctx) {
			return { content: [{ type: "text", text: renderStatus() }], details: {} };
		},
	});

	// --- substeps_step ------------------------------------------------------

	const stepTool = defineTool({
		name: "substeps_step",
		label: "Substeps: run step",
		description:
			"Run one plan step with a fresh subagent (clean context). Only one step runs at a time. Returns the subagent's final report. Review it, then run the next step. Optional context is passed to the subagent (e.g. notes from earlier steps).",
		parameters: Type.Object({
			step: Type.Union([Type.Number(), Type.String()], { description: "Step id (s1, s2, ...) or number (1-based index)" }),
			task: Type.Optional(Type.String({ description: "Override the step's task text" })),
			context: Type.Optional(Type.String({ description: "Extra context for the subagent (decisions, review notes, file hints)" })),
			watch: Type.Optional(
				Type.Union(
					[Type.Literal("auto"), Type.Literal("overlay"), Type.Literal("window"), Type.Boolean(), Type.String()],
					{ description: "Visibility during the step: 'auto' (overlay in TUI), 'overlay' (in-TUI live overlay), 'window' (new terminal window via wt), false (none). Default 'auto'. String forms like 'false'/'true' are coerced." },
				),
			),
		}),
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			if (!plan.getPlan()) {
				return errorResult("No plan set. Use substeps_plan first.");
			}

			const w = coerceWatchValue(params.watch ?? "auto");
			const mode =
				w === false ? "none" :
				w === "window" ? "window" :
				w === "overlay" ? "overlay" :
				ctx.mode === "tui" ? "overlay" : "none";

			// Live visibility while the step runs.
			if (ctx.mode === "tui" && mode !== "none") startLiveWidget(ctx);
			let eventSink: ((line: string) => void) | undefined;
			if (mode === "window") {
				eventSink = openWatcherWindow(ctx);
			} else if (mode === "overlay") {
				ctx.ui.notify("Substep running — live watch overlay open (↑/↓ scroll, Esc/q close)", "info");
				openViewer(ctx);
			} else {
				ctx.ui.notify("Substep running (no live watch)", "info");
			}

			// Live progress channel: child events already reach this process
			// push-based; forward them as one notify line per meaningful moment.
			// TUI: notification. RPC: lands as extension_ui_request (method=notify)
			// on the manager's stdout stream → driver/manager chat sees live progress.
			const emitter = createProgressEmitter({
				getStepId: () => engine.active?.stepId ?? engine.last?.stepId ?? "s?",
				emit: (line) => {
					try {
						ctx.ui.notify(line, "info");
					} catch {
						/* progress must never break the run */
					}
				},
			});
			const unsubProgress = engine.onEvent((_handle, event) => emitter.onEvent(event));

			// Live stream under the prompt: mirror engine updates into the tool
			// call's own inline rendering (same mechanism as pi's subagent example).
			const unsubLive = engine.onUpdate((handle) => {
				onUpdate?.({
					content: [{ type: "text", text: liveStatusLine(handle) }],
					details: {
						stepId: handle.stepId,
						stepTitle: handle.stepTitle,
						status: handle.status,
						durationMs: (handle.endedAt ?? Date.now()) - handle.startedAt,
						activities: handle.activities.slice(-LIVE_ACTIVITY_LIMIT * 2).map(({ kind, label }) => ({ kind, label })),
					},
				});
			});

			let result: StepResult;
			try {
				result = await engine.runStep(params.step, {
					task: params.task,
					context: params.context,
					signal,
					cwd: ctx.cwd,
					eventSink,
				});
			} finally {
				unsubLive();
				unsubProgress();
				emitter.flush();
			}

			return {
				content: [{ type: "text", text: renderStepResult(result) }],
				details: {
					stepId: result.stepId,
					status: result.status,
					durationMs: result.durationMs,
					activityCount: result.activities.length,
					...(result.childPid != null ? { pid: result.childPid } : {}),
				},
			};
		},
		renderResult(result, options, theme) {
			const details = result.details as {
				stepId?: string;
				stepTitle?: string;
				status?: string;
				durationMs?: number;
				activities?: Array<{ kind: string; label: string }>;
			} | undefined;
			if (!details?.stepId) return undefined as never;

			const expanded = (options as { expanded?: boolean } | undefined)?.expanded === true;
			const status = details.status ?? "running";
			const running = status === "running";
			const icon = running ? "⏳" : status === "done" ? "✓" : status === "error" ? "✗" : "⊘";
			const color = running ? "warning" : status === "error" ? "error" : "success";

			const activities = details.activities ?? [];
			const shown = expanded ? activities : activities.slice(-LIVE_ACTIVITY_LIMIT);
			const header =
				`${icon} substep ${details.stepId}` +
				(details.stepTitle ? ` · ${details.stepTitle}` : "") +
				` · ${status} · ${formatDuration(details.durationMs ?? 0)}` +
				(!expanded && activities.length > shown.length ? ` · ${theme.fg("muted", `last ${shown.length} of ${activities.length} items`)} ` : "") +
				(expanded ? "" : theme.fg("muted", "(Ctrl+O to expand)"));

			const lines: string[] = [theme.fg(color, header)];
			for (const activity of shown) {
				lines.push(theme.fg("dim", `${activityMark(activity.kind)} ${activityPreview(activity.kind, activity.label)}`));
			}
			return {
				render(width: number): string[] {
					return lines.map((line) => line.slice(0, Math.max(0, width)));
				},
				invalidate(): void {},
			} as never;
		},
	});

	pi.registerTool(planTool as never);
	pi.registerTool(statusTool as never);
	pi.registerTool(stepTool as never);

	// --- /substeps command ---------------------------------------------------

	pi.registerCommand("substeps", {
		description: "Substeps plan runner: status | watch | clear",
		handler: async (args, ctx) => {
			const [sub, ...rest] = args.trim().split(/\s+/);

			if (sub === "watch") {
				if (ctx.mode !== "tui") {
					ctx.ui.notify("/substeps watch requires TUI mode", "error");
					return;
				}
				const run = engine.active ?? engine.last;
				if (!run) {
					ctx.ui.notify("No run yet", "warning");
					return;
				}
				openViewer(ctx);
				return;
			}

			if (sub === "clear") {
				plan.setPlan("—", [{ title: "—", task: "—" }]);
				plan.markStatus("s1", "done");
				pi.appendEntry(PLAN_ENTRY_TYPE, plan.toJSON());
				ctx.ui.notify("Plan cleared (re-set with substeps_plan)", "info");
				return;
			}

			ctx.ui.notify(renderStatus(), "info");
		},
	});

	// --- ctrl+w shortcut: watch the running/last step ------------------------

	try {
		pi.registerShortcut("ctrl+w", {
			description: "Substeps: watch the running or last step",
			handler: async (ctx) => {
				if (ctx.mode !== "tui") return;
				const run = engine.active ?? engine.last;
				if (!run) {
					ctx.ui.notify("Substeps: no run yet", "warning");
					return;
				}
				openViewer(ctx);
			},
		});
	} catch {
		// Shortcut may collide with a keybinding; the command still works.
	}

	// --- helpers ---------------------------------------------------------------

	function renderStatus(): string {
		const planObject = plan.getPlan();
		if (!planObject) return "No plan set. Use substeps_plan to create one.";
		const run = engine.active ?? engine.last;
		const lines: string[] = [`Goal: ${planObject.goal}`, ""];
		planObject.steps.forEach((step, i) => {
			const marker = step.status === "running" ? "⏳" : statusIcon(step.status);
			lines.push(`${marker} ${i + 1}. [${step.id}] ${step.title}${step.status === "running" ? "  (running)" : ""}`);
		});
		if (run) {
			lines.push("");
			lines.push(
				`Last run: ${run.stepId} ${run.stepTitle} · ${run.status} · ${formatDuration((run.endedAt ?? Date.now()) - run.startedAt)}` +
					(run.childPid != null ? ` · pid ${run.childPid}` : ""),
			);
		}
		lines.push("", "Run a step: substeps_step { step: 1 }. Watch: /substeps watch or ctrl+w.");
		return lines.join("\n");
	}

	function renderStepResult(result: StepResult): string {
		const head = `Step ${result.stepId} — ${result.stepTitle}\nStatus: ${result.status} · ${formatDuration(result.durationMs)}`;
		let body: string;
		if (result.status === "error") {
			body = `${head}\n\nError:\n${result.error ?? "unknown"}`;
		} else {
			const text = result.text.trim() || "(no final report from subagent)";
			body = `${head}\n\nSubagent report:\n${truncateText(text, 8000, 120)}`;
		}
		return `${body}\n\n${renderActivityTrace(result)}`;
	}

	/**
	 * Compact activity trace appended to every step tool result. In TUI the
	 * widget/overlay shows the stream live; in RPC/chat the tool result is the
	 * only channel, so the manager chat can see what the subagent was doing:
	 * tool calls with arg/result previews (same truncation rules as the widget)
	 * plus the managed child pid. Capped at the last ACTIVITY_TRACE_LIMIT lines.
	 */
	function renderActivityTrace(result: StepResult): string {
		const activities = result.activities;
		const shown = activities.slice(-ACTIVITY_TRACE_LIMIT);
		const notes: string[] = [];
		if (activities.length > shown.length) notes.push(`last ${shown.length} of ${activities.length}`);
		if (result.childPid != null) notes.push(`child pid ${result.childPid}`);
		const header = notes.length > 0 ? `## Subagent activity (${notes.join(" · ")})` : "## Subagent activity";
		if (shown.length === 0) return `${header}\n(none recorded)`;
		const lines = shown.map((act) => `${activityMark(act.kind)} ${activityPreview(act.kind, act.label)}`);
		return [header, ...lines].join("\n");
	}

	function errorResult(message: string) {
		return { content: [{ type: "text", text: `Error: ${message}` }], details: { error: message }, isError: true } as never;
	}

	/** Live activity widget under the prompt while a step runs. */
	function startLiveWidget(ctx: Pick<ExtensionContext, "ui" | "mode">): void {
		if (ctx.mode !== "tui") return;
		ctx.ui.setWidget(
			"substeps",
			(tui: { requestRender(): void }, theme: { fg(color: string, text: string): string }) => {
				const renderLines = (width: number): string[] => {
					const handle = engine.active ?? engine.last;
					if (!handle) return [];
					return renderSubstepWidgetLines(handle, theme, width);
				};
				const unsubscribe = engine.onEvent(() => tui.requestRender());
				return {
					render(width: number): string[] {
						return renderLines(width);
					},
					invalidate(): void {},
					dispose(): void {
						unsubscribe();
					},
				} as never;
			},
			{ placement: "belowEditor" },
		);
	}

	/**
	 * Open a new terminal window (wt.exe) running bin/watch.mjs on a fresh event
	 * log. Returns the event sink the engine mirrors child events into. Falls
	 * back to a stderr log if wt is unavailable.
	 */
	function openWatcherWindow(ctx: Pick<ExtensionContext, "ui">): (line: string) => void {
		const dir = join(tmpdir(), "pi-substeps");
		mkdirSync(dir, { recursive: true });
		// Prune watch logs older than 7 days (best-effort, never throws).
		pruneRunLogs(dir);
		const logFile = join(dir, `run-${Date.now()}.jsonl`);
		const sink = (line: string): void => {
			try {
				appendFileSync(logFile, line + "\n");
			} catch {
				/* never break the run */
			}
		};

		const watchScript = fileURLToPath(new URL("../bin/watch.mjs", import.meta.url));
		try {
			const win = spawn("wt.exe", ["-w", "0", "new-tab", "--title", "pi-substeps watch", process.execPath, watchScript, logFile], {
				detached: true,
				stdio: "ignore",
				shell: false,
			});
			win.on("error", (err) => {
				ctx.ui.notify(`Could not open watch window (${String(err.message ?? err)}); events fall back to the log only`, "warning");
			});
			win.unref();
			ctx.ui.notify(`Substep running — watch window open (log: ${logFile})`, "info");
		} catch (err) {
			ctx.ui.notify(`Watch window failed to spawn (${String(err)}); events go to the log only`, "warning");
		}
		return sink;
	}

	/** Open the live overlay for the active (or last) run. Auto-closes when a step finishes. */
	function openViewer(ctx: Pick<ExtensionContext, "ui">): void {
		const autoCloseOnFinish = !!engine.active;
		void ctx.ui
			.custom<void>((tui, theme, keybindings, done) => {
			const component = createSubstepViewerComponent({
				getRun: () => engine.active ?? engine.last,
				getGoal: () => plan.getPlan()?.goal ?? "",
				theme: theme as never,
				keybindings: keybindings as never,
				requestRender: () => tui.requestRender(),
				done: () => done(),
			});

			const unsubscribe = engine.onUpdate((handle) => {
				component.invalidate();
				tui.requestRender();
				if (autoCloseOnFinish && handle.status !== "running" && !engine.active) {
					unsubscribe();
					done();
				}
			});

				return {
					render(width: number): string[] {
						return component.render(width);
					},
					handleInput(data: string): void {
						component.handleInput(data);
					},
					invalidate(): void {
						component.invalidate();
					},
				};
			})
			.catch((err) => {
				ctx.ui.notify(`Substeps watch overlay failed to open: ${String(err)}`, "error");
			});
	}
}