# A handoff replaces the Agent's conversation; the transcript keeps the boundary

Ticket 29 adds the fourth **Compaction strategy** of the SPEC:

> **handoff restart**: the agent writes its own handoff note and continues in a
> fresh context. The new context contains the bootstrap, the note and the
> Session state.

ADR-0011 fixed compaction as a **pure transform asked for before each model
request**: it changes what one request carries, never what is recorded, and the
Agent's messages, its transcript, `inspectPhase`, the wait/Job/child lookups,
usage dedupe and recovery keep reading the whole conversation. Ticket 26's and
28's notes already recorded the consequence: `handoff-restart` "cannot be
expressed as a pure transform (it must replace the Agent's conversation, not
one request's) — it needs a new runtime decision".

This ADR is that decision.

## Decision

- **A strategy may declare that its result is a handoff.** `handoff-restart`
  declares `handoff: true` on its registry entry and returns, besides
  `messages`, a `handoff: { entries }`. The framework hands the runtime
  `{ messages, handoff: { id, entries } }` in the `CompactionOutcome`;
  `id` is the compaction record's id (`cmp_<session>_<slot>_<seq>`), so the
  transcript entries, the compaction row and the usage key of the note-writing
  call all name the same handoff. A strategy that returns no `handoff` is an
  ordinary one-request replacement, exactly as ADR-0011 says.
- **A handoff replaces the Agent's conversation, and keeps the transcript.**
  The runtime (`PiAgentConversation`) is the one component that owns both, so
  it does both, in the same step and only there:
  - the fresh context (`outcome.messages`) becomes `agent.state.messages`
    at once, so the request in flight and every later request of that
    conversation carry it;
  - the loop keeps a second copy of the conversation (pi's `currentContext`),
    which the runtime swaps for the fresh messages plus whatever the loop
    appended after the handoff point (`Agent`'s `prepareRequest` hook), so the
    answer and tool results of the handoff's own request survive into the next
    request of the same run;
  - the handoff's `entries` (the note, the Session state, the instruction to
    continue) go into the transcript through the ordinary `onMessage` path,
    marked with `handoffId` and their purposes (`handoff-note`,
    `handoff-state`, `handoff-continue`). **No line is ever removed**: the
    transcript stays append-only, the pre-handoff history is still in it, and
    `inspectPhase`, the `wait`/Job/child lookups, `consumed`, usage dedupe and
    every other whole-transcript reader keep working unchanged.
- **The boundary is durable and derivable from the transcript alone.** The
  last group of entries carrying one `handoffId` is the boundary; the bootstrap
  is every entry before the first assistant entry or the first handoff entry;
  the conversation a recovered Agent replays is the bootstrap, that group and
  everything after it (`replayedEntries` in `src/sessions/handoff-replay.ts`).
  Nothing else is stored: no side file, no new column, no schema migration.
  The compaction row is the log entry, not the boundary's source of truth.
  A Session with no handoff in its transcript replays in full, as before.
- **The note is written by the Agent's own model** unless the Slot's
  compaction binding names a compaction model of its own: the Factory resolves
  the Agent's model a second time as a `CompactionModel` handle (its faux
  script key is `<slot>:compaction`, exactly like a named compaction model),
  and every call of that handle is recorded under the deterministic usage key
  `aux:compaction:<session>:<slot>:<seq>:<call>` — so the note's cost is on the
  compaction row and counts towards the Session's token budget. A strategy
  declares this need with `handoff: true` on its entry; the Factory gives such
  a strategy the Agent-model handle and the Session state in its
  `CompactionRunContext`, and nothing else gets either. Launch resolution
  validates the note writer the same way it validates a named compaction model
  (`400 faux_script_invalid` when the script cannot serve it).
- **The Session state is the Factory's, not the strategy's.** `renderHandoffState`
  (`src/sessions/handoff-state.ts`) renders the Session record — the Workflow,
  the Session and its status, the Agent, the Plan, the Subagents, the usage and
  the token budget — into the deterministic text the fresh context carries. The
  strategy stays pure: it receives the rendered text in its
  `CompactionRunContext` (`sessionState`) and puts it in a marked message.
- **A handoff is still one compaction.** The trigger, the budget, the counting
  rule, the "at most once per request, never on its own output" rule and the
  `compactions` row are ADR-0011's, unchanged: `tokensBefore` is the context
  the request would have carried, `tokensAfter` the fresh context, and a fresh
  context still over `promptBudget` goes out with `overBudget: true` (the note
  and the state are clipped to their floors first, never the bootstrap).

## Consequences

- `CompactionStrategy` gained a fifth argument (`CompactionRunContext`),
  `CompactionResult` a `handoff` field, `CompactionOutcome` a `handoff` with an
  id, and `CompactionStrategyEntry` a `handoff` flag — all additive: the three
  earlier strategies are untouched and still pure one-request transforms.
- The transcript schema grew one optional field (`handoffId`) and three
  purposes. No store migration: `SCHEMA_VERSION` stays 21.
- What a recovered Agent replays is decided by `replayedEntries`, so its model
  context and its transcript can differ; everything that must see the whole
  conversation already reads `agent.entries`, not the replayed history.
- A Session ended by `handoff-restart` costs one extra model call per handoff
  (the note), on the Agent's own Provider and counted in its usage.
- The four SPEC strategies are now all registered by
  `defaultCompactionRegistry()`; `PLANNED_COMPACTION_STRATEGIES` is the list of
  what is registered rather than what is planned.
- R3's comparison harness replays a recorded transcript through all four
  strategies at seam 3; `handoff-restart` needs a scripted note-writing model
  and produces the fresh context instead of a compacted one.
