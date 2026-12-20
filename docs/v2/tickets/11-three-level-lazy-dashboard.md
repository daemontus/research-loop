# 11: Three-level lazy dashboard

**Milestone:** M1. **Blocked by:** 03.

**What to build:**
- The dashboard hierarchy:
  - a factory overview of all Sessions, with status, rough progress, active Agents, cost placeholder and disk placeholder;
  - a session page with the task tree, Plans, statuses and reviews, and no transcripts;
  - an agent transcript page.
- Transcripts are a windowed list (TanStack Virtual), loaded in pages by cursor, with live streaming of new entries and partial tokens.
- One WebSocket per client, with a subscription per view; the server sends only events for subscribed views.
- One-shot Sessions skip the session page.

**Acceptance criteria**
- [x] API test: transcript paging returns stable cursors, and no endpoint returns a whole transcript.
- [x] A synthetic Session with 20k transcript entries stays responsive. Use a Playwright test that measures time to first render and scroll, with thresholds documented.
- [x] WebSocket test: a client subscribed to one Agent receives no events from other Sessions.

