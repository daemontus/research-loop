# 27: Threshold-summary strategy

**Milestone:** M4. **Blocked by:** 26.

**What to build:** when the context reaches X% of the window, the oldest N% of the history is summarised by the compaction model into one note.

**Acceptance criteria**
- [x] Seam-3 tests with a faux compaction model: the result fits the budget, the pairing invariants hold, and X and N are respected.

