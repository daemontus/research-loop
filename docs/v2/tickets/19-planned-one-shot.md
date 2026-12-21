# 19: Planned one-shot

**Milestone:** M2. **Blocked by:** 11, 18.

**What to build:**
- The planned one-shot Workflow:
  - the worker submits the Plan in chunks: `begin_plan`, then `add_plan_tasks` any number of times, then `submit_plan`;
  - the reviewer approves the Plan or requests changes;
  - the worker completes tasks in order, and the reviewer approves each task;
  - `propose_plan_amendment` adds, removes or modifies tasks that are not done yet, with the reviewer's approval.
- The session page shows the Plan with a status per task.

**Acceptance criteria**
- [x] End-to-end test with a faux script: a Plan submitted in three chunks, approval, two tasks completed, one amendment, completion.
- [x] Tests: completing a task out of order and amending a finished task are both rejected.

