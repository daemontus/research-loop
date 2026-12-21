# Compaction (ticket 26)

Every Agent compacts its context before a model request whose context is over
its **budget**. A **Compaction strategy** is a pure transform from messages, a
budget and an optional compaction model to messages; the strategy and the
compaction model are chosen **per Slot** at launch; every compaction is logged
with its strategy, the token estimates before and after and its cost, and the
log is on the agent page.

The architecture is fixed by
[ADR-0011](../adr/0011-compaction-is-a-pure-transform-before-each-request.md).
This guide is the contract a strategy author (tickets 27–29) keeps, and the
rules a test uses.

## The seam

```ts
// src/compaction/types.ts
type CompactionStrategy = (
  messages: readonly Message[],   // what the request would carry: system prompt, then the conversation
  budget: ContextBudget,          // the Agent's budget, from its model's metadata
  compactionModel?: CompactionModel,
) => CompactionResult | Promise<CompactionResult>;

interface CompactionResult {
  messages: Message[];   // what the request carries instead
  notes?: string;        // one line for the compaction log; never sent to a model
}
```

A compaction model (tickets 27–29) is a small handle, not a Provider:

```ts
interface CompactionModel {
  readonly providerId: string;   // e.g. `faux`
  readonly modelId: string;      // e.g. `m1`
  readonly spec: string;         // the model string the Slot named, e.g. `faux/m1`
  complete(
    request: { systemPrompt?: string; messages: readonly Message[]; maxOutputTokens?: number },
    options?: { signal?: AbortSignal },
  ): Promise<{ text: string; usage: TokenCounts }>;
}
```

`src/compaction/index.ts` is the one import: the seam types, the budget and
counting helpers, the truncation strategy and its constants, the registry and
the Factory-side provider.

### What a strategy must keep

1. **Purity.** No mutation of the messages or the array (the tests deep-freeze
   them), no clock, no filesystem, no network, no randomness. The same input
   gives the same output — every run, every test. The compaction model handle
   is the only way out.
2. **The bootstrap is kept.** The **bootstrap** is every message before the
   first assistant message: the Agent's system prompt and the Session's opening.
   Those messages come back first and unchanged.
3. **Tool calls and their results stay paired.** Every `toolCall` block of an
   assistant message has its `toolResult` in the result, and no `toolResult`
   answers a call that is gone. Several calls in one message are normal (ticket
   23 runs them in parallel). `repairPairing` in `src/compaction/truncate.ts`
   is a ready-made final pass.
4. **Fit the budget.** `estimateMessagesTokens(result.messages) <=
   budget.promptBudget`. A budget too small for the bootstrap and the last
   assistant turn cannot be met: keep those two and say so (`notes`).
5. **Say what you did** in `notes` (one short line: what was dropped,
   summarised or kept). It goes to the compaction log and the agent page.

### The budget and the counting rule

One function each, in `src/compaction/tokens.ts`:

- `estimateMessageTokens(message)` = `ceil(JSON.stringify(message).length / 4)`;
  `estimateMessagesTokens(list)` = their sum. It is deliberately a
  character-based estimate: it does not depend on what a Provider reported, so
  the trigger, the strategy and a test compute the same numbers.
- `contextBudgetFor({ contextWindow, maxTokens })`:
  `outputReserve = min(maxTokens, floor(contextWindow / 4))` and
  `promptBudget = contextWindow - outputReserve`. Missing or non-positive
  metadata falls back to pi-ai's faux defaults (128 000 / 16 384). The budget
  is never negative.
- `needsCompaction(tokens, budget)` — `tokens > budget.promptBudget`. Exactly at
  the budget is **not** over it; one token over is.

`contextWindow` and `maxTokens` are the model's effective metadata (ticket 05:
the Operator's overrides win). A strategy may read `contextWindow` and
`maxOutputTokens` for its own thresholds (threshold summary's "X% of the
window"), but the number the framework checks is `promptBudget`.

### When a compaction runs

In the `AgentRuntime`'s `streamFn`, **after** the before-request gate (pause,
Provider limits) and **before** the model request:

- the estimate of the context the request would carry is compared with
  `promptBudget`; at or under it, nothing happens and the strategy is not even
  called;
- over it, the Slot's strategy runs **once** — never in a loop. Whatever it
  returns is what the request carries, even when that is still over the budget
  (`overBudget: true` in the record). The next request starts from the Agent's
  full transcript again;
- a strategy that throws is logged and the request goes out uncompacted: a
  compaction never fails a Session.

## Per Slot at launch

`POST /api/sessions` → `bindings.<slot>.compaction`:

```json
{ "bindings": { "worker": { "definition": "worker",
    "compaction": { "strategy": "truncation", "model": "faux/m1" } } } }
```

- `strategy` — a name `GET /api/compaction-strategies` lists. Omitted: the
  default, `truncation`. A name nothing registered is `400
  unknown_compaction_strategy` before anything exists.
- `model` — the **compaction model**, `<provider>/<model>`, a model of any
  configured Provider. Omitted: none. A strategy that declares `requiresModel`
  and has none is `400 compaction_model_required`. A model string that does not
  resolve is the same error an Agent's model gives (`400 unsupported_model`,
  `400 provider_not_configured`).
- The resolved pair is persisted on the Session's bindings
  (`bindings[].compaction = { strategy, model|null }`), so it survives a
  restart and is part of the Session record. A child Workflow's Slot compacts
  the way the Session's binding for the same Slot id (or else the same Role)
  does; a child Slot with neither truncates.
- A compaction model on the **faux** Provider gets the script key
  `<slot>:compaction` (`agents["worker:compaction"]`), never the Agent's own
  turns.

Tiers do not override compaction.

## The compaction log

`GET /api/sessions/{id}/agents/{slot}/compactions` → `{ "compactions":
[Compaction] }`, oldest first. One `Compaction`:

| field | meaning |
| --- | --- |
| `id` | deterministic: `cmp_<sessionId>_<slot>_<seq>` |
| `sessionId`, `agentId`, `slot` | the Agent (a Slot id, or `<subagentId>.<slot>`) |
| `seq` | the compaction's ordinal for this Agent: 1, 2, 3 … |
| `at` | when it ran |
| `request` | the ordinal of the model request in the Agent's conversation that triggered it |
| `strategy` | the strategy's name |
| `tokensBefore`, `tokensAfter` | `estimateMessagesTokens` of the context before, and of what was sent |
| `budget` | the `promptBudget` that was exceeded |
| `overBudget` | true when the result was still over the budget: the request went out anyway |
| `compactionModel` | the compaction model the Slot named, or null |
| `costMicros` | the estimated cost of the compaction model's calls in micro-USD; null when no model was called or it was unpriced |
| `usageKey` | the base of the usage records those calls were made under, or null |
| `notes` | the strategy's own line |

The same record is published as a **`compaction` event** (`{ kind:
"compaction", sessionId, slot, compaction }`) to the Agent's `transcript` view
(the agent page's Compaction panel), its Session's `session` view and the
`overview` — matched like `job.updated`.

A compaction model's calls are usage rows under
`aux:compaction:<session>:<slot>:<seq>:<call>`: they roll up into the Session's
usage and cost (ticket 13) and count towards its token budget (ticket 22). The
key is deterministic, so a retried compaction after a crash lands on the same
row and is not billed twice. One unpriced call makes the compaction's cost null,
like an unpriced request in the usage rollups.

## The registry and registering a strategy

```ts
// FactoryOptions (src/sessions/manager.ts)
compactionStrategies?: readonly CompactionStrategyEntry[];
```

```ts
const entry: CompactionStrategyEntry = {
  name: "threshold-summary",          // [a-z][a-z0-9-]{0,31}, unique
  description: "one line for the API and the launch form",
  requiresModel: true,                // a Slot using it must name a compaction model
  run: async (messages, budget, model) => {
    // ... pure transform ...
    return { messages, notes: "summarised the oldest 30%" };
  },
};
```

`defaultCompactionRegistry(extra)` — what the Factory builds — registers
`truncation` first and then whatever a test or a later ticket hands in. The
daemon passes nothing, so a Slot may only name `truncation`; tickets 27–29
register theirs where the Factory is constructed and add the name to
`PLANNED_COMPACTION_STRATEGIES`'s place in the docs. `GET
/api/compaction-strategies` reports what is registered, with `default`.

## Testing a strategy (seam 3)

`test/helpers/compaction.ts` is the shared helper:

```ts
const result = await expectCompaction(strategy, {
  messages,        // the fixture: system prompt, opening, turns
  budget,          // contextBudgetFor({ contextWindow, maxTokens })
  model,           // new FauxCompactionModel(["a summary"]) when it needs one
  expectFits: true,  // false when the fixture's bootstrap is over the budget
  twice: true,       // false when the model's script can only be read once
});
```

`expectCompaction` deep-freezes the input, runs the strategy, and asserts the
invariants of the seam: the input is untouched, the bootstrap is kept first and
unchanged, `pairingProblems(result.messages)` is empty (calls ↔ results, one
result per call), the estimate fits `budget.promptBudget` and a second run
gives the same output. `FauxCompactionModel` implements `CompactionModel` from a
script of texts and counts its calls, so a strategy that compacts with a model
is tested with no Provider, no daemon and no network.

## The `truncation` strategy (the default)

v1's heuristics, ported from `v1/agent/lib/context-compaction.mjs`:

1. every tool result's body becomes `TOOL_OUTPUT_OMITTED`, except the results of
   the **most recent assistant turn**, which are kept and clipped to
   `RECENT_TOOL_RESULT_MAX_CHARS` (8000 characters);
2. long strings inside tool-call arguments are cut at `MAX_TOOL_ARG_STRING`
   (500 characters) with `TOOL_ARGS_OMITTED` appended;
3. an earlier compaction note is shrunk to its marker line;
4. thinking is dropped from every session older than the previous one (after
   the last compaction marker);
5. the oldest messages are dropped until the estimate fits, keeping the
   bootstrap and the last assistant turn, and never letting the kept tail start
   with an orphaned tool result; a note (`MESSAGES_DROPPED_PREFIX`) says how
   many went;
6. `repairPairing` as a last pass.

Two differences from v1: the budget is in tokens (one rule, above) and the
compaction note lives in the transformed request only, never in the transcript
— so a v2 compaction's input is the full transcript, there is never a marker in
it, and rule 4 drops nothing (the whole history is "the previous session").
