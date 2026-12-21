# Subagents are nested Workflow runs in one Session; Tiers are named binding sets

Ticket 20 adds the **multi-task** Workflow: a read-only orchestrator splits
the work and proposals Subagents, which are Workflows themselves, composed
recursively. This goes beyond ADR-0007 (the generic Workflow engine) and
ADR-0003 (the layered Sandbox): it fixes how a Workflow runs *another*
Workflow inside one Session, what a Subagent is on the record, how its Agents,
transcripts, Overlays and Notes are named, how a **Tier** picks bindings, and
what the parent's reviewer sees.

## Decision

- **A Subagent is a child Workflow run in the same Session.** The engine does
  not change: a Workflow hosted by the Factory calls a new `WorkflowHost`
  effect, `runSubagent { key, workflow, brief, tier? }`. The Factory resolves
  the child's Slots, opens its Agents, and drives the child's Workflow with a
  second `runWorkflow` call (the child's prompt is the brief, and its Final
  approval is auto-approved because its own reviewer's acceptance completes
  it). The child runs to a terminal state synchronously inside the parent's
  transition; tickets 20 runs **one at a time**, ticket 21 runs several in
  parallel.
- **A Subagent is recorded on the Session** (`Session.subagents`, schema
  version 15): id, parent, depth, Workflow, brief, Tier, status, accepted
  result, its own reviewer's verdict, integration outcome and Conflict paths,
  the Checkpoint ids its own Slots froze, its resolved bindings and its own
  Agents. The list plus `parent` is the tree the Session page draws.
- **Ids are deterministic, so replay is exact.** A Subagent's id is its
  parent's id (or `sa-` at the root) followed by the ordinal of the
  `propose_subagent` handoff in the parent orchestrator's transcript:
  `sa-1`, then `sa-1-1` for the first child of `sa-1`. A replay after a crash
  derives the same id, so it finds the recorded Subagent, reopens the same
  Agents and Overlays by name, and repeats no turn and no Checkpoint. Its
  own Agents' ids are `<subagentId>.<slot>` (deterministic and unique in the
  Session), which is also their transcript directory name, their Agent row's
  `slot`, their transcript entries' `slot`, their Container name's suffix and
  the URL segment of the transcript and human-message routes. The charset is
  restricted; a path separator, `..` or anything else is a `400`.
- **Each Subagent has its own State.** Its persistent Overlays are
  `<subagentId>.<slot>`, its scratch overlays and Notes are prefixed the same
  way, its Checkpoints are frozen from its own Overlays with its Workflow's
  own keys, and its own reviewer is a fresh Agent of its Workflow's reviewer
  Slot. The only things shared are the Session's Sandbox stack, its `/skills`
  view, its Secrets grants and its usage rollups (per Agent).
- **Integration happens on acceptance, inside the child's own Workflow.** The
  child's transitions call `host.integrate(slot)` as before; the Factory
  resolves the Slot against the child's Overlays. Inside a Subagent a
  **Conflict** is not fatal: the conflicting Checkpoint stays unapplied (its
  earlier Checkpoints of the same Overlay were applied), the Subagent's record
  says `conflict` with the paths, and the orchestrator gets the paths in the
  outcome message that opens its next turn. At the root a Conflict still
  fails the Session (ticket 18's behaviour). A Subagent that fails or runs out
  of turns does not fail the Session either: its record says `failed` with the
  reason, and the orchestrator decides what to do next.
- **The parent's reviewer sees only the child's report and verdict.** The
  reviewer message is built from the Subagent records' outcome fields (report,
  summary, artifacts, verdict, status, integration, conflict paths, error) and
  nothing else — no child transcript, Notes, Overlay or Sandbox view. The
  orchestrator likewise only receives the outcome message.
- **A Slot can be read-only.** `SlotSpec.overlay` gains `"read-only"`: every
  phase of that Slot mounts a fresh throw-away view of the current Sandbox
  stack **read-only** (`/sandbox` bound `ro`). The multi-task orchestrator is
  such a Slot, so the read-only guarantee does not depend on its Agent
  definition's `allowedTools`. Its own writes fail with `Read-only file
  system` and nothing enters the Sandbox. The multi-task reviewer also gets a
  read-only view (`ViewRequest` `{ kind: "read-only" }`) beside its Notes.
- **Tiers are named, partial binding sets defined at launch**
  (`LaunchSessionRequest.tiers`, persisted as `Session.tiers`). The
  orchestrator picks one by name (`propose_subagent { tier }`), never a raw
  model. A child Slot's bindings resolve field by field in this order: the
  Tier's binding for the child Slot id; the Session's binding for the same
  Slot id; the Session's binding with the same Role; the child Workflow's
  default definition (else the bundled definition named after the Role);
  the definition's own `model`, `environment` and `skills`; and the Session's
  launch model and Environment. A Tier is validated at launch for its name,
  keys, definition, model, Environment and skills; a Role mismatch against a
  child Slot can only be known when the child is proposed and is a
  `Correction:` that changes nothing.
- **A Workflow may expose its own reviewer's verdict** (`WorkflowDefinition.verdict`),
  the counterpart of `result`: the one-shot and the multi-task return the
  accepting handoff's feedback, the planned one-shot the last approved task's
  feedback. Without it a Subagent's verdict is null.
- **The faux script can be keyed per Agent instance** (backwards compatible):
  `agents["<agentId>"]` wins over `agents["<slot>"]`, where a nested Agent's
  id is `<subagentId>.<slot>`, so a test can script a Subagent's Agent apart
  from the Session's own Slot of the same name. All Agent identity paths
  (transcript path, Agent row, usage row, trace `slot`, event `slot`) use the
  Agent id.

## Considered Options

- **A Subagent as its own Session.** Rejected: it would have its own
  Sandbox, so integration into the parent would mean copying or a second
  stack; the Specification says one Sandbox per Session and overlays over it.
- **A Subagent id from the proposing tool call's random id.** Rejected: a
  replay would generate a new id, duplicating Agents, transcripts and
  Checkpoints.
- **A second status column for a child Workflow's state.** Rejected by
  ADR-0007: a state's id is the status; a Subagent's own `status` holds the
  child's state id while it runs, and the Session's `status` stays its own
  Workflow's state.
- **Letting the orchestrator write through its own Overlay by default.**
  Rejected: the Specification's multi-task orchestrator is read-only by
  default; ticket 21+ can add an opt-in `orchestratorWrites` option that gives
  it a persistent Overlay.
- **Collecting Child Agents into `Session.agents`.** Rejected: existing
  clients and tests read `Session.agents` as the Session's own Slots; nested
  Agents are listed under their Subagent (`Session.subagents[].agents`).
- **Failing the Session on a Subagent failure or Conflict.** Rejected: the
  orchestrator is the one that judges; ticket 21 adds an integration worker
  for Conflicts, and an orchestrator can retry or report a failed child.

## Consequences

- `Session` grows `tiers` and `subagents`; `SessionStatus` grows
  `orchestrator_working`; `TranscriptPurpose` grows `subagent-result`;
  `WorkflowName` grows `multi-task`; store schema version 15 adds
  `sessions.tiers`, `sessions.subagents` and `agents.subagent_id`.
- A multi-task Session has no `Session.plan`; a planned Subagent keeps its
  Plan on its own record (`Subagent.plan`).
- Ticket 21 (parallel Subagents) builds on `runSubagent`: it must allow
  several outstanding children, add the `.gitignore`/Cache exclusion to
  integration and an integration worker for Conflicts. Ticket 22's tree
  limits and token budget are engine-level policy around `runSubagent`.
- Recovery replays a Session's transitions and each child's transitions from
  the transcripts; the deterministic ids and idempotent effects (keyed
  Checkpoints, an Integration that is already applied) are what make it exact.
