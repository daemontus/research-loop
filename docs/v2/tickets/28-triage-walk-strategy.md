# 28: Triage-walk strategy

**Milestone:** M4. **Blocked by:** 26.

**What to build:**
- The compaction model gets the whole session as a cached prefix, then is asked about windows of about 20 interactions per call.
- For each interaction it returns a structured decision: keep, keep-output, summarize (with replacement text), or drop.
- The decisions are applied, and the result is checked against the budget, falling back to truncation if it is still too large.

**Acceptance criteria**
- [ ] Seam-3 tests: the decisions are applied correctly, windows cover the whole history exactly once, malformed model output is handled, and the fallback works.
- [ ] The request shape keeps the cacheable prefix identical across window calls (tested).

