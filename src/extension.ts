/**
 * pi-substeps: plan-driven sequential substeps for pi.
 *
 * Flow: the main pi session plans, stores the plan with substeps_plan,
 * then runs one step at a time with substeps_step. Each step spawns a
 * fresh subagent session (clean context) via the SDK. The parent reviews
 * the result and launches the next step. A live overlay (/substeps watch)
 * shows what the subagent is doing.
 *
 * This module is wiring only: engine construction, session_start restore +
 * orphan reconciliation, tool/command/shortcut registration. The tools live
 * in tools/, the rendering surfaces in ui/.
 */

import { dirname } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { pruneRunLogs, reconcileOrphans } from "./child/records.ts";
import { rpcChildFactory } from "./child/rpc.ts";
import { sdkChildFactory } from "./child/sdk.ts";
import type { ChildFactory } from "./child/types.ts";
import { childBackend, type ChildBackend, resultsDir, runsDir } from "./config.ts";
import { StepEngine } from "./engine.ts";
import { createSubstepsEventBus } from "./events.ts";
import { PlanStore, type Plan } from "./plan.ts";
import type { HandoffMode } from "./prompt.ts";
import { pruneResults } from "./results.ts";
import { createSubstepsHistoryTool } from "./tools/history.ts";
import { createSubstepsPlanTool } from "./tools/plan.ts";
import { createSubstepsResultTool } from "./tools/result.ts";
import { createSubstepsRunTool } from "./tools/run.ts";
import { createSubstepsStatusTool } from "./tools/status.ts";
import { createSubstepsStepTool } from "./tools/step.ts";
import { createSubstepsSteerTool } from "./tools/steer.ts";
import { renderStatus } from "./ui/render.ts";
import { openViewer } from "./ui/viewer.ts";

const PLAN_ENTRY_TYPE = "substeps-plan";

type SubstepsChildKind = ChildBackend;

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

export { coerceWatchValue } from "./config.ts";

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
	/** Results artifact root for step-result persistence (tests); default config resultsDir(). */
	resultsDir?: string;
	/** Session id for the results/<sessionId> dir (tests); default: captured at session_start. */
	sessionId?: string;
	/** Default handoff mode for step prompts (tests); default "deps". */
	handoffMode?: HandoffMode;
	/** Per-step hard timeout in seconds (tests); default config stepTimeoutSec() (off). */
	timeoutSec?: number;
	/** Per-step turn budget (tests); default config stepMaxTurns() (off). */
	maxTurns?: number;
	/** Idle watchdog window in ms (tests); default config idleTimeoutMs() (10 min). */
	idleTimeoutMs?: number;
}

export default function substepsExtension(pi: ExtensionAPI, options: SubstepsExtensionOptions = {}): void {
	const plan = new PlanStore();
	const resolvedResultsDir = options.resultsDir ?? resultsDir();
	// Captured at session_start; tests may pin it via options.sessionId.
	let sessionId = options.sessionId;
	const getSessionId = (): string | undefined => sessionId;
	const engine = new StepEngine({
		plan,
		createChild: options.createChild ?? resolveChildFactory(),
		resultsDir: resolvedResultsDir,
		getSessionId,
		handoffMode: options.handoffMode,
		...(options.timeoutSec != null ? { timeoutSec: options.timeoutSec } : {}),
		...(options.maxTurns != null ? { maxTurns: options.maxTurns } : {}),
		...(options.idleTimeoutMs != null ? { idleTimeoutMs: options.idleTimeoutMs } : {}),
		// Run event bus (PLAN.md 3.6): substeps:run_started|updated|settled on
		// pi.events for other extensions; undefined when the host has no bus.
		events: createSubstepsEventBus(pi.events),
		onPlanChanged: (store) => {
			try {
				pi.appendEntry(PLAN_ENTRY_TYPE, store.toJSON());
			} catch {
				// Persistence is best-effort (e.g. no session manager in tests).
			}
		},
	});

	// Persist a plan snapshot as a session entry (best-effort).
	const persist = (planObject: Plan): void => {
		try {
			pi.appendEntry(PLAN_ENTRY_TYPE, planObject);
		} catch {
			// Persistence is best-effort (e.g. no session manager in tests).
		}
	};

	// --- substeps tools ------------------------------------------------------

	pi.registerTool(createSubstepsPlanTool({ plan, engine, persist }));
	pi.registerTool(createSubstepsStatusTool({ plan, engine, persist }));
	pi.registerTool(createSubstepsStepTool({ plan, engine, persist }));
	pi.registerTool(createSubstepsRunTool({ plan, engine, persist }));
	pi.registerTool(createSubstepsSteerTool({ plan, engine, persist }));
	pi.registerTool(createSubstepsResultTool({ plan, engine, persist, resultsDir: resolvedResultsDir, getSessionId }));
	pi.registerTool(createSubstepsHistoryTool({ plan, engine, persist, resultsDir: resolvedResultsDir, getSessionId }));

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
				openViewer(engine, plan, ctx);
				return;
			}

			if (sub === "clear") {
				if (!plan.getPlan()) {
					ctx.ui.notify("No plan set", "warning");
					return;
				}
				// Real clear (PLAN.md 0.5): drop the store, persist a tombstone
				// entry (steps: [] → restore yields no plan). No dummy "—" plan.
				const tombstone = plan.clear();
				persist(tombstone as Plan);
				ctx.ui.notify("Plan cleared (re-set with substeps_plan)", "info");
				return;
			}

			ctx.ui.notify(renderStatus(plan.getPlan(), engine.active ?? engine.last, engine.usageReport()), "info");
		},
	});

	// --- alt+w shortcut: watch the running/last step --------------------------
	// (alt+w instead of ctrl+w: ctrl+w is the built-in tui.editor.deleteWordBackward;
	// an extension override there would hijack word-delete and trigger a
	// shortcut-conflict diagnostic on load.)

	try {
		pi.registerShortcut("alt+w", {
			description: "Substeps: watch the running or last step",
			handler: async (ctx) => {
				if (ctx.mode !== "tui") return;
				const run = engine.active ?? engine.last;
				if (!run) {
					ctx.ui.notify("Substeps: no run yet", "warning");
					return;
				}
				openViewer(engine, plan, ctx);
			},
		});
	} catch {
		// Shortcut may collide with a keybinding; the command still works.
	}

	// --- session_start: restore the plan + reconcile orphans ------------------

	pi.on("session_start", async (_event, ctx) => {
		const sessionStartedAt = Date.now();
		// Capture the session id for results/<sessionId>/ artifact dirs.
		try {
			sessionId = (ctx.sessionManager as { getSessionId?: () => string } | undefined)?.getSessionId?.() ?? sessionId;
		} catch {
			// Keep whatever we had (options.sessionId or undefined → "current").
		}
		try {
			const entries = ctx.sessionManager.getBranch();
			// Stale-restore detection (PLAN.md 2.1): branch position alone is not
			// trustworthy (compaction, re-planning), so among all persisted plan
			// entries the one with the highest version wins (ties: later entry).
			let best: { version: number; data: Plan } | undefined;
			for (const entry of entries) {
				if (entry.type === "custom" && entry.customType === PLAN_ENTRY_TYPE) {
					const data = entry.data as Plan | undefined;
					const restored = PlanStore.restore(data);
					const restoredPlan = restored.getPlan();
					if (restoredPlan) {
						const version = restoredPlan.version ?? 0;
						if (!best || version >= best.version) best = { version, data: restoredPlan };
					}
				}
			}
			if (best) {
				// Adopt verbatim: ids, statuses, attempts, dependsOn, kinds, and
				// the version all survive (no rebuild through setPlan()).
				plan.adopt(best.data);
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

		// Prune aged artifacts/logs at boot (best-effort, never throws):
		// step-result artifacts older than 7 days, plus the watch logs
		// (run-*.jsonl) that pile up in the runs-dir root.
		try {
			pruneResults(resolvedResultsDir);
			pruneRunLogs(dirname(options.runsDir ?? runsDir()));
		} catch {
			// Pruning must never break session start.
		}
	});
}
