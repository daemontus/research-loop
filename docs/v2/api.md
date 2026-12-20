# pat-a-mat API

The Factory daemon serves a typed REST API on the address it listens on
(`--host`, default `127.0.0.1`; `--port`, default `8787`) and, on the same
origin, the Dashboard. The shapes below are the typebox schemas in
`src/schema.ts`: the API, the store and the Dashboard all use them, so this
page and the code cannot drift apart.

Ticket 11 adds the WebSocket and cursor-heavy transcript views and ticket 16
the CLI that wraps this API. Nothing in this document is a promise about
those tickets beyond what they already say.

Sessions are **durable**: the daemon resumes every unfinished Session when it
starts again, and pause, resume and abort are part of the API. Read
[Durable conversations and restarts](#durable-conversations-and-restarts)
before working on anything that touches them.

## Auth

Every `/api/*` request — the health check included — needs the Factory's token
as a bearer header:

```
Authorization: Bearer <token>
```

The token is created on first run in `<data dir>/token` (mode `0600`) or
supplied with `PAT_A_MAT_TOKEN`. The daemon prints the path, never the value.

A request without a valid token gets `401` and a `WWW-Authenticate: Bearer
realm="pat-a-mat"` header. Static Dashboard files under `/` need no token and
carry no data.

## Errors

Every failed request returns the same body shape (`ApiError`):

```json
{ "error": { "code": "invalid_state", "message": "the Session ses_ab12 is completed, not awaiting Final approval, so Final approval cannot be given" } }
```

`code` is stable and machine-readable; `message` is meant for a person.
Responses also carry `Cache-Control: no-store`.

| Status | `code` | When |
| --- | --- | --- |
| 400 | `invalid_json` | the request body is not JSON |
| 400 | `invalid_request` | the body or a query parameter does not match its schema |
| 400 | `unsupported_model` | the model string is malformed, or names a model the Provider does not have |
| 400 | `provider_not_configured` | the model string names a Provider that is not configured, or one whose API key is missing |
| 400 | `unknown_provider` | `POST /api/providers` asked for a `catalog` id pi-ai's catalog does not have |
| 400 | `discovery_failed` | a custom endpoint could not be asked for its model list |
| 400 | `faux_script_missing`, `faux_script_invalid` | a `faux/...` model needs `PAT_A_MAT_FAUX_SCRIPT`, and the script is missing or malformed |
| 401 | `unauthorized` | no valid bearer token |
| 404 | `not_found` | no such Session, Agent Slot or API route |
| 405 | `method_not_allowed` | the path exists but not for that method |
| 409 | `invalid_state` | the request is fine but not allowed in the current state (Final approval of a Session that is not waiting for it; pausing, resuming or aborting a Session that is over; deleting the built-in faux Provider) |
| 409 | `already_exists` | a Provider with that id is already configured |
| 409 | `shutting_down` | the Factory is stopping and cannot launch a Session |
| 413 | `payload_too_large` | the body is over 1 MiB |
| 500 | `container_runtime_unavailable` | the default Environment image could not be prepared |
| 500 | `internal_error` | anything else; the message says what |

## Endpoints

### `GET /api/health`

`200` `HealthResponse`:

```json
{ "status": "ok", "name": "pat-a-mat", "version": "0.1.0", "startedAt": "2026-12-20T10:15:34.391Z", "uptimeSeconds": 1 }
```

### `POST /api/sessions` — launch a Session

Body `LaunchSessionRequest`:

| Field | Type | Notes |
| --- | --- | --- |
| `prompt` | string, min length 1 | the task to carry out |
| `model` | string, min length 1 | `<provider>/<model>`, e.g. `faux/m1` |
| `workflow` | `"one-shot"` (optional) | the only Workflow this build runs |
| `autoApproveFinal` | boolean (optional, default `false`) | `true` skips waiting for Final approval |

Unknown fields are rejected (`invalid_request`).

`201` `Session`, with `Location: /api/sessions/{id}`. The Session is stored and
returned at once; its Workflow then runs in the daemon and the `status` moves
as it goes. Launch fails the request — rather than leaving a broken Session
behind — when the model string cannot be resolved for every Slot or when the
default Environment image cannot be prepared (the image is built on the first
launch of a daemon's life and reused after that).

`Session`:

| Field | Type | Notes |
| --- | --- | --- |
| `id` | string | `ses_` + 12 hex characters |
| `workflow` | `"one-shot"` | |
| `prompt` | string | what the Operator asked for |
| `model` | string | the model every Agent of the Session runs on |
| `autoApproveFinal` | boolean | |
| `status` | `SessionStatus` | `worker_working`, `reviewer_reviewing`, `awaiting_final_approval`, `completed`, `failed`, `aborted` |
| `paused` | boolean | `true` while the Session is paused: no Agent of it starts a new model request |
| `error` | string or null | why the Session failed |
| `createdAt`, `updatedAt` | date-time | |
| `agents` | `AgentSummary[]` | in Slot order |

`AgentSummary`: `id` (`agt_` + 8 hex), `sessionId`, `slot` (`worker`,
`reviewer`), `role` (`worker`, `reviewer`), `model`, `status` (`idle`,
`queued`, `working`, `done`, `failed`), `createdAt`, `updatedAt`.

`queued` is ticket 05's visible wait: the Agent wants to make a model request
and a **Provider limit** holds it back — the concurrency semaphore of its
Provider (or of the model's override), the Provider's request budget, or a
backoff after a throttle or outage error. An Agent that is `queued` has made
no request and holds no slot. A **paused** Agent is not `queued`: it parks at
the pause gate and reports the status it had (`working`).

`completed`, `failed` and `aborted` are **terminal**: a Session in one of them
never runs again. Pausing is not a status but the `paused` flag, so a paused
Session still says which phase it is paused in (`worker_working`,
`reviewer_reviewing`, …).

### `GET /api/sessions`

`200` `{ "sessions": [Session, ...] }`, newest first.

### `GET /api/sessions/{id}`

`200` `Session`. `404 not_found` for an unknown id.

### `POST /api/sessions/{id}/pause` — stop new model requests

No body (an empty body, or `{}`, which is validated as `SessionControlRequest`
and takes no fields). `200` with the `Session`, `paused: true`.

Every Agent of the Session asks a per-Session gate before each model request;
while the Session is paused that wait holds, so **no new request reaches the
Provider**. A request that was already in flight finishes: pause does not abort
a turn. Pausing a Session that is already paused is a no-op (`200`).

Pause is **durable**: the flag is stored, so a Session paused before a daemon
restart is recovered still paused and makes no request until it is resumed.

`409 invalid_state` for a terminal Session (`completed`, `failed`, `aborted`).

### `POST /api/sessions/{id}/resume` — carry on from where it stopped

No body. `200` with the `Session`, `paused: false`. The waiting Agents continue
their conversation exactly where they stopped — nothing is re-sent and no turn
is repeated. Resuming a Session that is not paused is a no-op.

`409 invalid_state` for a terminal Session. In particular a Session in
`aborted` can never be resumed: abort is final.

### `POST /api/sessions/{id}/abort` — end the Session

No body. `200` with the `Session` in its final state: `status: "aborted"`,
`paused: false`, `error: null` (an aborted Session did not fail). The run
stops, its Containers are removed and no further model request is made — an
abort while paused releases the pause and ends the Session. The response is
sent after the run has settled, so a Session the API reports `aborted` has
nothing left running. Its Agents are `idle` (or `done`, if their phase had
finished).

Aborting an already `aborted` Session changes nothing and answers `200` with
it. `409 invalid_state` for a Session that is `completed` or `failed`.

An aborted Session is over: `pause`, `resume` and `final-approval` all answer
`409 invalid_state`, and a daemon restart does not pick it up.

### `POST /api/sessions/{id}/final-approval` — the Operator signs off

Body `FinalApprovalRequest` (optional; an empty body is fine):

```json
{ "note": "looks right, ship it" }
```

`note` is optional and goes to the daemon log. Answers `200` with the `Session`
in its final state: the run removes its Containers, marks the Agents `done` and
moves the Session to `completed` before the response is sent. Any other state
is `409 invalid_state`, for example approving a Session that is still working,
already `completed`, `failed` or `aborted`. Final approval is not a model
request, so it is allowed on a paused Session.

### `GET /api/sessions/{id}/agents/{slot}/transcript` — one page of a transcript

Query parameters:

| Parameter | Default | Notes |
| --- | --- | --- |
| `after` | `0` | the `seq` of the last entry you already have; only later entries come back |
| `limit` | `200` | page size, 1 to 1000 |

`200` `TranscriptPage`:

```json
{
  "agentId": "agt_1a2b3c4d",
  "slot": "worker",
  "entries": [TranscriptEntry, "..."],
  "nextCursor": "200",
  "total": 412
}
```

`nextCursor` is the `after` value for the next page, or `null` when the page
reached the end of the transcript. `total` is how many entries the Agent's
transcript holds so far. A whole transcript is never returned at once: a page
holds at most `limit` entries.

`TranscriptEntry` is one line of the Agent's append-only JSONL transcript
(`<data dir>/sessions/<sessionId>/agents/<slot>/transcript.jsonl`):

| Field | Type | Notes |
| --- | --- | --- |
| `seq` | integer | gapless, 1-based order within the Agent's transcript |
| `id` | string | stable identifier (UUID) |
| `at` | date-time | when the daemon appended the entry |
| `sessionId`, `agentId`, `slot` | string | |
| `role` | `system`, `user`, `assistant`, `toolResult` | the pi-ai message's own role |
| `source` | `system-prompt`, `factory`, `agent`, `tool` | who produced the message |
| `purpose` | `task`, `review`, `changes-requested`, `nudge` | present on messages the Factory sent |
| `message` | object | the pi-ai message object, verbatim |

Everything sent to or received from the `AgentRuntime` is recorded: the system
prompt (`source: system-prompt`), the messages the Factory injected
(`source: factory` with a `purpose`), the Agent's turns with their tool calls
(`source: agent`) and every tool result (`source: tool`). Correction prompts
for an illegal control tool are the error tool result of that control tool
(`isError: true`), so they appear as `toolResult` entries. A model request that
is refused before it is made (a pause that is then aborted or closed) records
nothing: there was no turn.

The transcript is the conversation's source of truth: the daemon rebuilds an
Agent's conversation from it after a restart, and the tool result of a call
that crashed in flight (`isError: true`, text starting `Interrupted:`) is
recorded in it like any other result.

A transcript is read as **complete, newline-terminated lines**. A crash can
leave a half-written last line; it is ignored (never a 500, never a gap in
`seq`) and cut off the file the next time the Agent's writer opens it.

`404 not_found` for an unknown Session or Slot; `400 invalid_request` for an
`after` or `limit` that is not a non-negative integer in range.

## Durable conversations and restarts

The daemon resumes every Session that is not in a terminal state when it
starts, before the port opens. Nothing is kept in memory between runs: the
store holds the launch parameters (Workflow, prompt, model, `autoApproveFinal`),
the Session's `status` and `paused` flag, and the Agents; the transcripts hold
the conversations.

- **Recovery is read off the transcript.** Each Agent's transcript is replayed
  into its `AgentRuntime` (the leading system message is the one already in the
  log, so it is never recorded twice), its Containers are recreated cleanly
  (`pat-a-mat-<sessionId>-<slot>`; any Container a crash left behind is removed
  before the Session is picked up), and the phase the `status` names carries on:
  `worker_working` → the worker's turn, `reviewer_reviewing` → the reviewer's,
  `awaiting_final_approval` → waiting for the Operator. A phase whose handoff
  the transcript already holds is not run again, whether its result is the
  worker's `submit_result` or the reviewer's `accept_result` /
  `request_result_changes`.
- **An interrupted tool call is reported to the model.** If the transcript
  holds a tool call with no tool result, the daemon records one — an error
  result (`isError: true`) whose text starts `Interrupted:` and says the
  Factory stopped while the call was in flight — appends it to the transcript,
  and then continues. A command that was running inside a Container when the
  daemon died may have finished; its output is not trusted and never recorded.
  The interrupted result is recorded once: a second restart finds the call
  answered.
- **Nothing is repeated.** A restarted Session continues the conversation it
  had: no Factory message is re-sent, no turn is re-answered and `seq` carries
  on without a gap.
- **Recovery is idempotent.** A Session with a live run is never started twice,
  a finished Session is skipped, and a restart with nothing to resume is a
  no-op.
- **Pause is durable** (see above). Pausing does not disturb the conversation;
  the pause gate sits in front of every model request, so a resumed Agent picks
  up at exactly the request it was waiting to make.

## Providers, model metadata and Provider limits

A **Provider** is a configured LLM service endpoint: a **catalog** Provider of
pi-ai's model catalog (Anthropic, OpenRouter, OpenCode, Bedrock, ...), or a
**custom** OpenAI-compatible endpoint with a base URL. The built-in **faux**
Provider of tests and demos is a record too: it needs no key, its turns come
from `PAT_A_MAT_FAUX_SCRIPT`, and it cannot be created or deleted.

The shapes below are the typebox schemas in `src/schema.ts`.

### What a `Provider` is

| Field | Type | Notes |
| --- | --- | --- |
| `id` | string | the part of a model string before the `/`: lower-case letters, digits and dashes |
| `name` | string | display name |
| `kind` | `catalog`, `custom`, `faux` | |
| `baseUrl` | string or null | the endpoint; the catalog's own URL for a catalog Provider |
| `api` | string or null | the pi-ai API its models are called through, e.g. `anthropic-messages` |
| `models` | `ModelMetadata[]` | every model, by model id |
| `limits` | `ProviderLimits` | concurrency, budget, retry policies, per-model overrides |
| `hasKey` | boolean | true when the owner-only secrets file holds an API key for it |
| `keyMask` | string or null | the masked key, or null when there is none |
| `builtIn` | boolean | true for the faux Provider, which cannot be deleted |
| `createdAt`, `updatedAt` | date-time | |

**An API key is never part of a response.** `hasKey` says whether there is one
and `keyMask` is the only form a key ever leaves the Factory in: the last four
characters of a key of eight characters or more (`••••mnop`), and a fixed
`••••` for anything shorter, so that even a four-character key is not handed
back whole. Keys are kept in `<data dir>/secrets.json`, which the Factory
writes atomically with mode `0600` inside a `0700` data directory; no log line
and no Session file ever holds one. Ticket 09 keeps its named Secrets in the
same file, under `secret/<NAME>` (Provider keys are `provider/<id>`).

### Model metadata

| Field | Type | Notes |
| --- | --- | --- |
| `id` | string | the model id; `provider/id` is the model string |
| `name` | string or null | |
| `contextWindow` | integer or null | null = unknown |
| `maxTokens` | integer or null | the output cap; null = unknown |
| `reasoningLevels` | string[] | the reasoning levels the model supports; empty when it does not reason |
| `cost` | `{input, output, cacheRead, cacheWrite}` or null | US dollars per million tokens, as pi-ai's catalog states them (ticket 13) |
| `overrides` | string[] | the fields the Operator pinned |

**Precedence.** Every field is the Operator's pinned value when there is one,
and the discovered value otherwise: the catalog's for a catalog Provider, the
endpoint's model list (or nothing) for a custom one. The store keeps the two
apart, so clearing a pin (`null` in a `PUT .../models/{id}` body) hands the
field back to discovery. Ticket 26's compaction reads `contextWindow` from
here.

### Provider limits

```json
{
  "concurrency": 2,
  "requestBudget": { "requests": 100, "windowMs": 3600000 },
  "throttle": { "baseMs": 1000, "maxMs": 30000, "maxRetries": 4, "jitter": 0.2 },
  "outage": { "baseMs": 5000, "maxMs": 900000, "budgetMs": 28800000, "jitter": 0.2 },
  "perModel": { "claude-fable-5": { "concurrency": 1 } }
}
```

| Field | Meaning |
| --- | --- |
| `concurrency` | most requests in flight at once; `null` = unlimited |
| `requestBudget` | at most `requests` model requests per `windowMs` window; `null` = no budget |
| `throttle` | adaptive backoff on 429 and usage-limit errors: the delay doubles with every throttle and halves after a successful request, up to `maxRetries` retries per request |
| `outage` | v1's outage retry policy: transient provider and transport failures are retried with exponential backoff until one outage has lasted `budgetMs`; `budgetMs: 0` switches it off |
| `perModel` | optional overrides, keyed by model id; a field set there wins over the Provider's value for that model alone |

How they are enforced:

- **A slot is taken right before each request and released when its stream
  settles** — success, error, throttle or outage — so a failed or aborted
  request never leaks one. The pause gate of a Session comes first: a paused
  Agent parks there holding no slot, and an Agent that was paused while it
  queued gives its slot back before it parks. An Agent waiting for any of these
  reports `queued` (see `AgentSummary`).
- **A per-model `concurrency` or `requestBudget` adds its own bucket on top of
  the Provider's**: with a Provider cap of 2 and a model override of 1, that
  model never has two requests in flight while other models may, and the
  Provider's cap of 2 still holds across all of them.
- **A budget window** starts with the first request that opens it (windows are
  not aligned to the clock); a request beyond the budget waits for the next
  window, cancellably.
- **Throttling** — a 429, "too many requests", overload, or a usage-limit or
  quota error *from the Provider* — retries the request with the adaptive
  delay, honouring a `retry-after` hint in the error when the Provider gave
  one. The Factory's own caps are called **Provider limits** throughout.
- **Outages** (5xx, dropped streams, gateway, network and timeout errors) are
  retried under one outage's budget; any successful request clears it. The
  outage's bookkeeping is shared by every Session of the Provider.
- **Anything else** — a bad request, a rejected key, a context overflow, an
  exhausted faux script — is **not** retried: the request fails with the
  Provider's own message, and so does the Session.
- **A retried request is invisible to the conversation**: a failed attempt
  whose stream had not yet delivered content is dropped, so no half turn
  reaches the transcript and no failed assistant message is recorded.
- Limits are read when a request enters the limiter, so an edit applies to the
  next request without restarting anything; the semaphores and budget windows
  themselves are shared by every Session of the daemon (ADR-0001).

Defaults: a new Provider has no concurrency cap and no budget, the throttle
policy above, and v1's outage policy (`baseMs` 5 s, `maxMs` 15 min, `budgetMs`
8 h). The built-in **faux** Provider starts with every limit off
(`throttle.maxRetries: 0`, `outage.budgetMs: 0`, no jitter) so a test that does
not ask for limits fails fast; a test sets them through the API like an
Operator would.

### Endpoints

| Method and path | Body | Answer |
| --- | --- | --- |
| `GET /api/providers` | | `200` `{ "providers": [Provider, ...] }`, ordered by id |
| `POST /api/providers` | `CreateProviderRequest` | `201` `Provider`, `Location: /api/providers/{id}` |
| `GET /api/providers/{id}` | | `200` `Provider` |
| `PATCH /api/providers/{id}` | `{ name?, baseUrl? }` | `200` `Provider` (base URL only for a custom Provider) |
| `DELETE /api/providers/{id}` | | `204`, no body; its models and its key go with it |
| `PUT /api/providers/{id}/key` | `{ apiKey }` | `200` `Provider` with the new `keyMask` — never the key |
| `DELETE /api/providers/{id}/key` | | `200` `Provider`, `hasKey: false` |
| `PUT /api/providers/{id}/limits` | `ProviderLimitsRequest` | `200` `Provider` |
| `PUT /api/providers/{id}/models/{modelId}` | `ModelMetadataPatch` | `200` `Provider`; adds the model when it is new |
| `DELETE /api/providers/{id}/models/{modelId}` | | `200` `Provider` |
| `POST /api/providers/{id}/discover` | (none) | `200` `{ provider, discovered, kept }` |
| `GET /api/providers/catalog` | | `200` `{ "providers": [{ id, name, baseUrl, modelCount, configured }] }` |
| `GET /api/providers/catalog/{id}` | | `200` `{ id, name, baseUrl, models: [ModelMetadata] }` |

`POST /api/providers` (`CreateProviderRequest`):

| Field | Type | Notes |
| --- | --- | --- |
| `kind` | `catalog` or `custom` | |
| `id` | string | catalog: a pi-ai catalog id (`anthropic`, `openrouter`, ...); custom: the Operator's own (`local-llama`) |
| `name` | string, optional | custom only; defaults to the id |
| `baseUrl` | string, optional | **required** for a custom Provider; a catalog Provider's comes from the catalog |
| `apiKey` | string, optional | stored in the secrets file; the Provider can be created without one and given one later |
| `models` | string[], optional | custom: model ids typed by hand |
| `discoverModels` | boolean, optional | custom: ask the endpoint for its model list (`GET <baseUrl>/models`) before storing anything |

Discovery is only ever run when the Operator asks for it: a custom Provider
created with `models` typed by hand never touches the network. A discovery that
fails is `400 discovery_failed` and leaves no record and no key behind. What
the endpoint lists is recorded as discovered metadata (`context_length`,
`max_completion_tokens`, `name`); `POST /api/providers/{id}/discover` asks
again, refreshes what it finds, keeps models the endpoint no longer lists, and
reports how many it kept in `kept`.

`PUT /api/providers/{id}/limits` (`ProviderLimitsRequest`) is a merge: a field
that is present replaces the value, `null` clears an optional limit
(`concurrency: null` is unlimited, `requestBudget: null` is no budget), and
`perModel` replaces the whole override map — `perModel: {}` clears every
override, and an empty override for one model (`{"m1": {}}`) means "no
override" for that model.

`PUT /api/providers/{id}/models/{modelId}` (`ModelMetadataPatch`) pins fields:
a value pins it, `null` unpins it, an absent field is left alone. A model the
Provider does not have yet is added with just the fields given.

### Error codes specific to Providers

| Status | `code` | When |
| --- | --- | --- |
| 400 | `invalid_request` | the body or a query parameter does not match its schema; a catalog Provider was given `models`, `discoverModels` or a `baseUrl`; a custom Provider was given no `baseUrl` or neither `models` nor `discoverModels`; an id is not a slug or is reserved (`catalog`) |
| 400 | `unknown_provider` | a `catalog` Provider id pi-ai's catalog does not have |
| 400 | `discovery_failed` | the endpoint could not be asked for its model list, or listed no models |
| 404 | `not_found` | no such Provider, model or catalog entry |
| 409 | `already_exists` | a Provider with that id is already configured |
| 409 | `invalid_state` | `DELETE` of the built-in faux Provider |

A launch (`POST /api/sessions`) on a model that cannot run is refused before
any request is made: `400 provider_not_configured` when the Provider is not
configured or has no API key, and `400 unsupported_model` when the Provider has
no such model (the message lists the models it has) or the model string is
malformed.

## Models and the faux provider

A model string is `<provider>/<model>`, naming a **Provider** record and one of
its models — `faux/m1`, `anthropic/claude-fable-5`, `local-llama/llama-3.2-3b`.
The **faux** Provider (`faux/m1`, `faux/anything`) is built in: it is seeded as
a Provider record of its own (`kind: "faux"`, `builtIn: true`, no key), its
turns are scripted, and no test ever calls a real LLM or reads an API key from
the environment.

The script is a JSON file named by the environment variable
`PAT_A_MAT_FAUX_SCRIPT`; it maps a Slot name to its turns, consumed in order,
one model request each:

```json
{
  "agents": {
    "worker": [
      "I will write the notes first.",
      { "text": "Writing.", "toolCalls": [{ "name": "write_file",
        "arguments": { "path": "notes.txt", "content": "hello\n" } }] },
      { "toolCalls": [{ "name": "submit_result",
        "arguments": { "summary": "wrote notes.txt", "report": "..." } }] }
    ],
    "reviewer": [
      { "toolCalls": [{ "name": "read_file", "arguments": { "path": "notes.txt" } }] },
      { "toolCalls": [{ "name": "accept_result", "arguments": { "feedback": "good" } }] }
    ]
  }
}
```

A turn is a string (text only) or an object with `text`, `thinking`,
`toolCalls` (`name`, optional `arguments`, `id`), and optional `stopReason`,
`errorMessage` and `delayMs`. A turn with tool calls stops as `toolUse` unless
it says otherwise. When a Slot's turns run out the faux provider answers with
an error turn ("No more faux responses queued"), which fails the Session with
that message.

Ticket 05 added `delayMs` — the answer is held back that many milliseconds,
which is how a test makes two requests overlap — and documented the error
turns Provider limits are tested with (an error turn has no content, so a
retried request leaves nothing behind):

```json
{ "stopReason": "error", "errorMessage": "HTTP 429 Too Many Requests" }
{ "stopReason": "error", "errorMessage": "You have reached your usage limit for this 5-hour window" }
{ "stopReason": "error", "errorMessage": "503 Service Unavailable" }
{ "text": "a slow turn", "delayMs": 800 }
```

The script is read when a Session launches, so one daemon can serve several
Sessions with different scripts by rewriting the file in between.

A Session that is recovered after a restart continues its script rather than
starting it over: an Agent whose transcript already holds answers skips that
many turns of its list (the launch resolution takes a `consumed` count, which
is why the script file must still be in place when the daemon restarts).

**The request trace (test-only).** `PAT_A_MAT_FAUX_TRACE` names a file the faux
adapter appends two JSON lines to per model request, *after* the pause gate of
the `AgentRuntime` and after the Provider's limits — a request held back by a
pause, a slot, a budget window or a backoff leaves no line until it goes out:

```json
{ "kind": "request", "id": "worker:2:9f1c2a", "at": "2026-12-20T10:15:34.391Z",
  "slot": "worker", "provider": "faux", "model": "m1", "request": 2,
  "messages": [ { "role": "system" }, { "role": "user", "text": "## Task …" },
                { "role": "toolResult", "toolCallId": "tool:…", "toolName": "bash",
                  "isError": true, "text": "Interrupted: the pat-a-mat Factory stopped …" } ] }
{ "kind": "end", "id": "worker:2:9f1c2a", "at": "2026-12-20T10:15:34.797Z",
  "slot": "worker", "provider": "faux", "model": "m1", "request": 2,
  "durationMs": 406, "stopReason": "toolUse" }
```

`messages` describes the context the model was given (text cut to 200
characters, tool calls as `{id, name}`), so a test can see that a request was
made and what it carried. `id` pairs a request with its end line (it carries a
per-Agent tag, so two Agents' first requests differ), and the pair gives the
span the request's stream was in flight — that is how the limits tests show
that at most one request was in flight at a time. A retried request has one
pair per attempt, and `request` is the ordinal within the Agent's
conversation. Ticket 05 added `kind`, `id`, `provider` and the end line; a
reader that only wants requests skips `kind: "end"`. It is a test seam, not a
feature of the Factory; a trace path that cannot be written fails the request
loudly.

## Deliberately not here yet

- **WebSocket** events and streaming: the Dashboard polls this API (ticket 11).
- **Named Secrets** and their grants (ticket 09): the owner-only secrets file
  is here, the grants and the redaction are not.
- **Usage and cost** (ticket 13): the transcript holds every request's usage
  and the Providers hold their prices; nothing sums them yet.
- **Environments, Skills, Projects, GitHub** and the rest of the Dashboard
  (tickets 06–17, 30–34).
- **Subscription and OAuth Provider logins** are out of scope: a Provider is
  configured with an API key.
