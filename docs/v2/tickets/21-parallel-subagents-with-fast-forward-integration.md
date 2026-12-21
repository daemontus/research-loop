# 21: Parallel Subagents with fast-forward Integration

**Milestone:** M2. **Blocked by:** 08, 20.

**What to build:**
- The orchestrator may propose several Subagents at once, and they run in parallel in separate Overlays.
- Integration is fast-forward-only:
  - Cache paths are excluded;
  - files matched by `.gitignore` inside any repo in the Sandbox are excluded from conflict checks and dropped;
  - a Conflict returns both versions to the orchestrator, which typically spawns the bundled integration worker.
- A Workflow option, `orchestratorWrites`, gives the orchestrator its own Overlay.

**Acceptance criteria**
- [x] End-to-end test: two parallel children touch disjoint files and both are integrated automatically.
- [x] End-to-end test: two children edit the same tracked file. The second gives a Conflict, an integration worker resolves it, and it is integrated.
- [x] Test: both children produce different gitignored build output (such as a `target/` dir), and no Conflict arises.
- [x] Test: `orchestratorWrites` works when enabled.

