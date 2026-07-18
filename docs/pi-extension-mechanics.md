# pi extension mechanics — the runtime semantics the docs don't spell out

A reference for anyone writing lifecycle-heavy pi extensions (loops,
automation, multi-run workflows). Each entry was verified against pi's
compiled source (`@earendil-works/pi-coding-agent` v0.80.x `dist/`) — the
docs describe API contracts; this document describes what actually happens at
runtime. Small excerpts quoted under pi's MIT license.

---

## 1. `pi.sendMessage()` is fire-and-forget

`dist/core/extensions/loader.js`:

```js
sendMessage(message, options) {
    runtime.assertActive();
    runtime.sendMessage(message, options);   // not awaited, not returned
},
```

You cannot `await` the run a message triggers. Design handlers to be
re-entrant and stateless w.r.t. the run they kick off.

## 2. `sendCustomMessage` behavior matrix

`dist/core/agent-session.js` — delivery depends on **agent state**, not just
your options:

| Condition | Path | Effect |
|---|---|---|
| `deliverAs: "nextTurn"` | `_pendingNextTurnMessages.push()` | consumed by the next prompt |
| streaming + `followUp` | `agent.followUp(msg)` | queued; drained when the model has no more tool calls — **extends the current run in place** |
| streaming + `steer` | `agent.steer(msg)` | delivered after the current turn's tool calls, before the next LLM call |
| **idle + `triggerTurn`** | `await _runAgentPrompt(msg)` | **detached run, floating promise** |
| idle, no trigger | append to state only | no turn |

**Rule:** if the agent might be idle, `sendMessage` starts a detached run
that your caller cannot await and that one-shot modes will abort (§3).
Prefer paths that keep work inside an active run.

## 3. Mode lifecycles

- **Interactive / rpc:** the session lives indefinitely. Detached runs are
  fine — nothing tears down mid-run.
- **print / json:** `print-mode.js` is literally

  ```js
  await session.prompt(initialMessage);
  for (const m of messages) await session.prompt(m);
  ...
  finally { await disposeRuntime(); }
  ```

  When `prompt()` returns, the session is disposed: `agent.abort()` plus
  `extensionRunner.invalidate()`. Any detached run still in flight is killed,
  and its completion events fire against an invalidated runner (§4).

  Implication: in print/json, **all work must live inside the original
  `prompt()` call** — via followUp/steer queueing while streaming (§5), or by
  transforming `input` into a real prompt (§7).

## 4. Stale ctx: what invalidation actually means

`dispose()` calls `extensionRunner.invalidate(msg)`. Afterwards, **every**
`pi.*` action and **every** `ctx.*` property getter throws
(`runner.js: assertActive()` guards everything, including `ctx.hasUI`,
`ctx.sessionManager`, `ctx.hasPendingMessages()`).

Session replacement (`/new`, `/resume`, `/fork`, `/reload`) follows:
`session_shutdown` is emitted **before** disposal (`teardownCurrent`), so
shutdown handlers still get a valid ctx — but anything you captured earlier
(old `pi`, old `ctx`, old `sessionManager`) is dead. Per pi's docs: after
replacement, only use the `ctx` from `withSession`.

Handler errors are caught by the runner's `emit()` and surfaced as
`Extension error (<path>): <message>` — the event name and stack are attached
but **not printed by default** (`print-mode.js` logs only `err.error`). When
debugging, wrap your own handlers in try/catch and log `err.stack` yourself.

## 5. The sanctioned continuation path (how to loop an agent)

`_runAgentPrompt` (`agent-session.js`):

```js
await this.agent.prompt(messages);
while (await this._handlePostAgentRun()) {
    await this.agent.continue();
}
```

`_handlePostAgentRun`, in order:

1. retryable error? → retry (returns true)
2. auto-compaction needed? → compact + retry (returns true)
3. **`return this.agent.hasQueuedMessages()`** with the comment:

   > The agent loop drains both queues before emitting agent_end. Any
   > messages here were queued by agent_end extension handlers and need a
   > continuation.

`agent.continue()` (`pi-agent-core/dist/agent.js`) drains steering first,
then followUps, and starts a fresh run lifecycle — so `agent_start` and
`agent_end` fire **per continuation cycle**, giving you a clean per-cycle
cadence for accounting and decisions.

**Canonical autonomous loop:**

```ts
pi.on("agent_end", async (event, ctx) => {
  // account event.messages (usage is per assistant message)
  if (shouldContinue()) {
    pi.sendMessage(
      { customType: "my-nudge", content: prompt, display: false },
      { deliverAs: "followUp" },        // queued while still streaming
    );
  }
});
```

Guard with `ctx.hasPendingMessages()` (don't compete with the user) and your
own idempotency flag (one nudge per cycle).

## 6. Stop conditions: reading a run's outcome

At `agent_end`, inspect `event.messages`:

- last assistant `stopReason`: `"aborted"` (user Escape) and `"error"` are
  the halt signals — never loop those runs. Pi's own retry handles transient
  errors before your decision matters.
- token usage lives on each assistant message: `usage.input/output/
  cacheRead/cacheWrite/totalTokens`. Sum across messages for the run total —
  or account per `turn_end` (each turn's assistant message carries its own
  usage) for near-live counters that mid-run tool calls can read.
- `turn_end` is also the right place for **mid-cycle enforcement**: it's a
  clean boundary (tool calls complete, next LLM call not yet made), and
  `ctx.abort()` there aborts gracefully.

## 7. `input` event vs `registerCommand`

Processing order for user text:

1. extension commands (`/cmd`) — if matched, handler runs, **input event is
   skipped, no prompt is sent**
2. `input` event — can `continue` / `transform` / `handled`
3. skill (`/skill:name`) and template expansion
4. agent processing

Consequences:

- A command can never start a "normal" prompt run — only detached
  `sendMessage` runs (§2). Fine interactively, fatal in print/json.
- An `input` handler that returns `{ action: "transform", text }` turns the
  user's text into a real prompt in **all modes**. This is the only way to
  make `/myverb <task>` start autonomous work that survives print mode.
- Cost: no slash-command autocomplete/registration. Mitigate by keeping the
  transformed text short and moving verbose instructions into the system
  prompt via `before_agent_start`.
- Watch your match: `text === "/goal" || text.startsWith("/goal ")` — don't
  eat `/goalkeeper`.

## 8. State persistence that respects pi's branching sessions

- `pi.appendEntry(customType, data)` writes a custom entry into the session
  **tree**. Entries do not enter LLM context; pair with
  `pi.registerEntryRenderer()` for transcript display.
- Reconstruct by scanning `ctx.sessionManager.getBranch()` and taking the
  newest snapshot — automatically correct at any `/tree` point or `/fork`.
- Custom entries can be folded by compaction: also write a JSON file mirror
  (keyed by `sessionManager.getSessionId()`, under
  `getSessionDir()` or a `$PI_CODING_AGENT_DIR` fallback), and re-snapshot on
  `session_compact`. On fresh loads take the newer of branch/file by
  `updatedAt`; on `session_tree` trust the branch only (navigating to a
  pre-state point must not resurrect state from disk).
- Deep-copy snapshots (`JSON.parse(JSON.stringify(state))`) so entries never
  alias mutable in-memory state.

## 9. Event cheatsheet for lifecycle extensions

| Event | Fires | Notes |
|---|---|---|
| `input` | user input, before expansion | transform / handled / continue |
| `before_agent_start` | each prompt, pre-run | inject message and/or extend `systemPrompt` |
| `agent_start` | run/cycle start | also per `agent.continue()` cycle |
| `turn_start` / `turn_end` | per LLM response + tools | `turn_end`: `message`, `toolResults` — per-turn usage, mid-cycle enforce point |
| `tool_execution_start/end` | per tool call | args (`start`), result + `isError` (`end`) — fingerprinting/logging |
| `tool_call` | pre-execution | can block; `input` mutable |
| `tool_result` | post-execution | can modify result (middleware chain) |
| `agent_end` | run/cycle end | has `messages`; **queue continuations here** |
| `agent_settled` | fully idle (no retry/compact/queue) | status integrations; NOT for continuation |
| `session_compact` | after compaction | re-snapshot state |
| `session_shutdown` | before teardown | ctx still valid |
| `session_start` / `session_tree` | load / navigate | reconstruct state |

## 10. Debugging toolkit

- `pi --no-extensions -e ./my-ext/index.ts -p "..."` — isolated load, strictest mode.
- `--mode json` — full session event stream on stdout (entries, agent_start, ...).
- `~/.pi/agent/sessions/<cwd-slug>/<id>.jsonl` — ground truth of what persisted.
- Wrap handlers in try/catch → append `err.stack` to a file (runner prints the message only).
- Typecheck: `tsc --noEmit` with `node_modules` symlinked from the global pi
  install + `npm i @types/node` separately (pi ships without it).
- Grep `dist/` — it is readable, well-commented JS. Every answer in this
  document came from `loader.js`, `runner.js`, `agent-session.js`,
  `agent-session-runtime.js`, `print-mode.js`, and `pi-agent-core/dist/agent.js`.
