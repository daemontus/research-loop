# Parallel Subagents, and Integration that drops what it excludes

Ticket 21 builds on ADR-0003 (layered Sandbox, fast-forward Integration only)
and ADR-0008 (Subagents are nested Workflow runs in one Session). It fixes
three things those ADRs left open: **how several Subagents run at once**,
**what Integration leaves out and drops**, and **what a Conflict hands back**.

## Decision

### Parallel Subagents

- **One `propose_subagent` call may name several Subagents** (`subagents: [ … ]`,
  at most 8). A Workflow effect, `host.runSubagents(requests)`, starts every
  child of the batch **at once** (`Promise.allSettled`) and returns their
  outcomes **in proposal order**. Each child keeps everything ADR-0008 gave it:
  its own Overlays over the Sandbox stack as it is at proposal time, its own
  Agents, Containers, transcripts, reviewer and Notes. A child's Overlay is
  never visible to a sibling.
- **Ids are allocated from the proposal, before any child starts** — the
  multi-task Workflow passes keys `data.proposed + 1 …` in proposal order, so a
  replay derives the same ids, transcript paths, Agent rows and Checkpoint keys
  whatever order the children resume or finish in.
- **Integration order is proposal order, never finishing order.** A child's own
  transitions still call `host.integrate(slot)` at its acceptance, but inside a
  batch the Factory **queues** that request against the Subagent and applies
  every queued Integration when the whole batch is over, walking the Subagents
  in proposal order. Which sibling becomes the Layer below the other is
  therefore the same on every replay, and a replay that resumes two children in
  a different order lands in the same Sandbox. (A batch of one is unchanged: it
  integrates before its outcome comes back.) This is the one place where a
  Workflow's `integrate` is not applied by the time it returns — the engine's
  rule is "idempotent and safe to repeat", not "already done".
- **The pause gate, abort and recovery are unchanged and apply to all children
  at once**: a paused Session parks every child's next request; aborting marks
  every non-terminal Subagent `aborted`; closing or crashing the Factory leaves
  all of them in flight and the next start resumes them all.

### Integration excludes, and drops

- **Cache paths and `.gitignore`-matched files are excluded** from Integration:
  neither can cause a Conflict, and both are **dropped** from the Layer that is
  integrated. The new top Layer is a filtered copy of the Checkpoint holding
  only the kept changes (a Checkpoint whose every change is excluded adds no
  Layer at all, and a dropped deletion is dropped too, so nothing of a
  Checkpoint can remove a file that is not in the Layer). The Checkpoint itself
  stays immutable and complete — a Review view of it still shows what its Agent
  produced. *Amended:* a file that is already in the Sandbox and that a rule
  matches by itself (a committed `Cargo.lock`) is not excluded. The reviewer
  accepted that change, and dropping it left the Agent's commit and the working
  tree in disagreement.
- **The `.gitignore` evaluation is a pure matcher** (`src/sandbox/gitignore.ts`)
  reading `.gitignore` files out of the Sandbox's Layer trees on the host. No
  `git` binary runs on Sandbox content, so ticket 14's hardening rule has
  nothing to harden; the semantics are pinned against real `git check-ignore`
  output in `test/gitignore.test.ts`, and what is *not* supported
  (`.git/info/exclude`, global excludes, POSIX classes, `core.ignoreCase`) is
  documented rather than silently different.
- **The rules are those of the tree the Checkpoint would leave behind** (the
  Sandbox stack with the Checkpoint on top), so a `.gitignore` the Checkpoint
  adds, changes or deletes counts.

### A Conflict hands back both versions

- A Conflict on a Subagent's Checkpoint behaves as ADR-0008 fixed it (nothing
  applied, `integration: "conflict"` with `conflictPaths`, the Session
  continues), and the Factory now **writes a Conflict report**: for each
  conflicting path both versions — what the Sandbox holds and what the Subagent
  produced — as bounded text (5 paths in full, 1500 characters per side,
  binaries named and never printed, Secret values redacted), at
  `<home>/sessions/<id>/subagents/<subagentId>/conflict-<checkpointId>.md`. It
  is written once and read back whenever the outcome is handed to the parent,
  so a replay hands the orchestrator the same text.
- **The integration worker is a Tier, not a special mode.** The multi-task
  Workflow supplies an implicit Tier `integration` that binds a child's `worker`
  Slot to the bundled `integration-worker` definition; a launch's own Tier of
  that name wins. The orchestrator proposes one with
  `propose_subagent { subagents: [{ workflow: "one-shot", brief: <both
  versions>, tier: "integration" }] }`. There is still **no automatic combining of content**: a
  person — or an Agent the orchestrator drives — decides what the combined
  result is.

### Workflow options

- A Workflow may declare `options` (boolean switches with a default and a
  description, reported by `GET /api/workflows`), a launch may set them
  (`LaunchSessionRequest.options`, validated against the chosen Workflow's
  declaration as `400` before anything is created), and `Session.options`
  holds the **effective** set, persisted for recovery (schema version 16).
- `SlotSpec.overlayWhen` is what an option may change by itself: with
  `orchestratorWrites: true` the multi-task orchestrator's Slot uses
  `persistent` instead of `read-only`, and — because a read-only Slot's Agent
  definition lists only read tools — such a Slot's Agent gets every generic
  tool instead of its definition's `allowedTools`. Its Overlay is frozen into a
  keyed Checkpoint and integrated fast-forward when the Session's reviewer
  accepts the orchestrator's result (before Final approval); a Conflict there
  fails the Session, naming the paths. Off (the default), nothing of ticket
  20's read-only orchestrator changes.

## Consequences

- A Workflow author can rely on: sibling Subagents never share an Overlay,
  their outcomes come back in proposal order, and their Integrations apply in
  that order at the end of the batch.
- A Sandbox whose repository ignores its build output can now let several
  Subagents build at once without a Conflict, and the build output never
  reaches a Layer, an export or a flattened Sandbox.
- A batch waits for its slowest child: the orchestrator acts again when every
  child of the batch is over (a `runSubagent` of one behaves exactly as it did
  in ticket 20).
- Tree limits — how many Subagents may be active at once, how deep they may
  nest, how many a Session may spawn — are **not** enforced here (ticket 22);
  the batch limit of 8 per call is the only bound.
