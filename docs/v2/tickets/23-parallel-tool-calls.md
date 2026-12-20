# 23: Parallel tool calls

**Milestone:** M4. **Blocked by:** 03.

**What to build:**
- Enable parallel execution of several tool calls in one turn.
- A Control tool must be the only call in its turn; otherwise the model gets a correction.

**Acceptance criteria**
- [ ] End-to-end test: three `bash` calls that each sleep 2 s, in one turn, finish in well under 6 s.
- [ ] Test: a Control tool mixed with other calls is rejected with a correction.

