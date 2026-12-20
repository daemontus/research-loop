# 04: Durable conversations, plus pause, resume and abort

**Milestone:** M1. **Blocked by:** 03.

**What to build:**
- Every Agent's full message log is persisted. After a Factory restart, all Sessions continue exactly where they stopped.
- A tool call that was in flight during the crash is reported to the model as interrupted.
- Pause stops new model requests for a Session; resume continues it; abort ends it.
- All three are available through the API and as dashboard buttons.

**Acceptance criteria**
- [x] End-to-end test: kill the daemon mid-Session, restart it, and the Session completes with the conversation intact; the transcript shows no repeated turns.
- [x] End-to-end test: a tool call interrupted by the kill is reported to the model as interrupted.
- [x] End-to-end test: pause, then confirm no new requests reach the faux provider; resume, then the Session continues; abort leaves the Session in its final aborted state.

