# 22: Tree limits and token budget

**Milestone:** M2. **Blocked by:** 13, 20.

**What to build:**
- Optional limits per Session, each of which can be unlimited:
  - max depth (default 6);
  - max concurrent active Agents (default 16);
  - max total spawned (default unlimited);
  - v1-style limits on review rejections.
- A proposal over a limit is rejected with a reason the orchestrator can act on.
- An optional token budget pauses the Session and notifies the owner when it is exhausted.
- All of these are set in the launch form's advanced options.

**Acceptance criteria**
- [x] Tests for each limit, including unlimited.
- [x] End-to-end test: an exhausted budget pauses the Session and raises a "needs you" item, and raising the budget allows the Session to resume.

