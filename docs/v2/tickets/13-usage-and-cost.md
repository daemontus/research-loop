# 13: Usage and cost

**Milestone:** M1. **Blocked by:** 05.

**What to build:**
- Record tokens per request (input, output, cache read, cache write) and an estimated cost, from catalog prices or prices the Operator enters.
- Roll the totals up per Agent, Session, Provider and day.
- Show them on the overview, the session page and a usage page.

**Acceptance criteria**
- [x] Test: faux requests with known usage give correct per-Agent, per-Session, per-Provider and per-day totals and costs.
- [x] A price edit affects later estimates only.

