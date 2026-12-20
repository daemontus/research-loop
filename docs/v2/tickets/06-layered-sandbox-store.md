# 06: Layered Sandbox store

**Milestone:** M1. **Blocked by:** 01, 03.

**What to build:**
- The Sandbox store from ADR-0003, adjusted by the findings of ticket 01, behind its interface: `create`, `openOverlay`, `checkpoint`, `openReviewView`, `integrate` (applied, or a Conflict with paths), `flatten`, `usage`, `export`, `scanGitHazards`, `archive`.
- One-shot moves onto it:
  - the worker works in an Overlay;
  - `submit_result` creates a Checkpoint;
  - each review round gets a fresh review view plus persistent Notes;
  - the Notes are deleted when the worker is accepted;
  - the Checkpoint is integrated, and the stack is flattened when the Session completes.

**Acceptance criteria**
- [ ] Seam-2 tests cover the following, and the suite also runs against the macOS check script's assumptions (documented):
  - Overlay isolation between two Agents;
  - Checkpoints being immutable;
  - review-view writes being discarded;
  - Notes persisting across rounds and being deleted on acceptance;
  - integration (applied or Conflict, including deletions);
  - flattening;
  - usage numbers.
- [ ] The one-shot end-to-end test from ticket 03 still passes on the new store, and a reviewer can no longer change what it reviews.
- [ ] No full copies of the Sandbox are made anywhere (asserted via usage).

