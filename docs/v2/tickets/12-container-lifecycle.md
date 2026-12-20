# 12: Container lifecycle

**Milestone:** M1. **Blocked by:** 04.

**What to build:**
- Each Agent's Container is stopped after a grace period (default 10 minutes, configurable) when the Agent is idle, for example while waiting for Final approval or a human.
- The Container is restarted with the same mounts when the Agent wakes. Files survive; processes do not.

**Acceptance criteria**
- [x] End-to-end test with a short grace period: an idle Agent's Container is stopped, a human message wakes the Agent, its Container restarts, and files written earlier are still present.

