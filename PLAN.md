# pi-substeps — Improvement Plan

Date: 2026-12-19 · Updated: 2026-12-21 · Status: **Phases 0–3 implemented**
(v0.5.0: 2.3 output contracts, 3.1 run history, 3.5 usage accounting,
3.6 event bus; 3.2/3.3 covered by inline trace + overlay, window watcher and
viewer search deferred). Remaining: 0.2 (npm publish), 2.5 (clarification
channel), 4.x (scale options).

---

## 1. Current state

`pi-substeps` (v0.1.0, ~2.3k lines, 64 tests) does one thing well:

- Parent plans → `substeps_plan` stores an ordered plan.
- `substeps_step` runs one step at a time in a **fresh in-process child session**
  (SDK `SessionManager.inMemory()`), structured prompt, report returns to parent.
- Live visibility: inline tool-call activity rendering, widget under the prompt,
  TUI overlay (`ctrl+w`), optional wt window (Windows only).
- Plan persisted via `pi.appendEntry`, restored on `session_start`, crash recovery.
- Clean architecture: `StepEngine` is DI'd (PlanStore + ChildFactory), fully tested
  without pi or a model. Dynamic SDK import keeps tests light.

**Strengths:** minimal dependency surface, clean test seams, honest reporting
prompt, plan survives session reloads, recursion guard.

**Weaknesses (self-assessment):**

| Area | Gap |
|---|---|
| Orchestration | Parent must call `substeps_step` per step; no auto-advance, no retry, no timeout/watchdog |
| Context flow | Step N+1 only gets what the parent manually passes as `context`; no automatic handoff of prior results |
| Results | Full report truncated to 8000 chars in the tool result; nothing persisted per step; no way to re-read a report |
| Plan model | Replace-only; no edit/add/reorder; re-setting a plan loses all step results; `/substeps clear` is a hack (dummy "—" plan) |
| Child config | `model`/`thinkingLevel`/`tools` exist in the engine but are not exposed per step; no agent types / system prompts |
| Child lifecycle | In-memory only → child transcripts unrecoverable; no resume, no steering, no token/usage accounting |
| Platform | Watch window is `wt.exe`-only; no cross-platform fallback viewer |
| Shipping | Not on npm (README advertises `pi install npm:pi-substeps`), no CI, no `files` allowlist, no pi version constraint |

---

## 2. Competitive landscape (surveyed 2026-12-19)

Cloned into `~/ref/` for study:

### 2.1 pi core example — `examples/extensions/subagent`
Spawns a `pi` process per subagent, JSON-mode capture. Modes: single / parallel /
chain. Agent discovery via `.pi/agents/<name>.md` frontmatter (name, description,
tools, model, systemPrompt). **Take:** the `.pi/agents` frontmatter convention is
the ecosystem standard — adopt it rather than inventing our own.

### 2.2 `tintinweb/pi-subagents` (the market leader, ~800k downloads/mo)
Claude Code-compatible: `Agent`, `get_subagent_result`, `steer_subagent`. In-process
sessions. Feature set: parallel background agents with queueing, FleetView, live
conversation viewer with mid-run steering, custom agent types (frontmatter),
nested subagents (depth-capped, ownership-scoped tools), scripted workflows
(`agent()/parallel()/pipeline()` in a `node:vm` sandbox), worktree isolation,
agent memory, event bus (`subagents:*`), cross-extension RPC, scheduling,
session resume, graceful turn limits, structured output.
**Take:** agent-type frontmatter, steer/resume, event bus, "wrap-up before hard
abort", nested depth cap instead of hard tool exclusion, settings UI pattern.
**Avoid:** don't compete feature-for-feature — it's a 50-module extension;
our value is the *plan-driven sequential review loop*, not generic subagents.

### 2.3 `idrassi/pi-extension-subagents-ex`
RPC-process workers. Highlights: per-run timeout/maxTurns/retries(0–3)/maxCost,
progress watchdog (10 min no-progress kill), JSON Schema output contracts (Ajv),
chain placeholders `{previous}` / `{steps.N}` (literal substitution), resume by
run ID, worktree isolation, bounded result sizes (64 KiB cap, explicit
truncation, paginated `subagent_run_output`), durable run history in
`~/.pi/agent/subagents-ex/runs/`, crash reconciliation ("interrupted", not
auto-relaunched), budgets shared across the agent tree.
**Take:** watchdog semantics (reset on stream/tool events), `{previous}` placeholder
convention, bounded+paginated output, durable per-run artifacts, retries-with-
failure-feedback, "interrupted not auto-relaunched" crash policy.

### 2.4 `stew675/pi-orchestration`
Orchestrator-LLM drives a plan file (`implementation-plan.md`) the *user* reviews
(accept/edit dialog), edits on disk while paused, `orchestrate_replan` mid-run.
Per-role models (planner/orchestrator/worker/reviewer/validator/summarizer),
validator-retry loop, summarizer injects API listings into dependent tasks,
clarification loop (subagent asks user), loop detection (subagent + orchestrator),
idle/turn watchdogs.
**Take:** plan-as-reviewable-artifact idea, per-role models, validator/review pass
as a first-class step kind, replan-on-error, clarification channel.

### 2.5 `pi-ecosystem/pi-jobs`
Durable job scheduler (SQLite, detached processes, restart policies). Less
directly relevant; **take:** the "reconcile dead pids on next start" pattern for
our crash recovery, and job-style log files.

### Positioning conclusion

> **pi-substeps = the *sequential plan loop* specialist.** Deterministic,
> parent-reviewed step execution with a clean-context child per step — think
> "plan → execute → review → continue" with real observability. The leaders
> compete on *generic fan-out*; we compete on *the loop being right*: plan
> editing, review passes, handoff quality, and a report the orchestrator can
> trust. Add fan-out/workers later (opt-in `parallel` steps), not as the identity.

---

## 3. Improvement plan

### Phase 0 — Hygiene & shipping (small, do first)

- [x] **0.1 `package.json`**: add `files: ["src", "bin", "README.md"]`, `pi` version
      constraint (peer range), repository/keywords metadata.
- [ ] **0.2 Publish to npm** as `pi-substeps` (README already advertises it);
      tag v0.1.0 → later semver. *(Name verified free on npm, 2026-12-20;
      publish pending.)*
- [x] **0.3 GitHub Actions CI**: `npm ci && npm run typecheck && npm test` on
      Windows + Linux + macOS (viewer/tests are platform-independent; only
      `bin/watch.mjs` is wt-specific).
- [x] **0.4 README**: fix structure section (add `bin/`), document `watch` modes
      (`auto|overlay|window|false`), add "vs pi-subagents / subagents-ex"
      positioning paragraph, screenshots/GIF of the watch overlay.
- [x] **0.5 Replace `/substeps clear` hack** (dummy "—" plan) with a real
      `plan.clear()` in PlanStore + a proper `substeps_plan { clear: true }`
      or command handler that removes the entry semantics.
- [x] **0.6 `describeChildEvent`/debug sink**: keep, but gate the JSONL watch log
      rotation (currently `run-*.jsonl` files pile up in tmpdir; add prune > 7 days).

### Phase 1 — Make the loop trustworthy (core value)

- [x] **1.1 Step results as durable artifacts.**
      `~/.pi/agent/substeps/<sessionId>/runs/<stepId>-<n>.md` with the full report
      + activity log (JSONL). Tool result keeps the 8k preview but always names
      the artifact path. New tool `substeps_result { step }` reads a stored report
      back (bounded, paginated like subagents-ex: byte offsets + `nextOffset`).
- [x] **1.2 Automatic context handoff.**
      Plan steps gain `dependsOn?: string[]` (default: previous step). When running
      step N, the child prompt automatically includes a "Results of previous steps"
      section (configurable: all / dependencies only / none, cap ~12k chars with
      per-step truncation). Keep `{previous}` and `{steps.sN}` literal placeholders
      in task text (subagents-ex convention) for explicit injection.
- [x] **1.3 Retry + failure feedback.**
      `substeps_step { step, retry?: true }` → re-run with the previous error/
      report appended as failure context ("A previous attempt failed with: …").
      `attempts` already tracked in PlanStore; surface it in status. Cap 3.
- [x] **1.4 Watchdog + limits per step.**
      `timeoutSec` (default off), `maxTurns` (default off), idle watchdog
      (default 10 min, reset on any child event — copy subagents-ex semantics).
      Engine emits a `note` activity and aborts the child cleanly.
- [x] **1.5 Per-step configuration exposed.**
      `substeps_step` params: `model`, `thinking`, `tools?: string[]` (allowlist),
      `cwd`. Engine deps already support model/thinking; wire per-step overrides
      with precedence: step param > plan step field > engine default > parent.
- [x] **1.6 Auto-advance mode (roadmap item).**
      `substeps_run { from?: step, until?: step, review: "none"|"parent"|"agent" }`:
      engine drives the sequence itself; `parent` = stop after each step and return
      to the parent for review (today's behavior, but one call); `agent` = optional
      reviewer child (see 2.x) gates each step. Default stays manual
      (`substeps_step`) so the review-loop identity is unchanged.

### Phase 2 — Plan as a first-class object

- [x] **2.1 Plan editing tools** (instead of replace-only):
      `substeps_plan { op: "set" | "add" | "remove" | "reorder" | "editStep" }`.
      Editing a `done` step keeps its result; editing a `pending` step resets it.
      Plan version counter in the persisted entry (detect stale restores).
- [x] **2.2 Step kinds.**
      Optional `kind: "work" | "review" | "research"` per step:
      - `review`: child gets a read-only tool default + review-oriented prompt,
        output contract = verdict + issues list (stew675 pattern).
      - `research`: read-only tools (read/ls/find/grep/web), no bash.
      This also enables auto-inserted review passes in 1.6.
- [x] **2.3 Structured output contract (opt-in).**
      `substeps_plan { steps: [{ …, output?: { format: "json", schema?: … } }] }`.
      Validate the child's final message; on mismatch, one automatic retry with
      the validation error as feedback (reuse 1.3 machinery). Start without Ajv:
      JSON-parse + required-keys check is enough for v1. *(Done: src/output.ts;
      a second violation marks `outputViolations` on the result; review kinds
      carry the implicit verdict/issues contract.)*
- [x] **2.4 Agent types via `.pi/agents` frontmatter** (ecosystem standard).
      `substeps_plan { steps: [{ agent: "reviewer", … }] }` resolves a custom
      system prompt/model/tools from the project's agents dir; fall back to the
      built-in step prompt when absent. No discovery UI in v1 — just resolution.
- [ ] **2.5 Clarification channel (stretch).**
      Child can call a `substeps_ask { question }` tool (registered only in
      children when enabled) → surfaces to parent/user via `ctx.ui`; answer is
      injected as a steering message. Bounded (e.g. 3 per step, stew675 pattern).

### Phase 3 — Observability & control

- [x] **3.1 Run history.** *(Covered: `substeps_history { session?, limit? }` lists
      settled runs across sessions from the 1.1 artifacts — manifest heads parsed in
      src/results.ts (`parseResultManifest`/`listResultHistory`), newest first, with
      step/title/status/duration/usage/path; registered like the other tools and in
      the child tool-exclusion list.)* `substeps_history` (or extend `substeps_status`):
      last N runs across the session with stepId/status/duration/report path.
      Backed by the Phase 1.1 artifacts (list dir, read manifests).
- [x] **3.2 Cross-platform watch.** *(Covered: inline trace (`auto`) + overlay
      work everywhere; the wt window watcher is removed and explicitly
      deferred — `watch: "window"` is a legacy value.)* Abstract the watch window:
      `wt.exe` (existing) → `wt`/`conpty`/any-terminal fallback = open
      `bin/watch.mjs` in a *new pi RPC tail* or simply `tail -f`-style renderer
      in a spawned terminal via `cmd /c start`. Minimum: the overlay already works
      everywhere; make the window mode degrade to "log file + notify path".
- [x] **3.3 Viewer upgrades.** *(Covered: ↑/↓/End/Esc/q; `End` jumps to the
      final report/tail. Page Up/Down + search deferred.)* Page Up/Down +
      Home/End keys, `g`/`G` top/bottom, search (`/`), and render child tool
      calls through pi's registered tool
      renderers where available (tintinweb pattern) — v1: keep current glyphs,
      just add keys + a "final report" jump.
- [x] **3.4 Steering.** `substeps_steer { step, message }` → `session.steer()` on
      the live child (SDK supports it; tintinweb proves the pattern). Only while
      running; queue if not yet prompted.
- [x] **3.5 Usage accounting.** *(Covered: `src/usage.ts` extracts token/cost
      totals from the children's `message_end` usage events, the engine sums
      per step (across attempts) + plan-wide (`usageReport()`); shown in step
      results, sequence outcomes/totalUsage, artifacts (`- usage:` line), and
      `substeps_status` "plan cost so far". In-memory only; cost from pi's
      model catalog.)* Sum child `usage` (tokens/cost) per step and roll
      into plan status + status tool ("plan cost so far"). Engine event listener
      reads `message_end`/usage events from the child stream.
- [x] **3.6 Event bus (small).** *(Covered: `src/events.ts` wraps `pi.events`
      into a typed bus; the engine publishes `substeps:run_started` at a run's
      first emit (workers + reviewer gates), `substeps:run_updated` on every
      engine emit while live, and `substeps:run_settled` exactly once per run
      handle with final duration/usage. Payload = run-handle snapshot
      (stepId/status/revision/durations/stopReason/error/usage/activityCount/
      lastActivity/childPid). Additive: onUpdate/onEvent subscribers and
      `PI_SUBSTEPS_DEBUG` untouched.)* Emit `substeps:run_started|updated|settled` via
      `pi.events` so other extensions (and the wt watcher) can subscribe instead
      of scraping stderr; keep `PI_SUBSTEPS_DEBUG` as the debug path.

### Phase 4 — Scale options (optional, identity-preserving)

- [ ] **4.1 Parallel steps.** *(Deferred by design: the current identity is
      exactly one agent at a time — handoff/retry/steering beat fan-out, and
      local models pay for every context switch. Revisit as opt-in.)* Steps with
      no mutual dependencies may run
      concurrently: `substeps_run` in auto-advance mode schedules ready steps
      (DAG from `dependsOn`), concurrency cap (default 2, 1 = today's behavior).
      Children are in-process, so this is mostly engine scheduling + viewer
      multiplexing (widget shows N runs; overlay gets a run switcher).
- [ ] **4.2 Git worktree isolation per step** (`isolation: "worktree"`): child
      runs in a worktree, report includes branch name; parent merges or keeps.
      Only for `kind: "work"` steps; opt-in per plan.
- [ ] **4.3 Nested subagents (depth cap).** Replace the hard exclusion of
      substeps tools in children with: children get `substeps_status`/`substeps_result`
      (read-only) and optionally `substeps_step` with depth ≤ 2 and ownership
      scoping (tintinweb pattern). Only if real demand appears.
- [ ] **4.4 Background steps.** `substeps_step { background: true }` returns a
      task id immediately; `substeps_status` shows progress; completion surfaces
      as a notification. Needs the child to outlive the tool call (already true —
      in-process) plus a completion queue into the parent's next boundary.

---

## 4. Test strategy per phase

- Engine logic stays DI-tested (fake ChildFactory) — every new engine feature
  (retry, watchdog, handoff, auto-advance, parallel scheduling) gets fake-child
  unit tests; no model needed.
- PlanStore tests for editing ops + version counter.
- Extension tests (existing harness) for tool params, clear, history.
- Prompt builder snapshot tests for handoff sections (deterministic).
- Watchdog/retry tests use fake timers.
- One RPC e2e smoke per release (existing `test/e2e-rpc.mjs` pattern) with a
  trivial local-model step; run in CI nightly, not per-push (needs a model).

## 5. Key decisions to make before implementing

| Decision | Options | Leaning |
|---|---|---|
| Child process model | in-process (today) vs RPC child (subagents-ex) | **Keep in-process** — cheaper, steerable, testable; RPC only if crash-resilience of children becomes a requirement |
| Auto-advance default | manual (today) vs auto | **Manual default**, auto opt-in via `substeps_run` |
| Placeholders | `{previous}` only vs `{steps.sN}` + deps section | Both, deps section automatic |
| Agent types | custom format vs `.pi/agents` frontmatter | **`.pi/agents`** — ecosystem standard, free interop |
| Output validation | Ajv dep vs built-in | Built-in JSON+required-keys first; Ajv later if schemas grow |
| npm scope | `pi-substeps` vs scoped | Plain `pi-substeps` (name free per README claim — verify on npm) |

## 6. Suggested sequencing

1. **Phase 0** (one evening): ship it properly.
2. **Phase 1.1–1.5** (the loop): artifacts, handoff, retry, watchdog, per-step config.
   → v0.2.
3. **Phase 1.6 + 2.1 + 2.2** (plan power): auto-advance, plan editing, step kinds.
   → v0.3.
4. **Phase 3** (observability): history, steering, usage, event bus, viewer keys.
   → v0.4.
5. **Phase 2.3–2.5, 4.x** as demand appears (contracts, clarifications, parallel,
   worktrees, nesting).