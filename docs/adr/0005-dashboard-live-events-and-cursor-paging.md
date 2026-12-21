# Live Dashboard events over one WebSocket per client, with cursor-paged transcripts

The Dashboard keeps **one WebSocket per unlocked page** at `/api/events` and
subscribes **per view** (`overview`, one `session`, or one Agent `transcript`).
The server sends an event only for views a connection subscribed to. The token
arrives in the connection's **first frame** (`{ "type": "auth", "token" }`), not
in a header (browsers cannot set one on a WebSocket) and not in the URL.

Transcripts are read over REST **by cursor** (`after`/`before`, which are `seq`
values) with a hard page cap of 500 entries; no endpoint returns a whole
transcript. The daemon keeps a line-offset index per transcript file, validated
against the file's inode, size and mtime, so a page seeks to its lines instead
of re-reading the file; an append scans only the appended bytes. Partial tokens
of a streaming assistant message travel as `transcript.delta` events and are
never written to the JSONL transcript: the finalized message is one
`transcript.entry` at `message_end`.

REST stays the source of truth for initial loads and for every reconnect. The
socket only says what changed; a gap, a `resync` frame or a reconnect means the
client refetches its views from the cursors it holds.

## Considered Options

- **Polling the API.** It was the ticket-03 scaffold, and it made the UI's lag
  and event semantics part of every page. Rejected: the spec's daemon API is
  "a typed REST API plus one WebSocket per client".
- **Server-sent events.** One-way and one connection per view unless
  multiplexed; the spec names a WebSocket, which also lets the client
  authenticate and subscribe explicitly on the same connection.
- **The token as a query parameter** (`/api/events?token=…`) or a subprotocol.
  Rejected: a query string ends up in logs and history, and a subprotocol
  header is logged by proxies just the same. The first-frame handshake is
  visible, testable, and the token never appears in a URL.
- **Replaying missed events on reconnect.** Rejected: it would make the
  daemon hold per-client state or a global event log with no bound. Refetching
  from `seq` cursors over REST gives the same result with no replay buffer,
  because transcripts are append-only and cursors are `seq` values.
- **Hand-rolling RFC 6455 or a framework (socket.io).** `ws` is small and
  already in the dependency tree; a framework adds a protocol and a client
  bundle for a handful of JSON frames.
- **A test-only seeding endpoint or environment hook for the 20 000-entry
  test.** Rejected: the test writes the Session row and the JSONL with the
  daemon's own store and transcript writer into a temporary data directory
  before starting the daemon. The production surface does not change.

## Consequences

- Every client holds no durable state: an event lost to a slow client is
  dropped, the server sends `resync` with the last delivered frame `seq`, and
  the client refetches. A client that stays congested is closed (`1008`).
- A view's initial state is always one or two REST pages, so a reconnect costs
  one page read, not a transcript download: the initial transcript load is the
  newest page (`before=<lastSeq + 1>` after a one-entry page learns `lastSeq`).
- The event shapes, the client frames and the view specs are typebox schemas
  in `src/schema.ts` (`EventView`, `EventClientMessage`, `EventServerMessage`,
  `FactoryEvent`), documented in `docs/v2/api.md`.
- Partials never enter the durable log: `AgentRuntime.open` gained an
  `onDelta` hook fed by pi-agent-core's `message_update` events; a refused
  request emits a `reset` delta and records nothing.
- The transcript index is in-memory and per daemon process; a restart rebuilds
  it on the first page request (~32 ms for 20 000 entries).
- **Amended by [ADR-0006](0006-a-dedicated-inbox-view-for-notifications.md)
  (R1):** a fourth view, `inbox`, carries the Factory's own news — every
  `notification` and `notice` — and nothing else does. The rule above ("an
  event only for the views a connection subscribed to") holds without
  exception again.
