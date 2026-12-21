# 20: Multi-task, one Subagent at a time

**Milestone:** M2. **Blocked by:** 06, 18.

**What to build:**
- The multi-task Workflow, with a read-only orchestrator.
- `propose_subagent` takes `{workflow, brief, tier?}`. Subagents are Workflows themselves (one-shot, planned or multi-task), composed recursively. Slot bindings are inherited from the Session.
- Tiers are named alternative binding sets defined at launch.
- Each Subagent gets its own fresh reviewer, and the parent's reviewer sees only the child's report and verdict.
- The Subagent's Checkpoint is integrated on acceptance.
- In this ticket, Subagents run one at a time.
- The session page shows the Subagent tree.

**Acceptance criteria**
- [x] End-to-end test: an orchestrator delegates to a one-shot child and a nested multi-task child. Each has its own reviewer. Results are integrated, and the tree renders.
- [x] Test: a Tier selection uses that Tier's bindings.
- [x] Test: the orchestrator cannot write to the Sandbox.

