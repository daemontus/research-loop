/**
 * What a Workflow is (ticket 18): TypeScript code in the bundle that declares
 * its **Slots** (each requiring a Role), its **Control tools**, and the
 * **state machine** that moves a Session from state to state.
 *
 * A Workflow is author code, never data: it is not editable in the Dashboard
 * (`docs/v2/SPEC.md` → Out of Scope), and it runs only inside the Factory, so
 * a Workflow's transitions can ask the Factory for the handful of effects a
 * Session has — freeze a Checkpoint, integrate it fast-forward, delete Notes,
 * install a skill — and nothing else. Everything else (pause, resume, abort,
 * human messages, idle Containers, recovery from transcripts) is engine-level
 * and identical for every Workflow.
 *
 * See `docs/v2/workflows.md` for the guide, `src/workflows/index.ts` for the
 * one module a Workflow imports the authoring API from, and `one-shot.ts` for
 * the worked example.
 *
 * The rules every Workflow must obey (the guide's author checklist):
 *
 * - a state's id is the Session status it writes, so a new state id is a new
 *   `SessionStatus` in `src/schema.ts`, and the state a Session completes in is
 *   called `completed`;
 * - a state's `opening().purpose` is the same on every visit (transcript
 *   recovery matches the purpose of the opening it is about to send);
 * - two states of the same Slot never share a legal control tool (recovery
 *   counts accepted calls of a state's legal tools in the Slot's transcript);
 * - transitions re-run on recovery: rebuild `data` from `initialData()` by
 *   mutating it in the transition, and keep every effect idempotent;
 * - the engine enforces `host.limits`, the cap on review rejections included:
 *   a Workflow marks its rejecting tools and has no guard of its own.
 */
import type { AcceptedResult } from "../notifications/content.ts";
import type {
  AgentRole,
  BindingKind,
  BindingState,
  Epic,
  IssueSet,
  Plan,
  SessionIssue,
  SessionLimits,
  Skill,
  TranscriptPurpose,
} from "../schema.ts";
import type { Handoff } from "../sessions/control-tools.ts";
import type { ControlToolSpec } from "../sessions/control-tools.ts";

/** How a Slot's Agent sees the Sandbox when it is not reviewing a Checkpoint. */
export type SlotOverlay = "persistent" | "scratch" | "read-only";

/**
 * The alternative overlay a Slot uses when one of the Workflow's options is on
 * (ticket 21): `{ option: "orchestratorWrites", overlay: "persistent" }`.
 */
export interface SlotOverlayWhen {
  /** The Workflow option the Slot reads; it must be declared in `WorkflowDefinition.options`. */
  option: string;
  /** The overlay the Slot uses instead while the option is `true`. */
  overlay: SlotOverlay;
}

/**
 * A Workflow option (ticket 21): a named switch a launch may set in
 * `LaunchSessionRequest.options` (`Session.options` holds the effective set:
 * declared defaults with the launch's values applied). Options are declared by
 * the Workflow — they are code, like everything else a Workflow says — and a
 * launch that names an option the Workflow does not declare, or gives it a
 * value of the wrong type, is refused with `400` before anything exists.
 */
export interface WorkflowOptionSpec {
  /** `boolean` is the only option type today. */
  type: "boolean";
  /** The value the Workflow uses when a launch names no value. */
  default: boolean;
  /** What the option changes, in one sentence, for `GET /api/workflows`. */
  description: string;
}

/**
 * One Slot of a Workflow: a named position that requires a Role and is filled
 * at launch by an Agent definition whose Role matches.
 */
export interface SlotSpec {
  /** The Slot's id, unique within the Workflow (e.g. `worker`, `reviewer`). */
  id: string;
  /** The Role an Agent bound to this Slot must have. */
  role: AgentRole;
  /** Human-readable name, for the Dashboard and messages. */
  name: string;
  /**
   * How the Slot's Agent sees the Sandbox when it is not reviewing a
   * Checkpoint: `persistent` gives it one Overlay of its own for the whole
   * Session (its work is checkpointed from it); `scratch` gives it a fresh
   * throw-away view whenever it acts (its writes vanish); `read-only` mounts
   * a fresh throw-away view of the current Sandbox stack **read-only** on
   * every phase, so the Agent can read the Sandbox (ticket 20: the multi-task
   * orchestrator) and cannot change it — whatever its definition allows.
   */
  overlay: SlotOverlay;
  /**
   * The Overlay this Slot uses instead when a Workflow option is on
   * (ticket 21): `{ option: "orchestratorWrites", overlay: "persistent" }`
   * gives the multi-task orchestrator its own Overlay to write in when the
   * Session was launched with `options: { orchestratorWrites: true }`. The
   * option must be declared in the Workflow's `options`.
   */
  overlayWhen?: SlotOverlayWhen;
  /** The name of the Notes directory the Slot's Agent gets at `/notes`, if any. */
  notes?: string;
}

/** What a Slot proposes to install: a skill's name, why, and an optional skills.sh source. */
export interface SkillProposal {
  name: string;
  reason: string;
  from?: string;
}

/** What installing an approved skill produced: the skill, or why it could not be installed. */
export type SkillInstallOutcome =
  | { ok: true; name: string; description: string }
  | { ok: false; error: string };

/** What the Factory knows about a skill when a reviewer decides a proposal. */
export interface SkillProposalContext {
  /** The library record, when the Skill library holds the skill. */
  library: Skill | null;
  /** True when the Session's `/skills` view already holds the skill. */
  inSession: boolean;
}

/** What an orchestrator asks a Workflow effect to run: one Subagent (ticket 20). */
export interface SubagentRequest {
  /**
   * The Subagent's local key inside its parent, chosen deterministically by
   * the Workflow (the multi-task Workflow passes the ordinal of the
   * `propose_subagent` handoff): the Factory builds the Subagent id as
   * `${parentId}-${key}`, or `sa-${key}` for a child of the Session's own
   * orchestrator. A replay therefore derives the same id.
   */
  key: string;
  /** The child Workflow's name (a Workflow of this build). */
  workflow: string;
  /** What the Subagent must do: it is the child Workflow run's prompt. */
  brief: string;
  /** The Tier of the Session's launch configuration to bind the child's Slots with, if any. */
  tier?: string;
  /**
   * A GitHub pull request or issue the child's **worker** Slot's Agent is bound
   * to before its run starts (ticket 33): how an epic's issue worker is bound
   * to its issue, in the same way its own `watch` binds it to the pull request
   * it opens. The Factory reads the resource through the GitHub API client with
   * the Session's Git identity token and stores the Binding exactly as `watch`
   * would; a resource that cannot be read fails the child before it asks a
   * model anything. A child whose worker Slot is already bound to that resource
   * (a recovery replay) is left as it is.
   */
  binding?: { github: BindingKind; ref: string };
  /** The GitHub issue the child delivers as one pull request (`WorkflowHost.issue` of its run). */
  issue?: SessionIssue;
}

/**
 * What a finished (or resumed and finished) Subagent hands back to its parent
 * orchestrator: its status, its accepted result and reviewer verdict, and
 * whether its Checkpoints were integrated into the Sandbox.
 */
export interface SubagentOutcome {
  /** The Subagent's id (`sa-1`, `sa-1-1`, ...). */
  id: string;
  /** The parent Subagent's id, or null for a child of the Session's own orchestrator. */
  parent: string | null;
  depth: number;
  workflow: string;
  brief: string;
  tier: string | null;
  /** The child Workflow's terminal state: `completed`, `failed` or `aborted`. */
  status: "completed" | "failed" | "aborted";
  /** The child Workflow's accepted result, when it completed. */
  result: AcceptedResult | null;
  /** The child's own reviewer's verdict, when it completed. */
  verdict: string | null;
  integration: "none" | "applied" | "conflict";
  /** The paths of the Integration Conflict, when `integration` is `conflict`. */
  conflictPaths: readonly string[];
  /**
   * Both versions of every conflicting path, rendered as bounded text for the
   * orchestrator (ticket 21: what the Sandbox holds now and what the Subagent
   * produced); null unless `integration` is `conflict`.
   */
  conflictReport: string | null;
  /** Why the child failed or was aborted, when it did. */
  error: string | null;
  /** The pull request the child's worker is bound to, as the Factory last saw it; null when it has none. */
  pullRequest: WorkflowBinding | null;
}

/** The Sandbox view an Agent acts in during one state. */
export type ViewRequest =
  /** The Slot's own overlay: persistent, or a throw-away scratch view. */
  | { kind: "slot" }
  /** A throw-away Overlay over the current Sandbox stack; its writes vanish. */
  | { kind: "scratch"; id: string; label: string }
  /** A fresh Review view on a Checkpoint, with the Slot's Notes when it has any. */
  | { kind: "review"; checkpoint: string; notes?: string }
  /**
   * A fresh throw-away view of the current Sandbox stack, mounted read-only
   * (ticket 20): the Agent reads the Sandbox's integrated state and cannot
   * change it. The Slot's Notes, when it has any, are mounted beside it.
   */
  | { kind: "read-only" };

/**
 * What a `propose_subagent` check needs to know about the proposal it is part
 * of (ticket 22): the Session's tree limits are checked once for the whole
 * call, so a batch is counted as the batch it is. `validateSubagentProposals`
 * in `engine.ts` passes it for every child of a proposal.
 */
export interface SubagentProposalContext {
  /** Where this child sits in the proposal, 0-based. */
  index: number;
  /** How many Subagents the proposal names (one for the single form). */
  batchSize: number;
}

/**
 * One **Binding** a run's Agent holds, as a Workflow sees it (ticket 33): the
 * pull request or issue the Agent is responsible for and where the Binding
 * stands. `open` while the pull request or issue is open, `merged` once it was
 * merged, `closed` once it was closed (a merged pull request says `merged`).
 */
export interface WorkflowBinding {
  kind: BindingKind;
  owner: string;
  repo: string;
  number: number;
  url: string;
  state: BindingState;
}

/**
 * What a Workflow can ask the Factory about an **epic** run (ticket 33): the
 * issue graph the Session was launched on, the Factory's check of a
 * `start_issues` call, and the Binding a run's Agent holds.
 *
 * Every member answers from the Factory's own records — the Session row's
 * issue graph and the `bindings` table — so a Workflow never guesses whether a
 * blocker's pull request was merged: it asks.
 */
export interface EpicHost {
  /**
   * The epic's issues and their dependency graph (ticket 33), or **null** when
   * this Session was not launched on an epic label.
   */
  graph(): Epic | null;
  /**
   * The Factory's check of a `start_issues` call: every issue is an open issue
   * of this epic, has no Subagent yet, can start at all (not in a cycle, not
   * blocked from outside the epic), and every blocker's pull request is
   * **merged**. Returns why the call is refused, or null when it is fine.
   */
  validateStart(params: Record<string, unknown>): string | null;
  /**
   * The Binding one Slot's Agent of this run holds, of one kind, or null when
   * it holds none. An Agent holds at most one Binding per kind: the issue
   * worker of an epic is bound to its issue from the start and to its own pull
   * request once it opens one.
   */
  bindingOf(slot: string, kind: BindingKind): WorkflowBinding | null;
}

/**
 * The actions a Workflow author may call: the Factory's effects. Every one is
 * idempotent or safe to repeat, because a restart replays the transitions
 * that already ran (a `checkpoint` with the same key returns the Checkpoint it
 * froze, `integrate` of an integrated Checkpoint changes nothing, installing a
 * Session skill that is already there is a no-op).
 *
 * Every member that changes the Session returns a Promise and should be
 * awaited in a transition (`checkpoint`, `integrate`, `deleteNotes`,
 * `installSkill`, `savePlan`, `saveIssueSet`, `runSubagent`, `runSubagents`);
 * the checks, the reads and starting background children are synchronous
 * (`log`, `options`, `limits`, `epic`, `skillLookup`, `validateSkillProposal`,
 * `validateSubagentProposal`, `startSubagents`, `subagentOutcomes`).
 * `validateSkillProposal` and `validateSubagentProposal` take the raw
 * arguments of the control tool call, as the model passed them.
 */
export interface WorkflowHost {
  /**
   * What the Factory knows about an **epic** run (ticket 33): the issue graph
   * the Session was launched on (`host.epic.graph()`), the Factory's check of a
   * `start_issues` call (`host.epic.validateStart(params)`) and the Binding a
   * run's Agent holds (`host.epic.bindingOf(slot, kind)`). `graph()` answers
   * `null` for every Session that was not launched on an epic label.
   */
  epic: EpicHost;
  /**
   * The GitHub issue this run delivers as **one pull request**, or null. It is
   * set for a Session started from an issue and for a Subagent that was given
   * one; a Workflow with `deliversIssue` then ends with the phase of
   * `deliver.ts` instead of Final approval.
   */
  issue: SessionIssue | null;
  /**
   * The Session's effective Workflow options (ticket 21), by name: the
   * Workflow's declared defaults with the launch's values applied. Empty when
   * the Workflow declares none. Read them to change what a transition does —
   * the multi-task Workflow checkpoints and integrates the orchestrator's own
   * Overlay when `orchestratorWrites` is on.
   */
  options: Readonly<Record<string, boolean>>;
  /**
   * The Session's effective tree limits (ticket 22): depth, concurrent active
   * Agents, total spawned and review rejections, `null` for unlimited. Read
   * them to see what the Operator allows: the engine enforces the review
   * rejection cap itself, and a Workflow's own per-loop guard defers to a
   * limit the Session set (see `docs/v2/workflows.md` → "Tree limits").
   */
  limits: Readonly<SessionLimits>;
  /** A log line for the daemon log; the Factory prefixes the Session id. */
  log(line: string): void;
  /**
   * Freeze the Slot's persistent Overlay into a Checkpoint. The Slot's
   * Container is removed first (the store remounts the Overlay's view). The
   * `key` makes it idempotent across a recovery replay.
   */
  checkpoint(slot: string, options: { key: string; label: string }): Promise<{ id: string }>;
  /**
   * Integrate every Checkpoint of the Slot's persistent Overlay into the
   * Sandbox stack, fast-forward only. A Conflict throws (the Session fails
   * with a message naming the paths): there is no automatic content merge.
   */
  integrate(slot: string): Promise<void>;
  /** Delete a Notes directory (its name is the Slot's `notes`). */
  deleteNotes(name: string): Promise<void>;
  /** Install a skill the reviewer approved into the Session's `/skills` view. Never throws. */
  installSkill(proposal: SkillProposal): Promise<SkillInstallOutcome>;
  /**
   * Save the Session's Plan (ticket 19): the planned one-shot Workflow calls
   * this whenever the Plan changes, so `Session.plan`, the API and the
   * Dashboard show it, and a restart can show the last Plan a failed Session
   * had. `null` clears it. Writing the same Plan twice changes nothing.
   */
  savePlan(plan: Plan | null): Promise<void>;
  /**
   * Save the Session's **issue set** (ticket 32): the planner Workflow calls
   * this whenever the set changes — every chunk, the submission, the
   * reviewer's verdict and the numbers the created issues got — so
   * `Session.issueSet`, the API and the Dashboard show it live and a restart
   * replays the same saves. `null` clears it. Writing the same issue set twice
   * changes nothing. A Subagent's own run has no Session record to write to:
   * there the issue set lives in the run's own data only.
   */
  saveIssueSet(issueSet: IssueSet | null): Promise<void>;
  /** What the Factory knows about a skill for this Session (for a reviewer's decision message). */
  skillLookup(name: string): SkillProposalContext;
  /**
   * The Factory's own check of a `propose_skill_install` call: a safe skill
   * name, a reason, and a skill that is either in the library or names a
   * skills.sh source. Returns why the call is refused, or null when it is fine.
   */
  validateSkillProposal(params: Record<string, unknown>): string | null;
  /**
   * The Factory's own check of a `propose_subagent` call (ticket 20): the
   * Workflow exists, the brief is not blank, a named Tier exists in the
   * Session's launch configuration, the Session's tree limits allow the
   * proposal (ticket 22: depth, concurrent active Agents, total spawned) and
   * the child's Slots can be bound (definition exists and has the Slot's
   * Role, model string, Environment, skills). Returns why the call is
   * refused, or null when it is fine.
   *
   * `context` says where the child sits in the proposal (ticket 22): the
   * limits are checked once for the whole call, on the first child, with
   * `batchSize` saying how many Subagents the call names.
   */
  validateSubagentProposal(params: Record<string, unknown>, context?: SubagentProposalContext): string | null;
  /**
   * Run one Subagent (ticket 20): a child Workflow run in the same Session
   * with its own Agents, Checkpoints, reviewer and Notes. The child runs to a
   * terminal state and returns its outcome. Idempotent by the child's
   * deterministic id: a replay returns the recorded outcome of a finished
   * Subagent, and resumes one that was interrupted. An Integration Conflict
   * does not throw: it is reported in `integration`/`conflictPaths`.
   */
  runSubagent(request: SubagentRequest): Promise<SubagentOutcome>;
  /**
   * Run several Subagents of one proposal **in parallel** (ticket 21), each in
   * its own Overlay over the Sandbox as it is at proposal time, and return
   * their outcomes **in the order they were proposed** whatever order they
   * finished in.
   *
   * Their Integrations are applied when the whole batch is over, in proposal
   * order, so which of two siblings becomes the Layer below the other is
   * deterministic — the same on a replay after a crash, whichever child
   * resumed last. Nothing throws for a Conflict: it is named in that child's
   * `integration`/`conflictPaths`/`conflictReport`. Each request needs its own
   * `key` (the ids are allocated from the keys before any child starts, so a
   * replay derives the same ids, transcripts and Checkpoint keys).
   */
  runSubagents(requests: readonly SubagentRequest[]): Promise<SubagentOutcome[]>;
  /**
   * Start several Subagents **in the background** (ticket 25) and return their
   * ids at once: the children run while the parent Agent's turn goes on, and
   * each child's outcome reaches it later — as the wake of a
   * `wait { for: ["child_finished"] }` or, if it did not wait, at its next turn
   * boundary. The ids are allocated before any child starts (a replay names the
   * same children) and each child's outcome is delivered exactly once. The
   * batch's Integrations are applied when the whole batch is over, in proposal
   * order, as for `runSubagents`.
   */
  startSubagents(requests: readonly SubagentRequest[]): string[];
  /**
   * Every finished Subagent of this run, in proposal order (ticket 25): the
   * durable outcome of each child, for a Workflow that has to hand them on
   * without having waited for them — the multi-task Workflow refreshes its
   * `outcomes` from this before the reviewer reads them, so Subagents started
   * in the background are in the reviewer's view too.
   */
  subagentOutcomes(): SubagentOutcome[];
  /**
   * The ids of the Subagents this run started in the background that are not
   * over yet (their work is not in the Sandbox). A Workflow refuses to hand its
   * result over while there are any.
   */
  runningSubagents(): string[];
}

/**
 * The purposes an opening message may carry: the purposes a Workflow uses to
 * start a visit. `nudge` is the engine's own (a turn without a control tool)
 * and `human` is an Operator's message (engine-level, outside the state
 * machine), so neither belongs to an opening.
 */
export type OpeningPurpose = Exclude<TranscriptPurpose, "nudge" | "human">;

/** What a state's opening message is: the Factory message that starts a visit to the state. */
export interface OpeningMessage {
  /**
   * Why the Factory sent it (recorded on the transcript entry), and what
   * recovery looks for. It must be the same on every visit to the state.
   */
  purpose: OpeningPurpose;
  text: string;
}

/** The context an Agent state's `opening` computes its message from. */
export interface OpeningContext<D> {
  data: D;
  /** The Session's prompt (what the Operator asked for). */
  prompt: string;
  /** Which visit to this state this is, 1-based (the state's round). */
  visit: number;
  host: WorkflowHost;
}

/** The context a transition runs in. */
export interface TransitionContext<D> {
  /** The Workflow's data for this run: rebuild it as you go (recovery replays every transition). */
  data: D;
  /** The accepted control tool call that ended the phase. */
  handoff: Handoff;
  /** The Factory's effects. */
  host: WorkflowHost;
  prompt: string;
  autoApproveFinal: boolean;
}

/** The context a state's own argument check runs in. */
export interface ValidateContext<D> {
  data: D;
  prompt: string;
  host: WorkflowHost;
}

/** An Agent acts in this state: one Slot's turn, until a legal control tool ends it. */
export interface AgentState<D> {
  kind: "agent";
  /** The Slot whose Agent acts (it must be one of the Workflow's Slots). */
  slot: string;
  /** The control tools legal in this state (declared in the Workflow's `controlTools`). */
  legal: readonly string[];
  /**
   * What a review state is reviewing right now, as a short phrase that names it
   * (`task t1`); omitted means `the work`. The engine counts review rejections
   * per item, starting again when the item is accepted.
   */
  reviewItem?: (data: D) => string;
  /** The view the Agent acts in; omitted means the Slot's own (`{ kind: "slot" }`). */
  view?: (data: D) => ViewRequest;
  /** The message that opens each visit to this state. */
  opening: (context: OpeningContext<D>) => OpeningMessage;
  /**
   * The state's own check of a control tool's arguments, run after the
   * engine's checks (right Role, this state, alone in its turn). Return why
   * the call is refused, or null.
   */
  validate?: (tool: string, params: Record<string, unknown>, context: ValidateContext<D>) => string | null;
  /**
   * Apply the accepted handoff: mutate `data` (so a recovery replay rebuilds
   * it), run any effects through `host`, and return the next state's id.
   * Throwing fails the Session with the message.
   */
  transition: (context: TransitionContext<D>) => string | Promise<string>;
}

/** The context a `final-approval` state's `onApproved` computes the next state from. */
export interface FinalApprovalContext<D> {
  data: D;
  host: WorkflowHost;
  prompt: string;
}

/** The Session waits here for the Operator's Final approval. */
export interface FinalApprovalState<D> {
  kind: "final-approval";
  /** The log line written on entering the state, without the Session prefix (e.g. `awaiting Final approval`). */
  log: string;
  /** The next state's id once the Operator gives Final approval. */
  onApproved: (context: FinalApprovalContext<D>) => string | Promise<string>;
}

/** The context a terminal state's `log` computes the log line from. */
export interface TerminalLogContext<D> {
  data: D;
  /** True when the launch asked to skip the Final approval (`autoApproveFinal`). */
  autoApproveFinal: boolean;
}

/** A state a Session ends in. */
export interface TerminalState<D> {
  kind: "terminal";
  outcome: "completed" | "failed" | "aborted";
  /** Why a failed state failed (the Session's error). */
  message?: string;
  /** The log line written on reaching the state, without the Session prefix. */
  log?: (context: TerminalLogContext<D>) => string;
}

/** One state of a Workflow's state machine. Its id is also the Session status the Factory writes. */
export type WorkflowState<D> = AgentState<D> | FinalApprovalState<D> | TerminalState<D>;

/**
 * A Workflow: Slots, Control tools, and a state machine. `D` is the
 * Workflow's own data — whatever a transition needs to carry from one state to
 * the next. It must be rebuilt from scratch by replaying the transitions, so
 * `initialData` returns a fresh value and transitions only mutate their own
 * `data`.
 */
export interface WorkflowDefinition<D = unknown> {
  /** The Workflow's name; `WorkflowName` in the API schema lists the built-ins. */
  name: string;
  /** One line describing the Workflow, for `GET /api/workflows`. */
  title: string;
  /**
   * The options a launch may set for this Workflow (ticket 21), by name. A
   * launch's `options` may only name declared options; `Session.options` holds
   * the effective set (these defaults with the launch's values applied). Omit
   * when the Workflow has none.
   */
  options?: Readonly<Record<string, WorkflowOptionSpec>>;
  /**
   * True when a run with an issue (`WorkflowHost.issue`) ends by delivering it
   * as one pull request. A Session started from an issue with any other
   * Workflow has the issue in its prompt and nothing more.
   */
  deliversIssue?: boolean;
  /**
   * True when the Agents of a Session's own run may stop and ask a person (`ask`),
   * and the Factory keeps a status comment on the Session's issue.
   */
  talksToPeople?: boolean;
  /** The Workflow's Slots, in the order a launch binds them. */
  slots: readonly SlotSpec[];
  /** Every Control tool the Workflow offers, its Roles and its parameters. */
  controlTools: readonly ControlToolSpec[];
  /**
   * The default binding of each Slot: the Agent definition a launch uses when
   * it names none. A Slot with no default binding must be bound at launch.
   */
  defaultBindings?: Readonly<Record<string, { definition: string }>>;
  /** The state a Session starts in. */
  initialState: string;
  /** A fresh data value for one run (also the start of a recovery replay). */
  initialData: () => D;
  /** The states, keyed by state id (which is the Session status while it is in the state). */
  states: Readonly<Record<string, WorkflowState<D>>>;
  /** The accepted result a notification carries inline, read from the data (ticket 15). */
  result?: (data: D) => AcceptedResult | null;
  /**
   * The reviewer's verdict on the accepted result (ticket 20): what a
   * Subagent's parent orchestrator is told beside the child's report. Read
   * from the data once the child's own reviewer accepted; null before that.
   */
  verdict?: (data: D) => string | null;
}
