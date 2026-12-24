# Compaction is a pure transform asked for before every model request

Ticket 26 adds the **Compaction framework**: SPEC "Compaction" fixes the
interface ("a strategy is a pure transform, `(messages, budget,
compactionModel?) → messages`. The strategy is chosen per slot, and the
compaction model can be on any provider"), the four strategies (truncation,
threshold summary, triage walk, handoff restart) and that "each compaction is
logged with its strategy, the token counts before and after, and the cost". The
Implementation Decisions say the pi hooks `transformContext`, `prepareRequest`
and `prepareNextTurn` "host compaction".

This ADR fixes **where** compaction runs, what a strategy may touch, and what a
compaction is allowed to change.

## Decision

- **A strategy is a pure function and the framework never loops it.**
  `CompactionStrategy = (messages, budget, compactionModel?, options?) =>
  { messages, notes? }` (`src/compaction/types.ts`). It reads its arguments
  and returns a new list; it does not mutate them, read the clock or the
  network, or reach outside the compaction model handle. The fourth argument —
  the strategy's resolved options, frozen, defaults filled in — was added
  additively by ticket 27 (`threshold-summary`'s X and N): a strategy declares
  its option specs (`CompactionOptionSpec`: name, description, default, min,
  max, whole numbers) on its registry entry, the launch validates a Slot's
  values (`400 invalid_compaction_option`), persists the effective record on
  the Slot's binding and the framework hands it to the strategy; a strategy
  keeps its options nowhere else, so one function serves every Slot. The
  framework calls it **at most once per model request**. If the result is still over the budget the request
  goes out anyway and the record says `overBudget: true`: a strategy is never
  run on its own output, so there is no compaction loop and no thrash.
- **Compaction changes what is sent, never what is recorded.** The transform
  runs in the `AgentRuntime` (the `streamFn` of `src/runtime/pi-agent-runtime.ts`)
  **after** the before-request gate and **before** the request: it replaces the
  context handed to `streamSimple` and touches nothing else. The Agent's
  messages, its JSONL transcript, `inspectPhase`, the wait/Job/child lookups,
  usage records, dedupe and recovery all keep reading the whole conversation.
  The one thing a compaction cannot change is the Agent's own history, so a
  Session's transcript is complete whatever its compaction strategy did.
- **The trigger, the budget and the test all use one counting rule.**
  `estimateMessagesTokens` (JSON characters of each message over four, rounded
  up) and `contextBudgetFor({contextWindow, maxTokens})`: `outputReserve =
  min(maxTokens, contextWindow / 4)`, `promptBudget = contextWindow -
  outputReserve`, and a request compacts when its estimate is **greater** than
  `promptBudget`. `contextWindow` and `maxTokens` are the model metadata the
  Factory already resolves (ticket 05), the Operator's overrides winning — so a
  test can pin the faux model's window through `PUT
  /api/providers/faux/models/m1` and get a deterministic threshold.
- **A compaction model is any Provider's model.** The Slot's binding names
  `<provider>/<model>`; the Factory resolves it with `resolveModel` — the same
  code path as an Agent's model, with its Provider limits and key — and hands
  the strategy a `CompactionModel` handle. Every call of that handle is recorded
  through `Factory.recordUsage` under a **deterministic** key,
  `aux:compaction:<session>:<slot>:<seq>:<call>`, so its cost rolls up into the
  Session's usage and (ticket 22) counts towards its token budget, and a
  retried request after a crash cannot bill twice. A strategy declares
  `requiresModel`, and a Slot that binds one without naming a compaction model
  is refused at launch.
- **The compaction log is durable and part of the record.** Migration 20 adds
  the `compactions` table: one row per compaction with its strategy, ordinal,
  the request that triggered it, the token estimates before and after, the
  budget, `overBudget`, the compaction model and its cost (micro-USD, null when
  no model was called or it was unpriced) and the base of the usage keys. Its id
  is deterministic (`cmp_<session>_<slot>_<seq>`), so `insertCompaction` is
  idempotent. The log is served by `GET
  /api/sessions/{id}/agents/{slot}/compactions`, published as a `compaction`
  event to the Agent's transcript view, its Session's view and the overview,
  and shown on the agent page — where R3 compares strategies with real numbers.

## Consequences

- Workflows stay unaware of compaction: no Workflow state, control tool or
  transcript entry changes. `AgentRuntime.open` gained one optional field
  (`compaction`), and the runtime only forwards what the Factory put there.
- The four strategies of the SPEC register in one `CompactionRegistry`
  (`truncation` and `threshold-summary` today; `triage-walk` and
  `handoff-restart` in tickets 28–29). `FactoryOptions.compactionStrategies`
  is the injection seam a test uses to register a strategy of its own; `GET
  /api/compaction-strategies` lists what is registered with each strategy's
  option specs, and is what the launch form offers.
- A strategy that needs a model can only rely on `CompactionModel.complete`:
  one conversation in, one text and its token counts out. Triage walk (ticket
  28) can put the whole session in the prefix it sends; it cannot keep
  provider-side state.
- Compaction is invisible to the Provider-limits seam: the Agent's own requests
  still hold the slot they were granted, and a compaction-model call is one more
  request of its own Provider through the same `limitedStream`.
- A paused or aborted Session compacts nothing (the gate runs first); a waiting
  Agent makes no request, so it compacts nothing and records no usage.
- Ticket 13's usage history keeps working: a compaction adds rows whose
  `request_key` starts `aux:compaction:`, and a purge removes them with the
  Session's other usage rows.
- Ticket 11's agent page has a Compaction panel; ticket 15 can notify on a
  compaction from the `compaction` event if a later ticket wants to.

## Amendment: truncation forgets gradually, and an overflow is recovered

- The `truncation` strategy emptied every tool result but the newest turn's as soon as
  the budget was crossed, and did so again on every later request. It now outlines the
  oldest interactions first, down to 60 % of the budget. Compaction is still recomputed
  for every request and never stored; the strategy replays the conversation's requests,
  so the prefix stays the same between two compactions.
- The estimate can be too low. When the Provider refuses a request because the context
  is too long, the runtime compacts once more against 70 % of the budget and repeats
  the request: the one case in which a request is compacted twice. Each compaction
  still starts from the full transcript, never from a strategy's own output.
