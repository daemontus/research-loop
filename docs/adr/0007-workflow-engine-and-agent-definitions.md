# Workflows are code on a generic engine; Agent definitions are files

Ticket 18 turns the hard-coded one-shot phase loop into a **generic Workflow
engine** and gives the Agents their prompts through editable **Agent
definitions**. This goes beyond ADR-0001 (loops run in the Factory) and
ADR-0002 (the loop sits behind `AgentRuntime`): it fixes how a Workflow,
its Slots and its states are declared, what is data and what is code, and
where the boundary between a Workflow author and the engine runs.

## Decision

- **A Workflow is a TypeScript module** in `src/workflows/`: Slots (each
  requiring one of the four Roles), the Control tools it offers, and a state
  machine whose state ids are the Session statuses the Factory writes. A
  transition mutates the Workflow's own data, calls the Factory's idempotent
  effects through a small `WorkflowHost` (checkpoint, integrate, delete notes,
  install a skill), and names the next state. Registration is a code edit
  (`BUILTIN_WORKFLOWS` in `src/workflows/registry.ts`, plus the name in
  `WorkflowName` in `src/schema.ts`); `GET /api/workflows` lists the built-ins
  and their Slots. Workflows are never dashboard data.
- **The engine owns everything that is not Workflow-specific**: the phase loop
  (opening message, continue, nudge), the control-tool binder and its
  `Correction:` results for illegal handoffs, the Final-approval wait, pause,
  resume, abort, human messages, the idle monitor, and recovery.
- **Recovery is replay.** The engine starts again from `initialState` with a
  fresh `initialData()`, answers each Agent phase from the Agent's transcript
  (the nth legal handoff of that state), and runs the transitions in order
  again. Effects are idempotent (a keyed Checkpoint, an Integrate that is
  already applied, a skill copy that is already there). The Session record
  persists the Workflow name and the resolved per-Slot bindings; a state's id
  is its status, so there is no second state column.
- **An Agent definition is a Markdown file** with YAML frontmatter under
  `<data dir>/agent-definitions/<id>.md`: name, Role, default skills, allowed
  tools, optional default model and Environment, and the system prompt as the
  body. The body is the Role's doctrine; what depends on the Workflow (mounts,
  control tools) is generated per Slot. The five bundled definitions are seeded
  when their files are missing; an unedited copy of an earlier bundled text is
  upgraded, an edited file is never overwritten. A definition is parsed strictly; a malformed file is
  reported (file and line) in the listing rather than failing the daemon.
- **Bindings are resolved at launch and validated before any side effect.**
  Each Slot is bound to a definition of the Slot's Role, with optional per-Slot
  model, Environment and skills overrides; the resolved bindings are stored on
  the Session and the Agent's system prompt is recorded into its transcript at
  launch, so editing a definition affects later Sessions only.
- **The one-shot flow is re-expressed on the engine** and the old hard-coded
  phase loop is deleted: its states, control tools, messages, purposes and
  statuses are unchanged.

## Considered Options

- **Workflows as data (JSON/YAML) editable in the Dashboard.** Rejected by
  the specification (Out of Scope) and because transitions need effects and
  TypeBox arguments; the engine is small because a Workflow is ordinary code
  with a testable seam.
- **A declarative transition table with static per-state transitions.**
  Rejected: the one-shot's transitions carry data (which submission, which
  skill outcome, how many rounds) and one-shot's `worker_working` is entered
  for several reasons. A transition function over per-run data stays honest
  and replayable.
- **Persisting engine data as the state (a snapshot instead of a replay).**
  Rejected: the transcript is already the conversation's source of truth; a
  separately persisted data snapshot could disagree with it after a crash. A
  replay that is deterministic by construction is easier to verify.
- **Editing the prompt of a running Session when its definition changes.**
  Rejected: the system prompt is the first transcript entry, and a model
  context that silently changes mid-conversation would break the meaning of
  its earlier turns and is not recoverable. New Sessions see the new prompt.
- **A YAML dependency for the frontmatter.** Rejected for now: a small strict
  parser (scalars, flow and block lists) is enough for the six fields, reports
  exact line numbers, and adds no dependency.
- **Keeping the hard-coded one-shot beside the engine.** Rejected: two
  sources of truth for the protocol; the engine test suite covers the one-shot
  transitions, and the existing end-to-end tests assert its observable
  behaviour unchanged.

## Consequences

- `src/workflows/one-shot.ts` replaces `src/sessions/one-shot.ts`; the
  manager keeps only engine-level plumbing (`#runWorkflow` host, phase, views,
  human turns).
- A Workflow's data type lives inside its transitions; the registry erases it
  and the engine creates it with `initialData()`. A Workflow author must keep
  transitions deterministic and effects idempotent (documented in
  `docs/v2/workflows.md`).
- Store schema version 13 adds `sessions.bindings`; the Session API grows
  `bindings` (required) and the `AgentRole` union grows `orchestrator` and
  `planner`.
- Tickets 19, 20, 21 and 32 add their Workflows as modules on the same engine;
  tree limits and the token budget (ticket 22) belong in the engine-level
  policy around it, not in a Workflow.
- A failed or aborted turn that was recorded in a transcript is left out of
  the replayed model context (`#openAgent`), because pi cannot continue a
  conversation whose last message is an assistant failure.
