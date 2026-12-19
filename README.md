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
2. `substeps_step { step: 1 }` spawns a **fresh subagent session** (in-process via the pi
   SDK, `SessionManager.inMemory()` → no context bleed between steps) with a structured
   prompt: goal, the step task, optional parent context, and the plan status overview.
3. Only **one subagent runs at a time** (the engine enforces it).
4. When the step settles, the subagent's final report returns to the parent as the tool
   result. The parent reviews it and runs the next step.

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