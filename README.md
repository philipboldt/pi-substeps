# pi-substeps

Plan-driven sequential substeps for [pi](https://pi.dev): the main session plans, then
**one subagent per step** runs each step with a **clean context**, the parent reviews the
result, and launches the next step. A live overlay shows what the subagent is doing.

## Install

```bash
pi install ./pi_agent          # local
# or after publishing:
pi install npm:pi-substeps
# or try once:
pi -e ./pi_agent
```

## How it works

1. The main pi session plans and stores the plan with the `substeps_plan` tool.
2. `substeps_step { step: 1 }` spawns a **fresh subagent** with a structured
   prompt: goal, the step task, optional parent context, and the plan status overview.
3. Only **one subagent runs at a time** (the engine enforces it).
4. When the step settles, the subagent's final report returns to the parent as the tool
   result — including a compact **activity trace** (what the subagent did) plus the
   child's pid. The parent reviews it and runs the next step.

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

## Tools

| Tool | Purpose |
|---|---|
| `substeps_plan` | `{ goal, steps: [{title, task}] }` — store/replace the plan |
| `substeps_status` | Plan + step statuses + active/last run |
| `substeps_step` | `{ step, task?, context?, watch? }` — run one step with a fresh subagent |
| `substeps_result` | `{ step, attempt?, offset?, limit? }` — read a stored step report back (paginated) |

## Commands & shortcuts

- `/substeps` — status overview
- `/substeps watch` (or **alt+w**) — live overlay of the running/last subagent: streamed
  text, tool calls, final report. `↑/↓` scroll, `End` follows the tail, `Esc/q` closes.
- `/substeps clear` — clear the plan

While a step runs, the live trace appears **inline in the chat window** inside
the `substeps_step` tool block (`watch: "auto"`, nothing below the input line);
the overlay is for explicit full inspection (`/substeps watch`, **alt+w**, or
`watch: "overlay"`). `watch: false` shows only the compact status header while
running. No separate terminal window is opened.

## Persistence

The plan is appended to the session as a custom entry (`substeps-plan`) and restored on
session start (newest entry wins). Steps left `running` by a crash are recovered to
`pending`.

Every settled step is additionally persisted as a durable result artifact
(`<tmpdir>/pi-substeps/results/<sessionId>/<stepId>-<attempt>.md` — override with
`PI_SUBSTEPS_RESULTS_DIR`) containing the full report plus the activity log as JSONL.
The `substeps_step` tool result keeps its 8k-char preview but always names the artifact
path; `substeps_result { step: "s1" }` reads stored reports back with bounded,
byte-offset-paginated pages (`nextOffset`). Artifacts older than 7 days are pruned at
boot.

## Recursion guard

Child subagents get `substeps_plan`, `substeps_status`, `substeps_step`, and `substeps_result`
excluded, so a
subagent cannot spawn subagents.

## Development

```bash
npm install
npm test          # vitest, 64 tests
npm run typecheck # tsc --noEmit
```

Structure:

```
src/
├── extension.ts   # pi entry: tools, /substeps command, alt+w, viewer wiring
├── engine.ts      # StepEngine: single-active guard, activity log, results
├── child.ts       # ChildFactory boundary + SDK default (dynamic import)
├── plan.ts        # PlanStore: pure plan/step state
├── viewer.ts      # SubstepViewer: live watch component
└── format.ts      # tool-call summaries, truncation, durations
```

`StepEngine` is dependency-injected (`PlanStore` + `ChildFactory`), so all orchestration
logic is tested without pi or a model; the SDK import in `child.ts` is dynamic.

## Roadmap

- [ ] wt-watcher: run the live view in a second Windows Terminal window
- [ ] Auto-advance: optional engine-driven step loop with a review pass
- [ ] Per-step model/thinking overrides