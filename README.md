# Building a Codex-style `/goal` loop for pi — a learning log

This repo contains two things:

1. **`extension/`** — a complete, tested pi extension that ports OpenAI Codex's
   `/goal` (persistent autonomous objectives) onto pi's extension hooks, with
   extras Codex doesn't have (branch-aware state, stall detection, mid-cycle
   budget enforcement).
2. **This document + `docs/pi-extension-mechanics.md`** — everything we got
   *wrong* while building it, why, and what the correct mental model of pi's
   extension runtime actually is. The failures were more instructive than the
   successes, so they're the main content.

The policy design (decision tree, stop conditions, prompts, persistence)
survived testing almost unchanged. The *mechanism* (which hook, which message
delivery mode) failed twice in ways the docs didn't predict — both root
causes were only found by reading pi's compiled source. That's the real
lesson here.

---

## Update: tracked checklist (Codex `update_plan`)

The first version told the model (in prose) to "decompose the objective into
a checklist" — but that checklist lived only in the model's message text. It
was never stored, never tracked, and nothing got checked off as the run
progressed. `/goal` just took the objective as-is.

This revision ports **Codex's `update_plan`** on top of `/goal` so the
checklist is real, tracked execution state:

- New tool **`update_goal_plan`** — the model sends the *full* list of steps
  (`step` + `status` ∈ `pending`/`in_progress`/`completed`), at most one
  `in_progress`. It's the model's **first action** on a fresh goal.
- The plan lives in `GoalState.plan`, persisted as branch-aware session
  snapshots + the JSON mirror (same machinery as the rest of the state).
- Progress is rendered everywhere: footer (`plan 2/5`), `/goal status`, the
  per-turn continuation nudges (with `[ ]`/`[~]`/`[x]` glyphs), and the
  transcript entry renderer.
- **`update_goal({complete})` is refused while any step is `pending` or
  `in_progress`** — finish or drop them first (Codex's "no dangling items"
  discipline). The user's `/goal complete` still forces it.
- Legacy snapshots without `plan` are normalized to `[]` on load, so old
  sessions keep working.

Verified end-to-end: on `/goal Create a file ./out.txt … then verify`, the
model calls `update_goal_plan` to decompose into 3 steps, flips each to
`completed` as it verifies them, then completes — with the full checklist
preserved in the final goal state.

---

## 1. Background: how pi's agent loop actually works

Pi's vanilla loop has exactly one decision point, and it lives in the model:

```
user prompt → before_agent_start → agent_start
  ┌─ turn loop (repeats WHILE the LLM calls tools) ─┐
  │  turn_start → context → LLM → tool_call/result → turn_end
  └──────────────────────────────────────────────────┘
  model replies with NO tool calls  →  agent_end → agent_settled → idle
```

- **"Return the final answer" = the model stops calling tools.** A text-only
  reply *is* the done signal; there is no separate completion event.
- **"Spawn another turn" = automatic.** Each tool call produces results that
  are fed back, starting another turn. The model chains turns until it talks
  instead of tooling.

A goal extension **hijacks that stop condition**: the model still ends its
turn by talking, but the extension decides at `agent_end` whether to queue
more work. Stop shifts from "model is done talking" to "goal is no longer
`active`" — ended by `update_goal(complete)`, user pause, budget wall,
continuation cap, or stall detection.

## 2. Final architecture

| Concern | Pi hook / API |
|---|---|
| `/goal` parsing; goal-starting input becomes a real prompt | `input` event → `transform` |
| Goal protocol + progress in system prompt (survives compaction) | `before_agent_start` |
| Wall-clock, per-cycle buffers | `agent_start` |
| Tool call/output recording for stall fingerprints | `tool_execution_start/end` |
| Near-live token accounting; mid-cycle budget enforce (90% steer, 100% abort) | `turn_end` |
| **The loop**: account cycle → queue hidden continuation | `agent_end` + `sendMessage(display:false, deliverAs:"followUp")` |
| Branch-aware state rebuild | `session_start`, `session_tree` |
| Compaction survival (re-snapshot) | `session_compact` |
| Flush | `session_shutdown` |

Stop conditions evaluated per `agent_end`, in order: inactive → aborted/errored
run → model declared `BLOCKED:` → user has queued messages → continuation cap →
budget wall → budget wrap-up mode → stall (nudge, then pause) → **continue**.

---

## 3. The five wrong assumptions (the point of this repo)

### ❌ #1 "`agent_settled` is a safer continuation trigger than `agent_end`"

**Why it seemed right:** The docs say `agent_end` fires when a run ends "but
Pi may still auto-retry, auto-compact and retry, or continue with queued
follow-up messages," while `agent_settled` means truly done. Queueing at
`agent_end` looked racy; `agent_settled` looked like exactly-once semantics.

**What's actually true:** pi *explicitly* supports queueing from `agent_end`.
In `dist/core/agent-session.js`:

```js
// The agent loop drains both queues before emitting agent_end. Any messages
// here were queued by agent_end extension handlers and need a continuation.
return this.agent.hasQueuedMessages();
```

A message queued at `agent_end` → `_handlePostAgentRun()` returns true →
`agent.continue()` → the current run **extends in place**, inside the original
`prompt()` call. The imagined race is handled by the queue drain itself, plus
a trivial idempotency flag on our side.

Meanwhile `agent_settled` fires when the agent is **idle**, and a continuation
there takes the `triggerTurn` path — a *detached* run (see #2). The "safer"
hook was the broken one.

**Pivot:** all continuation logic moved to `agent_end` with
`deliverAs: "followUp"`. `agent_settled` is not used at all. (Bonus: user
steering queued mid-run is drained into the same run before `agent_end`, so
the loop resumes naturally after user input — no fallback needed. And nothing
revives the goal after the user hits Escape, which a settled-time nudge would
have done. Less code, better behavior.)

### ❌ #2 "`sendMessage(triggerTurn)` safely starts a new run from anywhere"

**Why it seemed right:** The docs show `pi.sendMessage({...}, {triggerTurn:
true, deliverAs: "followUp"})` and other extensions use it.

**What's actually true:** two undocumented behaviors combine into a trap.

1. The extension loader's `sendMessage` (`dist/core/extensions/loader.js`)
   is **fire-and-forget** — it calls `runtime.sendMessage(...)` without
   awaiting or returning the promise. Your extension cannot wait on the run
   it starts.
2. `sendCustomMessage` (`dist/core/agent-session.js`) is state-dependent:

   ```js
   if (options?.deliverAs === "nextTurn")      → push to nextTurn queue
   else if (this.isStreaming)                   → agent.followUp() / agent.steer()   // in-place, safe
   else if (options?.triggerTurn)               → await this._runAgentPrompt(msg)     // FLOATING run
   else                                         → append to state, no turn
   ```

   The floating run only works if the session outlives it. **Print/json modes
   run exactly one `prompt()` and then tear down** (`dist/modes/print-mode.js`:
   `finally { await disposeRuntime(); }`). Sequence of the failure:

   - command handler calls `sendMessage(triggerTurn)` → floating run starts
     (we saw `agent_start` fire)
   - handler returns instantly → `prompt()` returns → print mode disposes:
     `agent.abort()` **and** `extensionRunner.invalidate(...)`
   - floating run dies; when its `agent_settled` fires, our handler touches
     the invalidated ctx → *"This extension ctx is stale after session
     replacement or reload."*

   Every `pi.*` action and every `ctx.*` getter is guarded by
   `assertActive()` (`runner.js`); after `dispose()` they all throw.

**Pivot:** never start detached runs. Continuation rides the `agent_end` →
followUp path (#1), which print mode waits on because it extends the *current*
`prompt()` call. Initiation uses the `input` event (#3).

### ❌ #3 "A registered `/goal` command can kick off the work"

**Why it seemed right:** commands are the natural UX for `/goal pause` etc.

**What's actually true:** a registered command **consumes** the prompt
(`_tryExecuteExtensionCommand` returns `true`; no prompt is sent to the
agent). So from a command, the only way to start work is a floating
`sendMessage` — broken in print/json per #2. There is no command-side fix.

**Pivot:** don't register a command at all. Handle `/goal ...` on the `input`
event:

- state-only subcommands (`status`, `pause`, `clear`, `complete`) → mutate +
  `notify` → return `{ action: "handled" }` (no agent turn);
- goal-starting input (`set`, `start`, `resume`) → mutate → return
  `{ action: "transform", text: shortKickoff }` — the input becomes a **real
  user prompt**, so the run starts inside pi's normal pipeline in every mode.

Trade-off: lose `/goal` autocomplete in the editor. Gain: one code path for
interactive, rpc, print, and json; zero floating runs anywhere. The full
operating protocol rides in the system prompt (injected at
`before_agent_start`), so the visible kickoff message stays one short block.

### ❌ #4 "Cycle-level (`agent_end`) accounting is good enough"

**Why it seemed right:** `agent_end` is the only event carrying the run's
messages; summing assistant usage there is simple and correct *in total*.

**What's actually true:** anything mid-cycle reads stale counters. Our first
successful run ended with the model reporting **"0 tokens · 0 runs · 0s"** —
`update_goal` generated the completion report inside the tool call, before
`agent_end` had accounted that cycle.

**Pivot:** token accounting moved to `turn_end` (each turn's assistant
message carries its own usage). This mirrors Codex, which tracks usage via a
per-turn event bus. The exact final report is delivered at `agent_end` via
`notify` + the transcript snapshot instead of being baked into the tool
result.

### ❌ #5 "Budget enforcement at cycle boundaries suffices"

**Why it seemed right:** didn't think about it, honestly — the check was at
`agent_end` next to the other stops.

**What's actually true:** a single long cycle burns unlimited tokens. Test: a
10,000-word essay task with `--budget 9000` was killed by our own shell
`timeout` at **15,694 tokens** — mid-cycle, with the budget check never
reached. (Red herring worth knowing: pi exits `0` on SIGTERM, so the kill
looked like a clean exit until we read the session JSONL.)

**Pivot:** since accounting is now at `turn_end`, enforce there too:
≥90% → hidden `steer` message (delivers before the next LLM call: "wrap up
now"); ≥100% → transition to `budget_limited` + `ctx.abort()` at a clean turn
boundary. Verified live: aborted at 12613/12000 with all work preserved.

**Review follow-up:** once the 90% steer fires, `agent_end` must not send a
contradictory "keep working!" continuation — budget-warned goals get wrap-up
nudges instead (counted against the continuation cap).

---

## 4. Design decisions that were right first try

- **Model/tool asymmetry (Codex-style):** the model can `create_goal` (only on
  explicit request) and `update_goal(complete)` — never pause/resume/clear.
  Those belong to the user or the system.
- **Branch-aware persistence:** state snapshots as custom session entries;
  `/tree` and `/fork` see the goal state of that point in history (something
  Codex's SQLite-per-thread can't do). A JSON mirror covers
  compaction/crash recovery; on fresh load the newer of the two wins.
- **`BLOCKED:` escape hatch:** the model can't pause, so a sanctioned
  `BLOCKED: <reason>` final message auto-pauses the goal for the user.
- **Stall detection:** fingerprint each cycle (hash of tool calls + hash of
  outputs). Repeat both twice → anti-stall nudge; again → auto-pause.
  Validated negatively in tests: identical calls with *different* outputs
  (growing file) correctly did **not** stall.
- **Two-layer prompting:** persistent system-prompt block (survives
  compaction) for "a goal exists and here's the protocol"; hidden per-cycle
  nudges for the audit checklist.

## 5. Testing strategy that made this debuggable

- **Print mode as a harness:** `pi --no-extensions -e ./index.ts -p "/goal …"`
  isolates one extension, needs no TUI, and exercises the strictest mode
  (one-shot teardown caught our biggest bug).
- **State verification without UI:** the JSON mirror
  (`<sessionDir>/extensions/goal/<sessionId>.json`) and the session JSONL
  (`~/.pi/agent/sessions/<cwd-slug>/`) show exactly what persisted.
- **Typecheck against real types:** `tsc --noEmit` with `node_modules`
  symlinked from the global pi install (`@types/node` must be installed
  separately — pi ships without it).
- **When something throws, read `dist/`.** Every root cause in this project
  was found in `loader.js`, `runner.js`, `agent-session.js`, or
  `pi-agent-core/dist/agent.js` within minutes of grepping. The docs describe
  API contracts; the dist describes runtime semantics. For lifecycle work,
  you need the second.

## 6. Test matrix (all live runs)

| Scenario | Result |
|---|---|
| Happy path (create file → verify → `update_goal`) | completes, loop stops cleanly |
| `BLOCKED:` hatch ("ask the user their favorite color") | auto-pause with reason |
| Budget wall (`--budget 12000`) | mid-cycle abort at 12613 → `budget_limited`, work preserved |
| Continuation cap (`--max-turns 3`) | exactly 1 kickoff + 3 continuations = 4 runs → paused |
| Session resume + `status`/`clear` | state reconstructed, mirror cleared |
| Stall detector on non-stalled loop | correctly silent (outputs differed) |

## 7. Repo layout

```
extension/                 the working extension (drop into ~/.pi/agent/extensions/goal/)
  index.ts                 hook wiring
  runtime.ts               state machine, accounting, the loop
  input.ts                 /goal via the input event (not a command — see #3)
  tools.ts                 model-facing tools (create/update/get)
  prompts.ts               system block + nudge/kickoff prompts
  state.ts                 branch-aware entries + file mirror
  stall.ts                 cycle fingerprinting + stall detection
  accounting.ts            message/usage helpers
  ui.ts                    footer status, transcript renderer, formatting
  types.ts                 types + tuning constants
docs/
  pi-extension-mechanics.md  the reusable internals reference (the "gold")
```

## Try it

```bash
cp -r extension ~/.pi/agent/extensions/goal
pi            # then: /goal Fix the failing tests --budget 200000
pi -p "/goal Migrate the config loader --max-turns 15"   # works in print too
```

Pi itself is MIT-licensed (`@earendil-works/pi-coding-agent`); internals
quoted here are small excerpts for documentation purposes.
