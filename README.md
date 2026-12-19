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

## Tools

| Tool | Purpose |
|---|---|
| `substeps_plan` | `{ goal, steps: [{title, task}] }` — store/replace the plan |
| `substeps_status` | Plan + step statuses + active/last run |
| `substeps_step` | `{ step, task?, context?, watch? }` — run one step with a fresh subagent |

## Commands & shortcuts

- `/substeps` — status overview
- `/substeps watch` (or **ctrl+w**) — live overlay of the running/last subagent: streamed
  text, tool calls, final report. `↑/↓` scroll, `End` follows the tail, `Esc/q` closes.
- `/substeps clear` — clear the plan

The watch overlay opens automatically while a step runs (TUI mode); set `watch: false` to
skip it.

## Persistence

The plan is appended to the session as a custom entry (`substeps-plan`) and restored on
session start (newest entry wins). Steps left `running` by a crash are recovered to
`pending`.

## Recursion guard

Child subagents get `substeps_plan`, `substeps_status`, and `substeps_step` excluded, so a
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
├── extension.ts   # pi entry: tools, /substeps command, ctrl+w, viewer wiring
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