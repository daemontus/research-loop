# pat-a-mat API

The Factory daemon serves a typed REST API on the address it listens on
(`--host`, default `127.0.0.1`; `--port`, default `8787`) and, on the same
origin, the Dashboard. The shapes below are the typebox schemas in
`src/schema.ts`: the API, the store and the Dashboard all use them, so this
page and the code cannot drift apart.

Ticket 11 adds the WebSocket and cursor-heavy transcript views, ticket 05 the
Provider and model endpoints, and ticket 16 the CLI that wraps this API.
Nothing in this document is a promise about those tickets beyond what they
already say.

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
| 400 | `unsupported_model` | the model string is malformed, or names a Provider this build cannot run |
| 400 | `faux_script_missing`, `faux_script_invalid` | a `faux/...` model needs `PAT_A_MAT_FAUX_SCRIPT`, and the script is missing or malformed |
| 401 | `unauthorized` | no valid bearer token |
| 404 | `not_found` | no such Session, Agent Slot or API route |
| 405 | `method_not_allowed` | the path exists but not for that method |
| 409 | `invalid_state` | the request is fine but not allowed in the Session's current state (Final approval of a Session that is not waiting for it; pausing, resuming or aborting a Session that is over) |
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
`working`, `done`, `failed`), `createdAt`, `updatedAt`.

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

## Models and the faux provider

A model string is `<provider>/<model>`. This build resolves only the **faux**
provider (`faux/m1`, `faux/anything`): a test and demo Provider whose turns are
scripted, so that no test ever calls a real LLM and no API key is ever read
from the environment. Every other Provider name is refused with `400
unsupported_model` until ticket 05 adds Providers.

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
`toolCalls` (`name`, optional `arguments`, `id`), and optional `stopReason` and
`errorMessage`. A turn with tool calls stops as `toolUse` unless it says
otherwise. When a Slot's turns run out the faux provider answers with an error
turn ("No more faux responses queued"), which fails the Session with that
message.

The script is read when a Session launches, so one daemon can serve several
Sessions with different scripts by rewriting the file in between.

A Session that is recovered after a restart continues its script rather than
starting it over: an Agent whose transcript already holds answers skips that
many turns of its list (the launch resolution takes a `consumed` count, which
is why the script file must still be in place when the daemon restarts).

**The request trace (test-only).** `PAT_A_MAT_FAUX_TRACE` names a file the faux
adapter appends one JSON line to per model request, *after* the pause gate of
the `AgentRuntime` — a request held back by a pause leaves no line:

```json
{ "at": "2026-12-20T10:15:34.391Z", "slot": "worker", "model": "m1", "request": 2,
  "messages": [ { "role": "system" }, { "role": "user", "text": "## Task …" },
                { "role": "toolResult", "toolCallId": "tool:…", "toolName": "bash",
                  "isError": true, "text": "Interrupted: the pat-a-mat Factory stopped …" } ] }
```

`messages` describes the context the model was given (text cut to 200
characters, tool calls as `{id, name}`), so a test can see that a request was
made and what it carried. It is a test seam, not a feature of the Factory; a
trace path that cannot be written fails the request loudly.

## Deliberately not here yet

- **WebSocket** events and streaming: the Dashboard polls this API (ticket 11).
- **Providers, model metadata, Provider limits** (ticket 05); the launch form
  takes a model string for now. Pausing holds every request of a Session; the
  Provider slots of ticket 05 come after that gate.
- **Environments, Secrets, Skills, Projects, GitHub** and the rest of the
  Dashboard (tickets 06–17, 30–34).
