# Compaction (tickets 26–29)

Every Agent compacts its context before a model request whose context is over
its **budget**. A **Compaction strategy** is a pure transform from messages, a
budget, an optional compaction model and its own resolved options to messages;
the strategy, its options and the compaction model are chosen **per Slot** at
launch; every compaction is logged with its strategy, the token estimates
before and after and its cost, and the log is on the agent page. This build
ships all four strategies of the SPEC: `truncation` (the default),
`threshold-summary` (ticket 27), `triage-walk` (ticket 28) and
`handoff-restart` (ticket 29).

The architecture is fixed by
[ADR-0011](../adr/0011-compaction-is-a-pure-transform-before-each-request.md)
and, for the one strategy that is not a one-request replacement,
[ADR-0012](../adr/0012-a-handoff-replaces-the-agent-conversation.md). This
guide is the contract a strategy author keeps, and the rules a test uses.

## The seam

```ts
// src/compaction/types.ts
type CompactionStrategy = (
  messages: readonly Message[],   // what the request would carry: system prompt, then the conversation
  budget: ContextBudget,          // the Agent's budget, from its model's metadata
  compactionModel?: CompactionModel,
  options?: Readonly<Record<string, number>>,  // the strategy's resolved options (ticket 27), defaults filled in
  context?: CompactionRunContext, // what the framework knows about this run (ticket 29): the Session state
) => CompactionResult | Promise<CompactionResult>;

interface CompactionResult {
  messages: Message[];   // what the request carries instead
  notes?: string;        // one line for the compaction log; never sent to a model
  handoff?: CompactionHandoff;  // ticket 29: this result is a restart, not a one-request replacement
}

interface CompactionHandoff {              // what a handoff adds to the transcript (ticket 29)
  entries: readonly CompactionHandoffEntry[];
}
interface CompactionHandoffEntry {
  purpose: "handoff-note" | "handoff-state" | "handoff-continue";
  message: Message;
}

interface CompactionRunContext {           // ticket 29: the framework's, for a `handoff` strategy only
  sessionState?: string;                   // the Session state as `renderHandoffState` rendered it
}

interface CompactionOptionSpec {   // one option a strategy declares for its Slots (ticket 27)
  name: string;                    // [a-z][A-Za-z0-9]{0,31}, e.g. `thresholdPercent`
  description: string;             // one line for the API and the launch form
  default: number;                 // whole number inside [min, max]
  min: number;
  max: number;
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
6. **A handoff says so** (ticket 29). A strategy whose result is a **restart**
   — not a replacement for one request — declares `handoff: true` on its
   registry entry and returns a `handoff`. The framework then replaces the
   Agent's conversation with `messages` (ADR-0012), records `handoff.entries`
   in the transcript under the compaction record's id, and gives the strategy
   what a fresh context needs: the Agent's own model as the compaction-model
   handle when the Slot named none, and the Session state in its
   `CompactionRunContext`. **`handoff-restart` is the only such strategy**;
   every other strategy leaves `handoff` unset and treats its result as the
   messages of one request.
7. **Options are declared, resolved and read only from the fourth argument**
   (ticket 27). A strategy that takes options declares their specs on its
   registry entry (`options`); the launch validates the Slot's values
   (`400 invalid_compaction_option`), persists the **effective** record
   (defaults filled in) on the Slot's binding and the framework hands the
   strategy a frozen copy as its fourth argument. A strategy must not keep
   its options anywhere else: the same function serves every Slot. A strategy
   with no specs takes `{}` only.

### The budget and the counting rule

One function each, in `src/compaction/tokens.ts`:

- `estimateMessageTokens(message)` = `ceil(JSON.stringify(message).length / 4)`;
  `estimateMessagesTokens(list)` = their sum. It is deliberately a
  character-based estimate: it does not depend on what a Provider reported, so
  the trigger, the strategy and a test compute the same numbers. An image counts
  a flat `IMAGE_TOKENS` (1600), not the length of its base64.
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
  full transcript again — **unless the strategy handed the conversation off**
  (ticket 29): then the next request starts from the fresh context, because
  the framework replaced the Agent's conversation with it (see "The
  `handoff-restart` strategy" below);
- when the Provider answers that the context does not fit after all (the estimate
  was too low), the runtime compacts once more with `overflowed: true` in the
  request context, against 70 % of the budget, and repeats the request;
- a strategy that throws is logged and the request goes out uncompacted: a
  compaction never fails a Session.

## Per Slot at launch

`POST /api/sessions` → `bindings.<slot>.compaction`:

```json
{ "bindings": { "worker": { "definition": "worker",
    "compaction": { "strategy": "threshold-summary", "model": "faux/m1",
                    "options": { "thresholdPercent": 70, "oldestPercent": 25 } } } } }
```

- `strategy` — a name `GET /api/compaction-strategies` lists. Omitted: the
  default, `truncation`. A name nothing registered is `400
  unknown_compaction_strategy` before anything exists.
- `model` — the **compaction model**, `<provider>/<model>`, a model of any
  configured Provider. Omitted: none. A strategy that declares `requiresModel`
  and has none is `400 compaction_model_required`. A model string that does not
  resolve is the same error an Agent's model gives (`400 unsupported_model`,
  `400 provider_not_configured`). `handoff-restart` declares
  `requiresModel: false`: with no `model` its note writer is the Agent's own
  model, resolved at launch under the same `<slot>:compaction` script key
  (ticket 29), so a faux script without turns there is `faux_script_invalid`;
  a `model` on that binding overrides the writer.
- `options` — the strategy's own options, by name, whole numbers (ticket 27):
  the specs `GET /api/compaction-strategies` lists give each one's default,
  bounds and description (`threshold-summary` declares `thresholdPercent` 1–99
  default 80 and `oldestPercent` 1–99 default 50). An unknown name, a value
  outside its range or a non-whole number is `400 invalid_compaction_option`;
  a strategy that declares none takes no option (any name is that error); a
  value that is not a number at all is `400 invalid_request` (the schema).
  Omitted options get the strategy's defaults.
- Validation order is strategy name → options → required model → model
  resolution, all before anything exists.
- The resolved binding is persisted on the Session
  (`bindings[].compaction = { strategy, model|null, options }`), where
  `options` is the **effective** record — every declared option, the Slot's
  value or the default (`{}` for `truncation`) — so it survives a restart and
  a Session detail says exactly how each Slot compacts. A child Workflow's
  Slot compacts the way the Session's binding for the same Slot id (or else
  the same Role) does, options included; a child Slot with neither truncates.
- A compaction model on the **faux** Provider gets the script key
  `<slot>:compaction` (`agents["worker:compaction"]`), never the Agent's own
  turns (a child Agent's key uses its Agent key, e.g. `sa-1.critic:compaction`).
  A `handoff-restart` Slot's note writer — the Slot's compaction model, or the
  Agent's own model when it named none — uses that key too (ticket 29).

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
| `compactionModel` | the compaction model the Slot named, or null (a `handoff-restart` Slot that named none writes its note with the Agent's own model: `compactionModel` stays null and `notes` says which model wrote it) |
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
  options: [                          // the options a Slot may set (ticket 27); omit for none
    { name: "thresholdPercent", description: "X: …", default: 80, min: 1, max: 99 },
    { name: "oldestPercent", description: "N: …", default: 50, min: 1, max: 99 },
  ],
  run: async (messages, budget, model, options) => {
    // ... pure transform, reading only its arguments ...
    return { messages, notes: "summarised the oldest 25%" };
  },
};
```

Option specs are checked when the strategy registers (usable names, unique,
whole numbers, `min <= default <= max`). `resolveCompactionOptions(entry, raw)`
in `src/compaction/registry.ts` fills the defaults, refuses unknown names and
out-of-range values, and returns the effective record (`#resolveCompaction`
turns its error into `400 invalid_compaction_option`).

`defaultCompactionRegistry(extra)` — what the Factory builds — registers
`truncation` first, `threshold-summary` second, `triage-walk` third,
`handoff-restart` fourth and then whatever a test or a later ticket hands in.
The daemon passes nothing extra: the four built-ins are the production
registry, so a Slot may name any of them, and `PLANNED_COMPACTION_STRATEGIES`
lists exactly those four. A name nothing registered is `400
unknown_compaction_strategy`. `GET /api/compaction-strategies` reports what is
registered, with each strategy's option specs and `default`.

## Testing a strategy (seam 3)

`test/helpers/compaction.ts` is the shared helper:

```ts
const result = await expectCompaction(strategy, {
  messages,        // the fixture: system prompt, opening, turns
  budget,          // contextBudgetFor({ contextWindow, maxTokens })
  model,           // new FauxCompactionModel(["a summary"]) when it needs one
  options,         // the resolved options a Slot's binding would carry (ticket 27)
  context,         // the CompactionRunContext the framework would pass (ticket 29): { sessionState }
  expectFits: true,  // false when the fixture's bootstrap is over the budget
  twice: true,       // false when the model's script can only be read once
});
```

`expectCompaction` deep-freezes the input, the options and the context, runs
the strategy with `(messages, budget, model, options, context)`, and asserts
the invariants of the seam: the input is untouched, the bootstrap is kept
first and unchanged (for a result that carries a `handoff`, the Agent's own
bootstrap: what is before the first assistant message *minus* the previous
handoff's messages),
`pairingProblems(result.messages)` is empty (calls ↔ results, one result per
call), the estimate fits `budget.promptBudget` and a second run gives the same
output. `FauxCompactionModel` implements `CompactionModel` from a
script of texts and counts its calls, so a strategy that compacts with a model
is tested with no Provider, no daemon and no network.

## The `threshold-summary` strategy (ticket 27)

SPEC feature 85: "when the context reaches X% of the window, the oldest N% of
the history is summarised by the compaction model into one note". The strategy
is registered by `defaultCompactionRegistry` (the production registry), declares
`requiresModel: true` and two options, and is implemented in
`src/compaction/threshold-summary.ts`.

### X and N, precisely

| option | default | bounds | meaning |
| --- | --- | --- | --- |
| `thresholdPercent` (X) | 80 | 1–99 | a share of the model's **`contextWindow`** — not of `promptBudget` |
| `oldestPercent` (N) | 50 | 1–99 | a share of the **history**, counted in tokens from the oldest message |

- **X is a threshold on the estimated context.** With `tokens =
  estimateMessagesTokens(messages)` (the one counting rule), the strategy
  summarises iff `tokens * 100 >= contextWindow * X` — integer arithmetic, so
  the boundary is exact. Below it the strategy returns the input messages
  **unchanged** and makes **no** compaction-model call; its `notes` say
  "below the X% threshold (tokens of contextWindow tokens): the context was
  left unchanged". The framework's trigger is separate and unchanged: it asks
  a strategy only when `tokens > promptBudget`. A context over the budget but
  under X% (possible when X is above `promptBudget`'s share of the window) is
  therefore left unchanged and goes out with `overBudget: true`. The default
  X = 80 sits below the usual budget share (a quarter of the window is the
  reserve at most, so `promptBudget` is up to 75 % of the window when
  `maxTokens` is that large, and 87.2 % for pi-ai's 128 000 / 16 384 defaults).
- **N chooses the oldest part of the history.** The **history** is every
  message after the bootstrap (the messages before the first assistant
  message: the system prompt and the Session's opening). It is split into
  **interaction units**: an assistant message together with the tool-result
  messages that follow it — however many tool calls one turn made (ticket 23)
  — or any other single message (a nudge, a human message, a wake, an
  existing compaction note). The cut is the **smallest prefix of whole units
  whose token estimate reaches `ceil(N% of the history's estimate)`**, so at
  least N% of the history is summarised; the cut is rounded **up** to a whole
  interaction, which is what keeps pairing intact. The newest unit is always
  kept when the history has more than one, so a request never loses the turn
  the model is about to answer. The bootstrap is never summarised and never
  cut, and the kept newest part is passed through unchanged.

### What one compaction does

1. With `tokens * 100 >= contextWindow * X` and an assistant message in the
   context, the oldest units are handed to the Slot's compaction model
   exactly as they are — `complete({ systemPrompt: THRESHOLD_SUMMARY_PROMPT,
   messages: <the selected units, flattened> })`, **one call per compaction**,
   no `maxOutputTokens` (the compaction model's own output cap applies). The
   bootstrap is **not** part of that conversation. A context with only the
   bootstrap is returned unchanged with a note ("only the bootstrap is in the
   context: nothing to summarise yet") and no call.
2. The answer becomes **one summary note** — a `user` message with a single
   text block (so it can never be mistaken for a tool call or a result):
   `[compaction summary: the oldest N% of the history (M messages)]
<the
   model's text verbatim>`. It is inserted where the summarised segment was
   (right after the bootstrap). Its `timestamp` is the first summarised
   message's, never the clock, so the transform is deterministic.
3. The result (`bootstrap + note + newest units`) is measured by the one
   counting rule. If it fits `budget.promptBudget`, that is the result and the
   `notes` line is `summarised the oldest N% of the history (M messages) into
   one note`.
4. **If the summary result is still over `promptBudget`**, the `truncation`
   heuristics run on that result (in-process, **no second model call**):
   older tool results are stripped/clipped, long tool-call arguments cut, the
   oldest kept messages dropped until it fits, and pairing repaired. The notes
   line says `…, but still over the budget (tokens > promptBudget): <what the
   truncation did>`. A context too small to hold the bootstrap, the note and
   the last turn stays over the budget and the record says `overBudget: true`,
   exactly as truncation's impossible case does.

The strategy is pure: it mutates neither the messages nor their array nor its
options, and it is deterministic given the model's answer (the same input and
answer give the same output).

### Failure paths

- **No compaction model**: a direct call throws ("summarises with a compaction
  model, and the Slot named none"); at launch such a binding is already `400
  compaction_model_required`. Below X% the strategy needs no model and returns
  the input unchanged.
- **The compaction model throws** (a failed or aborted model request): the
  strategy lets it propagate, so the framework logs "the <slot> compaction with
  strategy threshold-summary failed, so the request goes out uncompacted" and
  sends the request with the full context; no compaction record and no usage
  row are written. A failed compaction never fails a Session.
- **Invalid options on a direct call** (out of range, non-whole, unknown name):
  the strategy throws before any model call; the launch already refuses them.

### The summary note and the truncation strategy

The note's header starts with `[compaction summary: `, **not** the truncation
marker `[context compaction `: `isCompactionMarker` is false for it, so the
truncation heuristics never shrink it to its first line (whether the fallback
of this strategy or a later request's compaction runs truncation over a
context with the note in it). `isThresholdSummaryNote(message)` recognises it.

## The `triage-walk` strategy (ticket 28)

SPEC feature 87: "the compaction model gets the whole session as a cached
prefix and returns a structured keep / keep-output / summarize (with
replacement text) / drop decision per interaction, for windows of about 20
interactions per call". The strategy is registered by
`defaultCompactionRegistry` (the production registry), declares
`requiresModel: true` and one option, and is implemented in
`src/compaction/triage-walk.ts`. `src/compaction/units.ts` is the shared
interaction grouping both model-driven strategies use.

| option | default | bounds | meaning |
| --- | --- | --- | --- |
| `windowSize` | 20 | 1–200 | how many consecutive interactions one compaction-model call is asked about |

### Interactions, ids and windows

- **Interactions** are the history's **interaction units**: an assistant turn
  with every `toolResult` that follows it (however many calls it made), or any
  other single message (a nudge, an operator message, a wake, a note). The
  **bootstrap** is never an interaction: it is kept first and unchanged and is
  never named in a question. Interaction ids are `i0`, `i1`, … in history order
  (0-based over the whole history, not per window).
- **Windows** are consecutive slices of `windowSize` interactions in order:
  `[0, windowSize)`, `[windowSize, 2·windowSize)`, … The **last window may be
  smaller**. The windows **partition the history exactly once**: every
  interaction is in exactly one window question, in order, with no overlap and
  no gap.
- **Boundaries.** A history shorter than one window is **one** window covering
  all its interactions; exactly `windowSize` interactions is also one window (no
  empty trailing one). A history with **no** interaction (bootstrap only — no
  assistant message yet) makes **no** compaction-model call and is returned
  unchanged with the note "only the bootstrap is in the context: nothing to
  triage". Every non-empty window is one compaction-model call, so a
  compaction with `n` interactions and window size `w` makes `ceil(n / w)`
  calls.

### The request: one cacheable prefix, one differing question

Every compaction-model call of a compaction is
`complete({ systemPrompt, messages })` with **exactly two messages**:

1. **The cacheable prefix** — `systemPrompt` is the fixed instruction
   `TRIAGE_WALK_PROMPT`, and `messages[0]` is one `user` message whose text is
   the deterministic rendering of the **whole session**
   (`renderTriageSession`): the header `TRIAGE_SESSION_HEADER`, then every
   bootstrap message tagged `[bootstrap]` and every interaction's messages
   tagged `[iN]`, in order. Each message is rendered by
   `renderTriageMessage`: its role (`assistant:`, `user:`, `toolResult <call
   id> (ok|error):`, …) and its blocks — `text:`, `thinking:`, `toolCall <id>
   <name> <arguments JSON>` — so the model reads the full session with the
   interaction ids beside it. Nothing volatile goes in: no clock, no counter, no
   window number; the same messages always render to the same bytes.
2. **The window question** — `messages[1]` is one `user` message
   (`triageWindowQuestion`) and is the **only** part that differs between the
   calls of a compaction: `Triage window W of N. It covers interactions:
   i0, i1, …`, the JSON answer format, the same ids repeated in order, and what
   each decision kind does.

So across all window calls the system prompt and `messages[0]` are
**byte-identical** (the strategy renders the prefix once, before the loop, from
the untouched input) and only `messages[1]` differs; a compaction model's
provider prompt cache can reuse the prefix for every window of this compaction
and the next compaction of the same session. This is the request shape the
seam-3 tests assert from the recorded payloads
(`test/compaction-triage-walk.test.ts`). No `maxOutputTokens` is imposed: the
compaction model's own output cap applies. The seam itself is unchanged — no
new field on `CompactionModel` (ADR-0011 still holds; no new ADR).

### The structured answer

The question asks for JSON only:

```json
{"decisions":[{"id":"i12","decision":"keep"},
              {"id":"i13","decision":"keep-output"},
              {"id":"i14","decision":"summarize","summary":"the replacement text"},
              {"id":"i15","decision":"drop"}]}
```

- an `id` is an interaction id (`i12`) or the same interaction's **0-based
  history index** (`12`, or `"12"`);
- every interaction of the window needs exactly one decision; extra fields on
  the object or an entry are ignored, and an entry naming an id outside the
  window is ignored;
- `decision` is one of `keep`, `keep-output`, `summarize`, `drop`; `summarize`
  carries a non-empty string `summary`.

**Malformed output is never fatal and never loses a message** (`parseTriageWindowAnswer`):

| the model output | what happens | counted malformed |
| --- | --- | --- |
| plain JSON, a fenced ```` ```json ```` block, or JSON wrapped in prose | read and applied (the plain text, the fenced body, or the first `{`…last `}` is parsed) | 0 |
| not JSON at all, empty/whitespace, not an object, no `decisions` array | one unusable answer: **every** interaction of that window is kept unchanged | every interaction of the window |
| an unknown `decision` value, or `summarize` with missing/non-string/blank `summary` | that interaction is kept unchanged; the other decisions apply | 1 for that interaction |
| an entry with no usable `id` | ignored; the interaction it left without a decision is kept | 1 for that interaction |
| an interaction named twice in one answer | ambiguous: that interaction is kept whatever it said; a third mention is ignored | 1 for that interaction |
| an interaction of the window with no decision | kept unchanged | 1 for that interaction |
| extra fields / entries for ids outside the window | ignored | 0 |

`malformed` is the number of interactions kept by default because the output
was not usable for them (never one whose decision was applied). When it is
greater than zero the notes end with `; malformed: K interaction(s) kept by
default for malformed model output` — the one place the count is logged (and
the compaction row's `notes` is what the agent page shows). A compaction model
that **throws** is the one failure that propagates: the framework logs "the
<slot> compaction with strategy triage-walk failed, so the request goes out
uncompacted", sends the full context, and writes no compaction record; the
calls made before the throw keep their usage rows (the ordinary provider rule,
ticket 26).

### What each decision does

Decisions are applied in history order, one whole interaction at a time, so
pairing is kept by construction:

| decision | the interaction's messages become |
| --- | --- |
| `keep` | unchanged, in place |
| `keep-output` | the assistant message kept as a **call skeleton** — its text and thinking blocks dropped and each `toolCall` reduced to `{type, id, name, arguments: {}}` (other fields, e.g. a provider signature, and the message's metadata kept) — followed by its `toolResult` messages unchanged. An interaction with **no tool result**, or with no tool call to skeletonise, is kept unchanged (documented boundary: nothing is lost silently) |
| `summarize` | **one** `user` message, a single `text` block `[triage note: interaction i3, 2 messages]\n<the replacement text verbatim>` (`TRIAGE_NOTE_PREFIX`, `triageNoteText`). It has no tool call/result block and no `toolCallId`, so it can neither orphan nor pair with anything; its `timestamp` is the replaced interaction's first message timestamp (deterministic, never the clock) |
| `drop` | nothing — the whole interaction (a call and its results together) is removed |

The bootstrap is prepended unchanged; the kept interactions keep their order;
the result's tool calls and results pair up (`pairingProblems` empty for every
decision kind and mixed histories). A note's header `[triage note: ` is not the
truncation marker `[context compaction `, so truncation never shrinks it.

### The budget, the notes and the fallback

After every window's decisions are applied, the result is measured by the one
counting rule:

- at or under `budget.promptBudget` it is the result. The notes read
  `triaged N interactions in W windows with C compaction-model call(s): kept a,
  kept-output b, summarised c, dropped d` (and the `; malformed: K …` suffix
  when K > 0; the kept count includes interactions kept by default);
- **still over**: the `truncation` heuristics run on the applied result
  **in-process** (`truncateMessages`), with **no further compaction-model
  call**, and the notes append `, but still over the budget (tokensAfter >
  promptBudget): <what the truncation did>`. Whenever fitting is possible the
  result fits `promptBudget`; a budget too small for the bootstrap and the last
  kept turn cannot be met, the result stays over and the framework records
  `overBudget: true`, exactly like the other strategies.

Multi-call cost: each window call is a `CompactionModel.complete` call, so the
Factory records it as its own usage row `aux:compaction:<session>:<slot>:<seq>:<call>`
(`call` = 1, 2, … in window order), sums their prices into the compaction
record's `costMicros` (null when any call was unpriced), and sets `usageKey`
when at least one call was made. A replayed compaction re-uses the same ordinal
and the same per-window keys, so nothing is billed twice.

## The `handoff-restart` strategy (ticket 29)

SPEC feature 85 and "Compaction": "handoff restart: the agent writes its own
handoff note and continues in a fresh context. The new context contains the
bootstrap, the note and the Session state." The strategy is registered by
`defaultCompactionRegistry` (the production registry) as the fourth strategy,
declares `requiresModel: false` (the Agent's **own** model writes the note
unless the Slot names a compaction model), declares **no options**, declares
`handoff: true` — the one strategy that restarts the conversation instead of
replacing one request — and is implemented in `src/compaction/handoff-restart.ts`.

### What one compaction does

1. **Nothing to hand off.** A context with no assistant message yet (the
   bootstrap only) is returned unchanged, with the note "only the bootstrap is
   in the context: nothing to hand off yet" and **no** model call.
2. **The note-writing call.** One call, with the fixed instruction
   `HANDOFF_NOTE_PROMPT` as its system prompt and the whole conversation —
   every message except the Agent's leading system prompt, the instruction
   replacing it — as its messages:
   `complete({ systemPrompt: HANDOFF_NOTE_PROMPT, messages })`, no
   `maxOutputTokens`. The writer is the **Agent the note is for**: the Agent's
   own model, and the same conversation the request was about to send (the
   pending tail included). A Slot may name a **compaction model** instead
   (`bindings.<slot>.compaction.model`): then that model writes the note and
   the compaction row's `compactionModel` is it. Its answer, with surrounding
   whitespace trimmed, is the note.
3. **The fresh context**, in this order and with nothing else:

   | the message | recorded as | text |
   | --- | --- | --- |
   | the **bootstrap** | (already in the transcript) | every message before the first assistant message — the system prompt and the Session's opening — minus the messages a handoff inserted, so a **second** handoff keeps the Agent's own two opening messages and not the previous note |
   | the **note** | purpose `handoff-note` | `[handoff note: written by the Agent before the restart]\n<the note verbatim>` |
   | the **Session state** | purpose `handoff-state` | `[session state: reported by the Factory at the handoff]\n<the state>` |
   | the **instruction to continue** | purpose `handoff-continue` | `Continue the task from the handoff note and the session state above.` |

   The three new messages are `user` messages with a single `text` block (they
   can never pair with a tool call), and they carry **one** timestamp: the last
   message's, never the clock. `HANDOFF_NOTE_PREFIX`, `HANDOFF_STATE_PREFIX`
   and `isHandoffNote`/`isHandoffState`/`isHandoffContinue`/`isHandoffMessage`
   recognise them; none of the headers starts with the truncation marker
   `[context compaction `, so `truncation` never shrinks a note to its header.
4. **The budget.** If the fresh context is over `budget.promptBudget`, the note
   text is clipped to the **longest prefix** that fits (plus
   `[handoff note clipped to fit the context budget]`), never below
   `HANDOFF_MIN_NOTE_CHARS` (200) characters, and then the Session state the
   same way (floor `HANDOFF_MIN_STATE_CHARS`, 100). The bootstrap and the
   instruction to continue are **never** cut. A budget too small for the
   bootstrap stays over it, the record says `overBudget: true`, and there is no
   second model call.

The result carries `handoff: { entries }` — the three new messages, in order,
with the purposes the transcript records them under — and
`notes`: `wrote a handoff note (N characters) with <model spec> and restarted
in a fresh context: bootstrap + note + session state, T tokens`, plus
`; the note was clipped …` / `; the session state was clipped …` /
`; the Agent's answer was empty, so a placeholder note was written` /
`; still over the budget (T > B)` when they apply.

### What the framework does with a handoff (ADR-0012)

- **The conversation is replaced.** The `AgentRuntime` (`PiAgentConversation`)
  sets the Agent's messages to the fresh context, so the request that
  triggered the handoff and **every later request** of that conversation carry
  the bootstrap, the note, the Session state and the instruction to continue,
  and the old history appears in no request again. The loop keeps its own copy
  of the conversation: `prepareRequest` swaps it for the fresh context plus
  whatever the loop appended after the handoff point, so a tool call made by
  the handoff's own request survives into the next request of the same run.
- **The transcript keeps everything.** The three entries are appended (marked
  with `handoffId`, the compaction record's id) and **no line is ever
  removed**: the pre-handoff history stays in the JSONL file, and
  `inspectPhase`, the `wait`/Job/child lookups, the `consumed` count and usage
  dedupe still read the whole transcript.
- **Recovery replays the fresh context.** `replayedEntries`
  (`src/sessions/handoff-replay.ts`) is what `#openAgent` hands the runtime as
  `history`: with no handoff in the transcript, the whole transcript; with one,
  the **bootstrap** (everything before the first assistant entry or the first
  handoff entry), the **last** handoff's group of entries, and every entry
  after it. A second handoff therefore replaces the first one's fresh context
  (the earlier group is dropped from the replay too). Nothing but the
  transcript is consulted: the boundary is the entries' `handoffId`.
- **The log row is one compaction.** `strategy: "handoff-restart"`,
  `tokensBefore` the context the request would have carried, `tokensAfter` the
  fresh context, `budget`, `overBudget`, `compactionModel` (the compaction
  model the Slot named, or **null** — the note was written by the Agent's own
  model), `costMicros` and `usageKey` (the note-writing call's usage row,
  `aux:compaction:<session>:<slot>:<seq>:1`), and `notes`. The note-writing
  call goes through the same handle, the same Provider limits, the same usage
  keys and the same token-budget accounting as any compaction-model call.
- **It is not a turn of the Agent.** The note-writing call is not recorded in
  the Agent's transcript, is not counted as a nudge, does not advance the
  Workflow and does not appear in the Agent's turn counts: the Workflow's
  control handoffs (`submit_result`, `wait`, reviews) work exactly as before,
  in the fresh context.

### Launch and options

`bindings.<slot>.compaction = { "strategy": "handoff-restart" }` is enough: no
compaction model is needed (`requiresModel: false`), and the strategy declares
no options, so any option is `400 invalid_compaction_option`. At launch the
Factory resolves the **note writer** the same way it resolves a named
compaction model (`#resolveCompaction`): the Agent's model, under the faux
script key `<slot>:compaction`. A faux script without turns under that key is
`400 faux_script_invalid` before anything exists — a `handoff-restart` Session
therefore needs `agents["<slot>:compaction"]` for its note writer as well as
`agents["<slot>"]` for the Agent. A child Agent whose Slot inherits the
binding uses its own Agent key (`sa-1.worker:compaction`).

### The Session state

`renderHandoffState` (`src/sessions/handoff-state.ts`) renders the Session
record into the text the fresh context carries, one `key: value` line each, in
this order:

```
workflow: one-shot
session: ses_abc123
status: worker_working (paused: no)
agent: worker, role worker, agent agt_1234
plan: none
subagents: none
usage: 12345 tokens, 700 micro-USD
token budget: none
at: 2026-05-01T12:34:56.789Z
```

`plan` is `none` or `<status>, version <v>, "<title>": <done> of <n> tasks done
(<task id> <status>, …)`; `subagents` is `none` or `<count> (<n> <status>, …)`;
`token budget` is `none` or `<budget> tokens (<used> used)`. `at` is the
Factory's clock — the only part of the state that is not reproducible. The
Factory renders it when the compaction runs, so the state says what is true at
the handoff.

### Failure paths and edge cases

- **The note writer fails** (an error turn, a transport failure, a missing
  script key at runtime): the strategy throws, the framework logs "the <slot>
  compaction with strategy handoff-restart failed, so the request goes out
  uncompacted" and sends the full context; no compaction record, no usage row,
  **no handoff** — the conversation is not replaced.
- **An empty or blank answer** becomes the placeholder note
  `(the Agent wrote no handoff note: nothing of the old context was carried
  over)` — never a silent gap — and the notes line says so.
- **No Session state** (a seam-3 test that passes none): the state message
  says `(the Factory reported no session state for this handoff)`; the shape of
  the fresh context is the same.
- **A fresh context still over the budget**: the note, then the state, is
  clipped (above); the impossible case is `overBudget: true`.
- **A second handoff** keeps the Agent's own bootstrap, replaces the first
  fresh context (bootstrap + new note + new state + continue), and the note
  writer reads the current context — the previous note included — because
  that is what the conversation holds.
- **A crash** after the handoff but before the reply: the recovered Agent
  replays the fresh context, `inspectPhase` sees the phase's tail as the
  instruction to continue (`next: "continue"`), and it makes the same request
  again. The compaction row and the note's usage row already exist and are
  idempotent by id and key, so nothing is logged or billed twice.

## The `truncation` strategy (the default)

It calls no model. It forgets the oldest detail first, and only as much as it has
to. A context over `promptBudget` is reduced to `TRUNCATION_TARGET_SHARE` (60 %)
of it, stopping as soon as that is reached:

1. **Outline** the oldest interactions, one at a time: the bodies of their tool
   results become `TOOL_OUTPUT_OMITTED`, strings in tool-call arguments are cut at
   `MAX_TOOL_ARG_STRING` (500 characters), and thinking is dropped. The Agent still
   sees what it did and can run a tool again.
2. If the request still does not fit, **clip** the newest turn's tool results to
   `RECENT_TOOL_RESULT_MAX_CHARS` (8000 characters).
3. If it still does not fit, **drop** the oldest interactions; a note
   (`MESSAGES_DROPPED_PREFIX`) says how many messages went.

The bootstrap and the newest turn always stay.

It reduces to a share of the budget, not to the budget, because a request that only
just fits makes the next one compact again, and each compaction changes the prefix
the Provider has cached. A compaction is recomputed from the full transcript for
every request and never stored (ADR-0011), so the strategy **replays** the
conversation's requests: what an earlier request forgot stays forgotten, and nothing
more is, until the budget is reached again. Between two compactions the prefix is
therefore the same, and a restarted Factory computes the same one.

## Comparing the strategies (R3)

The four strategies change a request in different ways, so the only honest
comparison is the same conversation, the same budget, all four. The harness
does that offline:

```bash
node scripts/v2/compare-compaction.ts [transcript.jsonl] [options]
```

It is a thin driver over the real code: the strategies come from
`defaultCompactionRegistry()` (nothing is reimplemented), the replay is
`replayedEntries` from `src/sessions/handoff-replay.ts` (the bootstrap, the
last handoff group and everything after it, exactly what `#openAgent` replays),
the budget is `contextBudgetFor`, and the counts are `estimateMessagesTokens`.
The compaction model is an **offline scripted model**: deterministic answers
for the strategies that call one, no Provider, no network, no daemon, no keys
and no Podman, so a run takes milliseconds and prints the same bytes every time.

| Option | Meaning | Default |
| --- | --- | --- |
| *(positional path)* or `--transcript <path>` | a `transcript.jsonl` in the daemon's own format (`<home>/sessions/<id>/agents/<slot>/transcript.jsonl`); a torn trailing line is ignored and reported | `scripts/v2/fixtures/long-transcript.jsonl` |
| `--context-window <n>` | the model's context window in tokens | 32768 |
| `--max-tokens <n>` | the model's output cap in tokens (`outputReserve = min(maxTokens, window / 4)`) | 4096 |
| `--threshold-percent <n>` | `threshold-summary`'s X (summarise at X% of the window) | 80 |
| `--oldest-percent <n>` | `threshold-summary`'s N (oldest N% of the history summarised) | 50 |
| `--window-size <n>` | `triage-walk`'s window (interactions per model call) | 20 |
| `--json` | print the same numbers as one JSON document instead of the table | — |
| `--help` | the usage text | — |

The output starts with a header that states what was run — the transcript and
how many entries replay to how many messages, the budget (`contextWindow`,
`maxOutputTokens`, `outputReserve`, `promptBudget`), every strategy's resolved
options, and the counting rule — then one row per strategy:

```
strategy           messages  tokens         reduction  over budget?  model calls
-----------------  --------  -------------  ---------  ------------  -----------
truncation         87 → 87   54721 → 7979   85.4%      no            0
threshold-summary  87 → 46   54721 → 27350  50.0%      no            1
triage-walk        87 → 53   54721 → 26848  50.9%      no            2
handoff-restart    87 → 5    54721 → 563    99.0%      no            1
```

- **messages before → after** is the count of messages the request would carry
  before and after the strategy (`handoff-restart`'s result is the fresh
  context: the bootstrap plus the note, the Session state and the instruction
  to continue, so 5 for this transcript);
- **tokens before → after** is `estimateMessagesTokens` of those messages —
  the same estimate the compaction trigger and the budget check use, never a
  Provider's reported usage;
- **reduction** is `(tokensBefore − tokensAfter) / tokensBefore`;
- **over budget?** is `tokensAfter > promptBudget`: the framework would still
  send the result (a strategy runs at most once per request, never on its own
  output);
- **model calls** is how many times the strategy called its compaction model
  (truncation calls none; threshold-summary one per compaction; triage-walk one
  per window; handoff-restart one for the note).

Below the table each strategy's own `notes` line is printed, and a handoff row
says that its result replaces the conversation. `--json` gives the same
numbers with full precision.

**What it cannot tell you.** The scripted compaction model's answers are fixed
text, not a real model's writing, so the token columns after a model call say
"how big is the result the strategy builds around an answer of this size", not
"how good a summary a real model writes". A real comparison is a real Session's
transcript in `--transcript` with its model's `--context-window` /
`--max-tokens`; the strategies and the counting rule are then the daemon's
own. The `handoff-restart` state message is rendered by the harness from the
transcript (a recorded transcript has no live Session state).

**The fixture.** `scripts/v2/fixtures/long-transcript.jsonl` (87 entries,
237 967 bytes) is a deterministic synthetic **long one-shot Session
transcript** in the daemon's own `transcript.jsonl` format — a system prompt,
the worker's task opening, 30 tool turns (`bash` build and test output,
`read_file`, `write_file`, `edit_file`, `grep` results of a few kilobytes each)
with one nudge, and the final `submit_result` call with its result, every tool
call paired with its result. It was generated by
`node scripts/v2/make-transcript-fixture.mjs` (no daemon, no Podman, no
network; the same bytes every run) and is regenerated with that command. Its
size is why the default budget (32768 / 4096, prompt budget 28672) is exceeded
by 54 721 tokens, so all four strategies do something at the defaults.
