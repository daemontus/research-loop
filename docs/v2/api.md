# pat-a-mat API

The Factory daemon serves a typed REST API on the address it listens on
(`--host`, default `127.0.0.1`; `--port`, default `8787`) and, on the same
origin, the Dashboard. The shapes below are the typebox schemas in
`src/schema.ts`: the API, the store and the Dashboard all use them, so this
page and the code cannot drift apart.

Ticket 11 adds the WebSocket and cursor-heavy transcript views, ticket 05 the
Provider and model endpoints, ticket 04 pause, resume and abort, and ticket 16
the CLI that wraps this API. Nothing in this document is a promise about those
tickets beyond what they already say.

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
| 409 | `invalid_state` | the request is fine but not allowed in the Session's current state (Final approval of a Session that is not waiting for it) |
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
| `status` | `SessionStatus` | `worker_working`, `reviewer_reviewing`, `awaiting_final_approval`, `completed`, `failed` |
| `error` | string or null | why the Session failed |
| `createdAt`, `updatedAt` | date-time | |
| `agents` | `AgentSummary[]` | in Slot order |

`AgentSummary`: `id` (`agt_` + 8 hex), `sessionId`, `slot` (`worker`,
`reviewer`), `role` (`worker`, `reviewer`), `model`, `status` (`idle`,
`working`, `done`, `failed`), `createdAt`, `updatedAt`.

### `GET /api/sessions`

`200` `{ "sessions": [Session, ...] }`, newest first.

### `GET /api/sessions/{id}`

`200` `Session`. `404 not_found` for an unknown id.

### `POST /api/sessions/{id}/final-approval` — the Operator signs off

Body `FinalApprovalRequest` (optional; an empty body is fine):

```json
{ "note": "looks right, ship it" }
```

`note` is optional and goes to the daemon log. Answers `200` with the `Session`
in its final state: the run removes its Containers, marks the Agents `done` and
moves the Session to `completed` before the response is sent. Any other state
is `409 invalid_state`, for example approving a Session that is still working,
already `completed`, or `failed`.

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
(`isError: true`), so they appear as `toolResult` entries.

`404 not_found` for an unknown Session or Slot; `400 invalid_request` for an
`after` or `limit` that is not a non-negative integer in range.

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

## Deliberately not here yet

- **WebSocket** events and streaming: the Dashboard polls this API (ticket 11).
- **Providers, model metadata, Provider limits** (ticket 05); the launch form
  takes a model string for now.
- **Pause, resume, abort** and resuming Sessions after a daemon restart
  (ticket 04).
- **Environments, Secrets, Skills, Projects, GitHub** and the rest of the
  Dashboard (tickets 06–17, 30–34).
