# PLAN: Managed child processes (manager architecture)

Date: 2026-12-19 · Status: plan only
Companion to PLAN.md (this is a new prerequisite phase, call it **Phase M** —
it should land BEFORE the Phase 1 steps, because every later feature builds on
the child boundary).

---

## 1. Problem

**Target architecture (user requirement):**

> The parent pi session is the **manager**. It owns exactly **one managed child
> process per step** (one agent, one task, one at a time). The child's live
> process/stream is shown **in the manager** (watch window / widget / overlay).
> When the step settles or is aborted, the manager owns the child's death —
> no orphans, no window storms, no unmanaged grandchildren.

**Current state:**

| Concern | Today | Wanted |
|---|---|---|
| Child execution | `sdkChildFactory` → in-process SDK session (`SessionManager.inMemory()`) inside the parent's own node.exe | `rpcChildFactory` → spawned `pi --mode rpc` child **process**, managed |
| Visibility | Nothing visible: RPC stdio piped, no TUI in RPC mode; child has no PID | Child PID known; its stream rendered in the manager surfaces |
| Lifecycle | `session.dispose()` in-process; abort via `session.abort()` | Manager spawns → prompts → watches `agent_settled` → **tree-kills** on settle/abort/shutdown |
| Shell windows | Child's bash tool spawns shell grandchildren; conhost flashes pile up | Child spawned `windowsHide: true` + `detached` (tree-killable); its bash tool already hides its own shell; exactly one child at a time |
| Watch window | Only with explicit `watch: "window"`; shows mirrored events | Manager opens it per step (TUI auto), fed by the child's real event stream |

**Already implemented (verified in git, reuse as-is):**

- `bin/watch.mjs` + `bin/stream-render.mjs` — manager-side renderer that tails
  an event log and reconstructs thinking/tool-call/results/text live
  (commit `099a4d3`)
- `engine.onEvent` + `renderSubstepWidgetLines` — live widget under the prompt
  (commit `30dd92a`)
- `describeChildEvent` event mirror + `eventSink` plumbing (commit `b8d4037`) —
  the engine already pipes *any* ChildEvent stream into sink + log file
- `SUBSTEPS_TOOL_NAMES` recursion guard (tool exclusion)
- Single-active guard in `StepEngine` (one step at a time)
- `ChildHandle` interface (`prompt/abort/getLastAssistantText/subscribe/dispose`)
  — shaped exactly like a managed-process handle; **no engine changes needed
  for the swap itself**
- `test/plan-driver.mjs` — proves the RPC NDJSON protocol end-to-end
  (prompt in, `agent_settled` out) and gives us the reference event loop

## 2. Design

### 2.1 `src/child-rpc.ts` — the managed child factory

```ts
export interface RpcChildOptions extends CreateChildOptions {
  /** Injected for tests: (args, options) => fake child process. */
  spawn?: (command: string, args: string[], opts: SpawnOptions) => NodeJS.ProcessLike;
}
export const rpcChildFactory: (opts?: RpcChildOptions) => ChildFactory
```

Behaviour:

1. **Resolve the pi CLI**: `createRequire(import.meta.url).resolve("@earendil-works/pi-coding-agent/dist/bundle/cli.js")`
   (peer dep — resolvable from any consumer tree). Fallback: `process.argv[1]`
   basename check → known bundle path. Hard error with a clear message if unresolvable.
2. **Spawn** one child per step:
   ```
   node <cli.js> --mode rpc --no-session
        --exclude-tools substeps_plan,substeps_status,substeps_step,substeps_result,substeps_run,substeps_steer,substeps_history
        [--tools <allowlist from options.tools>] [--model <id>] [--thinking <level>]
   ```
   - `--no-session`: children are ephemeral; reports live in the artifact store
     (Phase 1.1), not in session files. (Optional later: `--session-dir` under
     the runs dir for transcript inspection.)
   - `--exclude-tools` built from `SUBSTEPS_TOOL_NAMES` + future tool names —
     recursion guard without loading the extension into the child at all
     (extension discovery stays ON so children keep pi_search etc.; only the
     substeps tools are denied).
   - spawn opts: `stdio: ["pipe","pipe","pipe"]`, **`windowsHide: true`**,
     **`detached: true`** (own process group on win32/posix → clean tree kill),
     `cwd: options.cwd`.
3. **Drive RPC**: write `{ id, type: "prompt", message }` NDJSON lines to stdin
   (exact protocol proven by `plan-driver.mjs`); parse stdout NDJSON into
   `ChildEvent`s; **filter** `response` records (keep only `type`-bearing
   events) so engine activity isn't polluted.
4. **ChildHandle mapping**:
   - `prompt(text)` → write prompt; resolve on `agent_settled` (or process exit)
   - `subscribe` → stdout event emitter (engine already consumes this shape)
   - `getLastAssistantText()` → accumulated `text_delta`s
   - `abort()` → tree-kill (§2.3)
   - `dispose()` → tree-kill + unref + remove pid record
5. **Pid record**: on spawn write `{ pid, stepId, startedAt }` to
   `<artifacts>/runs/<stepId>-<n>.pid`; consumed by orphan reconciliation (§2.4).
6. **Env**: `PI_SUBSTEPS_CHILD=rpc|inprocess` (default `rpc`); `rpc` is the
   default, `inprocess` stays as the escape hatch / test mode.

### 2.2 Engine / extension wiring (minimal)

- `StepEngineDeps.createChild` already injects the factory → extension.ts picks
  `rpcChildFactory()` (or the env override) instead of `sdkChildFactory`.
- `RunHandle` gains `childPid?: number` (set from the factory result via a new
  optional `ChildHandle.pid`) → shown in the widget/overlay header
  (`substep s3 · running · pid 12345`).
- `StepEngine.runStep` finally-block: `child.dispose()` already runs → with the
  rpc factory that's the tree-kill. **Add:** kill-on-settle safety (the child
  may outlive `agent_settled` briefly) and kill-on-abort (already via abort()).
- No engine logic changes otherwise — the event contract (`ChildEvent`) is the
  seam, and it's already tested with fakes.

### 2.3 Kill & window hygiene

- **Tree kill**: win32 `taskkill /pid <pid> /T /F` (pi core uses the same
  pattern for its bash tools); posix `process.kill(-pid, SIGTERM)` → SIGKILL
  after 5 s grace. Wrapped in `killTree(pid)` in child-rpc.ts, unit-testable
  with an injected runner.
- **windowsHide** on spawn kills the conhost flash for the child itself; the
  child's bash tool already spawns its shell with `windowsHide: true` (verified
  in the pi bundle), so with exactly one managed child there is no window storm.
- **Settle hygiene**: after `agent_settled`, `dispose()` unconditionally;
  if the process is still alive 2 s later → force kill. No orphans by design.

### 2.4 Manager-side display (the "pi manager" view)

- **TUI auto-watch**: in `substeps_step`, when `ctx.mode === "tui"` and watch
  resolves to `auto`/`overlay`/`window` (default), open the watch window
  (`watch: "window"`) **in addition to** the in-TUI widget — or make it a
  setting; decide during implementation (lean: `auto` = widget + overlay as
  today, `window` = watch window; document both; add `watch: "both"`).
- **Event flow unchanged**: child RPC events → engine.subscribe →
  (a) activity log → widget/overlay, (b) `eventSink` → JSONL log →
  `bin/watch.mjs` + `stream-render.mjs` (already done).
- **watch param coercion**: accept `"false"/"true"` strings (the parent model
  serializes booleans as `"False"` — seen in the driver session log); normalise
  in the tool before the mode switch. Also: the plan-driver prompt should omit
  `watch` entirely in RPC mode.
- **PID in the manager**: widget + overlay header show `pid`; `/substeps` status
  shows the live child pid → "the process of the subtask is shown in the pi
  manager".

### 2.5 Orphan reconciliation (manager boot)

On `session_start` (extension): scan `<artifacts>/runs/*.pid`; for each record
whose pid is alive (`process.kill(pid, 0)`) and older than the session start →
tree-kill it and mark the record `stale`. Mirrors pi-jobs' "dead pids reconcile
to interrupted" pattern. Bounded, best-effort, never throws.

## 3. File layout after the change

```
src/
├── extension.ts   # + factory selection (rpc default), pid display, watch coercion, reconcile
├── child.ts       # ChildHandle + pid?, sdkChildFactory (kept as fallback)
├── child-rpc.ts   # NEW: rpcChildFactory, killTree, pid records, RPC NDJSON loop
├── engine.ts      # RunHandle.childPid; dispose-on-settle safety
└── ...
bin/               # unchanged (watch.mjs, stream-render.mjs)
test/
├── child-rpc.test.ts    # NEW: fake spawn → prompt/settle/abort/dispose, event filtering, pid records
└── ...
```

## 4. Test strategy

- **child-rpc unit tests** (no pi, no model): inject a fake spawn (EventEmitter
  + stdin writer + canned NDJSON stdout) → assert: prompt written, events
  filtered/parsed, `agent_settled` resolves prompt, `getLastAssistantText`
  accumulates, abort → `taskkill`/group-kill called with the right pid,
  dispose idempotent, pid record written/cleared, `response` records ignored.
- **engine tests**: factory injection already proven; add `childPid` propagation.
- **extension tests**: watch string coercion; reconcile kills a recorded live pid
  (injected pid-probe + kill runner).
- **killTree**: injected runner asserts command shape per platform.
- **E2E (manual, with the driver)**: run one step; while running, `tasklist`
  shows **exactly one extra node.exe** (the child) + its pid printed in the
  widget; watch window renders the child stream; after settle: no orphan node,
  pid record cleared; no conhost storms (count windows).
- Existing 68 tests must stay green (inprocess factory untouched as fallback).

## 5. Sequencing & acceptance

1. **M1** `child-rpc.ts` + unit tests (factory behind env flag, still opt-in).
2. **M2** engine/extension wiring: rpc default, pid display, dispose-on-settle,
   watch coercion, driver prompt fix. → `substeps_step` now runs a managed
   process by default.
3. **M3** orphan reconciliation + log prune (merge with Phase 0 step's prune).
4. **M4** e2e verification with the plan-driver (one step, process assertions).

**Acceptance criteria:**
- During a step: exactly one managed child process exists (pid visible in the
  manager UI), one at a time across steps.
- After settle/abort/timeout: child tree dead, no orphans, no pid-file leaks.
- Watch window (wt) and widget/overlay render the child's live stream
  (thinking/tools/text) — unchanged renderers, real process underneath.
- `PI_SUBSTEPS_CHILD=inprocess` reproduces today's behaviour (fallback).
- typecheck + full test suite green after each sub-step; commit per sub-step.

## 6. Out of scope (deliberately)

- Parallel children (Phase 4.1 of PLAN.md) — single-active guard stays.
- Child session persistence/transcript inspection (`--session-dir`) — later.
- RPC-steering of the child (Phase 3.4) — `session.steer` equivalent over RPC
  can reuse this handle later.
- Replacing `wt.exe` window mode (cross-platform terminal spawn) — stays as-is.