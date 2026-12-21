# Notifications and owner notices reach the `inbox` view, not every subscription

Ticket 11's Dashboard subscribed **per view** and received only the events that
view covers. Ticket 14 added **owner notices** (the disk guard, a crash) and
ticket 15 added **notifications** (Final approval needed, a Session finished,
…), and both were published to **every** subscription of every view: the needs-you
badge, the notice banner and the browser notifications are not tied to the page
the Operator is on.

That contradicted this ADR's own rule, and ADR-0005's first paragraph, that the
server sends an event only for views a connection subscribed to: a connection
subscribed to Session A's transcript received a notification naming Session B.

There is a fourth view, **`inbox`**:

- it carries every `notification` and `notice`, plus the `session` and
  `session.removed` events that can open or clear an inbox item;
- `notification` and `notice` events reach an `inbox` subscription **only**;
- the Dashboard's shell subscribes to `inbox` once per unlocked page, beside
  the view of the page it is showing — a connection holds several subscriptions.

## Considered Options

- **Keep the broadcast and document it.** Rejected: ticket 11's isolation is a
  property the suite asserts on raw socket frames, and an exception in it is an
  exception in ADR-0005 for every later ticket (a GitHub event, a compaction
  notice, …) to copy.
- **Send everything to every view and filter in the client.** Rejected: the
  server would ship Session records, including another Session's title, to a
  client that subscribed to one Session.
- **A separate WebSocket for the inbox.** Rejected: ADR-0005 is one socket per
  page with a subscription per view; a second socket doubles the reconnect and
  auth paths for one view.
- **Put the notifications on the `overview` view.** Rejected: the overview is
  about Sessions, and a page that is not the overview (a transcript, the
  providers page) would still have to subscribe to it, which is the broadcast
  again under another name.

## Consequences

- `EventView` (`src/schema.ts`) has four kinds; `docs/v2/api.md` documents all
  four and which events each carries.
- The Dashboard's `EventClient` refcounts subscriptions, so the shell and the
  inbox page can hold the same view and either may let go first.
- An owner-only notification is still published twice — as `notice` (the
  banner) and as `notification` (the badge, the browser notifications) — and
  both go to `inbox`.
