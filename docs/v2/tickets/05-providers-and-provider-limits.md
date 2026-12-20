# 05: Providers and Provider limits

**Milestone:** M1. **Blocked by:** 03.

**What to build:**
- A dashboard page and API for Providers:
  - catalog Providers from pi-ai, with an API key;
  - custom OpenAI-compatible endpoints with a base URL and key;
  - keys stored in an owner-only secrets file, never returned in full by the API.
- Model metadata (context window, max output, reasoning levels) is discovered where possible and can be edited.
- Provider limits, with optional per-model overrides:
  - a semaphore on concurrent in-flight requests, taken right before each request and released when the stream settles;
  - an optional request budget per time window;
  - adaptive backoff on 429 and usage-limit errors;
  - v1's outage retry policy, ported.
- An Agent waiting for a slot shows a visible `queued` state, and paused Sessions hold no slots.
- The launch form lets you choose a Provider and model.

**Acceptance criteria**
- [ ] End-to-end test: with a concurrency limit of 1 and two Sessions, at most one request is in flight at any time, and the other Agent reports `queued`.
- [ ] Test: a window budget delays requests beyond the budget.
- [ ] Test: a faux 429 triggers backoff, then success.
- [ ] Test: pausing a Session frees its slot for another Session.
- [ ] The secrets file is created with mode 0600.

