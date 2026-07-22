# goal — persistent Codex-style /goal workflows for pi

A goal is a durable objective the agent pursues autonomously across turns
until it is verifiably done — or until a safety stop fires. Inspired by
OpenAI Codex's `/goal`, rebuilt natively on pi's extension hooks (no core
changes), with a few extras Codex doesn't have (branch-aware state, stall
detection, mid-cycle budget enforcement).

## Usage

```
/goal <objective> [--budget N] [--max-turns N] [--replace]
/goal start | pause | resume | complete | clear | status
```

- `/goal Fix the failing integration tests --budget 200000` — set a goal and
  start working immediately (works in interactive, rpc, **and print modes**).
- `/goal status` — objective, status, progress, token/time accounting.
- `/goal pause` / `/goal resume` — user-controlled stops. Resume re-arms the
  continuation allowance and kicks the agent again.
- `/goal clear` — drop the goal entirely.

The model gets four tools (Codex-style intentional asymmetry):
`create_goal` (only on explicit user request), `update_goal_plan` (maintains
the tracked checklist), `update_goal` (complete only), `get_goal`. Pause/
resume/budget transitions are user- or system-controlled.

## Tracked checklist (Codex `update_plan`)

A goal carries a **tracked checklist** the model maintains with the
`update_goal_plan` tool. This is *active execution state*, not UI decoration
— it is what gets "checked by the run" and prevents the agent from drifting
off the objective.

- On a fresh goal the model's **first action** is to decompose the objective
  into 3–7 verifiable steps (`pending`/`in_progress`/`completed`).
- It sends the **full list** on every update (never a single-step patch),
  and **at most one step** may be `in_progress` at a time.
- As work proceeds it flips steps `in_progress → completed`, so the footer
  (`plan 2/5`), the `/goal status` output, the continuation nudges, and the
  transcript snapshots all reflect live progress.
- `update_goal({complete})` is **refused while any step is still `pending` or
  `in_progress`** — finish or drop them first. (The user's `/goal complete`
  bypasses this.) This is Codex's "no dangling items" discipline.

## How it works

| Mechanism | Pi hook |
|---|---|
| `/goal` parsing; goal-starting input becomes a real prompt | `input` (transform) |
| Goal protocol + live checklist + progress in the system prompt (survives compaction) | `before_agent_start` |
| Wall-clock start, per-cycle buffers | `agent_start` |
| Tool call/output recording for stall fingerprints | `tool_execution_start/end` |
| Near-live token accounting; mid-cycle budget enforce (90% steer warning, 100% abort) | `turn_end` |
| **The loop**: account cycle, then queue a hidden continuation that pi continues in place | `agent_end` + `sendMessage(display:false, deliverAs:"followUp")` |
| Branch-aware state rebuild | `session_start`, `session_tree` |
| Compaction survival (re-snapshot) | `session_compact` |
| Flush | `session_shutdown` |

Key design point: continuation rides pi's sanctioned `agent_end` → followUp
path (`agent.continue()` extends the current run), instead of starting a
detached run — this is what makes autonomous goals work in print/json mode.

## Stop conditions (evaluated every `agent_end`)

1. Model calls `update_goal({status:"complete"})` → done.
2. Run aborted/errored → never looped (respects Escape).
3. Model replies `BLOCKED: <reason>` (no tool calls) → paused with reason.
4. User has queued messages → user drives the next cycle.
5. Continuation cap (`--max-turns`, default 25) → paused.
6. Token budget (`--budget`) → `budget_limited`; mid-cycle abort at the wall.
7. Stall detected (identical calls + identical results twice, or two
   consecutive tool-less cycles) → anti-stall nudge; second stall → paused.

## Persistence

State snapshots are custom session entries (`goal-state`, rendered as a
one-line progress trail in the transcript), so `/tree` and `/fork` see the
goal state of that point in history. A JSON mirror under
`<sessionDir>/extensions/goal/` covers compaction/crash recovery.

## Tuning

Defaults live in `types.ts` (`DEFAULTS`): `maxContinuations: 25`,
`warnFraction: 0.9`, `maxStallWarnings: 2`, `fingerprintWindow: 8`,
`maxPlanSteps: 12`, `maxStepLength: 200`.

## Files

- `index.ts` — hook wiring
- `runtime.ts` — state machine, accounting, the loop
- `input.ts` — /goal parsing (input-event based, not a command — see why inside)
- `tools.ts` — model-facing tools (`create_goal`, `update_goal_plan`,
  `update_goal`, `get_goal`)
- `prompts.ts` — system block + nudge/kickoff prompts
- `state.ts` — branch-aware entries + file mirror
- `stall.ts` — run fingerprinting + stall detection
- `accounting.ts` — message/usage helpers
- `ui.ts` — footer status, transcript entry renderer, formatting
- `types.ts` — types + tuning constants
