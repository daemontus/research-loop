# Compaction (tickets 26–28)

Every Agent compacts its context before a model request whose context is over
its **budget**. A **Compaction strategy** is a pure transform from messages, a
budget, an optional compaction model and its own resolved options to messages;
the strategy, its options and the compaction model are chosen **per Slot** at
launch; every compaction is logged with its strategy, the token estimates
before and after and its cost, and the log is on the agent page. This build
ships `truncation` (the default), `threshold-summary` (ticket 27) and
`triage-walk` (ticket 28).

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
  options?: Readonly<Record<string, number>>,  // the strategy's resolved options (ticket 27), defaults filled in
) => CompactionResult | Promise<CompactionResult>;

interface CompactionResult {
  messages: Message[];   // what the request carries instead
  notes?: string;        // one line for the compaction log; never sent to a model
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
6. **Options are declared, resolved and read only from the fourth argument**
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
  `400 provider_not_configured`).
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
`truncation` first, `threshold-summary` second, `triage-walk` third and then
whatever a test or a later ticket hands in. The daemon passes nothing extra:
the three built-ins are the production registry, so a Slot may name any of
them; `handoff-restart` (ticket 29) is `400 unknown_compaction_strategy` until
it is registered where the Factory is constructed (and added to
`PLANNED_COMPACTION_STRATEGIES` where it is documented). `GET
/api/compaction-strategies` reports what is registered, with each strategy's
option specs and `default`.

## Testing a strategy (seam 3)

`test/helpers/compaction.ts` is the shared helper:

```ts
const result = await expectCompaction(strategy, {
  messages,        // the fixture: system prompt, opening, turns
  budget,          // contextBudgetFor({ contextWindow, maxTokens })
  model,           // new FauxCompactionModel(["a summary"]) when it needs one
  options,         // the resolved options a Slot's binding would carry (ticket 27)
  expectFits: true,  // false when the fixture's bootstrap is over the budget
  twice: true,       // false when the model's script can only be read once
});
```

`expectCompaction` deep-freezes the input and the options, runs the strategy
with `(messages, budget, model, options)`, and asserts the invariants of the
seam: the input is untouched, the bootstrap is kept first and unchanged,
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
