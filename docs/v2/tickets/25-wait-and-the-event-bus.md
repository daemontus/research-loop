# 25: `wait` and the event bus

**Milestone:** M4. **Blocked by:** 24.

**What to build:**
- A `wait(for: [...], timeout?)` Control tool that ends the turn and puts the Agent to sleep.
- An event bus that wakes it on any of: Job completed, human message, timer, child finished. GitHub events are added in ticket 31.
- A sleeping Agent holds no Provider slot. Its Container stops after the grace period if it has no live Jobs.
- The system prompt discourages `sleep`-based waiting.

**Acceptance criteria**
- [ ] End-to-end tests for each wake source.
- [ ] Test: no Provider slot is held while waiting.
- [ ] Test: the Container stops while waiting with no Jobs, and restarts on wake.

