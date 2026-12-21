# 26: Compaction framework

**Milestone:** M4. **Blocked by:** 13, 18.

**What to build:**
- The Compaction strategy interface: a pure transform from messages, a budget and an optional compaction model to messages.
- The strategy and the compaction model (on any Provider) are chosen per Slot.
- Port v1's truncation heuristics as the default strategy.
- Every compaction is logged with the strategy, tokens before and after, and cost, and these are visible on the agent page.

**Acceptance criteria**
- [x] Seam-3 tests for truncation: the result fits the budget, tool calls and their results stay paired, and the bootstrap message is kept.
- [x] End-to-end test: a Session crossing the context threshold compacts and continues, and the metrics are recorded.

