# 31: Watching GitHub and Binding

**Milestone:** M3. **Blocked by:** 25, 30.

**What to build:**
- An `EventSource` interface, with a polling implementation (notifications and events APIs, default 60 s, adapting to rate-limit headers) and a fake implementation for tests.
- A `watch(github: pr|issue)` tool, whose events (comments, reviews, CI results, merged or closed) wake a waiting Agent.
- Binding: at most one Agent per PR. An Agent bound to a PR finishes when the PR is merged or closed.
- Comments from users not on the Allowlist reach the Agent marked untrusted. The agent instructions say it may only reply to them or report them.
- The "PR ready for review" notification.

**Acceptance criteria**
- [x] End-to-end test with the fake EventSource: an Agent opens a PR, waits, is woken by a review comment, pushes a fix, waits again, and finishes on `merged`.
- [x] Test: a second Binding to the same PR is rejected.
- [x] Test: non-allowlisted comments arrive marked untrusted.
- [x] Test of the polling implementation against recorded API responses, including rate-limit backoff.

