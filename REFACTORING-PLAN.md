# REFACTORING-PLAN.md — pi-substeps deep refactoring

Status: **done** — R1–R7 landed (2026-12-20; 349 tests green). R7's final
sweep additionally removed the two `as never` casts in `extension.ts`
(`pi.registerTool`) and the unused `bin/watch.mjs` + `src/ui/watch-window.ts`
(the external-window watcher is deferred; inline trace + overlay cover it).

*(Originally: proposed after Phase M + M5, commit `2099cff`, 134 tests
 green.)*
Goal: **behavior-preserving** restructure into clean module boundaries, hardened
types, deduplicated harnesses, and a test suite with shared fakes. No new
features, no new runtime deps, every phase leaves `npm test` + `npm run
typecheck` green and `test/e2e-managed-child.mjs` PASS.

---

## 1. Current state map (measured)

```
src/ (2,244 lines)
  extension.ts   545  GOD MODULE: 3 tool registrations, /substeps command,
                      session_start (plan restore + orphan reconcile), live
                      widget, watcher window, viewer host, renderStatus,
                      renderStepResult, renderActivityTrace, progress-emitter
                      wiring, resolveChildFactory, coerceWatchValue,
                      liveStatusLine, activityMark/Preview, errorResult
  child-rpc.ts   555  killTree + ppid-ancestor walk + alive probe, runs dir,
                      pid records, reconcileOrphans, pruneRunLogs,
                      resolveCliPath, rpcChildFactory, createRpcHandle
                      (NDJSON loop, settle sweep), WATCH_LOG_MAX_AGE_MS
  engine.ts      340  StepEngine: runStep, event→activity mapping, streaming
                      appends, finish; StepResult/RunHandle/RunStepOptions
  progress.ts    209  createProgressEmitter (throttle/batch/cap/flush)
  viewer.ts      207  SubstepViewer + component factory
  format.ts      167  formatToolCall, truncateText, formatDuration,
                      statusIcon, describeChildEvent, resultPreview,
                      WidgetRun + renderSubstepWidgetLines
  plan.ts        145  PlanStore (set/step/mark/recover/next/restore/toJSON)
  child.ts       117  ChildEvent/ChildHandle/CreateChildOptions/ChildFactory
                      types + SUBSTEPS_TOOL_NAMES + sdkChildFactory
                      + buildStepPrompt + buildPlanOverview

test/ (~2,600 lines + harness)
  child-rpc.test.ts   671   (+ inline EventEmitter fake process)
  extension.test.ts   596   (+ inline mockPi, makeRunsDir)
  engine.test.ts      331   (+ inline FakeChild)
  e2e-managed-child   269   (+ own resolveCliPath copy, tasklist/ps polling)
  progress.test.ts    203
  viewer.test.ts      197
  format.test.ts      146
  plan.test.ts        106
  plan-driver.mjs     152   (hardcoded CLI path, NDJSON loop, tool mirror)
  e2e-rpc.mjs          70   (same loop again)
  demo-fc-bayern.mjs   93   (same loop again)
  driver-lines.mjs     ~40  (+ .d.mts)
```

### Problems, ranked

| # | Problem | Where | Severity |
|---|---|---|---|
| P1 | **extension.ts is a god module** — 6 concerns in one file; every future tool (substeps_result/run/steer/history) lands here | extension.ts | high |
| P2 | **child-rpc.ts mixes 4 layers** — OS process utils, pid-record store, CLI resolution, RPC handle | child-rpc.ts | high |
| P3 | **child.ts mixes 3 layers** — types, sdk factory, prompt building | child.ts | medium |
| P4 | **CLI path resolution triplicated** — `child-rpc.resolveCliPath`, `e2e-managed-child.mjs` copy, `plan-driver.mjs` hardcoded constant | 3 places | medium |
| P5 | **NDJSON spawn/mirror loop quaduplicated** — plan-driver, e2e-rpc, e2e-managed-child, demo | test/*.mjs | medium |
| P6 | **Fakes duplicated** — FakeChild ×3 test files, mockPi inline, makeRunsDir inline | tests | medium |
| P7 | **Loose types** — `ChildEvent {type: string; [k:string]: unknown}`, `model?: unknown`, `pi.registerTool(tool as never)`, activity `kind: string` | child.ts/engine.ts/extension.ts | medium |
| P8 | **Config sprawl** — PI_SUBSTEPS_CHILD, runsDir default, settle grace, progress constants, watch defaults read ad hoc | extension.ts/child-rpc.ts | low (grows with Phase 1) |
| P9 | **format.ts mixes** text utils + event description + widget rendering | format.ts | low |
| P10 | Plan docs not ticked; README/plan JSON drift risk | PLAN.md | low |

### What is already fine (don't touch semantics)

- `StepEngine` core loop (create → subscribe → settle → finish) — DI-tested, stable.
- `PlanStore` — small, focused, restore/recover clean.
- `SubstepViewer` — class + factory, own test file.
- `createProgressEmitter` — pure, DI-tested, just landed.
- The `ChildHandle` contract (prompt/abort/subscribe/dispose/pid) — the two
  factories implement it identically; this seam is the whole point of the M-phase.

---

## 2. Target structure

```
src/
  extension.ts            wiring ONLY: engine construction, factory selection,
                          session_start (restore + reconcile), command
                          registration, tool registration (~150 lines)
  engine.ts               StepEngine (unchanged semantics)
  plan.ts                 PlanStore
  prompt.ts               buildStepPrompt, buildPlanOverview, StepPrompt
                          (+ future: placeholders, previous-results section)
  config.ts               typed env parsing + defaults (single doc point)
  cli-path.ts             resolveCliPath (one implementation, used by src + tests)
  progress.ts             createProgressEmitter
  child/
    types.ts              ChildEvent (discriminated union), ChildHandle,
                          CreateChildOptions, ChildFactory, SUBSTEPS_TOOL_NAMES
    sdk.ts                sdkChildFactory
    rpc.ts                rpcChildFactory + createRpcHandle (NDJSON → ChildEvent)
    process.ts            killTree, parentPidOf, defaultIsAncestor, defaultIsAlive
    records.ts            defaultRunsDir, pid record write/remove,
                          reconcileOrphans, pruneRunLogs, WATCH_LOG_MAX_AGE_MS
  ui/
    render.ts             renderStatus, renderStepResult, renderActivityTrace,
                          liveStatusLine, activityMark/Preview, errorResult
    widget.ts             startLiveWidget
    watch-window.ts       openWatcherWindow (+ prune hook)
    viewer.ts             openViewer / viewer host
  format.ts               text utils (truncate, formatDuration, statusIcon,
                          formatToolCall, resultPreview) + describeChildEvent
  tools/
    plan.ts               substeps_plan tool def + handler
    status.ts             substeps_status
    step.ts               substeps_step

test/
  helpers/
    fake-child.ts         FakeChild (EventEmitter-ish, pid, prompt capture)
    mock-pi.ts            mockPi()/fakeCtx() (session_start capture etc.)
    runs-dir.ts           makeRunsDir()
    rpc-harness.mjs       spawnPiRpc(), ndjsonLines(), mirrorToolEvents(),
                          CLI resolution shared with src/cli-path.ts logic
  child/
    types.test.ts (later) sdk.test.ts rpc.test.ts process.test.ts records.test.ts
  progress.test.ts engine.test.ts plan.test.ts format.test.ts viewer.test.ts
  ui/render.test.ts tools/step.test.ts (new, as extension.test splits)
  e2e-managed-child.mjs e2e-rpc.mjs demo-fc-bayern.mjs (on rpc-harness)
```

---

## 3. Phases (each = one commit, tests green at every step)

### R1 — config + CLI path consolidation (small, zero risk)

- New `src/config.ts`:
  - `childBackend()` — `PI_SUBSTEPS_CHILD=inprocess|rpc` (default rpc)
  - `runsDir()` — `PI_SUBSTEPS_RUNS_DIR` ?? `tmpdir/pi-substeps/runs`
  - `settleGraceMs()`, `progressThrottleMs()`, `progressMaxLines()` — env
    overrides with current defaults as constants
  - exported as plain functions reading `process.env` at call time (tests can
    swap `process.env`), no module-level caching
- New `src/cli-path.ts`: move `resolveCliPath` here verbatim (keep the 4
  strategies + clear error); `child-rpc.ts` re-exports for compat during R3.
- `e2e-managed-child.mjs`: replace its local copy with an import of the same
  logic (mjs importing `src/cli-path.ts` via node type-stripping, as
  `m4-repro` proved works; fallback: keep a 6-line walk-up inline and note it).
- `plan-driver.mjs`: replace the hardcoded `CLI` constant with resolution
  (walk-up from the driver's own location), env override `PI_SUBSTEPS_CLI`.
- Tests: config env parsing (set/unset/invalid), cli-path resolution.

### R2 — child.ts split (types / sdk / prompt)

- `src/child/types.ts`: ChildEvent, ChildHandle, CreateChildOptions,
  ChildFactory, SUBSTEPS_TOOL_NAMES (moved verbatim).
- `src/child/sdk.ts`: sdkChildFactory.
- `src/prompt.ts`: StepPrompt, buildStepPrompt, buildPlanOverview.
- `src/child.ts` becomes a barrel re-exporting all three (compat for
  extension.ts/engine.ts imports until R4) — or update imports immediately
  (preferred: 4 import sites, do it now, delete child.ts).
- Tests: move the corresponding test blocks (prompt builder tests →
  prompt.test.ts); no behavior change.

### R3 — child-rpc.ts split (process / records / rpc)

- `src/child/process.ts`: KillRunner type, killTree, defaultIsAlive,
  parentPidOf, defaultIsAncestor, ANCESTOR_WALK_LIMIT, KILL_GRACE_MS.
- `src/child/records.ts`: defaultRunsDir, ReconcileOrphansOptions,
  reconcileOrphans, WATCH_LOG_MAX_AGE_MS, pruneRunLogs, pid record
  write/remove helpers (extract the write in createRpcHandle).
- `src/child/rpc.ts`: RpcChildFactoryOptions, rpcChildFactory,
  createRpcHandle (NDJSON loop, settle sweep, prompt/abort/dispose).
- Split `test/child-rpc.test.ts` (671 lines) into `child/process.test.ts`
  (killTree/ancestor shapes), `child/records.test.ts` (reconcile/prune/
  self-exclusion/limit), `child/rpc.test.ts` (factory/handle/NDJSON/settle).
- The injectable seams (spawn/kill/isAlive/isAncestor/now/selfPid) move
  unchanged — this is pure relocation.

### R4 — extension.ts split (ui/ + tools/)

The big one. Order inside the phase (each still green):

1. `src/ui/render.ts`: move liveStatusLine, activityMark, activityPreview,
   renderStatus, renderStepResult, renderActivityTrace, errorResult.
   These are pure functions over StepResult/handle — testable without pi.
   New `test/ui/render.test.ts` (extend format.test coverage).
2. `src/ui/widget.ts`: startLiveWidget(ctx). `src/ui/watch-window.ts`:
   openWatcherWindow(ctx) (+ the pruneRunLogs call). `src/ui/viewer.ts`:
   openViewer(ctx). Thin wrappers; keep them in extension.ts's closure style
   or pass (engine, plan, ctx) explicitly — prefer explicit args.
3. `src/tools/plan.ts`, `status.ts`, `step.ts`: move each tool definition
   (schema + execute handler) with the small helpers they own. The step tool
   keeps: watch coercion, engine.runStep call, widget/watch/viewer mode
   switch, progress emitter wiring, result rendering. Handlers receive a
   context object `{ plan, engine, options, ui }` (the former closure).
4. `src/extension.ts` shrinks to: SubstepsExtensionOptions,
   resolveChildFactory, coerceWatchValue (→ config.ts in R1 actually),
   engine construction, session_start (restore + reconcile),
   pi.registerTool ×3, pi.registerCommand. Target ~150–180 lines.
5. Split `test/extension.test.ts` (596): tool-level tests move to
   `tools/*.test.ts` (using helpers/mock-pi from R6 if landed, else inline);
   session_start/reconcile tests stay; factory-selection tests stay.

### R5 — type hardening

- `ChildEvent` → discriminated union of the RPC records the engine actually
  consumes: `message_start|message_end|message_update (assistantMessageEvent
  variants)|tool_execution_start|tool_execution_end|tool_execution_update|
  turn_start|turn_end|agent_start|agent_end|agent_settled|extension_ui_request`
  + `{ type: string; [k: string]: unknown }` escape hatch member. Engine's
  `#recordActivity` switch narrows without casts.
- `StepEngineDeps.model?: unknown` → the SDK's Model type (or `string | Model`).
- `StepActivity.kind` → union (already close; make exhaustive).
- `pi.registerTool(planTool as never)` → check the SDK ToolDefinition
  generics; drop the casts if the SDK types allow (docs: extensions.md).
- `CreateChildOptions.model` likewise.

### R6 — test helpers + driver harness

- `test/helpers/fake-child.ts`: the FakeChild used by engine/extension/
  progress tests (pid, prompt capture, event emit, settle/exit control).
- `test/helpers/mock-pi.ts`: mockPi/fakeCtx/session_start capture.
- `test/helpers/runs-dir.ts`: makeRunsDir.
- `test/helpers/rpc-harness.mjs`: spawnPiRpc({cli?, sessionId?, args?, cwd}),
  ndjsonLines(onRecord), mirrorToolEvents(onTool), resolveCli (shared with
  R1's cli-path), prompt helpers. Refactor plan-driver.mjs, e2e-rpc.mjs,
  e2e-managed-child.mjs, demo-fc-bayern.mjs onto it (each loses ~40–60 lines
  of duplicated loop/parse code; e2e keeps its process-polling logic).
- `driver-lines.mjs` (+ .d.mts) moves under `test/helpers/`.

### R7 — format split + docs tick

- `format.ts` → keep text utils (truncateText, formatDuration, statusIcon,
  formatToolCall, resultPreview); move describeChildEvent next to the
  ChildEvent union (child/types.ts) or ui/render.ts if it's only used there;
  WidgetRun/renderSubstepWidgetLines → ui/widget.ts (they ARE the widget).
- Tick PLAN.md + PLAN-manager-process.md checkboxes for completed phases.
- README: architecture diagram matching the new src/ tree.
- Final sweep: grep for leftover `as never`/`as any`, stale comments,
  dead exports; delete `.d.mts` if R6's harness is plain mjs.

---

## 4. Invariants (every phase)

1. `npm test` green (count may change with splits, never decrease in kind —
   every moved test file keeps its cases).
2. `npm run typecheck` clean.
3. `node test/e2e-managed-child.mjs` PASS (the managed-child chain is the
   regression net for the child/ split).
4. Behavior-preserving: no new features, no CLI arg changes, no env changes
   (R1 adds optional overrides only), no plan-entry format change.
5. Conventions: tabs, `.ts` extension imports, DI-tested, no new runtime deps.
6. Each phase = one commit; the outer orchestrator verifies + commits.

## 5. Sequencing & risk

| Phase | Size | Risk | Notes |
|---|---|---|---|
| R1 | S | zero | config + cli-path dedupe |
| R2 | S | low | pure moves, 4 import sites |
| R3 | M | low-mid | 671-line test split; seams unchanged |
| R4 | L | mid | the god-module split; do render → widgets → tools in order |
| R5 | M | mid | type unions may surface latent cast bugs (good) |
| R6 | M | low | harness extraction; mjs scripts only |
| R7 | S | low | format split + docs |

R1–R3 can run in any order; R4 benefits from R2/R3 (extension imports the
new child/ modules directly). R5 after R4 (casts concentrate in the new
tool/ui files). R6 independent. R7 last.

## 6. Explicitly out of scope

- Engine loop semantics, activity caps, streaming append behavior.
- PlanStore API (Phase 2.1 adds ops later — that's a feature step, not this).
- Viewer keybindings/steering (feature step 3.3/3.4).
- Progress emitter semantics (just landed).
- The RPC protocol mapping itself (only its types get stricter in R5).
- Parallel children, artifacts, retry, watchdog (PLAN.md Phase 1 features).

## 7. Execution

Mirror of Phases M1–M5: each phase is one step in
`test/orchestration-plan.json` (R1–R7 appended after the feature steps, or
run standalone via `node test/plan-driver.mjs run <N>`), one child at a time,
outer orchestrator verifies (tests + typecheck + e2e) and commits after each.