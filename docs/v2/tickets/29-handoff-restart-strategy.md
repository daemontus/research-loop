# 29: Handoff-restart strategy

**Milestone:** M4. **Blocked by:** 26.

**What to build:** the Agent writes its own handoff note and continues in a fresh context. The new context contains the bootstrap, the note and the Session state.

**Acceptance criteria**
- [ ] Seam-3 test, plus an end-to-end test in which the Agent continues after a restart and the old history no longer appears in requests.

