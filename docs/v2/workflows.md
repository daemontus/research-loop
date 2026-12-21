# Writing a Workflow

A **Workflow** says which **Slots** take part in a Session, which control tools
move it from state to state, and what the Factory does at every handoff. It is
**TypeScript code in the bundle**:

- a Workflow is a module under `src/workflows/` — never data, and not editable
  in the Dashboard (see `docs/v2/SPEC.md` → Out of Scope);
- it is registered in `src/workflows/registry.ts` and its name is added to the
  `WorkflowName` union in `src/schema.ts` (the API schema and the CLI's
  `--workflow` check both read that union);
- the Agents that fill its Slots are **Agent definitions** — Markdown files
  with frontmatter, edited in the Dashboard (`#/agents`) and bound to the
  Slots at launch.

`src/workflows/one-shot.ts` is the worked example: the whole one-shot flow in
one file.

## Slots and Roles

```ts
import type { SlotSpec } from "./types.ts";

const slots: readonly SlotSpec[] = [
  { id: "worker", role: "worker", name: "Worker", overlay: "persistent" },
  { id: "reviewer", role: "reviewer", name: "Reviewer", overlay: "scratch", notes: "reviewer" },
];
```

- **`id`** is the Slot's name in the API (`bindings.worker`,
  `GET /api/workflows`, the Agent's `slot` on the Session).
- **`role`** is the Role a bound Agent definition must have: `worker`,
  `reviewer`, `orchestrator` or `planner`. Binding a definition of another
  Role is `400 role_mismatch` at launch, before anything is created.
- **`overlay: "persistent"`** gives the Slot one Overlay of its own for the
  whole Session: its work accumulates there and Checkpoints are frozen from it.
  **`"scratch"`** gives it a throw-away view whenever it acts (its writes
  vanish). **`"read-only"`** (ticket 20) mounts a fresh throw-away view of the
  current Sandbox stack **read-only** on every phase: the Agent reads the
  Sandbox and cannot change it, whatever its Agent definition's `allowedTools`
  allow (the multi-task orchestrator).
- **`notes`** is the name of the Notes directory the Slot's Agent gets at
  `/notes` (reviewers keep their Notes across rounds; the Workflow decides when
  to delete them).

A launch binds every Slot to an Agent definition (see "How bindings, model,
Environment and skills reach an Agent" below). A Workflow may declare
`defaultBindings` for Slots the Operator usually does not change:

```ts
defaultBindings: { worker: { definition: "worker" }, reviewer: { definition: "reviewer" } },
```

A Slot with neither a launch binding nor a default is `400
missing_slot_binding`.

## Control tools

A Control tool is a tool the Agent calls to hand over; the Workflow validates
every call. Declare them with TypeBox parameters (the same schemas the model
sees):

```ts
import { Type } from "typebox";
import type { ControlToolSpec } from "../sessions/control-tools.ts";

const tools: readonly ControlToolSpec[] = [
  {
    name: "submit_result",
    label: "Submit Result",
    description: "Hand your result to the reviewer. ...",
    roles: ["worker"],
    parameters: Type.Object({
      summary: Type.String(),
      report: Type.String(),
    }),
    accepted: "Your result was submitted to the reviewer. End your turn and wait for its verdict.",
  },
];
```

- **`roles`** is which Roles may call the tool. Every Agent of the Session is
  offered every control tool of the Workflow, so a wrong-Role call gets a
  correction rather than a missing tool.
- **`accepted`** is the tool result the Agent sees when the call is legal. A
  legal call **ends the Agent's turn** (`terminate: true`).
- The binder (`bindControlTools` in `src/sessions/control-tools.ts`) refuses an
  illegal call and changes nothing:

  | Illegal move | `Correction:` message starts |
  | --- | --- |
  | not the active Slot's turn | `it is not the <slot>'s turn (<slot> is working).` |
  | the wrong Role | `<tool> belongs to the <role> Role; you are the <role>.` |
  | a tool that is not legal in the state | `<tool> is not a legal control tool in the state <state>.` |
  | called alongside other tools in the turn | `a control tool must be the only tool call in its turn, and this turn calls <n> tools.` |
  | a second control tool in one turn | `you already called <tool> in this turn; a turn takes one control tool call.` |
  | the state's own check refused the arguments | whatever the state's `validate` returned |

  Every correction ends with `Nothing changed, and the Session has not moved
  on. Legal control tools for you now: <list>.` and is an error tool result, so
  the model can call a legal tool on its own.
- A turn that ends **without** any control tool is not an error: the Factory
  sends a nudge (`nudgeMessage`, purpose `nudge`) naming the state and the
  legal tools, and fails the phase after `MAX_NUDGES` (3) turns without one.

## States: the state machine

A Workflow lists its states by id. **A state's id is the Session status the
Factory writes while the Session is in it** — `worker_working`,
`reviewer_reviewing`, `awaiting_final_approval`, `completed`, ... — so the
Dashboard's status badge is the Workflow's state.

There are three kinds of state:

```ts
import type { WorkflowDefinition } from "./types.ts";

const workflow: WorkflowDefinition<MyData> = {
  name: "my-workflow",
  title: "One line for GET /api/workflows",
  slots,
  controlTools: tools,
  initialState: "worker_working",
  initialData: () => ({ /* a fresh data value for one run */ }),
  states: {
    worker_working: {
      kind: "agent",
      slot: "worker",
      legal: ["submit_result"],
      opening: ({ prompt, visit }) => ({ purpose: "task", text: `## Task\n${prompt}\n\n...` }),
      transition: async ({ data, handoff, host }) => {
        await host.checkpoint("worker", { key: "submit:1", label: "the worker's result" });
        return "reviewer_reviewing";
      },
    },
    awaiting_final_approval: {
      kind: "final-approval",
      log: "awaiting Final approval",
      onApproved: () => "completed",
    },
    completed: { kind: "terminal", outcome: "completed", log: () => "completed" },
  },
};
```

### An `agent` state

- **`slot`** names the Slot whose Agent acts (one Agent acts at a time).
- **`legal`** lists the control tools legal in this state. Each must be
  declared in `controlTools` and its `roles` must include the Slot's Role:
  `validateWorkflowDefinition` throws on a definition that gets this wrong.
- **`opening({ data, prompt, visit, host })`** returns the Factory message that
  starts each visit: `{ purpose, text }`. `purpose` is one of the transcript
  purposes (`task`, `review`, `changes-requested`, `nudge`, `skill-review`,
  `skill-approved`, `skill-rejected`, `plan`, `plan-review`, `task-review`,
  `amendment-review`, `human`) and is what transcript recovery looks for.
  `visit` is 1-based: the nth time this state is entered in the run.
  **A state's purpose must be the same on every visit** (recovery matches the
  purpose of the opening it is about to send), and **two states of the same
  Slot must not share a legal tool**: recovery counts the handoffs of the
  state's legal tools in the Slot's whole transcript, so the nth visit of a
  state is the nth accepted call of its legal tools.
- **`view(data)`** (optional) picks the Sandbox view the Agent acts in:
  - `{ kind: "slot" }` (the default) — the Slot's own Overlay: its persistent
    one, or a throw-away scratch view for a `scratch` Slot;
  - `{ kind: "scratch", id, label }` — a throw-away Overlay over the current
    Sandbox stack, discarded when the phase ends;
  - `{ kind: "review", checkpoint, notes? }` — a fresh Review view on a
    Checkpoint plus the Slot's Notes. The `reviewer_reviewing` state of the
    one-shot uses `{ kind: "review", checkpoint: data.checkpointId, notes:
    "reviewer" }`.
- **`validate(tool, params, { data, prompt, host })`** (optional) is the
  state's own check of a control tool's arguments, run after the engine's
  checks. Return a reason to refuse the call (it becomes a `Correction:`) or
  null. The one-shot's `worker_working` calls `host.validateSkillProposal` for
  `propose_skill_install`.
- **`transition({ data, handoff, host, prompt, autoApproveFinal })`** runs
  after a legal handoff. It **mutates `data`**, calls the Factory's effects
  through `host`, and returns the **next state's id**. Throwing fails the
  Session with the message (a Conflict is one of those: see "Effects").

### A `final-approval` state

The Session waits for the Operator's Final approval (`awaiting_final_approval`
in the one-shot). `log` is the daemon log line; `onApproved` returns the next
state's id. The Factory raises the `final_approval_needed` notification with
`workflow.result(data)` inline. While the Session waits, a human message the
Operator sends wakes the Agent it is addressed to without leaving the state.

### A `terminal` state

`outcome` is `completed`, `failed` or `aborted`. `log(data, autoApproveFinal)`
is the daemon log line (defaults to the outcome). A `failed` state may carry a
`message` for the Session's `error`. Every Workflow must have a `completed`
terminal state — and the state a Session completes in must be called
`completed` itself (`validateWorkflowDefinition` throws otherwise), because a
state's id is the Session status and a Session's terminal statuses are the
schema's own three.

The rest of a Session's life is **engine-level**, identical for every Workflow:
pausing and resuming (the pause gate holds new model requests), aborting,
human messages, the idle-monitor stopping Containers, and recovery from
transcripts.

## Effects: what a transition may ask the Factory to do

Everything that touches the Sandbox store or the Skill library goes through
`host` (the `WorkflowHost` in `src/workflows/types.ts`):

| Effect | What it does |
| --- | --- |
| `host.checkpoint(slot, { key, label })` | Removes the Slot's Container and freezes its persistent Overlay into a Checkpoint. **Keyed and idempotent**: a replay with the same key returns the same Checkpoint. |
| `host.integrate(slot)` | Integrates every Checkpoint of the Slot's persistent Overlay into the stack, fast-forward only. A Conflict throws (`Integration Conflict: the Checkpoint ... changes paths ...`), failing the Session — there is no automatic content merge. |
| `host.deleteNotes(name)` | Deletes a Notes directory (the Slot's `notes` name). |
| `host.installSkill(proposal)` | Installs a skill the reviewer approved into the Session's `/skills` view. Never throws; returns `{ ok, ... }`. Repeating it is a no-op. |
| `host.skillLookup(name)` | What the Factory knows about a skill for this Session (library record, already installed) — for a decision message. |
| `host.validateSkillProposal(params)` | The Factory's check of a `propose_skill_install` call. |
| `host.savePlan(plan)` | Saves the Session's Plan (ticket 19), so `Session.plan`, the API and the Dashboard show it. Writing the same Plan twice changes nothing; `null` clears it. |
| `host.validateSubagentProposal(params)` | The Factory's check of a `propose_subagent` call (ticket 20): the Workflow exists, the brief is not blank, a named Tier exists, and the child's Slots can be bound. Return a reason to refuse, or null. |
| `host.runSubagent(request)` | Run one **Subagent** (ticket 20): `{ key, workflow, brief, tier? }` — a child Workflow run in the same Session, to a terminal state, returning a `SubagentOutcome` (id, status, result, verdict, integration, conflict paths, error). `key` is the Workflow's own deterministic key (the multi-task Workflow passes the ordinal of its `propose_subagent` handoff); the Factory builds the Subagent id from it. Idempotent by that id: a replay returns the recorded outcome without running a finished Subagent and resumes an interrupted one. An Integration Conflict inside a child does not throw — it comes back in the outcome. |
| `host.log(line)` | A daemon log line (the Factory prefixes the Session id). |

**Replay rule:** a transition may run again after a restart, so every effect
must be idempotent (the built-ins are) and `data` must be rebuildable by the
transitions from `initialData()`. Never keep run state anywhere but `data`.

**A Workflow's result and verdict.** `result(data)` is the accepted result a
notification carries inline; `verdict(data)` (ticket 20) is what a Subagent's
parent orchestrator is told beside the child's report — the built-ins return
their own reviewer's accepting feedback, and a Workflow without `verdict`
gives a Subagent a null verdict.

## Recovery: how a restart lands in the same state

The daemon persists the Session's **workflow name**, its **resolved per-Slot
bindings** (`sessions.bindings`, schema version 13) and its status (the state
id), and each Agent's transcript. On a restart the engine starts again from
`initialState` with a fresh `initialData()`, and for every Agent state it asks
the transcript:

- Has this phase's handoff already been recorded? For the `visit`-th visit of
  the state, the `visit`-th non-error tool result naming a tool in `legal` is
  the handoff: the phase is answered from the transcript, no view is opened
  and the model is not asked again.
- Was the opening message delivered? Has the last turn ended with a nudge?
  Whatever the transcript says decides whether the next step sends the
  opening, continues the conversation, or nudges.
- A `final-approval` state re-raises its notification (deduplicated) and waits
  again.

Then the transitions run in order with the recorded handoffs, rebuilding
`data`. That is why `initialData` must return a fresh value and transitions
must only mutate their own `data`.

A failed or aborted turn (a request the Factory stopped mid-stream) stays in
the transcript for the record but is left out of the model context replay.

## How bindings, model, Environment and skills reach an Agent

At launch, each Slot is bound to an **Agent definition**:

```json
{
  "prompt": "…",
  "model": "faux/m1",
  "workflow": "one-shot",
  "bindings": {
    "worker":   { "definition": "worker" },
    "reviewer": { "definition": "rust-reviewer", "model": "anthropic/claude-sonnet", "environment": "rust", "skills": ["rust-guidelines"] }
  }
}
```

Precedence, field by field:

- **definition**: `bindings.<slot>.definition`, else the Workflow's
  `defaultBindings.<slot>.definition`, else `400 missing_slot_binding`. Its
  Role must be the Slot's Role (`400 role_mismatch`); an unknown or malformed
  definition is `400 unknown_agent_definition` / `invalid_agent_definition`.
- **model**: `bindings.<slot>.model`, else the definition's `model`, else the
  launch's `model`.
- **environment**: `bindings.<slot>.environment`, else the definition's
  `environment`, else the launch's `environment` (then the built-in
  `default`). Each Slot's Agent gets its own Container image and Cache paths.
- **skills**: the launch's `skills` always apply, plus
  `bindings.<slot>.skills` (which replace the definition's default `skills`).
  The Session's `/skills` view holds the union; each Agent's system prompt
  lists its own Slot's skills.
- **allowedTools**: from the definition only (a binding cannot change it).
  It filters the **generic** tools (`bash`, `read_file`, `write_file`,
  `edit_file`, `list_dir`, `grep`, `read_image`) the Agent gets; the
  Workflow's control tools are always added by the engine.

The Agent's **system prompt** is built once, at launch:

```
<the definition's body (Markdown after the frontmatter)>
## Environment      <- the Slot's Environment description, Cache paths, nested Podman
## Skills           <- the Slot's skills, only when it has any
```

The prompt is recorded as the conversation's first transcript entry. Editing a
definition afterwards changes later Sessions only: a running Session keeps the
prompt it launched with (and a recovered Session replays it from the
transcript).

## Adding a Workflow to the build

1. Write the module under `src/workflows/` (definition, control tools,
   messages). Import paths: types from `./types.ts`, control tool types from
   `../sessions/control-tools.ts`, schemas from `../schema.ts`, content helpers
   from `../notifications/content.ts`.
2. Add names the state machine uses to `SessionStatus` in `src/schema.ts` when
   they are new statuses.
3. Add the Workflow's name to the `WorkflowName` union in `src/schema.ts`.
4. Register the definition in `BUILTIN_WORKFLOWS` in
   `src/workflows/registry.ts`:

   ```ts
   import { MY_WORKFLOW } from "./my-workflow.ts";
   export const BUILTIN_WORKFLOWS = [ONE_SHOT_DEFINITION, MY_WORKFLOW];
   ```

   `WorkflowRegistry` validates every definition when it is built
   (`validateWorkflowDefinition`): a state naming an unknown Slot, a legal tool
   whose Role the Slot does not have, a missing `completed` terminal state and
   a name the schema does not list all throw at start-up (and in tests). The
   registry throws too if the schema's `WorkflowName` union and the built-ins
   ever disagree.
5. For a new control tool, nothing else changes: the engine binds every
   control tool to every Agent and validates the call.

## Testing a Workflow

Two seams, both without Podman:

- **The engine with a fake host** (`test/workflow-engine.test.ts`): call
  `runWorkflow(workflow, host)` with a `WorkflowEngineHost` that records
  `runPhase` requests and effects and returns scripted handoffs. That tests the
  state machine, the openings, the transitions, the effects and a recovery
  replay (run it twice with the same handoffs and compare the data and
  effects). `bindControlTools` can be called directly to test every illegal
  move.
- **A Factory with a fake ContainerRuntime** (`test/workflows-generic.test.ts`):
  script the faux Provider (`PAT_A_MAT_FAUX_SCRIPT`, keyed by Slot id) with
  turns that only call control tools — no Container starts — and drive a real
  Session through `Factory.launch` with `workflows: [myWorkflow]` (the
  `FactoryOptions.workflows` seam adds a Workflow beside the built-ins for
  tests). A graceful `Factory.close()` plus a new `Factory.recover()` on the
  same data directory is a restart: the replayed engine fast-forwards the
  finished phases and completes the Session without a second model request.

End to end (real rootless Podman, real daemon) a built-in Workflow is launched
over `POST /api/sessions` with `bindings`, like `test/slot-bindings-e2e.test.ts`
and `test/session-e2e.test.ts` do for the one-shot.

## The one-shot flow, annotated

`ONE_SHOT_DEFINITION` in `src/workflows/one-shot.ts`:

| State | Slot | Legal tools | Opening (`purpose`) | Transition |
| --- | --- | --- | --- | --- |
| `worker_working` | `worker` | `submit_result`, `propose_skill_install` | `workerTaskMessage` (`task`), `changesRequestedMessage` (`changes-requested`), `skillApprovedMessage` / `skillInstallFailedMessage` (`skill-approved`), `skillRejectedMessage` (`skill-rejected`) | `submit_result`: freeze a keyed Checkpoint (`submit:<n>`), remember the submission, → `reviewer_reviewing`. `propose_skill_install`: remember the proposal, → `reviewer_skill_review`. |
| `reviewer_skill_review` | `reviewer` | `approve_skill_install`, `reject_skill_install` | `reviewerSkillProposalMessage` (`skill-review`) | approve: `host.installSkill`, remember the outcome (installed or failed), → `worker_working`. reject: remember the reason, → `worker_working`. |
| `reviewer_reviewing` | `reviewer` | `accept_result`, `request_result_changes` | `reviewerTaskMessage` (`review`), in a fresh Review view on the Checkpoint | accept: `host.deleteNotes("reviewer")`, `host.integrate("worker")`, → `completed` (auto-approve) or `awaiting_final_approval`. request changes: remember the handoff (fails after 25 rounds), → `worker_working`. |
| `awaiting_final_approval` | — | — | — | on approval → `completed`. |
| `completed` / `failed` / `aborted` | — | — | — | terminal. |

The views: `worker_working` uses the worker's persistent Overlay;
`reviewer_skill_review` a throw-away `scratch` view (`skillreview`);
`reviewer_reviewing` a fresh Review view on the latest Checkpoint with the
reviewer's Notes.

## The planned one-shot flow, annotated

`PLANNED_ONE_SHOT_DEFINITION` in `src/workflows/planned-one-shot.ts`, with the
Plan's model in `src/workflows/plan.ts` (task validation, amendments,
`renderPlan`). Its Slots are the one-shot's (`worker`, `reviewer`); the Plan
itself is `Session.plan`:

```json
{
  "version": 2,
  "status": "approved",
  "title": "Ship the notes",
  "summary": "Write notes.txt, then extend it.",
  "tasks": [
    { "id": "t1", "title": "Write notes.txt", "description": "…", "acceptanceCriteria": ["…"], "status": "done" },
    { "id": "t2", "title": "Extend notes.txt", "description": "…", "acceptanceCriteria": ["…"], "status": "in_progress" }
  ]
}
```

`version` is 1 from `begin_plan` and goes up by one for each approved
amendment; `status` is `draft`, `in_review`, `changes_requested` or `approved`;
a task's `status` is `pending`, `in_progress`, `done` or `removed`. A task is
`done` only when the reviewer approved it; the worker's `complete_task` leaves
it `in_progress` while it is under review. An approved `remove` keeps the task
in the list as `removed`, so the Session page shows what happened to it.

| State | Slot | Legal tools | Opening (`purpose`) | Transition |
| --- | --- | --- | --- | --- |
| `worker_planning` | `worker` | `begin_plan`, `add_plan_tasks`, `submit_plan` | `plan`: `planTaskMessage`, `planCollectingMessage`, `planChangesRequestedMessage` | `begin_plan` / `add_plan_tasks`: mutate the Plan, `host.savePlan`, → `worker_planning` (the next chunk). `submit_plan`: the Plan becomes `in_review`, `host.savePlan`, → `reviewer_plan_review`. |
| `reviewer_plan_review` | `reviewer` | `approve_plan`, `request_plan_changes` | `plan-review` (`renderPlan`) | approve: the Plan becomes `approved`, its first task `in_progress`, `host.savePlan`, → `worker_task`. request changes: the Plan becomes `changes_requested`, remember the handoff, → `worker_planning` (fails after `MAX_PLAN_ROUNDS`). |
| `worker_task` | `worker` | `complete_task`, `propose_plan_amendment` | `task`: the task the worker is on, the Plan, and the reviewer's changes or the amendment's outcome | `complete_task`: a keyed Checkpoint (`task:<n>:<taskId>`), remember the completion, → `reviewer_task_review`. `propose_plan_amendment`: remember the amendment, → `reviewer_amendment_review`. |
| `reviewer_task_review` | `reviewer` | `approve_task`, `request_task_changes` | `task-review`, in a fresh Review view on the task's Checkpoint | approve: the task becomes `done`, the next task `in_progress`, `host.savePlan`; when no task is left, `host.deleteNotes`, `host.integrate`, → `completed` (auto-approve) or `awaiting_final_approval`. request changes: → `worker_task` (fails after `MAX_TASK_ROUNDS`). |
| `reviewer_amendment_review` | `reviewer` | `approve_amendment`, `reject_amendment` | `amendment-review` (the operations, the Plan, and the Plan if approved) | approve: `applyAmendment`, `host.savePlan` (the version goes up), the task the worker is on, → `worker_task` (or the acceptance path when the amendment removed the last task). reject: remember why, → `worker_task` with the Plan unchanged. |
| `awaiting_final_approval` | — | — | — | on approval → `completed`. |
| `completed` / `failed` / `aborted` | — | — | — | terminal. |

The views: `worker_planning` and `worker_task` use the worker's persistent
Overlay; `reviewer_plan_review` and `reviewer_amendment_review` a throw-away
`scratch` view (they decide text, not the Sandbox); `reviewer_task_review` a
fresh Review view on that task's Checkpoint beside the reviewer's Notes.

**There is no `submit_result` step**: the last approved task is the accepted
result (`complete_task`'s summary, report and artifacts, which
`workflow.result` hands to the notifications), and the Plan is `Session.plan`.
The Final-approval gate and the auto-approve flag work exactly as in the
one-shot.

**The Plan is the Workflow's data.** Every transition that changes it calls
`host.savePlan`, so the Session record, the API and the Dashboard move with it
and a restart replays the same saves. A refused control tool call never runs a
transition, so a refusal changes nothing at all: no Plan write, no Checkpoint,
no reviewer round.

**The refusals** (all of them the state's `validate`, so they become
`Correction:` tool results):

| Refused call | Reason |
| --- | --- |
| `add_plan_tasks` before `begin_plan` | `there is no Plan yet: call begin_plan before add_plan_tasks.` |
| `submit_plan` before `begin_plan` | `there is no Plan yet: call begin_plan before submit_plan.` |
| `submit_plan` with no tasks | `the Plan has no tasks yet: add at least one with add_plan_tasks before submit_plan.` |
| `add_plan_tasks` after `submit_plan` | `the Plan was submitted and is with the reviewer: …` (and in the reviewer's state it is not the worker's turn at all) |
| a duplicate task id | `the Plan already has a task with the id "t1" (or this chunk names it twice): task ids must be unique in a Plan.` |
| a blank id, title, description or criterion | `task "t2" has no title: …` and the like |
| more than `MAX_PLAN_TASKS` (20) tasks not done | `a Plan may hold at most 20 tasks that are not done, and this would make it 21: …` |
| `complete_task` for any task but the one the worker is on | `task "t2" is not the task you are on: the Plan's tasks are carried out in order, and task "t1" is not done yet.` |
| `complete_task` for a done or removed task | `task "t1" is already done.` / `task "t3" was removed from the Plan.` |
| `propose_plan_amendment` changing or removing a finished task | `task "t1" is done: a Plan amendment may not change or remove a finished task.` |
| an amendment that adds an existing id, changes nothing, or names a task twice | its own reason |

`renderPlan(plan)` in `src/workflows/plan.ts` is the one function that renders a
Plan as Markdown for a prompt; its output is pinned in
`test/planned-one-shot.test.ts`.

## The multi-task flow, annotated

`MULTI_TASK_DEFINITION` in `src/workflows/multi-task.ts`. Its Slots:

| Slot | Role | Overlay | Notes |
| --- | --- | --- | --- |
| `orchestrator` | `orchestrator` | **`read-only`** | — |
| `reviewer` | `reviewer` | `scratch` | `reviewer` |

**The state machine** (both states exist already in `SessionStatus`;
`orchestrator_working` is ticket 20's):

| State | Slot | Legal tools | Opening (`purpose`) | Transition |
| --- | --- | --- | --- | --- |
| `orchestrator_working` | `orchestrator` | `propose_subagent`, `submit_result` | `task` (the prompt and how to delegate), `subagent-result` (the child's outcome), `changes-requested` (the reviewer's required changes) | `propose_subagent`: `host.runSubagent({ key: "<n>", ... })` with `n = data.proposed + 1`, remember the outcome, → `orchestrator_working`. `submit_result`: remember the submission, → `reviewer_reviewing`. |
| `reviewer_reviewing` | `reviewer` | `accept_result`, `request_result_changes` | `review` (the prompt, the submission, the Subagents' reports and verdicts), in a fresh **read-only** view | accept: remember the accepted submission and the verdict, `host.deleteNotes("reviewer")`, → `completed` (auto-approve) or `awaiting_final_approval`. request changes: → `orchestrator_working` (fails after `MAX_ORCHESTRATOR_ROUNDS`). |
| `awaiting_final_approval` | — | — | — | on approval → `completed`. |
| `completed` / `failed` / `aborted` | — | — | — | terminal. |

**`propose_subagent { workflow, brief, tier? }`** runs a child Workflow of
the same Session: a Subagent (below). The state's `validate` asks
`host.validateSubagentProposal(params)` — and checks that `summary` and
`report` of `submit_result` are not blank — so a refusal is a `Correction:`
and changes nothing at all (no Subagent, no Checkpoint, no turn).

**The orchestrator is read-only by construction.** Its Slot's overlay is
`read-only`: every phase mounts a fresh throw-away view of the current
Sandbox stack read-only, so it can `read_file` / `list_dir` / `grep` the
Subagents' integrated results and neither `write_file`, `edit_file` nor
`bash` can change anything — whatever its Agent definition's `allowedTools`
say. (The bundled `orchestrator` definition also allows only the read tools.)

**The reviewer sees only the children's reports and verdicts.** Its opening
message is built from the Subagent outcomes (id, Workflow, depth, Tier, Tier's
status, summary, report, artifacts, verdict, integration, conflict paths,
error) — nothing of a child's transcript, Notes, Overlay or view. The
submitted result comes from `submit_result`; `result(data)` is that
submission, `verdict(data)` the reviewer's `accept_result` feedback.

**Subagents are Workflows themselves** (`docs/adr/0008-...`): `host.runSubagent`
is a Factory effect. The Factory:

- builds the Subagent id deterministically — the parent's id (or `sa`) plus
  the `key` the Workflow passed: `sa-1`, then `sa-1-1` for the first child of
  `sa-1`. A replay derives the same id, so it finds the recorded Subagent,
  runs nothing of a finished one and resumes an interrupted one;
- resolves the child Workflow's Slot bindings (the precedence below), opens
  its Agents (their ids are `<subagentId>.<slot>`), its persistent Overlays
  (`overlays/<subagentId>.<slot>`), its scratch views and its Notes
  (`<subagentId>.<notes>`, so each Subagent's reviewer has its own), with the
  child Workflow's **brief as its prompt** and `autoApproveFinal` true (its
  own reviewer's acceptance completes it; the Final-approval gate belongs to
  the Session's own Workflow), and drives the child's state machine with
  `runWorkflow` inside the parent's transition;
- records the child's outcome on the Session (`Session.subagents`) and returns
  a `SubagentOutcome` to the parent's transition, which puts it in its data
  (so a replay rebuilds it) and in the next opening message;
- **one Subagent at a time**: the child runs to a terminal state before the
  orchestrator acts again (ticket 21 adds parallel Subagents, tree limits and
  the integration worker).

**Integration.** A child's own transitions call `host.integrate` on its own
Slots (one-shot: the reviewer's acceptance; planned one-shot: the last
approved task); the Factory resolves the Slot against the child's Overlays and
integrates fast-forward. Inside a child a **Conflict** does not throw: the
conflicting Checkpoint (and any after it) is not applied, the Subagent's record
says `integration: "conflict"` with the paths, and the orchestrator gets them
in its `subagent-result` opening. At the root a Conflict still fails the
Session. **A child that fails does not fail the Session**: its record says
`failed` with the reason (`error`), its Agents' status is `failed`, the
orchestrator is told, and the Session carries on. **Aborting** the Session
makes every non-terminal Subagent record `aborted` (its Agents left idle): an
aborted Session is terminal and nothing resumes. **Closing or crashing** the
Factory leaves the child in flight; the next start resumes it exactly.

**Tiers and binding inheritance.** A launch may define `tiers` (named,
partial binding sets; `Session.tiers`). The selected Tier's binding for the
child Slot's id is the first step of the precedence, field by field:

1. the Tier's binding for the child Slot's id;
2. the Session's resolved binding for the same Slot id;
3. the Session's binding with the same Role;
4. the child Workflow's `defaultBindings`, else the bundled definition named
   after the Slot's Role;
5. the definition's own `model`, `environment`, `skills`;
6. the Session's launch `model` and `environment`.

A Tier is validated at launch (name, keys, definition, model, Environment,
skills); a Role mismatch against a child Slot is a `Correction:` on
`propose_subagent`.

**Testing a Workflow with Subagents.** The faux script is keyed per Agent
instance: `agents["sa-1.worker"]` wins over `agents["worker"]` (which still
serves every Agent of that Slot from its own first turn). Each Agent's
`consumed` offset is its own transcript's assistant count, so a resumed child
continues its script, not its parent's.

## A compact custom Workflow

```ts
// src/workflows/probe.ts
import { Type } from "typebox";
import type { ControlToolSpec } from "../sessions/control-tools.ts";
import type { WorkflowDefinition } from "./types.ts";

interface ProbeData {
  built: string | null;
  checked: string | null;
}

const tools: readonly ControlToolSpec[] = [
  {
    name: "build_done",
    label: "Build Done",
    description: "Hand the build to the checker.",
    roles: ["worker"],
    parameters: Type.Object({ note: Type.String() }),
    accepted: "The build is handed over to the checker.",
  },
  {
    name: "check_ok",
    label: "Check Ok",
    description: "Accept the build.",
    roles: ["orchestrator"],
    parameters: Type.Object({ verdict: Type.String() }),
    accepted: "The build is accepted.",
  },
];

export const PROBE_WORKFLOW: WorkflowDefinition<ProbeData> = {
  name: "probe",
  title: "Probe: a builder builds, a checker checks.",
  slots: [
    { id: "builder", role: "worker", name: "Builder", overlay: "persistent" },
    { id: "checker", role: "orchestrator", name: "Checker", overlay: "scratch", notes: "checker" },
  ],
  controlTools: tools,
  defaultBindings: { builder: { definition: "worker" } },
  initialState: "builder_building",
  initialData: () => ({ built: null, checked: null }),
  states: {
    builder_building: {
      kind: "agent",
      slot: "builder",
      legal: ["build_done"],
      opening: ({ prompt }) => ({ purpose: "task", text: `Build this: ${prompt}` }),
      transition: async ({ data, handoff, host }) => {
        const checkpoint = await host.checkpoint("builder", { key: "build:1", label: "the build" });
        data.built = `${String(handoff.params.note)}@${checkpoint.id}`;
        return "checker_checking";
      },
    },
    checker_checking: {
      kind: "agent",
      slot: "checker",
      legal: ["check_ok"],
      view: (data) => ({ kind: "review", checkpoint: data.built?.split("@")[1] ?? "", notes: "checker" }),
      opening: ({ prompt }) => ({ purpose: "review", text: `Check the build of: ${prompt}` }),
      transition: async ({ data, handoff, host }) => {
        await host.deleteNotes("checker");
        data.checked = String(handoff.params.verdict);
        return "completed";
      },
    },
    completed: { kind: "terminal", outcome: "completed" },
    failed: { kind: "terminal", outcome: "failed" },
    aborted: { kind: "terminal", outcome: "aborted" },
  },
};
```

To make it launchable over the API: add `"probe"` to `WorkflowName` in
`src/schema.ts` and `PROBE_WORKFLOW` to `BUILTIN_WORKFLOWS` in
`src/workflows/registry.ts`. To test it without touching the schema, pass it to
a Factory in-process: `new Factory({ home, store, containers: fakeRuntime,
workflows: [PROBE_WORKFLOW] })` (see `test/workflows-generic.test.ts`).
