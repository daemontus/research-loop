# 33: Running an epic

**Milestone:** M3. **Blocked by:** 21, 31, 32.

**What to build:**
- Multi-task launched on an epic label:
  - the orchestrator reads the issues and their dependency graph;
  - it runs one Subagent per issue, each bound to its issue, which opens one PR and stays bound until merge;
  - an issue whose blocker is not merged yet waits, via `wait`, for the blocker PR's `merged` event, then branches from the updated main;
  - independent issues run in parallel.
- Nothing ever merges automatically.

**Acceptance criteria**
- [ ] End-to-end test with the fake GitHub: three issues A, B (blocked by A) and C. A and C run in parallel and open PRs. B starts only after a simulated merge of A, and branches from the new main. All PRs are left for the human.

