# 24: Background Jobs

**Milestone:** M4. **Blocked by:** 12.

**What to build:**
- `bash` with `background: true` returns a Job id immediately, and output goes to a log in the Agent's scratch.
- `job_status`, `job_output` (a tail or a line range) and `job_kill` manage Jobs.
- When a Job completes, a message is always injected at the next turn boundary. This is an implicit subscription.
- A Container is never stopped while any of its Jobs is alive.
- Jobs are shown on the agent page.

**Acceptance criteria**
- [ ] End-to-end test: start a Job, do other tool calls, and the completion message arrives with the exit code.
- [ ] `job_output` shows a tail of the output.
- [ ] `job_kill` works.
- [ ] Test: the idle grace period does not stop a Container with a live Job.

