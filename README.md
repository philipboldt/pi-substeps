# pi-substeps

Plan-driven sequential substeps for [pi](https://pi.dev): the main session plans, then
**one subagent child per step** runs each step with a **clean context**, the parent reviews
the result, and launches the next step — or the engine drives the whole range itself
(review-gated). Result artifacts, automatic context handoff, retry with failure feedback,
a watchdog, mid-run steering, and a live watch overlay round out the loop.

## Install

```bash
pi install ./pi_agent          # local
# or after publishing (name verified free on npm, 2026-12-20):
pi install npm:pi-substeps
# or try once:
pi -e ./pi_agent
```

## How it works

1. The main pi session plans and stores the plan with the `substeps_plan` tool
   (edit it later with `add`/`remove`/`reorder`/`editStep` — a `done` step keeps its result).
2. `substeps_step { step: 1 }` spawns a **fresh subagent child** with a structured
   prompt: goal, the step task, an automatic **handoff section** with the reports of the
   step's `dependsOn` steps, optional parent context, `{previous}` / `{steps.sN}`
   placeholders, and the plan status overview.
3. Only **one subagent runs at a time** (the engine enforces it — by design: exactly
   one child, one task, one at a time).
4. When the step settles, the subagent's final report returns to the parent as the tool
   result — a compact preview plus the path of the durable **result artifact** (full
   report + activity log). The parent reviews it and runs the next step, or
   `substeps_run` drives the sequence itself.

## Managed child process

By default each step runs in **one managed child process** —
`node <pi-cli> --mode rpc --no-session --exclude-tools substeps_*` — spawned detached
(`windowsHide`) with piped stdio:

- The factory maps the RPC NDJSON protocol onto the engine's `ChildHandle`
  (prompt/abort/subscribe/dispose); the step's events stream through the engine.
- `prompt()` resolves on `agent_settled`; a 2 s settle sweep tree-kills any child that
  outlives its settle. No orphans by design.
- Every child writes a pid record (`<tmpdir>/pi-substeps/runs/child-<pid>.pid`);
  on manager boot, **orphan reconciliation** tree-kills records that are stale,
  alive, and not our own pid or an ancestor's pid (pi-in-pi safe).
- The child's pid shows up in the widget, the viewer, `substeps_status`, and the
  step result's activity trace.
- Set `PI_SUBSTEPS_CHILD=inprocess` for the legacy in-process SDK child
  (`SessionManager.inMemory()`), which is fully tested as a fallback.
- Verify end-to-end: `node test/e2e-managed-child.mjs` — spawns a real child,
  checks the OS process list, the pid record lifecycle, and orphan cleanup.

## Tools

| Tool | Purpose |
|---|---|
| `substeps_plan` | `{ goal, steps, op?, clear? }` — create or edit the plan. Ops: `set` (default, replace), `add`, `remove`, `reorder`, `editStep`; `clear: true` drops the plan. Steps carry optional `dependsOn`, `kind`, `agent`, `output`, and per-step `model`/`thinking`/`tools` overrides. |
| `substeps_status` | Plan + step statuses + attempts + active/last run |
| `substeps_step` | `{ step, task?, context?, handoff?, retry?, model?, thinking?, tools?, cwd?, watch? }` — run one step with a fresh subagent |
| `substeps_run` | `{ from?, until?, review?, context?, watch? }` — auto-advance: the engine drives a range of steps itself (see below) |
| `substeps_steer` | `{ step, message }` — steer the currently running step's subagent (delivered after its current turn) |
| `substeps_result` | `{ step, attempt?, review?, offset?, limit? }` — read a stored step report back (paginated by UTF-8 byte offsets) |
| `substeps_history` | `{ session?, limit? }` — list recent settled runs across the stored result artifacts: step, title, status, duration, usage, artifact path (newest first, default 20) |

### Step kinds, agent types, per-step config

- `kind: "work" | "review" | "research"` — `review` gets a review-oriented prompt with a
  verdict/issues contract and read-only default tools; `research` gets read + web tools,
  no bash.
- `agent: "reviewer"` — resolved from `<cwd>/.pi/agents/<name>.md` frontmatter
  (`model`, `thinking`, `tools`, plus the markdown body as system prompt); the
  ecosystem-standard convention, no new format.
- Per-step `model` / `thinking` / `tools` / `cwd` overrides. Precedence:
  step param (`substeps_step`) > plan step field > agent type > engine default.

### Structured output contracts

A step can declare the shape of its final report (opt-in, no Ajv in v1):

```jsonc
// substeps_plan steps: [{ ...,
//   output: { format: "json", schema: { required: ["summary", "files"], description: "..." } }
// }]
```

- The contract is embedded in the child prompt ("## Output contract (validated)").
  After the child settles, its final message is validated: JSON-parse + top-level
  object + required-keys check (a fenced ```json block is accepted).
- **On a violation: one automatic retry** with the validation error appended as
  failure feedback (the same retry machinery as `retry: true`). A second
  violation marks `outputViolations` on the step result — the report is kept,
  the problems are listed in the tool result and the step artifact.
- **Review-kind steps get an implicit verdict contract** for free: the first
  line must be `Verdict: pass` / `Verdict: fail`, followed by a `## Issues`
  list (or `none`). A declared `output` contract wins over the implicit one;
  `editStep { output: null }` drops it again.
- The attempt cap (max 3) applies: a violation on the last attempt is marked,
  not retried.

### Auto-advance (`substeps_run`)

`substeps_step` stays the single-step manual default. `substeps_run { from?, until?, review? }`
lets the engine drive a range — always exactly one child at a time:

- `review: "parent"` (default) — run the **next** step in range, return its report for
  your review; call again to advance.
- `review: "none"` — run every step in range, stop on the first error/abort, return an
  aggregated summary.
- `review: "agent"` — like `none`, but a **reviewer child gates every step**:
  worker settles → reviewer runs (verdict contract) → next worker. Each reviewer's
  report is stored as a durable `<stepId>-review.md` artifact.

### Handoff, retry, watchdog, steering

- **Handoff** — every settled step's report is stored durably; step N's prompt
  automatically includes a "Results of previous steps" section. Control it with the
  step's `dependsOn` list and `substeps_step { handoff: "deps" | "all" | "none" }`
  (default `deps`; ~12k char cap with per-step truncation). `{previous}` and
  `{steps.sN}` placeholders in the task text are substituted literally.
- **Retry** — `substeps_step { step, retry: true }` re-runs a failed step with the
  previous error/report appended as failure feedback (max 3 attempts, tracked in status).
- **Watchdog** — optional `timeoutSec` and `maxTurns` per step; an **idle watchdog**
  (default 10 min, reset by any child event) aborts stalled children. Process-wide
  defaults via `PI_SUBSTEPS_IDLE_TIMEOUT_MS` / `PI_SUBSTEPS_TIMEOUT_SEC` /
  `PI_SUBSTEPS_MAX_TURNS`.
- **Steering** — `substeps_steer { step, message }` delivers a course-correction to the
  running child (only while it runs; the RPC/in-process handles both support it).

### Usage accounting

Every settled child message carries its token/cost usage; the engine sums them
per step (across all attempts) and rolls the total into the surfaces:

- `substeps_step` results show `N.Nk tok · in / out · $cost` in the status line
  and record a `- usage:` meta line in the step artifact.
- `substeps_run` summaries carry per-outcome tokens and a `totalUsage` sum
  (reviewer-gate usage included).
- `substeps_status` (and `/substeps`) shows per-step tokens plus a
  **"Plan usage so far"** line — the plan cost accumulated this session.

Source: pi's `message_end` usage events (both child backends stream them).
Limit: usage is in-memory (per engine lifetime), cost comes from pi's model
catalog (providers without pricing report tokens only), and a child backend
that never emits `message_end` simply reports no usage.

## Live progress channel

The manager doesn't poll: the child's events already reach the manager
**process** push-based over the stdout NDJSON pipe, and a progress emitter
(`src/progress.ts`) forwards them as one line per meaningful moment via
`ctx.ui.notify`:

```
s3 · ⏳ bash ($ npm test)
s3 · ✓ bash done
s3 · 🧠 thinking…
s3 · ❯ …the tail of what the subagent just wrote
s3 · ↻ turn 2 done
```

Tool start/end/turn events queue immediately; text/thinking deltas are
batched. Throttled to max ~1 line per 1.5 s, capped at 120 lines per run.
In TUI the lines show as notifications; in RPC/chat mode pi turns each into
an `extension_ui_request` (method=notify) on the manager's stdout stream —
so `node test/plan-driver.mjs …` prints them live as `[progress]` lines (plus
`[live]` lines from the progressive `tool_execution_update` of the step tool
call), and `tail -f` IS the live view. The step tool result remains the source
of truth; the channel is pure observability.

## Event bus

On top of the same engine events, the extension publishes run lifecycle events
on pi's shared extension bus (`pi.events`, PLAN 3.6), so **other extensions**
can subscribe instead of scraping stderr or notify lines:

| Channel | Fires when | Payload |
|---|---|---|
| `substeps:run_started` | a step run (worker or reviewer gate) is published | `SubstepsRunEvent` |
| `substeps:run_updated` | every engine emit while the run is live (child progress, activity notes) | `SubstepsRunEvent` |
| `substeps:run_settled` | the run finished (done/error/aborted) — exactly once, duration final | `SubstepsRunEvent` |

```typescript
// in another pi extension:
pi.events.on("substeps:run_settled", (event) => {
  const { stepId, stepTitle, status, durationMs, usage } = event as SubstepsRunEvent;
  // e.g. notify, log, feed a wt watcher …
});
```

Every payload is a snapshot of the run handle (`src/events.ts`): `stepId`,
`stepTitle`, `status`, `revision` (cheap change detection), `startedAt`/
`endedAt`/`durationMs`, `attempt`, `stopReason`, `error`, accumulated `usage`
(PLAN 3.5), `activityCount`, `lastActivity`, and the child's `childPid`. The
bus is additive — the engine's internal `onUpdate`/`onEvent` subscribers
(overlay, progress channel, live wiring) keep working untouched, and
`PI_SUBSTEPS_DEBUG` stays the stderr debug path.

## Watch modes

The `watch` param of `substeps_step` / `substeps_run` controls in-TUI visibility:

| Mode | Behavior |
|---|---|
| `overlay` (default) | Full-screen scrollable overlay (`↑/↓` scroll, `End` follows the tail, `Esc/q` closes) |
| `auto` | Live trace renders **inline in the chat window** inside the tool block (nothing below the input line; RPC mode: notify progress lines) |
| `false` | Compact status header only |

`"window"` (a separate Windows Terminal window) is a legacy value — accepted by the
coercion but currently falls back to `auto`; the external-window watcher is
explicitly deferred (see Roadmap). `/substeps watch` (**alt+w**) always opens the
overlay for the running/last step.

## Commands & shortcuts

- `/substeps` — status overview
- `/substeps watch` (or **alt+w**) — live overlay of the running/last subagent
- `/substeps clear` — clear the plan (same as `substeps_plan { clear: true }`)

## Persistence

The plan is appended to the session as a custom entry (`substeps-plan`) and restored on
session start (newest entry wins, version-checked; edits keep surviving step results,
removes use a tombstone). Steps left `running` by a crash are recovered to `pending`.

Every settled step is additionally persisted as a durable result artifact
(`<tmpdir>/pi-substeps/results/<sessionId>/<stepId>-<attempt>.md` — override with
`PI_SUBSTEPS_RESULTS_DIR`) containing the full report plus the activity log as JSONL;
reviewer gates land as `<stepId>-review.md`. The `substeps_step` tool result keeps its
8k-char preview but always names the artifact path; `substeps_result { step: "s1" }`
reads stored reports back with bounded, byte-offset-paginated pages (`nextOffset`).
`substeps_history` lists the settled runs across all sessions from these artifacts
(manifest head: step/title/status/duration/usage/path — filter with `session`,
cap with `limit`). Artifacts older than 7 days are pruned at boot.

## Recursion guard

Child subagents get the `substeps_*` tools excluded, so a subagent cannot spawn
subagents — one level of orchestration, enforced.

## Positioning — vs other subagent extensions

- **[tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents)** — the generic
  fan-out leader: parallel background agents, fleet views, nested subagents, scripted
  workflows. Use it when you want many agents at once.
- **[idrassi/pi-extension-subagents-ex](https://github.com/idrassi/pi-extension-subagents-ex)**
  — RPC workers with output contracts and budgets. pi-substeps borrows its best ideas
  (watchdog semantics, `{previous}` placeholders, paginated durable outputs,
  retries-with-failure-feedback).
- **[stew675/pi-orchestration](https://github.com/stew675/pi-orchestration)** —
  orchestrator-LLM drives a user-editable plan file. pi-substeps borrows its
  review/validator pass as a first-class step kind and reviewer gate.

**pi-substeps is the sequential plan-loop specialist**: deterministic, parent-reviewed
step execution with a clean-context child per step — "plan → execute → review →
continue" with real observability. The identity is *the loop being right* (plan
editing, review passes, handoff quality, trustworthy reports) and exactly one child
running at a time. Fan-out/parallelism is deliberately not the identity; it's a
deferred option (below).

## Configuration (env)

| Variable | Default | Meaning |
|---|---|---|
| `PI_SUBSTEPS_CHILD` | `rpc` | `rpc` (managed child) or `inprocess` (legacy SDK session) |
| `PI_SUBSTEPS_RUNS_DIR` | `tmpdir/pi-substeps/runs` | pid-record dir |
| `PI_SUBSTEPS_RESULTS_DIR` | `<runs root>/results` | step-result artifacts |
| `PI_SUBSTEPS_SETTLE_GRACE_MS` | `2000` | settle sweep grace |
| `PI_SUBSTEPS_PROGRESS_THROTTLE_MS` | `1500` | progress line throttle |
| `PI_SUBSTEPS_PROGRESS_MAX_LINES` | `120` | progress line cap per run |
| `PI_SUBSTEPS_IDLE_TIMEOUT_MS` | `600000` | idle watchdog window (`0` = off) |
| `PI_SUBSTEPS_TIMEOUT_SEC` | off | per-step hard timeout |
| `PI_SUBSTEPS_MAX_TURNS` | off | per-step turn budget |
| `PI_SUBSTEPS_CLI` | resolved | pi CLI bundle path (see `src/cli-path.ts`) |
| `PI_SUBSTEPS_DEBUG` | off | `1` → mirror child events to stderr |

## Development

```bash
npm install
npm test          # vitest, 456 tests
npm run typecheck # tsc --noEmit
node test/e2e-managed-child.mjs   # managed-child e2e smoke
```

Structure:

```
src/
├── extension.ts      # pi entry: tool/command/shortcut registration, session_start wiring
├── engine.ts         # StepEngine host: single-active guard, runStep, retries,
│                     # output-contract validation, event-bus publishing, artifacts
├── engine/
│   ├── types.ts      # engine types: run handles, results, DI surface
│   ├── activities.ts # activity log (events → compact entries, delta coalescing)
│   ├── reports.ts    # report resolution, placeholders, handoff, retry feedback
│   ├── sequence.ts   # substeps_run driving loops + reviewer gate
│   └── watchdog.ts   # hard timeout, idle watchdog, turn budget
├── plan.ts           # PlanStore: plan/step state + editing ops, step kinds
├── prompt.ts         # step/review prompt building, handoff sections, placeholders
├── output.ts         # structured output contracts: prompt embedding, validation
├── usage.ts          # token/cost accounting from message_end usage events
├── live-wiring.ts    # shared live-watch wiring for the step/run tools
├── results.ts        # durable step-result artifacts: write/read/prune, pagination,
│                     # manifest heads + run history (substeps_history)
├── agents.ts         # .pi/agents/<name>.md frontmatter resolution
├── config.ts         # typed PI_SUBSTEPS_* env parsing (single doc point)
├── cli-path.ts       # pi CLI resolution (src + tests share it)
├── progress.ts       # live progress emitter (throttle/batch/cap)
├── events.ts         # run event bus: substeps:run_started|updated|settled on pi.events
├── format.ts         # tool-call summaries, truncation, durations, event descriptions
├── viewer.ts         # SubstepViewer TUI component
├── child/
│   ├── types.ts      # ChildEvent/ChildHandle/ChildFactory + tool-exclusion names
│   ├── rpc.ts        # rpcChildFactory: managed pi RPC child (default)
│   ├── sdk.ts        # in-process SDK child (fallback)
│   ├── process.ts    # killTree, pid/ancestor probes
│   └── records.ts    # pid records, orphan reconciliation, log pruning
├── tools/
│   ├── context.ts    # shared dependency bag for the tool factories
│   ├── plan.ts       # substeps_plan
│   ├── status.ts     # substeps_status
│   ├── step.ts       # substeps_step
│   ├── run.ts        # substeps_run (auto-advance)
│   ├── steer.ts      # substeps_steer
│   ├── result.ts     # substeps_result
│   └── history.ts    # substeps_history (run history from artifacts)
└── ui/
    ├── render.ts     # tool-result renderers, status/live lines
    ├── widget.ts     # live widget under the prompt
    └── viewer.ts     # overlay host (ctx.ui.custom)

bin/
└── stream-render.mjs # stream renderer shared with test/ demos and drivers
dev/                  # local repro/screenshot PowerShell scripts (not shipped)
test/                 # vitest suites + RPC drivers (plan-driver, e2e-*)
```

`StepEngine` is dependency-injected (`PlanStore` + `ChildFactory`), so all orchestration
logic is tested without pi or a model; the SDK import in `child/sdk.ts` is dynamic.

## Roadmap

- [ ] Parallel steps / DAG scheduling (PLAN.md 4.1) — **deferred by design**: the
      current identity is exactly one agent at a time (local models pay for every
      context switch; handoff/retry/steering beat fan-out). Revisit as opt-in.
- [ ] wt-watcher: run the live view in a second Windows Terminal window — **deferred**
      (inline trace + overlay cover the need; `watch: "window"` is a legacy value).
- [x] Structured output contracts (PLAN.md 2.3) — done: `output` contracts with
      one automatic retry, review-kind verdict contract (see above).
- [x] Run history tool + event bus (Phase 3: 3.1, 3.6) — done: `substeps_history`
      and `substeps:run_*` on `pi.events` (see above).
- [ ] Viewer page Up/Down + search (`/`), clarification channel (PLAN.md 2.5,
      3.3 remainder)
- [ ] Worktree isolation, nested subagents with depth cap, background steps (Phase 4)