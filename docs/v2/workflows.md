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
  Slots at launch;
- it is written against **one module**, `src/workflows/index.ts`: the
  authoring API (the definition and state types, the `WorkflowHost` effects,
  the engine and its helpers, `stringParam`/`stringListParam`/`requiredChanges`) a Workflow
  imports everything from. Every name that module exports is documented here,
  and `test/workflow-author-api.test.ts` checks that and compiles and runs the
  example below.

`src/workflows/one-shot.ts` is the worked example: the whole one-shot flow in
one file.

## The authoring API (`src/workflows/index.ts`)

Everything a Workflow imports is exported by `src/workflows/index.ts`. The
table names every export and where this guide explains it; the built-ins
(`one-shot.ts`, `planned-one-shot.ts`, `multi-task.ts`, `planner.ts`,
`epic-issue.ts`) import from it too.

| Export | What it is |
| --- | --- |
| `WorkflowDefinition<D>` | a Workflow: `name`, `title`, `slots`, `controlTools`, `options?`, `defaultBindings?`, `initialState`, `initialData`, `states`, `result?`, `verdict?` |
| `SlotSpec` | one Slot: `id`, `role`, `name`, `overlay`, `overlayWhen?`, `notes?` |
| `SlotOverlay` | `"persistent"` \| `"scratch"` \| `"read-only"` |
| `SlotOverlayWhen` | `{ option, overlay }`: the overlay a Slot uses while an option is on |
| `WorkflowOptionSpec` | one option a launch may set: `type` (`"boolean"`), `default`, `description` |
| `ControlToolSpec` | one control tool (declared in `src/sessions/control-tools.ts`): `name`, `label`, `description`, `roles`, `parameters`, `accepted`, `reviewRejection?` |
| `Handoff` | the accepted call a transition is handed: `tool`, `params`, `at` |
| `AgentState<D>` | an Agent's turn: `slot`, `legal`, `reviewItem?`, `view?`, `opening`, `validate?`, `transition` |
| `FinalApprovalState<D>` | the Operator's Final approval: `log`, `onApproved` |
| `TerminalState<D>` | a terminal state: `outcome`, `message?`, `log?` |
| `WorkflowState<D>` | `AgentState<D> \| FinalApprovalState<D> \| TerminalState<D>` |
| `OpeningMessage`, `OpeningPurpose` | what `opening()` returns (`purpose`, `text`), and the purposes an opening may carry |
| `ViewRequest` | the Sandbox view a state asks for: `{ kind: "slot" }`, `scratch`, `review`, `read-only` |
| `OpeningContext<D>`, `TransitionContext<D>`, `ValidateContext<D>`, `FinalApprovalContext<D>`, `TerminalLogContext<D>` | the contexts the state callbacks run in (`data`, `prompt`, `visit`, `handoff`, `host`, …) |
| `WorkflowHost` | the Factory's effects — the table under "Effects" |
| `SkillProposal`, `SkillInstallOutcome`, `SkillProposalContext` | what a skill proposal is, what installing it produced, and what the Factory knows about it |
| `SubagentRequest`, `SubagentOutcome`, `SubagentProposalContext` | what a Subagent is spawned from (`binding?` binds its worker to a GitHub issue or pull request, ticket 33), what it hands back, and where a proposal sits in its batch (`{ index, batchSize }`) |
| `EpicHost`, `WorkflowBinding` | what a Workflow can ask the Factory about an **epic** run (ticket 33): `host.epic` — the issue graph, the check of a `start_issues` call and the Binding of a run's Agent — and one Binding as the Workflow sees it (`kind`, `owner`, `repo`, `number`, `url`, `state`) |
| `runWorkflow`, `WorkflowEngineHost<D>`, `PhaseRequest`, `WorkflowRunResult<D>` | the engine loop the Factory drives, the host it drives it through, and the result a run ends in |
| `validateWorkflowDefinition`, `WorkflowDefinitionError` | the authoring check `WorkflowRegistry` runs on every definition at start-up |
| `effectiveSlot`, `slotOverlayFor` | a Slot with its effective overlay for a Session's options |
| `validateSubagentProposals` | the Factory's check of one `propose_subagent` call's children, counted as the batch it is |
| `nudgeMessage`, `MAX_NUDGES`, `MAX_PHASE_REQUESTS` | the message a turn without a control tool gets, and how many of those in a row (without any work in between), or how many model requests in one phase, pause the Session for the Operator |
| `stringParam`, `stringListParam` | read a handoff's arguments: a trimmed string or a fallback, a list as strings |
| `requiredChanges`, `changesRequestedText` | a review loop's two ends: the schema of a rejection's `required` argument (at least one change), and the message that sends the work back |

## Slots and Roles

```ts
import type { SlotSpec } from "./index.ts";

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
- **`overlayWhen`** (ticket 21) is an alternative overlay for a Slot when a
  Workflow option is on: `{ option: "orchestratorWrites", overlay: "persistent" }`.
  The option must be declared in the Workflow's `options` (see "Workflow
  options" below); the Slot keeps its declared `overlay` until a Session sets
  the option to `true`.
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

## Workflow options (ticket 21)

A Workflow may declare named switches a launch can set:

```ts
options: {
  orchestratorWrites: {
    type: "boolean",
    default: false,
    description: "give the orchestrator its own Overlay over the Sandbox to write in, ...",
  },
},
```

- `options` is declared on the `WorkflowDefinition`; `GET /api/workflows`
  reports each option (name, type, default, description) and the Slots whose
  overlay it changes.
- `LaunchSessionRequest.options` (`{ "orchestratorWrites": true }`) may only
  name options the chosen Workflow declares, with boolean values. An unknown
  option, a wrong type, or an option on a Workflow that declares none is
  `400 invalid_request` **before anything is created** (no Session, no
  Sandbox, no Agents).
- `Session.options` holds the **effective** set: the Workflow's declared
  defaults with the launch's values applied (`{}` for a Workflow that declares
  no options). It is stored (schema version 16), so a resumed Session runs with
  the options it was launched with, and it rides in every `session` event.
- A transition reads them as `host.options` (a read-only record, always
  present). A Workflow without options simply gets `{}`.
- `SlotSpec.overlayWhen` is the only thing the declaration can change by
  itself: an option may switch a `read-only` Slot to `persistent` (or
  `scratch`). **A `read-only` Slot that an option turns into a writer gets
  every generic tool** of the Factory (`AGENT_GENERIC_TOOLS`) instead of its
  definition's `allowedTools` list: that list was written for a read-only Slot
  (the bundled `orchestrator` definition names only `list_dir`, `read_file`,
  `grep`, `read_image`), and a tool list that cannot write would make the
  option useless. The resolved binding (`Session.bindings[].allowedTools`) is
  what the Agent really gets.

## Control tools

A Control tool is a tool the Agent calls to hand over; the Workflow validates
every call. Declare them with TypeBox parameters (the same schemas the model
sees):

```ts
import { Type } from "typebox";
import type { ControlToolSpec } from "./index.ts";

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

- **`roles`** is which Roles the tool is offered to: an Agent only has the
  control tools of its own Role (`offeredControlTools`).
- **`needs`** says what the run must have for the tool to be offered at all:
  `"epic"` (`start_issues`), `"issue"` (`finish_issue` in a Session that may also
  run without one) or `"git-identity"` (`watch`). A tool that could
  only ever refuse the Agent is not shown to it, nor named among the legal ones.
- **`startsSubagents: true`** marks a tool that starts Subagents, so its Agent
  is told that it can wait for one to finish.
- **The first sentence of `description`** is also the tool's line in the Agent's
  system prompt (see "What the Agent is told" below): make it say what the tool
  does.
- **`accepted`** is the tool result the Agent sees when the call is legal. A
  legal call **ends the Agent's turn** (`terminate: true`).
- **`reviewRejection: true`** marks a reviewer's tool that **declines or sends
  back the work under review** (ticket 22) — `request_result_changes`,
  `request_plan_changes`, `request_task_changes`, `request_issue_changes`,
  `reject_amendment`, `reject_skill_install` in the built-ins. The engine counts
  the accepted calls of these tools per reviewed item, which is what a Session's
  `maxReviewRejections` limit caps (see "Tree limits and the token budget"
  below). A tool that asks for changes takes them as
  `required: requiredChanges("…")`, a list that may not be empty.
- The binder (`bindControlTools` in `src/sessions/control-tools.ts`) refuses an
  illegal call and changes nothing:

  | Illegal move | `Correction:` message starts |
  | --- | --- |
  | not the active Slot's turn | `it is not the <slot>'s turn (<slot> is working).` |
  | a tool that is not legal in the state | `<tool> is not a legal control tool in the state <state>.` |
  | called alongside other tools in the turn | `a control tool must be the only tool call in its turn, and this turn calls <n> tools.` |
  | a second control tool in one turn | `you already called <tool> in this turn; a turn takes one control tool call.` |
  | the state's own check refused the arguments | whatever the state's `validate` returned |

  Every correction ends with `Nothing changed, and the Session has not moved
  on. Legal control tools for you now: <list>.` and is an error tool result, so
  the model can call a legal tool on its own.
- A turn that ends **without** any control tool is not an error: the Factory
  sends a nudge (`nudgeMessage`, purpose `nudge`) naming the state and the
  legal tools, and pauses the Session (`agent_stuck`) after `MAX_NUDGES` (3) nudges in a row without any work in between; a Subagent fails to its parent instead, unless it delivers the Session's own issue.

### What the Agent is told

An Agent definition's body holds the **Role's doctrine only**: how a worker or a
reviewer works, whatever the Workflow. The rest of the system prompt is generated
when the Agent opens (`systemPromptFor` in `src/sessions/environment-prompt.ts`),
in this order: the definition's body, `## Workspace` (from the Slot's effective
overlay, its Notes and the definition's allowed tools), `## Control tools` (from
the Workflow's `controlTools` this Agent is offered), `## Environment`,
`## Waiting`, `## When something is in the way` (only for an Agent that is offered
`ask`) and `## Skills`. So a definition can be bound into any Workflow with
a Slot of its Role, and a Workflow's author writes no prompt for the mounts or the
tools: only the states' opening messages.

## States: the state machine

A Workflow lists its states by id. **A state's id is the Session status the
Factory writes while the Session is in it** — `worker_working`,
`reviewer_reviewing`, `awaiting_final_approval`, `completed`, ... — so the
Dashboard's status badge is the Workflow's state.

There are three kinds of state:

```ts
import type { WorkflowDefinition } from "./index.ts";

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
- **`reviewItem(data)`** names what a review state is reviewing on this visit
  (`task t1`). The engine counts review rejections per item; a state that always
  reviews the same thing needs none.
- **`opening({ data, prompt, visit, host })`** returns the Factory message that
  starts each visit: `{ purpose, text }`. `purpose` is one of the transcript
  purposes (`task`, `review`, `changes-requested`, `nudge`, `skill-review`,
  `skill-approved`, `skill-rejected`, `plan`, `plan-review`, `task-review`,
  `amendment-review`, `subagent-result`, `human`, `issues`, `issue-review`,
  `issue-creation`) and is what transcript
  recovery looks for.
  `visit` is 1-based: the nth time this state is entered in the run.
  `OpeningMessage.purpose` is an `OpeningPurpose` — a `TranscriptPurpose`
  without `nudge` (the engine's) and `human` (the Operator's).
  **A state's purpose must be the same on every visit** (recovery matches the
  purpose of the opening it is about to send), and **two states of the same
  Slot must not share a legal tool**: recovery counts the handoffs of the
  state's legal tools in the Slot's whole transcript, so the nth visit of a
  state is the nth accepted call of its legal tools. `validateWorkflowDefinition`
  refuses a definition that lists a tool twice in one state or shares one
  between two states of a Slot, so the legal-tool rules fail at start-up; the
  purpose rule cannot be checked there and is yours to keep.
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
`host` (the `WorkflowHost` in `src/workflows/types.ts`, re-exported from
`src/workflows/index.ts`). **What changes the Session returns a Promise —
await it in the transition:** `checkpoint`, `integrate`, `deleteNotes`,
`installSkill`, `savePlan`, `saveIssueSet`, `runSubagent` and `runSubagents`.
The checks, the reads and starting background children are synchronous:
`host.log`, `host.options`, `host.limits`, `host.epic.*`, `skillLookup`,
`validateSkillProposal`, `validateSubagentProposal`, `startSubagents` and
`subagentOutcomes`.

| Effect | What it does |
| --- | --- |
| `host.checkpoint(slot, { key, label })` | Removes the Slot's Container and freezes its persistent Overlay into a Checkpoint. **Keyed and idempotent**: a replay with the same key returns the same Checkpoint. |
| `host.integrate(slot)` | Integrates every Checkpoint of the Slot's persistent Overlay into the stack, fast-forward only. A Conflict throws (`Integration Conflict: the Checkpoint ... changes paths ...`), failing the Session — there is no automatic content merge. |
| `host.deleteNotes(name)` | Deletes a Notes directory (the Slot's `notes` name). |
| `host.installSkill(proposal)` | Installs a skill the reviewer approved into the Session's `/skills` view. Never throws; returns `{ ok, ... }`. Repeating it is a no-op. |
| `host.skillLookup(name)` | What the Factory knows about a skill for this Session (library record, already installed) — for a decision message. |
| `host.validateSkillProposal(params)` | The Factory's check of a `propose_skill_install` call (`params` are the call's raw arguments). |
| `host.savePlan(plan)` | Saves the Session's Plan (ticket 19), so `Session.plan`, the API and the Dashboard show it. `null` clears it. Writing the same Plan twice changes nothing. |
| `host.saveIssueSet(issueSet)` | Saves the Session's **issue set** (ticket 32), so `Session.issueSet`, the API and the Dashboard show it. `null` clears it. Writing the same issue set twice changes nothing. A Subagent's own run has no Session record of its own: there the issue set stays in the run's data. |
| `host.validateSubagentProposal(params, context?)` | The Factory's check of **one** `propose_subagent` child (ticket 20): the Workflow exists, the brief is not blank, a named Tier exists, the Session's tree limits allow the proposal (ticket 22), and the child's Slots can be bound. Return a reason to refuse, or null. `context` is `{ index, batchSize }`: the limits count the whole proposal, so they are checked once, on the child at `index: 0`, with `batchSize` Subagents proposed. For a call that names one Subagent or a batch, call `validateSubagentProposals(host, children)` instead — it loops with that context. |
| `host.runSubagent(request)` | Run one **Subagent** (ticket 20): `{ key, workflow, brief, tier?, binding?, issue? }` — a child Workflow run in the same Session, to a terminal state, returning a `SubagentOutcome` (id, status, result, verdict, integration, conflict paths, the Conflict report, error, the pull request its worker is bound to). `key` is the Workflow's own deterministic key (the multi-task Workflow passes the ordinal of its `propose_subagent` handoff); the Factory builds the Subagent id from it. `binding` (ticket 33) is `{ github: "issue" \| "pr", ref }`: the child's **worker** Slot's Agent is bound to that GitHub resource before its run starts, exactly as `watch` would bind it. `issue` is the child run's `host.issue`. Idempotent by that id: a replay returns the recorded outcome without running a finished Subagent and resumes an interrupted one. An Integration Conflict inside a child does not throw — it comes back in the outcome. |
| `host.runSubagents(requests)` | Run several **Subagents** of one proposal **in parallel** (ticket 21), returning their outcomes **in proposal order**. Each request needs its own `key`. Their Integrations are applied when the whole batch is over, in proposal order (see "Parallel Subagents" below). |
| `host.startSubagents(requests)` | Start several **Subagents** in the **background** (ticket 25) and return their ids at once: the children run while the parent Agent's turn goes on, and each child's outcome reaches it later — as the wake of `wait { for: ["child_finished"] }`, or at its next turn boundary if it did not wait (exactly once). Each request needs its own `key`. The batch's Integrations are applied when the whole batch is over, in proposal order, as for `runSubagents`. |
| `host.subagentOutcomes()` | Every finished Subagent of this run, in proposal order: the durable outcomes, for a Workflow that hands them on without having waited for them (the multi-task Workflow refreshes its `outcomes` from this before the reviewer reads them). |
| `host.runningSubagents()` | The ids of the Subagents this run started in the background that are not over yet. The multi-task Workflow refuses `submit_result` while there are any: their work is not in the Sandbox, and the end of the Session would stop them. |
| `host.epic` | The **epic** side of the Factory (ticket 33), an `EpicHost`: `host.epic.graph()` returns the `Epic` the Session was launched on (its issues and their `blocked_by` edges) or `null` for every Session that is not an epic run; `host.epic.validateStart(params)` is the Factory's check of a `start_issues` call — the issue is an open issue of the epic, has no Subagent yet, can start at all, and **every blocker's pull request is merged** — returning a reason to refuse or null; `host.epic.bindingOf(slot, kind)` is the `WorkflowBinding` (`open`, `merged` or `closed`) one Slot's Agent of this run holds of that kind, or null (one Binding per kind per Agent). |
| `host.issue` | The GitHub issue this run **delivers as one pull request** (`SessionIssue`: `owner`, `repo`, `number`, `url`, `baseBranch`, `branch`), or `null`. It is the Session's own (`Session.issue`) at the root, and what the parent gave as `issue` in a Subagent. See "Delivering an issue" below. |
| `host.options` | The Session's effective Workflow options (ticket 21), by name. |
| `host.limits` | The Session's effective **tree limits** (ticket 22): `{ maxDepth, maxConcurrentActiveAgents, maxTotalSpawned, maxReviewRejections }`, each a number or `null` for unlimited. Read them to see what the Operator allows. |
| `host.log(line)` | A daemon log line (the Factory prefixes the Session id). |

**Replay rule:** a transition may run again after a restart, so every effect
must be idempotent (the built-ins are) and `data` must be rebuildable by the
transitions from `initialData()`. Never keep run state anywhere but `data`.

**A Workflow's result and verdict.** `result(data)` is the accepted result a
notification carries inline; `verdict(data)` (ticket 20) is what a Subagent's
parent orchestrator is told beside the child's report — the built-ins return
their own reviewer's accepting feedback, and a Workflow without `verdict`
gives a Subagent a null verdict.

## `wait`: waiting inside a phase (ticket 25)

Every Agent of every Workflow has the **`wait` control tool**
(`wait { "for": [...], "timeout"? }`), and **a Workflow does not declare it** —
it is not in `controlTools`, it is not in a state's `legal` list, and it is not
filtered by an Agent definition's `allowedTools`. It is legal in every state, for
every Role, and it is bound through the same binder as the Workflow's own control
tools, so it inherits the alone-in-turn rule (`Correction:` if the turn calls
anything else or a second control tool).

What a Workflow author needs to know about it:

- **It never advances the state machine.** A `wait` call hands nothing over: no
  transition runs, `data` is untouched, the state's opening is not re-sent, and
  the Session's status stays the state's id. The Agent is woken and carries on
  **in the same visit**: the phase's loop continues, so a phase that has already
  had its opening can wait and resume without the engine being involved.
- **It is not a nudge.** A phase whose last entry is an accepted `wait` result is
  read by `inspectPhase` as `next: "wait"`, so a restart puts the Agent back on
  the event bus (or delivers the wake it is owed) instead of nudging it or
  continuing a turn that never ended. Never count a wait as a turn in your own
  state bookkeeping: it does not appear as a handoff (its tool name is not in
  `legal`) and it adds no `nudge` entry.
- **Wake messages are Factory messages, not openings**: their purposes are
  `wait-wake` (a timer, a Subagent's outcome, a Job's completion message) and
  `job-completed` (ticket 24's own message), or `human` for the Operator's
  message. None of them matches a state's opening `purpose`, so a Workflow's
  recovery rule ("the opening of this visit was delivered") is unaffected.
- **A wait is never entered while something is owed** to the Agent: a message
  that arrived while its turn was running is delivered first and the wait is
  dropped — the Agent may wait again after it.
- **Your validators are not asked about it.** A state's `validate(tool, params,
  …)` is called for the Workflow's own control tools only; `wait`'s arguments are
  the Factory's business (`parseWaitArgs` in `src/sessions/wait.ts`).
- **A paused Session, an aborted Session, a restart** are handled by the Factory
  (see `docs/v2/api.md` → "`wait` and the event bus"); the Workflow sees nothing
  of them.

**Background Subagents.** `propose_subagent` accepts `wait: false`: the
multi-task Workflow then calls `host.startSubagents(requests)` (which returns
the child ids at once) instead of `host.runSubagent(s)`, and its next visit opens
with purpose `subagent-spawned` naming those ids. Each child's outcome reaches
the orchestrator as the wake of `wait { "for": ["child_finished"] }`, or at its
next turn boundary if it did not wait. Because that outcome never passed through
a transition, the Workflow refreshes what it shows the reviewer from the durable
records: `host.subagentOutcomes()` is every finished Subagent of the run, in
proposal order, and the multi-task Workflow assigns it to `data.outcomes` when
the orchestrator submits. A Workflow that spawns in the background should do the
same, or its reviewer will not see those children.

## `watch`: binding to a GitHub pull request or issue (ticket 31)

In a Session with a Git identity every Agent also has the **`watch` control tool**
(`watch { "github": "pr"|"issue", "ref": "<url|owner/repo#n|#n>" }`), and like
`wait` a Workflow neither declares it nor sees it:

- **It is legal in every state, for every Role**, and it is the only tool call
  in its turn — the same alone-in-turn rule as any control tool.
- **It hands nothing over and it does not end the turn.** The Factory reads the
  reference, stores the **Binding** (one Binding per kind per Agent — at most
  one pull request Binding and one issue Binding — and at most one Agent per
  pull request or issue) and returns the tool result; the Agent goes on in the
  same turn, normally with `wait { "for": ["github_comment", "github_review",
  "github_ci", "github_state"] }`. The tool result also says what is there now
  (CI, reviews, latest comments); only what comes later is a wake. A Workflow's `validate` and `transition` are
  never called for it.
- **Its refusals are `Correction:`s** — a malformed reference,
  a pull request that already has an Agent — so a Workflow author needs no
  special state for "the watch failed".
- **What follows is a `wait` wake**: the four `github_*` event kinds are wake
  kinds like `job_completed`, so an Agent that watched a pull request and waits
  for them is woken by a comment, a review, a CI result or the merge, and its
  phase continues where it was. A merged or closed event finishes the Binding and
  tells the Agent to submit its result; the Workflow's own submit tool and gates
  do the rest.

A Workflow author does not have to do anything for this — but do not put
`watch` in a state's `legal` list (or in `controlTools`): handoff counting would
then count its calls as handoffs.

## `ask` and `share_approach`: talking to the people behind a task

A Workflow with **`talksToPeople: true`** (`one-shot` and `planned-one-shot`) gives the
Agents of a Session's own run two more control tools, defined in `src/sessions/ask.ts`.
A Subagent has neither: it has a parent. Like `wait`, a Workflow does not declare them.

- **`ask { "problem", "tried", "options"?, "question" }`** (worker and reviewer) is for a
  task that cannot be done as it was asked. It is a `wait` for `human_message` and
  `github_comment` without a timeout that also records a **question**: one open question per
  Agent, in the needs-you inbox, mailed to the Session's recipients, and posted on the
  Session's issue. The Session keeps its status and the phase goes on when the Agent wakes.
- The question is **answered** by a message to that Agent, or by a comment, review or
  mention of somebody on the Allowlist, which goes to the Agent that asked even when another
  one holds the Binding. Anything else that wakes the Agent carries a note that the question
  is still open. A question also ends when its Agent hands its work over.
- **`share_approach { "understanding", "approach", "verification" }`** (worker, only with an
  issue and a Git identity) does not end the turn, like `watch`. The worker is told to call it
  before its first change; nothing enforces that, and nobody has to approve it.

For the same Workflows the Factory keeps **one status comment** on the Session's issue
(`src/github/issue-reporter.ts`). It is derived from the stored Session, its report, its open
question and its pull request Binding, so a Workflow writes nothing for it: a new state only
needs a line in `statusLine` when "Working on it." does not fit.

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

## Author checklist

What a new Workflow must get right — the sections above explain each.
**Items 1–3 are enforced by `validateWorkflowDefinition` when the registry is
built**, so a mistake there is a start-up error and not a Session that
misbehaves. **Items 4–9 are the author's responsibility**: nothing checks them
at start-up (the validator cannot see inside an `opening()` function or across
a replay), and a Workflow that gets one wrong misbehaves or mis-replays
silently.

1. **State ids are Session statuses.** A new state id is a new `SessionStatus`
   (`src/schema.ts`); the validator checks that `initialState` exists and that
   the terminal state with outcome `completed` is called `completed`. It
   cannot check the `SessionStatus` union — adding a new state's id there is
   your job.
2. **Slots, Roles and legal tools line up.** Every `agent` state names a
   declared Slot, its `legal` tools are declared in `controlTools` with a Role
   the Slot has, each is listed once, and **no legal tool is shared by two
   states of the same Slot**. (The validator checks all of this.)
3. **Options and names are declared.** `overlayWhen.option` is declared in
   `options`; a Slot's `notes` name is `[A-Za-z0-9][A-Za-z0-9_-]{0,63}`; Slot
   ids, option names and control tool names are unique. (The validator checks
   all of this, and that the default bindings name declared Slots.)
4. **A state's `opening().purpose` is the same on every visit** (it is an
   `OpeningPurpose`). Not checked: a Workflow whose purpose changes between
   visits mis-replays after a restart.
5. **`data` is the only run state.** `initialData()` returns a fresh value,
   transitions mutate `data` and nothing else, and the same transitions rebuild
   it on a replay.
6. **Every effect is awaited and idempotent** when a replay calls it again
   (`checkpoint` is keyed, `integrate` of an integrated Checkpoint is a no-op,
   `installSkill` is a no-op for a skill already in `/skills`, `savePlan` of the
   same Plan changes nothing, `runSubagent(s)` is idempotent by the key).
7. **Spawning Subagents** validates the whole proposal with
   `validateSubagentProposals(host, children)` in the state's `validate`, so a
   tree limit is a `Correction:` and nothing is created.
8. **A review loop** marks its rejecting tools `reviewRejection: true` and has no
   round guard of its own: the engine counts and caps the rejections. A state
   that reviews different things on different visits names the current one with
   `reviewItem(data)`.
9. **`result(data)` and `verdict(data)`** read from `data` what a notification
   carries inline and what a Subagent's parent orchestrator is told.

## Adding a Workflow to the build

1. Write the module under `src/workflows/` (definition, control tools,
   messages). Every authoring name comes from `./index.ts`; only schemas
   (`../schema.ts`) and content helpers (`../notifications/content.ts`) are
   imported from elsewhere.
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
   whose Role the Slot does not have, a legal tool listed twice or shared by
   two states of one Slot, an `overlayWhen` naming an undeclared option, a
   missing `completed` terminal state and a name the schema does not list all
   throw at start-up (and in tests). The
   registry throws too if the schema's `WorkflowName` union and the built-ins
   ever disagree.
5. For a new control tool, nothing else changes: the engine binds every
   control tool to every Agent and validates the call.

## Testing a Workflow

Two seams, both without Podman:

- **The engine with a fake host** (`test/workflow-engine.test.ts`): call
  `runWorkflow(workflow, host)` with a `WorkflowEngineHost` whose `effects` is
  a fake `WorkflowHost`; the fake records the `runPhase` requests and the
  effects and returns scripted handoffs. That tests the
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
| `reviewer_plan_review` | `reviewer` | `approve_plan`, `request_plan_changes` | `plan-review` (`renderPlan`) | approve: the Plan becomes `approved`, its first task `in_progress`, `host.savePlan`, → `worker_task`. request changes: the Plan becomes `changes_requested`, remember the handoff, → `worker_planning`. |
| `worker_task` | `worker` | `complete_task`, `propose_plan_amendment` | `task`: the task the worker is on, the Plan, and the reviewer's changes or the amendment's outcome | `complete_task`: a keyed Checkpoint (`task:<n>:<taskId>`), remember the completion, → `reviewer_task_review`. `propose_plan_amendment`: remember the amendment, → `reviewer_amendment_review`. |
| `reviewer_task_review` | `reviewer` | `approve_task`, `request_task_changes` | `task-review`, in a fresh Review view on the task's Checkpoint | approve: the task becomes `done`, the next task `in_progress`, `host.savePlan`; when no task is left, `host.deleteNotes`, `host.integrate`, → `completed` (auto-approve) or `awaiting_final_approval`. request changes: → `worker_task`. |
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
| the same task id twice in one `add_plan_tasks` (the id of a task the Plan has replaces that task) | `add_plan_tasks names the task id "t1" twice: task ids must be unique in a Plan.` |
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
| `orchestrator` | `orchestrator` | **`read-only`** (`persistent` with the `orchestratorWrites` option) | — |
| `reviewer` | `reviewer` | `scratch` | `reviewer` |

**The state machine** (both states exist already in `SessionStatus`;
`orchestrator_working` is ticket 20's):

| State | Slot | Legal tools | Opening (`purpose`) | Transition |
| --- | --- | --- | --- | --- |
| `orchestrator_working` | `orchestrator` | `propose_subagent`, `submit_result` | `task` (the prompt and how to delegate), `subagent-result` (the outcomes of the last proposal), `subagent-spawned` (the ids of Subagents started in the background, ticket 25), `changes-requested` (the reviewer's required changes) | `propose_subagent`: keys `data.proposed + 1 …` in proposal order; one Subagent through `host.runSubagent`, a batch through `host.runSubagents`, or — with `wait: false` (ticket 25) — through `host.startSubagents`, which returns the ids and leaves the outcomes to the wake; remember the outcomes, → `orchestrator_working`. `submit_result`: remember the submission and refresh `data.outcomes` from `host.subagentOutcomes()`, → `reviewer_reviewing`. |
| `reviewer_reviewing` | `reviewer` | `accept_result`, `request_result_changes` | `review` (the prompt, the submission, the Subagents' reports and verdicts), in a fresh **read-only** view | accept: remember the accepted submission and the verdict; with `orchestratorWrites`, `host.checkpoint("orchestrator", { key: "orchestrator:<rounds>" })` and `host.integrate("orchestrator")` first; `host.deleteNotes("reviewer")`; → `completed` (auto-approve) or `awaiting_final_approval`. request changes: `data.rounds += 1`, → `orchestrator_working`. |
| `awaiting_final_approval` | — | — | — | on approval → `completed`. |
| `completed` / `failed` / `aborted` | — | — | — | terminal. |

**`propose_subagent { subagents: [{ workflow, brief, tier? }, …] }`** runs child
Workflows of the same Session: Subagents (below). The state's `validate` parses the call
with `parseSubagentProposals` and checks every child through
`validateSubagentProposals(host, parsed.children)` — which calls
`host.validateSubagentProposal(child, { index, batchSize })` for each — and
checks that `summary` and `report` of `submit_result` are not blank, so a
refusal is a `Correction:` and changes nothing at all (no Subagent, no
Checkpoint, no turn).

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
- **one call may propose several**: `propose_subagent` takes a list
  (`subagents: [{ workflow, brief, tier? }, …]`, one to 8). A batch runs in
  parallel — see "Parallel Subagents" below — and tree limits (concurrent
  Agents, depth, total spawned) are ticket 22's.

**Integration.** A child's own transitions call `host.integrate` on its own
Slots (one-shot: the reviewer's acceptance; planned one-shot: the last
approved task); the Factory resolves the Slot against the child's Overlays and
integrates fast-forward. Inside a batch the Integrations are applied when the
whole batch is over, in proposal order (see "Parallel Subagents" below). Inside a child a **Conflict** does not throw: the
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

## The planner flow, annotated (ticket 32)

`PLANNER_DEFINITION` in `src/workflows/planner.ts`, with the issue set's model in
`src/workflows/issue-set.ts`. It is the one built-in Workflow whose work leaves
the Factory: the planner **creates GitHub issues with `gh`** in its Container.

| Slot | Role | Overlay | Notes |
| --- | --- | --- | --- |
| `planner` | `planner` | **`read-only`** | — |
| `reviewer` | `reviewer` | `scratch` | — |

| State | Slot | Legal tools | Opening (`purpose`) | Transition |
| --- | --- | --- | --- | --- |
| `planner_planning` | `planner` | `begin_issue_set`, `add_issues`, `submit_issue_set` | `issues`: `issueSetTaskMessage`, `issueSetCollectingMessage`, `issueSetChangesRequestedMessage` | `begin_issue_set` / `add_issues`: mutate the set, `host.saveIssueSet`, → `planner_planning` (the next chunk). `submit_issue_set`: the set becomes `in_review`, `host.saveIssueSet`, → `reviewer_issue_review`. |
| `reviewer_issue_review` | `reviewer` | `approve_issue_set`, `request_issue_changes` | `issue-review` (`renderIssueSet`) | approve **that version**: the set becomes `approved`, `host.saveIssueSet`, → `planner_creating`. request changes: the set becomes `changes_requested`, remember the handoff, → `planner_planning`. |
| `planner_creating` | `planner` | `issues_created` | `issue-creation` (`issueCreationMessage`: the set in dependency order and the `gh` recipe) | `issues_created`: each issue's number on the set, the set becomes `created`, `host.saveIssueSet`, → `completed` (auto-approve) or `awaiting_final_approval`. |
| `awaiting_final_approval` | — | — | — | on approval → `completed`. |
| `completed` / `failed` / `aborted` | — | — | — | terminal. |

**Nothing is created before the reviewer approves the issue set.** The planner
has no state in which it is asked to touch GitHub until the reviewer's
`approve_issue_set` has moved the Session into `planner_creating`, and that tool
must name the **version** of the set it approves — so an approval can never land
on a set that went back for changes. A changes round ends in
`changes_requested`: the planner's next `begin_issue_set` starts a new version,
which the reviewer has not seen yet. A Workflow's own `validate` is where all
of this lives, so a refused call is a `Correction:` and changes nothing at all.

**The issue set is the Workflow's data.** Every transition that changes it
calls `host.saveIssueSet`, so `Session.issueSet`, the API and the Dashboard
move with it and a restart replays the same saves.

**The label scheme and the edges.** Every issue of a set carries `epic` and
`epic/<epic>` (the epic's short slug), plus its own labels. A dependency is
GitHub's **native blocked-by link**:

```sh
gh api "repos/$repo/issues/<dependent number>/dependencies/blocked_by" -X POST -F issue_id=<blocker id>
```

The **id** is the blocker's global issue id — `gh api
"repos/$repo/issues/<blocker number>" --jq .id` — not its number, which is why
the issues are created in **dependency order** (`dependencyOrder`: every blocker
before the issues it blocks, independent issues in the order the planner added
them). `gh issue create` prints the new issue's URL, and the last path segment
of that URL is the issue's number: that is how the planner knows the blocker's
number to read its id with. The bundled `github` skill's `issue-sets.md` recipe
is the same commands for any Agent.

**The refusals** (all of them the state's `validate`, so they become
`Correction:` tool results):

| Refused call | Reason |
| --- | --- |
| `add_issues` / `submit_issue_set` before `begin_issue_set` | `there is no issue set yet: call begin_issue_set before …` |
| `submit_issue_set` with no issues | `the issue set has no issues yet: …` |
| `add_issues` while the set is with the reviewer, or after it is approved | `the issue set was submitted and is with the reviewer: …` / `the issue set is approved: …` |
| `begin_issue_set` with a blank or unusable epic slug, title or summary | its own reason |
| the same issue id twice in one `add_issues` (the id of an issue the set has replaces that issue) | `… issue ids must be unique in a set.` |
| a blank id, title, description, criterion, or criteria beyond the bounds | `issue "i2" has no title: …` and the like |
| a label that is not a label | `issue "i2" has the label "-bad": …` |
| a `dependsOn` naming an unknown id | `issue "i2" is blocked by "i9", which is not an issue of the set: …` |
| a self-dependency | `issue "i2" depends on itself: …` |
| a cycle (direct or indirect) | `this would make the issue set impossible to create in dependency order: issues "i2", "i3" are blocked by each other (i2 is blocked by i3 is blocked by i2): …` |
| more than 20 issues | `an issue set holds at most 20 issues, and this would make it 21: …` |
| `approve_issue_set` naming another version | `the issue set is version 2, and you named version 1: approve the version you read, or ask for changes with request_issue_changes.` |
| `issues_created` before an approval, or naming an issue twice, an unknown issue, a missing one, or no number | its own reason |

**Testing it.** `test/planner-workflow.test.ts` drives the state machine with a
fake host; `test/planner-factory.test.ts` runs a real Factory with a fake
Container runtime; `test/planner-e2e.test.ts` is the end-to-end test with the
scripted fake `gh` (its recording — not the Agent's prose — is what the
assertions read).

## The epic run, annotated (ticket 33)

An **epic run** is the multi-task Workflow launched with an `epic` (its slug or
its `epic/<slug>` label). `Session.epic` holds the issue graph the Factory read
from GitHub at launch: the epic's open issues, their `blocked_by` edges,
blockers outside the epic and issues in a dependency cycle
(`docs/v2/api.md` → "Running an epic (ticket 33)").

The orchestrator's `orchestrator_working` state gains one control tool,
`start_issues { issues: [<numbers>], wait? }`, and one opening: the first visit's
`task` opening carries the epic's issues, the waves they start in and the rules
of an epic run.

| State | Slot | Legal tools | Opening | Transition |
| --- | --- | --- | --- | --- |
| `orchestrator_working` | `orchestrator` | `propose_subagent`, `start_issues`, `submit_result` | `task` (with `epicOpeningSection`), `subagent-spawned` (`issuesStartedMessage` for started issues), `subagent-result`, `changes-requested` | `start_issues { issues, wait: false }`: one background batch **per issue** (`host.startSubagents([request])`), each bound to its issue (`request.binding = { github: "issue", ref: <the issue's URL> }`), → `orchestrator_working` (`issues-started`). `start_issues { issues }` (waiting): `host.runSubagent` / `host.runSubagents`, the outcomes in proposal order, → `orchestrator_working` (`subagent-result`). `submit_result`: as before. |

`start_issues` is declared for every multi-task Session (a Workflow's tool list
is static); its `validate` calls `parseIssueStarts`, then
`host.epic.validateStart(params)` (the Factory's epic rules: open issue of the
epic, no Subagent yet, can start at all, every blocker's pull request
**merged**), then `validateSubagentProposals` on the `epic-issue` children — so
an over-limit or blocked call is a `Correction:` with nothing created.

The child Workflow `epic-issue` (`src/workflows/epic-issue.ts`) is one issue,
one pull request, bound until the human merges or closes it:

| State | Slot | Legal tools | Opening (`purpose`) | Transition |
| --- | --- | --- | --- | --- |
| `issue_working` | `worker` | `submit_result` | `issue-task` (`issueTaskMessage`: the brief), then `changes-requested` (`issueChangesRequestedMessage`) | `submit_result`: `host.checkpoint("worker", { key: "issue-submit:<n>" })`, → `issue_reviewing`. |
| `issue_reviewing` | `reviewer` | `accept_result`, `request_result_changes` | `review` (`issueReviewerMessage`), in a fresh Review view on the Checkpoint | accept: remember the verdict, `host.deleteNotes("reviewer")`, → `issue_pull_request`. request changes (`reviewRejection: true`): `data.opening = "changes-requested"`, → `issue_working`. |
| `issue_pull_request` | `worker` | `finish_issue` | `issue-pull-request` (`pullRequestMessage` of `deliver.ts`) | `finish_issue`: **refuses while `host.epic.bindingOf("worker", "pr")` is `open` or missing**; then `data.finish = handoff`, → `completed`. |

Its last state is the shared delivery phase (next section), and its worker's
first message carries `deliverySection(host.issue)`: branch `issue/<n>`, base
branch `Epic.baseBranch`.

Three things the epic run never does:

- **Integration**: `epic-issue` never calls `host.integrate`. Its deliverable is
  the pull request, not a Sandbox Layer; parallel issue workers would otherwise
  Conflict on the Sandbox's `.git` bookkeeping files. The Subagent's
  `integration` is therefore `none` and its Checkpoint stays an unreferenced
  Layer until the Session's `flatten`.
- **Merging**: nothing in the Factory merges a pull request. The merge is the
  human's; the `merged` event finishes the worker's Binding, the worker's
  Subagent then completes, and the orchestrator's `wait { "for":
  ["child_finished"] }` wakes it to start the issues the merge unblocked.
- **Skill proposals**: `epic-issue` has no `propose_skill_install` round.

### Delivering an issue

A run with a `host.issue` ends with one pull request (`docs/adr/0015`). Declare
`deliversIssue: true`, and a Session started from an issue gets one; then use
`src/workflows/deliver.ts`:

- `deliverySection(issue)` in the worker's first message and
  `deliveryReviewNote(issue)` in the reviewer's: the branch, the base branch, and
  that nothing is pushed before the work is accepted;
- `afterAcceptance(host, autoApproveFinal)` as what the accepting transition
  returns: `issue_pull_request` with an issue, else the usual end;
- `issue_pull_request: deliverState("worker", keep?)` as the state, and
  `finishSessionIssueTool` (offered only with an issue) or `finishIssueTool`
  among the control tools. `keep` runs when the phase ends; the one-shot
  Workflows integrate the worker's Overlay there, once, so the Sandbox also has
  what the reviews changed.

Only a Slot with a persistent Overlay can deliver. A Workflow whose first Agent
only reads starts an `epic-issue` Subagent with `issue: host.issue` instead, as
`multi-task` does.

See `docs/v2/api.md` → "Running an epic (ticket 33)" for the launch field, the
error codes, the wait chain, the completion rule and the tests.

## Parallel Subagents, exclusions and the integration worker (ticket 21)

**A proposal batch.** One `propose_subagent` call names one or more Subagents
(`{ subagents: [ … ] }`, at most `MAX_SUBAGENTS_PER_BATCH` = 8), never an empty
batch. (Transcripts of earlier versions hold a single form, `{ workflow, brief,
tier? }`; the parser still reads it for a recovery replay, and the tool no longer
offers it.) Everything that is wrong with the batch — an empty or oversized
list, an item that is not an object, a blank `workflow`/`brief`, an unknown
Workflow or Tier, a Role mismatch — is the state's `validate` returning a
reason, so the model gets a `Correction:` and **nothing changes**. The
Workflow's `parseSubagentProposals` reads the call (one parser for the
validator and the transition), and `host.validateSubagentProposal(child)` is
still the Factory's per-child check.

**Keys, ids and order.** The transition allocates the batched children's keys
in proposal order before any child starts: `data.proposed + 1 …`,
`data.proposed += n`. The Factory builds the ids from them (`sa-1`, `sa-2`;
`sa-1-1` for the first child of `sa-1`), so a replay — after a crash, or with
the children finishing in another order — derives the same ids, the same
transcript paths, the same Agent rows and the same Checkpoint keys. The
opening that hands the batch back names them in that same order.

**They really run at the same time.** `host.runSubagents(requests)` starts
every child at once (`Promise.allSettled`): each has its own Overlay over the
Sandbox as it is at proposal time, its own Agents, Containers, transcripts,
reviewer and Notes. Nothing of one child's Overlay is visible to another (the
Overlays are separate views of the same stack), and nothing of a child's
Overlay is in the Sandbox until it is integrated.

**Integration order is proposal order — never finishing order.** A child's own
transitions call `host.integrate(slot)` as they always did, but inside a batch
the Factory **queues** the request against that Subagent (`pendingIntegrations`)
and applies every queued Integration when the whole batch is over, walking the
Subagents in **proposal order**. So which of two siblings becomes the Layer
below the other is the same on every replay, whatever order the children
resumed or finished in: a child that finishes first and is proposed second is
still integrated second (and so is the one that conflicts). A batch in which
one child was aborted, closed or threw applies no queued Integration and
rethrows: the Session's run is stopping.

**A batch that is cut off.** Closing or crashing the Factory while a batch runs
leaves every child in flight; the next start replays the parent's transition
and resumes them. A child that had already **completed** before the stop keeps
its recorded outcome and runs nothing — unless its Checkpoints were frozen and
never integrated (the Factory stopped between that child's completion and the
end of the batch): then its own Workflow is replayed once, its transcripts
answer every phase without asking a model, and its Integration is queued again.

**Exclusions: Cache paths and `.gitignore`.** The predicate the Factory passes
to `store.integrate` as `exclude` (one place: `#integrationExclude`) leaves out
two kinds of path: the Session's **Cache paths** (`isDerivedPath`, which
`detectChanges` already keeps out of Checkpoints) and every file matched by a
`.gitignore` of a repository in the Sandbox — a repository's build output. The
matcher is pure (`src/sandbox/gitignore.ts`): it reads `.gitignore` files out
of the Layer trees on the host (no `git` binary runs on Sandbox content, so
ticket 14's hardening rule has nothing to harden) and it is checked against
real `git check-ignore` output in `test/gitignore.test.ts`.

What the matcher supports, and what it does not:

- comments, blank lines, `\#` and `\!` escapes, trailing-space rules, `!`
  negation, a trailing `/` for directories only, a leading or middle `/`
  anchor, `*`, `?`, `[a-z]`/`[!a-z]` classes, `\` escapes, and `**` in its
  leading, middle and trailing forms;
- nested `.gitignore` files (deeper rules come after shallower ones, the last
  match wins) and **nested repositories**: a path is matched against every
  `.gitignore` from its outermost enclosing repository down to its own
  directory, which is what `git check-ignore` run at that repository's root
  answers. A `.gitignore` above a repository does not apply inside it; a path
  outside every repository is never ignored, and a path inside `.git` never
  matches;
- a file under an ignored **directory** is ignored whatever a later rule says
  (git cannot re-include it either);
- **not** supported (documented, not silently different): `.git/info/exclude`,
  `core.excludesFile`/global excludes, POSIX classes such as `[[:alpha:]]`, a
  pattern continued with a trailing `\`, and `core.ignoreCase` (matching is
  case-sensitive). Repositories are those of the stack the Checkpoint is being
  applied to; a `.git` directory a Checkpoint adds does not create one.

The rules are evaluated against the tree the Checkpoint **would leave behind**
(the Sandbox stack with the Checkpoint on top), so a `.gitignore` the
Checkpoint adds, changes or deletes counts. Exclusion applies to the Conflict
check **and** to the Layer that is integrated: the store drops the excluded
changes — the Layer that becomes the new top is a filtered copy holding only
the kept changes, a Checkpoint whose every change is excluded adds no Layer at
all, and a dropped deletion is dropped too, so nothing of a Checkpoint can ever
remove a file that is not in the Layer. The Checkpoint itself is untouched (a
Review view of it still shows what its Agent produced).

**A Conflict hands back both versions.** When a Subagent's Checkpoint
conflicts, nothing of it is applied; the Subagent's record says
`integration: "conflict"` with `conflictPaths`, and the Factory writes a
**Conflict report** — the paths, and for each one **both versions**: what the
Sandbox holds now and what the Subagent produced (`(deleted)`, `(not there)`,
`(a directory)`, `(a symlink to …)`, `(binary file, N bytes)` — a binary is
never printed) — as bounded text under
`<home>/sessions/<id>/subagents/<subagentId>/conflict-<checkpointId>.md`. It
is written once and read back whenever the outcome is handed to the parent, so
a replay hands the orchestrator the same text. The caps: at most 5 paths in
full (then a line naming the rest) and 1500 characters per side (the head of
the file, with its total size), redacted of Secret values.

**The integration worker.** The report is the orchestrator's cue to propose one:
`propose_subagent { subagents: [{ workflow: "one-shot", brief: <both versions and
what the combined result must be>, tier: "integration" }] }`. `integration` is the
multi-task Workflow's **implicit Tier** (`INTEGRATION_TIER`): it binds the
child's `worker` Slot to the bundled `integration-worker` definition and leaves
every other Slot to the Session's bindings (so its reviewer is the bundled
`reviewer`). A Tier the launch defines under that name wins over the implicit
one, and every other Slot of the child Workflow inherits as usual. The worker
runs in its own Overlay **over the current stack** (which holds the side that
was integrated first), writes the combined result, its own reviewer accepts,
and its Checkpoint is integrated fast-forward — no Conflict this time, because
the paths it changed moved before its Overlay was opened.

**`orchestratorWrites`.** With `launch options: { orchestratorWrites: true }`
the orchestrator's Slot uses `persistent` instead of `read-only`: it has an
Overlay of its own over the Sandbox, its tools write there and nowhere else,
and no child sees those writes (each child's Overlay is over the Sandbox
stack, not over the orchestrator's Overlay). When the Session's reviewer
accepts the orchestrator's result the transition freezes the orchestrator's
Overlay into a keyed Checkpoint (`orchestrator:<rounds>`) and integrates it
fast-forward **before** the Session's Final approval. The Workflow's reviewer
reviews the Sandbox stack, so it does not see the orchestrator's own files
while it reviews (its opening carries the orchestrator's report). A Conflict
there throws at the root: the Session **fails** naming the paths, nothing of
the orchestrator's Overlay is applied (its Checkpoint stays a Layer outside the
stack, and a failed Session does not flatten the Sandbox), and the failed
Session's cleanup discards the Overlay itself. Off (the default), the
orchestrator is exactly the read-only one of ticket 20.

## Tree limits and the token budget (ticket 22)

What the Operator allowed reaches a Workflow in two places: `host.limits` (to
read) and the engine (to enforce). See `docs/v2/api.md` → "Tree limits and the
token budget" for the counting rules and the refusal texts.

### The limits at the spawn point

`propose_subagent` validates through `host.validateSubagentProposal`, and the
Factory refuses a proposal that would cross `maxDepth`,
`maxConcurrentActiveAgents` or `maxTotalSpawned` there, with the reason naming
the limit, the count now, the count the proposal would make and what to do
instead. Nothing is created for a refused call. A Workflow whose
`propose_subagent` validate loops over the children of a batch should pass
`{ index, batchSize }` along, as the multi-task Workflow does — the limits
count the batch as the batch it is:

```ts
const parsed = parseSubagentProposals(params);
if (!parsed.ok) return parsed.reason;
return validateSubagentProposals(context.host, parsed.children);
```

`validateSubagentProposals(host, children)` (exported from
`src/workflows/index.ts`) calls `host.validateSubagentProposal(child, { index,
batchSize })` for each child of the one call and returns the first refusal, so
an Operator's limit is a `Correction:` the orchestrator can act on rather than
a failed Session. There is a second line: the Factory's own check in `#runSubagents`
refuses a Subagent that does not exist yet when the limits do not allow it
(`400 limit_exceeded`, which fails that Session) — that catches a Workflow
calling `host.runSubagent`/`runSubagents` without validating first. The built-in
Workflows always validate.

The limits are read from the Session's row on every check (they are fixed at
launch and stored on the Session), so a recovered run enforces exactly the
limits it was launched with.

### The review-rejection cap lives in the engine

A Workflow does not implement `maxReviewRejections`. The engine counts the
accepted handoffs of the Workflow's `reviewRejection` control tools **per
reviewed item**: the state's `reviewItem(data)`, a short phrase like `task t1`
or `the Plan` (`the work` when the state names none). Any other handoff of that
review state accepts the item and starts its count again, so four rejections of
one task and four of the next never add up. At the cap (5 by default):

- **the Session's own run** gets `blockForReviewRejectionLimit({ item,
  rejections, total, limit, tool })` — a callback on the engine's own host (`WorkflowEngineHost`,
  not the author's `WorkflowHost`): the Factory blocks the Session (`pauseReason: "review_limit"`, a
  needs-you inbox item, a `session_blocked` notification) and the run's next
  phase parks at the pause gate. The transition that took the rejection has
  already run, so the worker has the reviewer's required changes when the
  Operator resumes the Session. A further rejection blocks again.
- **a Subagent's run** ends there: the engine returns a failed run with the
  message `the reviewer rejected <item>: it called <tool> N time(s), reaching this Session's
  maxReviewRejections limit of L: the run stops asking the worker for changes`.
  The rejection's transition does not run; the Subagent's record says `failed`
  with that message and its parent orchestrator reads it in the outcome.

That is v1's `--max-subagent-rejections` behaviour (see api.md for the quote):
the main run went to the human, a child orchestrator's session ended.

A Workflow has **no round guard of its own**: the limit is the only one, and a
Session launched with `maxReviewRejections: null` has none.

### What the token budget means for the engine

Nothing in a Workflow changes: the budget is checked in `Factory.recordUsage`
after every new usage record (an Agent's response, or an auxiliary model call —
compaction in tickets 26–29 counts through the same hook, with a durable
`requestKey` of its own). At the cap the Session is paused with
`pauseReason: "token_budget"` and its gate closes, so the engine's phases need
no special case:

- a phase waiting for its next model request parks at the pause gate — no view
  is opened and no request is made;
- the request already in flight finishes, its tools settle, and its Container
  idle-stops as usual (ticket 12);
- a request that was refused at the gate records no transcript entry, so the
  faux consumption and `inspectPhase` stay right (the same rule as an Operator's
  pause);
- a fresh transition may already have moved the state before the gate holds the
  next phase, so a blocked Session can show the state the rejection moved it to
  (`worker_working`, `reviewer_reviewing`, …) and `paused: true`;
- resuming is the Operator's: raising the budget above the used total clears
  the block and the gate opens; nothing resumes on its own;
- a recovery keeps the pause (the gate is created from the Session's `paused`
  column), and a replayed phase whose handoff is already in the transcript asks
  no model at all, so a blocked Session that restarts makes no request.

The engine's only other touch is the replayed-rejection rule: a rejection the
transcript already held before a restart is not a new crossing, so the
review-rejection block is not re-applied on a replay
(`RunScope.replayedHandoff`).

## A compact custom Workflow

```ts
// src/workflows/probe.ts
import { Type } from "typebox";
import { stringParam, type ControlToolSpec, type WorkflowDefinition } from "./index.ts";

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
        data.built = `${stringParam(handoff.params.note, "(no note)")}@${checkpoint.id}`;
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
        data.checked = stringParam(handoff.params.verdict, "(no verdict)");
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
