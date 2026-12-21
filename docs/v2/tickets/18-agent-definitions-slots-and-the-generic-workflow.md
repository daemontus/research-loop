# 18: Agent definitions, Slots and the generic workflow engine

**Milestone:** M2. **Blocked by:** 03, 10.

**What to build:**
- Agent definitions as Markdown files with frontmatter (name, Role, default skills, allowed tools, optional default model and Environment), editable in the dashboard.
- Bundled definitions: a general worker; a general reviewer that carries v1's advisor doctrine, ported and with "copy artifacts to reproduce" replaced by Notes and review views; an orchestrator; a planner; an integration worker.
- A generic workflow engine:
  - a Workflow is TypeScript that declares Slots, each with a required Role, and a state machine of Control tools;
  - the engine validates every handoff.
- One-shot is re-expressed on the engine.
- The launch form binds each Slot to an Agent definition, with model, Environment and skills per Slot.

**Acceptance criteria**
- [x] End-to-end test: launch one-shot with the reviewer Slot bound to a custom definition, and that definition's system prompt is used.
- [x] Test: binding a definition with the wrong Role to a Slot is rejected.
- [x] Test: an illegal Control tool in the current state gets a correction prompt.
- [x] A short guide in `docs/v2/workflows.md` explains how to write a Workflow.

