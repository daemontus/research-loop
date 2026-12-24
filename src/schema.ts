/**
 * Shared typebox schemas.
 *
 * These are the single source of truth for shapes that cross a seam: the REST
 * API (and the CLI that talks to it), the SQLite store and the Dashboard.
 * Later tickets add the Session, Agent, Environment, Secret and Project records
 * here.
 */
import { Type, type Static } from "typebox";

/** `GET /api/health`: the daemon's liveness and identity. */
export const HealthResponse = Type.Object(
  {
    status: Type.Literal("ok"),
    name: Type.String({ description: "package name, always `pat-a-mat`" }),
    version: Type.String({ description: "daemon version, read from package.json" }),
    startedAt: Type.String({ format: "date-time" }),
    uptimeSeconds: Type.Number({ minimum: 0 }),
  },
  { $id: "HealthResponse", additionalProperties: false },
);
export type HealthResponse = Static<typeof HealthResponse>;

/** Error body of every failed API request. */
export const ApiError = Type.Object(
  {
    error: Type.Object(
      {
        code: Type.String({ description: "machine-readable error code, e.g. `unauthorized`" }),
        message: Type.String(),
      },
      { additionalProperties: false },
    ),
  },
  { $id: "ApiError", additionalProperties: false },
);
export type ApiError = Static<typeof ApiError>;

/**
 * One configuration record: a named setting the Operator changes in the
 * Dashboard or the CLI. `value` is JSON text, so a record holds any shape.
 */
export const ConfigRecord = Type.Object(
  {
    key: Type.String({ minLength: 1, description: "dotted setting name, e.g. `factory.diskGuardGb`" }),
    value: Type.String({ description: "the setting, JSON-encoded" }),
    updatedAt: Type.String({ format: "date-time" }),
  },
  { $id: "ConfigRecord", additionalProperties: false },
);
export type ConfigRecord = Static<typeof ConfigRecord>;

/** The configuration records the Factory itself owns. */
export const FactoryConfig = Type.Object(
  {
    version: Type.String({ description: "version of the pat-a-mat Factory that wrote the record" }),
  },
  { $id: "FactoryConfig", additionalProperties: false },
);
export type FactoryConfig = Static<typeof FactoryConfig>;

// ---------------------------------------------------------------------------
// Usage and cost (ticket 13)
// ---------------------------------------------------------------------------

/**
 * The token counts of one model request — or, in a rollup, the sum of many.
 * `total` is `input + output + cacheRead + cacheWrite`.
 */
export const UsageTokens = Type.Object(
  {
    input: Type.Integer({ minimum: 0, description: "tokens sent to the model and billed as input" }),
    output: Type.Integer({ minimum: 0, description: "tokens the model produced" }),
    cacheRead: Type.Integer({ minimum: 0, description: "input tokens served from the Provider's prompt cache" }),
    cacheWrite: Type.Integer({ minimum: 0, description: "input tokens written into the Provider's prompt cache" }),
    total: Type.Integer({ minimum: 0, description: "input + output + cacheRead + cacheWrite" }),
  },
  { $id: "UsageTokens", additionalProperties: false },
);
export type UsageTokens = Static<typeof UsageTokens>;

/** The fields every usage rollup has, whatever it is grouped by. */
const USAGE_TOTAL_FIELDS = {
  requests: Type.Integer({ minimum: 0, description: "how many model requests the group holds" }),
  unpricedRequests: Type.Integer({
    minimum: 0,
    description: "how many of them were made on a model with no price, so they add no cost",
  }),
  tokens: UsageTokens,
  costMicros: Type.Integer({
    minimum: 0,
    description:
      "the estimated cost in micro-USD (one millionth of a US dollar): the sum of the costs stored with the " +
      "requests of the group; when `unpricedRequests` is not 0 this covers the priced requests only",
  }),
} as const;

/**
 * What a group of model requests used and what it is estimated to have cost
 * (ticket 13).
 *
 * The cost of one request is estimated **when the request is recorded**, from
 * the model's price at that moment (the catalog's or the Operator's), and
 * stored with the request; a rollup is the sum of those stored costs, so a
 * later price change never rewrites it. `costMicros` is in micro-USD, an exact
 * integer: the requests' costs are rounded to the nearest micro-USD when they
 * are recorded and never drift afterwards.
 *
 * `unpricedRequests` counts the requests whose model had no price when they
 * were made: they add requests and tokens but no cost, so `costMicros` then
 * covers `requests - unpricedRequests` requests. A group with no requests is
 * all zeros.
 */
export const UsageTotals = Type.Object(USAGE_TOTAL_FIELDS, {
  $id: "UsageTotals",
  additionalProperties: false,
});
export type UsageTotals = Static<typeof UsageTotals>;

/** `GET /api/usage`: what one UTC day used. Days run 00:00:00Z to 24:00:00Z. */
export const UsageDayTotal = Type.Object(
  {
    day: Type.String({
      pattern: "^\\d{4}-\\d{2}-\\d{2}$",
      description: "the UTC day (00:00:00Z to 24:00:00Z) the requests were recorded in",
    }),
    ...USAGE_TOTAL_FIELDS,
  },
  { $id: "UsageDayTotal", additionalProperties: false },
);
export type UsageDayTotal = Static<typeof UsageDayTotal>;

/** `GET /api/usage`: what one Provider's models used. */
export const UsageProviderTotal = Type.Object(
  { providerId: Type.String({ description: "the Provider the requests went to" }), ...USAGE_TOTAL_FIELDS },
  { $id: "UsageProviderTotal", additionalProperties: false },
);
export type UsageProviderTotal = Static<typeof UsageProviderTotal>;

/** `GET /api/usage`: what one Session used, whether or not its record still exists (ticket 14). */
export const UsageSessionTotal = Type.Object(
  { sessionId: Type.String(), ...USAGE_TOTAL_FIELDS },
  { $id: "UsageSessionTotal", additionalProperties: false },
);
export type UsageSessionTotal = Static<typeof UsageSessionTotal>;

/** `GET /api/usage`: what one Agent used. Its Slot places it in its Session's Workflow. */
export const UsageAgentTotal = Type.Object(
  {
    sessionId: Type.String(),
    agentId: Type.String(),
    slot: Type.String({ description: "the Slot the Agent fills, e.g. `worker`" }),
    ...USAGE_TOTAL_FIELDS,
  },
  { $id: "UsageAgentTotal", additionalProperties: false },
);
export type UsageAgentTotal = Static<typeof UsageAgentTotal>;

/**
 * `GET /api/usage`: the usage report (ticket 13) — every model request the
 * Factory recorded, rolled up overall and per UTC day, Provider, Session and
 * Agent. It is built from the usage records alone, so it stays complete after
 * a Session's record is deleted (ticket 14).
 */
export const UsageReport = Type.Object(
  {
    totals: UsageTotals,
    byDay: Type.Array(UsageDayTotal, { description: "one entry per UTC day, newest first" }),
    byProvider: Type.Array(UsageProviderTotal, { description: "one entry per Provider id, by id" }),
    bySession: Type.Array(UsageSessionTotal, { description: "one entry per Session id, by id" }),
    byAgent: Type.Array(UsageAgentTotal, { description: "one entry per Agent, by Session id and Slot" }),
  },
  { $id: "UsageReport", additionalProperties: false },
);
export type UsageReport = Static<typeof UsageReport>;

// ---------------------------------------------------------------------------
// Sessions and Agents
// ---------------------------------------------------------------------------

/**
 * The Workflow names this build can run. Ticket 18 adds the generic engine's
 * Workflows here and tickets 19, 20, 21, 32 and 33 add their names to this union;
 * everything that has to know them — the API schema, and the CLI's
 * `--workflow` check (`WORKFLOW_NAMES`, below) — reads it from here.
 */
export const WorkflowName = Type.Union(
  [
    Type.Literal("one-shot"),
    Type.Literal("planned-one-shot"),
    Type.Literal("multi-task"),
    Type.Literal("planner"),
    Type.Literal("epic-issue"),
  ],
  { $id: "WorkflowName" },
);
export type WorkflowName = Static<typeof WorkflowName>;

/**
 * Every Workflow name of `WorkflowName`, as plain strings, for the client that
 * has to check a name before it sends it (the CLI's `--workflow`): the same
 * union the API validates against, so the two cannot disagree.
 */
export const WORKFLOW_NAMES: readonly WorkflowName[] = WorkflowName.anyOf.map(
  (member) => member.const as WorkflowName,
);

/**
 * A Session's status. It is also the id of the Workflow state the Session is
 * in: the worker is working (`worker_working`), the reviewer is reviewing the
 * result, the reviewer is deciding a skill proposal (`reviewer_skill_review`),
 * the Session waits for the Operator's Final approval, or it has ended —
 * completed, failed or `aborted` (the Operator stopped it).
 *
 * The planned one-shot Workflow (ticket 19) adds its own states: the worker is
 * collecting its Plan (`worker_planning`), the reviewer is reviewing the Plan
 * (`reviewer_plan_review`), the worker is working on the task it is on
 * (`worker_task`), the reviewer is reviewing that task's completion
 * (`reviewer_task_review`), and the reviewer is deciding a proposed Plan
 * amendment (`reviewer_amendment_review`). It shares `awaiting_final_approval`
 * and the three terminal states with the one-shot.
 *
 * The multi-task Workflow (ticket 20) adds `orchestrator_working`: the
 * read-only orchestrator is splitting the work and proposes subagents. It
 * shares `reviewer_reviewing` (its own reviewer decides the orchestrator's
 * overall result), `awaiting_final_approval` and the terminal states with the
 * one-shot. A **Subagent**'s own `status` is the state of its child Workflow
 * run (its own `worker_working`, `reviewer_reviewing`, ... and `completed`,
 * `failed` or `aborted`), not the Session's status.
 *
 * The `epic-issue` Workflow (ticket 33) — one issue of an epic: `issue_working`
 * (the worker implements the issue), `issue_reviewing` (its reviewer accepts
 * the work or asks for changes) and `issue_pull_request` (the worker pushes the
 * branch, opens one pull request, binds itself to it and waits for the human to
 * merge it). It shares `awaiting_final_approval` and the terminal states with
 * the others. Its states are also what one issue Subagent of an epic run
 * reports as its own `status`.
 *
 * The planner Workflow (ticket 32) adds `planner_planning` (the planner is
 * collecting its issue set), `reviewer_issue_review` (the reviewer approves
 * the issue set or asks for changes) and `planner_creating` (the planner
 * creates the approved issues on GitHub). It shares `awaiting_final_approval`
 * and the terminal states with the others.
 *
 * `completed`, `failed` and `aborted` are terminal: a Session in one of them
 * never runs again. Pausing is not a status but the `paused` flag of a
 * Session, so a paused Session still says which phase it is paused in.
 */
export const SessionStatus = Type.Union(
  [
    Type.Literal("worker_working"),
    Type.Literal("reviewer_reviewing"),
    Type.Literal("reviewer_skill_review"),
    Type.Literal("worker_planning"),
    Type.Literal("reviewer_plan_review"),
    Type.Literal("worker_task"),
    Type.Literal("reviewer_task_review"),
    Type.Literal("reviewer_amendment_review"),
    Type.Literal("orchestrator_working"),
    Type.Literal("issue_working"),
    Type.Literal("issue_reviewing"),
    Type.Literal("issue_pull_request"),
    Type.Literal("planner_planning"),
    Type.Literal("reviewer_issue_review"),
    Type.Literal("planner_creating"),
    Type.Literal("awaiting_final_approval"),
    Type.Literal("completed"),
    Type.Literal("failed"),
    Type.Literal("aborted"),
  ],
  { $id: "SessionStatus" },
);
export type SessionStatus = Static<typeof SessionStatus>;

/** The statuses a Session never leaves: it is over. */
export const TERMINAL_SESSION_STATUSES: readonly SessionStatus[] = ["completed", "failed", "aborted"];

/** The bounds of each Session tree limit (ticket 22): a positive integer, or `null` for unlimited. */
export const MIN_MAX_DEPTH = 1;
export const MAX_MAX_DEPTH = 32;
export const MIN_MAX_CONCURRENT_AGENTS = 1;
export const MAX_MAX_CONCURRENT_AGENTS = 1000;
export const MIN_MAX_TOTAL_SPAWNED = 1;
export const MAX_MAX_TOTAL_SPAWNED = 100_000;
export const MIN_MAX_REVIEW_REJECTIONS = 1;
export const MAX_MAX_REVIEW_REJECTIONS = 1000;

/** The bounds of a Session's token budget (ticket 22). */
export const MIN_TOKEN_BUDGET = 1;
export const MAX_TOKEN_BUDGET = 1_000_000_000_000;

/**
 * The tree limits a Session is launched with when its launch names none
 * (ticket 22): depth 6, 16 concurrent active Agents, no cap on the total
 * spawned, and 5 review rejections of one item before the Operator is asked.
 */
export const DEFAULT_SESSION_LIMITS: Readonly<SessionLimits> = {
  maxDepth: 6,
  maxConcurrentActiveAgents: 16,
  maxTotalSpawned: null,
  maxReviewRejections: 5,
};

/**
 * Why a Session is paused (ticket 15). Pausing is not a status, so the reason
 * is what tells an Operator's own pause apart from a pause the Factory
 * imposed — and only a pause the Factory imposed makes a Session **blocked**,
 * which is what the needs-you inbox lists:
 *
 * - `operator`: the Operator paused it (`POST /api/sessions/{id}/pause`);
 * - `disk_guard`: the disk guard paused it when free space crossed the
 *   threshold (ticket 14);
 * - `token_budget`: the Session's token budget ran out (ticket 22);
 * - `review_limit`: one of the Session's reviewers asked for changes as often
 *   as the Session's `maxReviewRejections` limit allows (ticket 22) — v1's
 *   rejection cap, where a main run asks the Operator instead of looping on;
 * - `provider_unavailable`: a Provider refused or failed a model request and
 *   waiting did not help (no credit, a rejected key, a long outage);
 * - `agent_stuck`: an Agent stopped making progress: it kept ending its turns
 *   without handing anything over, or made very many requests in one phase.
 *
 * Nothing is lost in a pause: every Agent carries on from where it stopped.
 * Resuming a Session, or its reaching a terminal status, clears the reason.
 */
export const PauseReason = Type.Union(
  [
    Type.Literal("operator"),
    Type.Literal("disk_guard"),
    Type.Literal("token_budget"),
    Type.Literal("review_limit"),
    Type.Literal("provider_unavailable"),
    Type.Literal("agent_stuck"),
  ],
  { $id: "PauseReason" },
);
export type PauseReason = Static<typeof PauseReason>;

/** The reasons that make a paused Session **blocked**: everything but the Operator's own pause. */
export const BLOCKING_PAUSE_REASONS: readonly PauseReason[] = [
  "disk_guard",
  "token_budget",
  "review_limit",
  "provider_unavailable",
  "agent_stuck",
];

/**
 * A Session's tree limits (ticket 22): how deep Subagents may nest, how many
 * Agents may be active at once, how many Subagents the Session may spawn in
 * total and how often its reviewers may reject the work. Every limit is
 * optional and each one can be **unlimited**: `null` means unlimited, and a
 * positive integer is a cap. Omitting a field at launch means the default.
 *
 * What each limit counts (the same rules the Factory enforces, see
 * `docs/v2/api.md` and `docs/v2/workflows.md`):
 *
 * - `maxDepth` — the depth of a **Subagent**: the Session's own Workflow run
 *   is depth 0, a Subagent its orchestrator proposes is depth 1, a Subagent's
 *   own Subagent is depth 2, and so on. A proposal from a run at depth `d`
 *   proposes children at depth `d + 1`, so `maxDepth: 1` allows one level of
 *   Subagents and refuses a Subagent of a Subagent. Default 6.
 * - `maxConcurrentActiveAgents` — Agents of the Session that are `working` or
 *   `queued` across the whole tree (root run and every Subagent), not counting
 *   the Agent making the proposal (its turn ends with the call), plus one per
 *   proposed Subagent (a child Workflow runs one Agent phase at a time).
 *   Default 16.
 * - `maxTotalSpawned` — Subagent records the Session has created at every
 *   level, plus the Subagents of the proposal. Default unlimited.
 * - `maxReviewRejections` — review rejections of one reviewed item (the
 *   result, the Plan, one of its tasks, an amendment, a skill, an issue set)
 *   since it was last accepted: the accepted calls of a reviewer's rejection
 *   control tools (`request_result_changes`, `request_plan_changes`,
 *   `request_task_changes`, `request_issue_changes`, `reject_amendment`,
 *   `reject_skill_install`). The run that reaches the
 *   limit stops asking the worker: the Session is **blocked** for its own run
 *   (v1: "main goes to the human") and the Subagent fails with the reason for
 *   a child run (v1: "a child orchestrator's session ends"). Default 5.
 */
export const SessionLimits = Type.Object(
  {
    maxDepth: Type.Union([Type.Integer({ minimum: MIN_MAX_DEPTH, maximum: MAX_MAX_DEPTH }), Type.Null()], {
      description: "how deep Subagents may nest: the Session's own run is depth 0; null = unlimited (default 6)",
    }),
    maxConcurrentActiveAgents: Type.Union(
      [Type.Integer({ minimum: MIN_MAX_CONCURRENT_AGENTS, maximum: MAX_MAX_CONCURRENT_AGENTS }), Type.Null()],
      {
        description:
          "how many Agents of the Session may be working or queued at once across the tree, one per proposed " +
          "Subagent; null = unlimited (default 16)",
      },
    ),
    maxTotalSpawned: Type.Union([Type.Integer({ minimum: MIN_MAX_TOTAL_SPAWNED, maximum: MAX_MAX_TOTAL_SPAWNED }), Type.Null()], {
      description: "how many Subagent records the Session may create at every level; null = unlimited (the default)",
    }),
    maxReviewRejections: Type.Union(
      [Type.Integer({ minimum: MIN_MAX_REVIEW_REJECTIONS, maximum: MAX_MAX_REVIEW_REJECTIONS }), Type.Null()],
      {
        description:
          "how often a reviewer may reject the same item (the result, the Plan, one task) before the run stops " +
          "asking the worker; null = unlimited (default 5)",
      },
    ),
  },
  { $id: "SessionLimits", additionalProperties: false },
);
export type SessionLimits = Static<typeof SessionLimits>;

/** `POST /api/sessions`'s `limits`: every field optional (absent = the default), `null` = unlimited. */
export const SessionLimitsRequest = Type.Object(
  {
    maxDepth: Type.Optional(
      Type.Union([Type.Integer({ minimum: MIN_MAX_DEPTH, maximum: MAX_MAX_DEPTH }), Type.Null()], {
        description: "how deep Subagents may nest (default 6; `null` = unlimited)",
      }),
    ),
    maxConcurrentActiveAgents: Type.Optional(
      Type.Union([Type.Integer({ minimum: MIN_MAX_CONCURRENT_AGENTS, maximum: MAX_MAX_CONCURRENT_AGENTS }), Type.Null()], {
        description: "how many Agents of the Session may be active at once (default 16; `null` = unlimited)",
      }),
    ),
    maxTotalSpawned: Type.Optional(
      Type.Union([Type.Integer({ minimum: MIN_MAX_TOTAL_SPAWNED, maximum: MAX_MAX_TOTAL_SPAWNED }), Type.Null()], {
        description: "how many Subagents the Session may spawn in total (default unlimited; `null` = unlimited)",
      }),
    ),
    maxReviewRejections: Type.Optional(
      Type.Union([Type.Integer({ minimum: MIN_MAX_REVIEW_REJECTIONS, maximum: MAX_MAX_REVIEW_REJECTIONS }), Type.Null()], {
        description: "how often a reviewer may reject the same item (default 5; `null` = unlimited)",
      }),
    ),
  },
  { $id: "SessionLimitsRequest", additionalProperties: false },
);
export type SessionLimitsRequest = Static<typeof SessionLimitsRequest>;

/** `PUT /api/sessions/{id}/budget`: the Session's token budget (`null` = no budget at all). */
export const SetTokenBudgetRequest = Type.Object(
  {
    tokenBudget: Type.Union([Type.Integer({ minimum: MIN_TOKEN_BUDGET, maximum: MAX_TOKEN_BUDGET }), Type.Null()], {
      description:
        "the Session's token budget: the total tokens (input, output and the cache categories) its usage records " +
        "may come to before the Session is paused and the Operator asked; `null` removes the budget",
    }),
  },
  { $id: "SetTokenBudgetRequest", additionalProperties: false },
);
export type SetTokenBudgetRequest = Static<typeof SetTokenBudgetRequest>;

/**
 * A Slot's Role: the kind of part an Agent plays (ticket 18). A Slot of a
 * Workflow requires one of these, and an Agent definition declares exactly one
 * — binding a definition of another Role to the Slot is refused at launch.
 */
export const AgentRole = Type.Union(
  [
    Type.Literal("worker"),
    Type.Literal("reviewer"),
    Type.Literal("orchestrator"),
    Type.Literal("planner"),
  ],
  { $id: "AgentRole" },
);
export type AgentRole = Static<typeof AgentRole>;

/**
 * Whether an Agent is running a turn, waiting for a Provider slot, waiting on
 * the event bus, idle between turns, done or failed.
 *
 * `queued` is the visible wait of ticket 05: the Agent wants to make a model
 * request but a Provider limit holds it back — the concurrency semaphore of
 * its Provider (or of the model's override), the Provider's request budget, or
 * a backoff after a throttle or outage error. An Agent that is `queued` starts
 * no request and holds no slot.
 *
 * `waiting` is the Agent's own Wait (ticket 25): it called the `wait` control
 * tool and is asleep on the event bus until a Job finishes, a human message
 * arrives, a timer passes or a Subagent finishes. A waiting Agent makes no
 * model request, holds no Provider slot, and its Container is stopped after
 * the idle grace period unless it has a live Job (ticket 12).
 */
export const AgentStatus = Type.Union(
  [
    Type.Literal("idle"),
    Type.Literal("queued"),
    Type.Literal("waiting"),
    Type.Literal("working"),
    Type.Literal("done"),
    Type.Literal("failed"),
  ],
  { $id: "AgentStatus" },
);
export type AgentStatus = Static<typeof AgentStatus>;

/**
 * A skill's name: one safe path segment. It becomes `/skills/<name>` in every
 * Container of a Session and `<data dir>/skills/<name>` in the Skill library,
 * so it may not hold a separator, be empty, or hold `..`.
 */
export const SkillName = Type.String({
  pattern: "^(?!.*\\.\\.)[a-z0-9][a-z0-9._-]{0,63}$",
  maxLength: 64,
  description: "a skill's name: one safe path segment, e.g. `brand-guidelines` (no `/`, no `..`)",
  $id: "SkillName",
});

/** A skill installed into one Session's `/skills` view: its name and the content hash of that copy (ticket 10). */
export const SessionSkill = Type.Object(
  {
    name: SkillName,
    contentHash: Type.String({ pattern: "^[0-9a-f]{64}$" }),
  },
  { $id: "SessionSkill", additionalProperties: false },
);
export type SessionSkill = Static<typeof SessionSkill>;

/**
 * Whether an Agent's Container exists right now (ticket 12):
 *
 * - `running`: a Container for the Agent is there (its idle main process runs
 *   and tool calls execute in it);
 * - `stopped`: there is none — it never started, it was stopped after the idle
 *   grace period, or it was removed with the Session.
 *
 * A stopped Container is **removed** (`podman stop` + `rm`): its processes and
 * anything in its rootfs are gone, while every mount (the Sandbox view, the
 * Agent's scratch space, its Notes, the Session's skills, its Cache path views)
 * stays and the Container is started again from the same spec when the Agent
 * wakes.
 */
export const ContainerState = Type.Union([Type.Literal("running"), Type.Literal("stopped")], {
  $id: "ContainerState",
});
export type ContainerState = Static<typeof ContainerState>;

/** One Agent of a Session, as the API reports it. */
export const AgentSummary = Type.Object(
  {
    id: Type.String(),
    sessionId: Type.String(),
    /** The Slot the Agent fills in its Workflow, e.g. `worker`. */
    slot: Type.String(),
    role: AgentRole,
    model: Type.String({ description: "the model string the Agent runs on, e.g. `faux/m1`" }),
    status: AgentStatus,
    container: ContainerState,
    /** What this Agent's model requests used and are estimated to have cost (ticket 13). */
    usage: UsageTotals,
    createdAt: Type.String({ format: "date-time" }),
    updatedAt: Type.String({ format: "date-time" }),
  },
  { $id: "AgentSummary", additionalProperties: false },
);
export type AgentSummary = Static<typeof AgentSummary>;

/**
 * An Agent definition's id: one safe path segment. It is the file's name under
 * `<data dir>/agent-definitions/<id>.md`, so it may not hold a separator, be
 * empty or hold `..`. The bundled definitions use `worker`, `reviewer`,
 * `orchestrator`, `planner` and `integration-worker`.
 */
export const AgentDefinitionId = Type.String({
  pattern: "^(?!.*\\.\\.)[a-z0-9][a-z0-9-]{0,63}$",
  maxLength: 64,
  description: "the Agent definition's id, e.g. `worker` or `rust-reviewer`",
  $id: "AgentDefinitionId",
});

/**
 * A Secret's name (ticket 09). It is also the environment variable name its
 * value is injected as into a Session's tool execs, so it must be usable as
 * one: a letter or underscore, then letters, digits or underscores.
 */
export const SecretName = Type.String({
  pattern: "^[A-Za-z_][A-Za-z0-9_]{0,63}$",
  description: "the Secret's name, e.g. `OPENALEX_KEY`; also the environment variable it is injected as",
  $id: "SecretName",
});

/** A Git identity's id (ticket 30): a slug, the same shape as a Provider id. */
export const GitIdentityId = Type.String({
  pattern: "^[a-z0-9][a-z0-9-]{0,63}$",
  description: "the identity's id, e.g. `bot`; derived from the login when a request names none",
  $id: "GitIdentityId",
});

/** A GitHub login (ticket 30; a user account, not a GitHub App): letters, digits and single hyphens. */
export const GitHubLogin = Type.String({
  pattern: "^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}[A-Za-z0-9]?$",
  description: "the bot user's GitHub login, e.g. `pat-a-mat-bot`",
  $id: "GitHubLogin",
});

/** A Project's id (ticket 30): a slug, the same shape as a Provider id. */
export const ProjectId = Type.String({
  pattern: "^[a-z0-9][a-z0-9-]{0,63}$",
  description: "the Project's id, e.g. `pat-a-mat`",
  $id: "ProjectId",
});

/** The generic tools an Agent can be given; `allowedTools` of a definition is a subset of these. */
export const AGENT_GENERIC_TOOLS = [
  "bash",
  "read_file",
  "write_file",
  "edit_file",
  "list_dir",
  "grep",
  "read_image",
] as const;

/**
 * A Compaction strategy's name (ticket 26): lower-case letters, digits and
 * dashes. The registry decides which names exist; `truncation` is the default
 * and `threshold-summary` is the second this build registers.
 */
export const CompactionStrategyName = Type.String({
  pattern: "^[a-z][a-z0-9-]{0,31}$",
  maxLength: 32,
  description: "the name of a registered Compaction strategy, e.g. `truncation` or `threshold-summary`",
  $id: "CompactionStrategyName",
});

/**
 * How a Slot compacts its context (ticket 26; options by ticket 27): the
 * strategy, the compaction model (a model of **any** configured Provider —
 * SPEC feature 86: compaction has to work even when the Agent's own Provider
 * limits output tokens per Session) and, when the strategy declares options,
 * their values for this Slot (`threshold-summary`'s X and N).
 *
 * A Slot that names no compaction at all gets `truncation` and no compaction
 * model. A strategy that requires a model (`threshold-summary`) without one is
 * `400 compaction_model_required` at launch. `options` are whole numbers keyed
 * by an option name the strategy declared (`GET /api/compaction-strategies`
 * lists them with defaults and bounds); an unknown name or an out-of-range
 * value is `400 invalid_compaction_option`, both before anything exists. A
 * value that is not a number at all is `400 invalid_request` (the schema).
 */
export const CompactionBinding = Type.Object(
  {
    strategy: Type.Optional(CompactionStrategyName),
    model: Type.Optional(
      Type.String({ minLength: 1, description: "the compaction model as `<provider>/<model>`, e.g. `faux/m1`" }),
    ),
    options: Type.Optional(
      Type.Record(Type.String(), Type.Number(), {
        description:
          "the strategy's options for this Slot, by name (e.g. `thresholdPercent`, `oldestPercent`); omitted = the " +
          "strategy's defaults. Unknown names and out-of-range values are 400 invalid_compaction_option",
      }),
    ),
  },
  { $id: "CompactionBinding", additionalProperties: false },
);
export type CompactionBinding = Static<typeof CompactionBinding>;

/** One Slot's compaction as resolved at launch and persisted on the Session (tickets 26–27). */
export const ResolvedCompactionBinding = Type.Object(
  {
    strategy: CompactionStrategyName,
    model: Type.Union([Type.String(), Type.Null()], {
      description: "the compaction model string, or null when the Slot names none",
    }),
    options: Type.Record(Type.String(), Type.Number(), {
      description:
        "the effective options of the Slot's strategy, defaults filled in (e.g. `thresholdPercent`, " +
        "`oldestPercent`); `{}` for a strategy that declares none",
    }),
  },
  { $id: "ResolvedCompactionBinding", additionalProperties: false },
);
export type ResolvedCompactionBinding = Static<typeof ResolvedCompactionBinding>;

/** How much a model is asked to reason before it answers; a model that has no such level gets the nearest it has. */
export const REASONING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ReasoningLevel = (typeof REASONING_LEVELS)[number];
export const ReasoningLevel = Type.Unsafe<ReasoningLevel>(
  Type.Union(
    REASONING_LEVELS.map((level) => Type.Literal(level)),
    { $id: "ReasoningLevel" },
  ),
);

/** One Slot binding as resolved at launch: what the Agent actually runs with (persisted on the Session). */
export const ResolvedSlotBinding = Type.Object(
  {
    slot: Type.String(),
    role: AgentRole,
    definition: AgentDefinitionId,
    model: Type.String(),
    environment: Type.String(),
    image: Type.Union([Type.String(), Type.Null()]),
    skills: Type.Array(SkillName, {
      description: "the skills the definition's `skills` (or the binding's `skills` override) gave this Slot",
    }),
    allowedTools: Type.Array(Type.String(), {
      description: "the generic tools the Slot's definition allows; the Workflow's control tools are added by the engine",
    }),
    compaction: ResolvedCompactionBinding,
    reasoning: ReasoningLevel,
  },
  { $id: "ResolvedSlotBinding", additionalProperties: false },
);
export type ResolvedSlotBinding = Static<typeof ResolvedSlotBinding>;

// ---------------------------------------------------------------------------
// Tiers (ticket 20)
// ---------------------------------------------------------------------------

/**
 * A **Tier**'s name (ticket 20): one short, safe token, e.g. `cheap` or
 * `strong`. A Tier is a named, alternative set of Slot bindings defined at
 * launch; an orchestrator picks a Tier to match effort to difficulty, never a
 * raw model.
 */
export const TierName = Type.String({
  pattern: "^(?!.*\\.\\.)[a-z0-9][a-z0-9_-]{0,31}$",
  maxLength: 32,
  description: "the Tier's name: lower-case letters, digits, dash or underscore, at most 32 characters",
  $id: "TierName",
});

/**
 * One Slot's binding inside a Tier: every field is optional, and a field a
 * Tier names replaces what the Session's own binding (or the Workflow's
 * defaults) would have given. A Tier may name bindings for Slots of child
 * Workflows (`worker`, `reviewer`, `orchestrator`, ...), which are not Slots
 * of the launching Workflow.
 */
export const TierSlotBinding = Type.Object(
  {
    definition: Type.Optional(AgentDefinitionId),
    model: Type.Optional(Type.String({ minLength: 1, description: "overrides the model for this Slot" })),
    environment: Type.Optional(
      Type.String({ minLength: 1, maxLength: 100, description: "overrides the Environment for this Slot" }),
    ),
    skills: Type.Optional(
      Type.Array(SkillName, {
        maxItems: 50,
        description: "replaces the inherited skills for this Slot (the Session's launch skills are not added back)",
      }),
    ),
    reasoning: Type.Optional(ReasoningLevel),
  },
  { $id: "TierSlotBinding", additionalProperties: false },
);
export type TierSlotBinding = Static<typeof TierSlotBinding>;

/**
 * A Tier (ticket 20): its name and its binding set, keyed by Slot id (a
 * child Workflow's Slot id too: `worker`, `reviewer`, `orchestrator`, ...).
 */
export const Tier = Type.Object(
  {
    name: TierName,
    bindings: Type.Record(Type.String({ minLength: 1, maxLength: 64 }), TierSlotBinding, {
      description: "the Tier's binding set, keyed by Slot id",
    }),
  },
  { $id: "Tier", additionalProperties: false },
);
export type Tier = Static<typeof Tier>;

// ---------------------------------------------------------------------------
// Plans (ticket 19)
// ---------------------------------------------------------------------------

/**
 * The status of one task of a Plan (ticket 19):
 *
 * - `pending`: not started yet;
 * - `in_progress`: the task the worker is on;
 * - `done`: the reviewer approved the task's completion;
 * - `removed`: an approved Plan amendment removed it (it stays in the list, so
 *   the Session page shows what happened to the Plan).
 *
 * The worker's own `complete_task` call does not mark a task `done`: the task
 * stays `in_progress` until the reviewer approves it.
 */
export const PlanTaskStatus = Type.Union(
  [
    Type.Literal("pending"),
    Type.Literal("in_progress"),
    Type.Literal("done"),
    Type.Literal("removed"),
  ],
  { $id: "PlanTaskStatus" },
);
export type PlanTaskStatus = Static<typeof PlanTaskStatus>;

/**
 * The status of a Plan as a whole (ticket 19): `draft` while the worker is
 * collecting its tasks, `in_review` while the reviewer decides it,
 * `changes_requested` when the reviewer sent it back, `approved` once the
 * worker carries its tasks out.
 */
export const PlanStatus = Type.Union(
  [
    Type.Literal("draft"),
    Type.Literal("in_review"),
    Type.Literal("changes_requested"),
    Type.Literal("approved"),
  ],
  { $id: "PlanStatus" },
);
export type PlanStatus = Static<typeof PlanStatus>;

/** A task's id: one short, safe token (`t1`, `scaffold-store`), unique within its Plan. */
export const PlanTaskId = Type.String({
  pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$",
  maxLength: 32,
  description: "the task's id: letters, digits, dashes and underscores, at most 32 characters",
  $id: "PlanTaskId",
});

/** One task of a Plan (ticket 19): what to do, how it is judged, and where it stands. */
export const PlanTask = Type.Object(
  {
    id: PlanTaskId,
    title: Type.String({ minLength: 1, maxLength: 200, description: "one line: what the task is" }),
    description: Type.String({ minLength: 1, maxLength: 4000, description: "what the worker must do" }),
    acceptanceCriteria: Type.Array(Type.String(), {
      description: "what must be true when the task is done, one line each",
    }),
    status: PlanTaskStatus,
  },
  { $id: "PlanTask", additionalProperties: false },
);
export type PlanTask = Static<typeof PlanTask>;

/**
 * A Plan (ticket 19): the ordered list of tasks a worker proposes and a
 * reviewer approves, with a status per task. It is the Session's Plan
 * (`Session.plan`) for a planned one-shot Session: the worker collects it in
 * chunks, the reviewer approves it, the worker carries the tasks out in order
 * and the reviewer approves each one. `version` is 1 from `begin_plan` and
 * goes up by one for every approved Plan amendment.
 */
export const Plan = Type.Object(
  {
    version: Type.Integer({ minimum: 1, description: "1 from begin_plan; one more for each approved Plan amendment" }),
    status: PlanStatus,
    title: Type.String({ maxLength: 200, description: "the Plan's title, from `begin_plan`" }),
    summary: Type.String({ maxLength: 2000, description: "what the Plan is for, from `begin_plan`" }),
    tasks: Type.Array(PlanTask, { description: "the Plan's tasks, in the order the worker carries them out" }),
  },
  { $id: "Plan", additionalProperties: false },
);
export type Plan = Static<typeof Plan>;

// ---------------------------------------------------------------------------
// Issue sets (ticket 32): what the planner Workflow turns a goal into
// ---------------------------------------------------------------------------

/**
 * The status of an issue set as a whole (ticket 32): `draft` while the planner
 * collects the issues, `in_review` while the reviewer decides the set,
 * `changes_requested` when the reviewer sent it back, `approved` once the
 * reviewer approved it (the planner may now create the issues on GitHub), and
 * `created` once every issue of the set exists on GitHub with its number.
 *
 * **Nothing is created on GitHub before `approved`**: an approval names the
 * version of the set it approves, and a set that went back for changes is a
 * new version the reviewer has not seen.
 */
export const IssueSetStatus = Type.Union(
  [
    Type.Literal("draft"),
    Type.Literal("in_review"),
    Type.Literal("changes_requested"),
    Type.Literal("approved"),
    Type.Literal("created"),
  ],
  { $id: "IssueSetStatus" },
);
export type IssueSetStatus = Static<typeof IssueSetStatus>;

/** An issue's id inside its issue set: one short, safe token (`i1`, `store-store`), unique in the set. */
export const IssueId = Type.String({
  pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$",
  maxLength: 32,
  description: "the issue's id inside the set: letters, digits, dashes and underscores, at most 32 characters",
  $id: "IssueId",
});

/** The epic's short name: a lowercase slug the epic's GitHub label is built from (`epic/<slug>`). */
export const IssueSetEpicSlug = Type.String({
  pattern: "^[a-z0-9][a-z0-9-]{0,31}$",
  maxLength: 32,
  description: "the epic's short name, lowercase letters, digits and dashes (e.g. `m3-github`)",
  $id: "IssueSetEpicSlug",
});

/** Where an issue of the set ended up on GitHub, once the planner created it (ticket 32). */
export const IssueCreated = Type.Object(
  {
    number: Type.Integer({ minimum: 1, description: "the issue's number in the repository (`#<number>`)" }),
  },
  { $id: "IssueCreated", additionalProperties: false },
);
export type IssueCreated = Static<typeof IssueCreated>;

/**
 * One issue of an issue set (ticket 32): a tracer-bullet slice of the goal —
 * a title, what done looks like, concrete acceptance criteria, its own labels
 * and the issues of the same set that block it. `created` is null until the
 * planner created the issue on GitHub (after the reviewer approved the set).
 */
export const IssueSetIssue = Type.Object(
  {
    id: IssueId,
    title: Type.String({ minLength: 1, maxLength: 200, description: "one line: the issue's title on GitHub" }),
    description: Type.String({ minLength: 1, maxLength: 4000, description: "what the issue asks for" }),
    acceptanceCriteria: Type.Array(Type.String(), {
      description: "what must be true when the issue is done, one line each (at least one)",
    }),
    labels: Type.Array(Type.String(), {
      description: "the issue's own labels; the epic's labels are added to every issue of the set",
    }),
    dependsOn: Type.Array(IssueId, {
      description: "the ids of the issues of this set that block it (native blocked-by links on GitHub)",
    }),
    created: Type.Union([IssueCreated, Type.Null()], {
      description: "the issue this became on GitHub; null until the planner created it",
    }),
  },
  { $id: "IssueSetIssue", additionalProperties: false },
);
export type IssueSetIssue = Static<typeof IssueSetIssue>;

/**
 * An **issue set** (ticket 32): the planner Workflow's plan — the GitHub
 * issues a goal becomes, grouped under an epic label (`epic` and
 * `epic/<epic>`), with the dependency edges between them. It is the Session's
 * issue set (`Session.issueSet`). `version` is 1 from the first
 * `begin_issue_set` and goes up by one each time the planner starts the set
 * over (after a changes round).
 */
export const IssueSet = Type.Object(
  {
    version: Type.Integer({
      minimum: 1,
      description: "1 from the first begin_issue_set; one more each time the planner starts the set over",
    }),
    status: IssueSetStatus,
    epic: IssueSetEpicSlug,
    title: Type.String({ maxLength: 200, description: "the epic's title, from `begin_issue_set`" }),
    summary: Type.String({ maxLength: 2000, description: "what the epic is for, from `begin_issue_set`" }),
    issues: Type.Array(IssueSetIssue, {
      description: "the issues of the set, in the order the planner added them",
    }),
  },
  { $id: "IssueSet", additionalProperties: false },
);
export type IssueSet = Static<typeof IssueSet>;

/**
 * One issue of an **epic** as an epic run read it from GitHub (ticket 33): the
 * open issues labelled `epic/<slug>`, with the dependency edges GitHub holds
 * for them (`blocked_by`).
 *
 * - `blockedBy` are the numbers of the issues of **this epic** that block it:
 *   its Subagent may not start until each of their pull requests is merged;
 * - `externalBlockers` are the numbers of open issues that block it and are
 *   **not** part of this epic: an epic run cannot start the issue, because
 *   nothing it does will merge that blocker;
 * - `inCycle` is true when the issue sits in a dependency cycle (it waits for
 *   itself, directly or through others): it can never start either.
 *
 * A blocker that is already **closed** is not listed at all: it is satisfied,
 * and the epic's Subagent branches from the main that holds it.
 */
export const EpicIssue = Type.Object(
  {
    number: Type.Integer({ minimum: 1, description: "the issue's number in the repository (`#<number>`)" }),
    title: Type.String({ description: "the issue's title, as GitHub has it" }),
    url: Type.String({ description: "the issue's web URL on github.com" }),
    author: Type.String({ description: "the GitHub login that opened the issue (empty when GitHub names none)" }),
    labels: Type.Array(Type.String(), { description: "the issue's labels, epic labels included" }),
    body: Type.String({ description: "the issue's description, as GitHub has it" }),
    blockedBy: Type.Array(Type.Integer(), {
      description: "the numbers of the issues of this epic whose pull requests must be merged before this one starts",
    }),
    externalBlockers: Type.Array(Type.Integer(), {
      description:
        "the numbers of open issues that block this one and are not part of this epic: this run cannot start the " +
        "issue",
    }),
    trusted: Type.Optional(
      Type.Boolean({
        description:
          "true when its author is on the Project's Allowlist or is the Session's own bot account; the text of any " +
          "other issue is handed to its worker as untrusted data",
      }),
    ),
    inCycle: Type.Boolean({
      description:
        "true when the issue can never start because of a dependency cycle: it sits in one, or it waits (directly " +
        "or through other issues) on one",
    }),
  },
  { $id: "EpicIssue", additionalProperties: false },
);
export type EpicIssue = Static<typeof EpicIssue>;

/**
 * An **epic** run's issue graph (ticket 33): the open issues of the GitHub
 * label `epic/<slug>` and their native `blocked_by` edges, read through the
 * GitHub API at launch — before any Session row exists, so a label that names
 * no open issue is a `400 epic_not_found` rather than a Session that has
 * nothing to do. It is `Session.epic`: the orchestrator's dependency graph and
 * what a restart replays without asking GitHub again.
 */
export const Epic = Type.Object(
  {
    slug: IssueSetEpicSlug,
    label: Type.String({ description: "the epic's GitHub label, `epic/<slug>`" }),
    owner: Type.String({ description: "the GitHub owner of the repository the epic's issues live in" }),
    repo: Type.String({ description: "the GitHub repository the epic's issues live in" }),
    baseBranch: Type.Optional(
      Type.String({ description: "the branch the issues' pull requests go into: the Project's base branch" }),
    ),
    issues: Type.Array(EpicIssue, {
      description: "the epic's open issues, in GitHub's order (oldest first)",
    }),
  },
  { $id: "Epic", additionalProperties: false },
);
export type Epic = Static<typeof Epic>;

/**
 * The GitHub issue a Session was started from (a mention on it, or its URL as
 * the prompt) and delivers as **one pull request**: the Session works on
 * `branch`, opens a pull request into `baseBranch` once its own reviewer
 * accepted the work, and stays active until a human merges or closes it.
 */
export const SessionIssue = Type.Object(
  {
    owner: Type.String({ description: "the GitHub owner of the issue's repository" }),
    repo: Type.String({ description: "the GitHub repository of the issue" }),
    number: Type.Integer({ minimum: 1, description: "the issue's number" }),
    url: Type.String({ description: "the issue's web URL" }),
    baseBranch: Type.String({ description: "the branch the pull request goes into" }),
    branch: Type.String({ description: "the branch the work is done on" }),
  },
  { $id: "SessionIssue", additionalProperties: false },
);
export type SessionIssue = Static<typeof SessionIssue>;

/**
 * The result a Subagent handed back to its parent: the accepted result of the
 * child Workflow (`workflow.result`, e.g. the worker's `submit_result`).
 */
export const SubagentResult = Type.Object(
  {
    summary: Type.String(),
    report: Type.String(),
    artifacts: Type.Array(Type.String()),
  },
  { $id: "SubagentResult", additionalProperties: false },
);
export type SubagentResult = Static<typeof SubagentResult>;

/**
 * Whether a Subagent's Checkpoints made it into the Sandbox stack (ticket 20):
 *
 * - `none`: the child froze no Checkpoint (or never reached Integration);
 * - `applied`: every Checkpoint the child integrated was applied fast-forward;
 * - `conflict`: at least one integration was a **Conflict** — nothing of that
 *   Checkpoint was applied, and `conflictPaths` names the paths both sides
 *   changed. The parent orchestrator is told; ticket 21 adds the integration
 *   worker that resolves it.
 */
export const SubagentIntegration = Type.Union(
  [Type.Literal("none"), Type.Literal("applied"), Type.Literal("conflict")],
  { $id: "SubagentIntegration" },
);
export type SubagentIntegration = Static<typeof SubagentIntegration>;

/**
 * One **Subagent** (ticket 20): a child Workflow run the orchestrator
 * proposed inside the same Session, recorded on the Session so the tree, the
 * outcomes and recovery all read the same thing.
 *
 * - `id` is deterministic: the parent's id followed by the ordinal of the
 *   `propose_subagent` handoff in the parent orchestrator's transcript
 *   (`sa-1` for the root's first child, `sa-1-1` for the first child of
 *   `sa-1`), so a replay derives the same id, the same transcript paths and
 *   the same Checkpoint keys and can never duplicate a child run;
 * - `parent` is the parent Subagent's id, or null for a child of the Session's
 *   own orchestrator; `depth` is 1 for the root's children;
 * - `status` is the child Workflow's current state id while it runs, and its
 *   terminal status (`completed`, `failed` or `aborted`) when it ends;
 * - `result` is the child's accepted result and `verdict` its own reviewer's
 *   verdict; the parent's reviewer sees only these two;
 * - `agents` are the child's own Agents (their `slot` is the Agent id
 *   `<subagentId>.<slot>`); `bindings` are the bindings its Slots ran with
 *   (after Tier selection and inheritance);
 * - `checkpoints` are the Checkpoint ids the child's own Slots froze;
 * - `plan` is a planned child's Plan (the Session's `plan` is the root
 *   Workflow's).
 */
export const Subagent = Type.Object(
  {
    id: Type.String({ description: "deterministic id, e.g. `sa-1` or `sa-1-1`" }),
    parent: Type.Union([Type.String(), Type.Null()], {
      description: "the parent Subagent's id; null when the Session's own orchestrator proposed it",
    }),
    depth: Type.Integer({ minimum: 1, description: "1 for a child of the Session's own orchestrator" }),
    workflow: Type.String({ description: "the child Workflow's name" }),
    brief: Type.String({ description: "what the orchestrator asked the Subagent to do" }),
    tier: Type.Union([Type.String(), Type.Null()], {
      description: "the Tier the orchestrator chose for this Subagent, or null for the Session's own bindings",
    }),
    status: SessionStatus,
    result: Type.Union([SubagentResult, Type.Null()], {
      description: "the child Workflow's accepted result; null while it runs or when it failed",
    }),
    verdict: Type.Union([Type.String(), Type.Null()], {
      description: "the child's own reviewer's verdict; null until it accepted (or when it failed)",
    }),
    integration: SubagentIntegration,
    conflictPaths: Type.Array(Type.String(), {
      description: "the paths of the Conflict when `integration` is `conflict`; empty otherwise",
    }),
    error: Type.Union([Type.String(), Type.Null()], { description: "why the child failed, when it did" }),
    checkpoints: Type.Array(Type.String(), { description: "Checkpoint ids the child's own Slots froze" }),
    plan: Type.Union([Plan, Type.Null()], { description: "a planned child's Plan; null otherwise" }),
    bindings: Type.Array(ResolvedSlotBinding, { description: "the child Workflow's resolved per-Slot bindings" }),
    agents: Type.Array(AgentSummary, { description: "the child's own Agents" }),
    createdAt: Type.String({ format: "date-time" }),
    updatedAt: Type.String({ format: "date-time" }),
  },
  { $id: "Subagent", additionalProperties: false },
);
export type Subagent = Static<typeof Subagent>;

/** How the worker understood its task and goes about it (`share_approach`), as the issue's status comment shows it. */
export const Approach = Type.Object(
  {
    understanding: Type.String({ description: "the task in the worker's own words" }),
    approach: Type.String({ description: "what it is going to change" }),
    verification: Type.String({ description: "how it will show that the result does what was asked" }),
  },
  { $id: "Approach", additionalProperties: false },
);
export type Approach = Static<typeof Approach>;

/**
 * A question an Agent asked with `ask` because it is blocked. The Agent waits
 * until somebody answers: a message to it, or a comment on the Session's issue by
 * someone on the Allowlist.
 */
export const Question = Type.Object(
  {
    id: Type.String({ description: "`qst_` and twelve hex characters" }),
    slot: Type.String({ description: "the Agent that asked and waits for the answer" }),
    problem: Type.String({ description: "what is in the way" }),
    tried: Type.String({ description: "what the Agent checked or tried" }),
    options: Type.Array(Type.String(), { description: "the ways forward it sees, the recommended one first" }),
    question: Type.String({ description: "what it needs to know" }),
    askedAt: Type.String({ format: "date-time" }),
  },
  { $id: "Question", additionalProperties: false },
);
export type Question = Static<typeof Question>;

/** A Session: one unit of requested work. */
export const Session = Type.Object(
  {
    id: Type.String(),
    workflow: WorkflowName,
    prompt: Type.String({ description: "the task the Operator launched the Session with" }),
    model: Type.String({ description: "the model string every Agent of the Session runs on" }),
    project: Type.Union([ProjectId, Type.Null()], {
      description:
        "the Project the Session was launched in (ticket 30): its defaults were applied to the launch and it is " +
        "what the Tombstone a delete keeps reports; null for a Session launched outside any Project",
    }),
    identity: Type.Union([GitIdentityId, Type.Null()], {
      description:
        "the Git identity the Session's Agents act as (ticket 30): its token is granted to the Session, a git " +
        "credential helper serves it inside the Containers, and the bundled `github` skill is attached; null when " +
        "the Session has no identity",
    }),
    autoApproveFinal: Type.Boolean({ description: "true when the launch flag skips waiting for Final approval" }),
    status: SessionStatus,
    paused: Type.Boolean({
      description: "true while the Session is paused: no Agent of it makes a new model request until it is resumed",
    }),
    pauseReason: Type.Union([PauseReason, Type.Null()], {
      description:
        "why the Session is paused (ticket 15): `operator` when the Operator paused it, `disk_guard` when the disk " +
        "guard did; null while it is not paused. A pause the Factory imposed is what makes a Session **blocked**",
    }),
    pauseDetail: Type.Union([Type.String(), Type.Null()], {
      description: "what exactly made the Factory pause the Session, e.g. the Provider's own error; null otherwise",
    }),
    recipients: Type.Array(Type.String(), {
      description:
        "the email addresses this Session's notifications go to (ticket 15): the list given at launch, or the " +
        "Operator's address when the launch named none. Empty when no Operator address was configured",
    }),
    archived: Type.Boolean({
      description:
        "true once the Session was archived (ticket 14): its Layers, caches and scratch are gone, while its " +
        "transcripts, Plans, reports and statistics stay. An archived Session is read-only: it takes no pause, " +
        "resume, abort, Final approval, human message or export, and the retention actions themselves are idempotent",
    }),
    archivedAt: Type.Union([Type.String({ format: "date-time" }), Type.Null()], {
      description: "when the Session was archived; null while it has not been (or after a delete)",
    }),
    finishedAt: Type.Union([Type.String({ format: "date-time" }), Type.Null()], {
      description:
        "when the Session reached its terminal status (completed, failed or aborted); null while it is still going. " +
        "A finished Session never changes status again, so this is the time it was over",
    }),
    environment: Type.String({ description: "the id of the Environment the Session runs in" }),
    image: Type.Union([Type.String(), Type.Null()], {
      description: "the Environment image reference the Session runs in (null only for a Session recorded before ticket 08)",
    }),
    secrets: Type.Array(Type.String(), {
      description:
        "the Secrets granted to the Session, by name (ticket 09). Values are never part of a Session: an Agent's " +
        "tool execs get them as environment variables, and their literal values are redacted from tool output",
    }),
    skills: Type.Array(SessionSkill, {
      description:
        "the skills installed into the Session's read-only /skills view (ticket 10): the skills chosen at launch " +
        "and any the reviewer approved installing at runtime, with the content hash of the copy the Session got",
    }),
    error: Type.Union([Type.String(), Type.Null()], { description: "why the Session failed, when it did" }),
    usage: UsageTotals,
    createdAt: Type.String({ format: "date-time" }),
    updatedAt: Type.String({ format: "date-time" }),
    bindings: Type.Array(ResolvedSlotBinding, {
      description:
        "the resolved per-Slot bindings of this Session (ticket 18), in Slot order: which Agent definition fills " +
        "each Slot and the model, Environment and skills that Slot was launched with",
    }),
    options: Type.Record(Type.String({ minLength: 1, maxLength: 64 }), Type.Boolean(), {
      description:
        "the effective options of this Session's Workflow (ticket 21), by name: the Workflow's declared defaults " +
        "with the launch's `options` applied. `orchestratorWrites` is the multi-task Workflow's option; a " +
        "Workflow that declares none has an empty object",
    }),
    limits: SessionLimits,
    tokenBudget: Type.Union([Type.Integer({ minimum: MIN_TOKEN_BUDGET, maximum: MAX_TOKEN_BUDGET }), Type.Null()], {
      description:
        "the Session's token budget (ticket 22): the total tokens its usage records may come to before the Factory " +
        "pauses it (`pauseReason` `token_budget`) and the Operator is asked; null = no budget. Raise it with " +
        "`PUT /api/sessions/{id}/budget`",
    }),
    plan: Type.Union([Plan, Type.Null()], {
      description:
        "the Plan of a planned one-shot Session (ticket 19), with a status per task; null for a Workflow that has " +
        "no Plan (one-shot) and until the worker's first `begin_plan`",
    }),
    issueSet: Type.Union([IssueSet, Type.Null()], {
      description:
        "the issue set of a planner Session (ticket 32): the GitHub issues a goal becomes, with their epic label, " +
        "their dependency edges and — once they exist — their numbers; null for a Workflow that has no issue set " +
        "and until the planner's first `begin_issue_set`",
    }),
    epic: Type.Union([Epic, Type.Null()], {
      description:
        "the issue graph of an epic run (ticket 33): the open issues of the launch's `epic` label and their " +
        "`blocked_by` edges, read from GitHub at launch; null for every Session that was not launched on an epic",
    }),
    issue: Type.Union([SessionIssue, Type.Null()], {
      description:
        "the GitHub issue this Session was started from and delivers as one pull request; null for every other " +
        "Session",
    }),
    approach: Type.Union([Approach, Type.Null()], {
      description: "how the worker of a Session with an issue goes about the task; null until it has said so",
    }),
    questions: Type.Array(Question, {
      description: "the questions of the Session's Agents nobody has answered yet; empty once the Session is over",
    }),
    tiers: Type.Array(Tier, {
      description:
        "the Tiers defined at launch (ticket 20): named alternative Slot binding sets an orchestrator picks by name; " +
        "empty when the launch defined none",
    }),
    subagents: Type.Array(Subagent, {
      description:
        "every Subagent of the Session (ticket 20), in the order they were proposed; `parent` links a nested one " +
        "to its parent, so the list is a tree. Each Subagent's own Agents are listed on it, while `agents` above " +
        "keeps the Session's own Slots",
    }),
    agents: Type.Array(AgentSummary, { description: "every Agent of the Session's own Slots, in Slot order" }),
  },
  { $id: "Session", additionalProperties: false },
);
export type Session = Static<typeof Session>;

// ---------------------------------------------------------------------------
// Agent definitions and per-Slot bindings (ticket 18)
// ---------------------------------------------------------------------------

/**
 * One Agent definition as the API reports it (ticket 18). A definition is a
 * Markdown file at `<data dir>/agent-definitions/<id>.md`: its YAML frontmatter
 * holds the fields below, its body is the Agent's system prompt (`body`).
 *
 * `allowedTools` lists the **generic** tools the Agent gets (`AGENT_GENERIC_TOOLS`);
 * the Workflow's control tools are added by the engine and are not listed here.
 * `model` and `environment` are optional defaults for a Slot binding that does
 * not name its own.
 */
export const AgentDefinition = Type.Object(
  {
    id: AgentDefinitionId,
    name: Type.String({ minLength: 1, maxLength: 120, description: "human-readable name, e.g. `General Worker`" }),
    role: AgentRole,
    skills: Type.Array(SkillName, {
      maxItems: 50,
      description: "default skills for a Slot bound to this definition (a binding's own `skills` replaces them)",
    }),
    allowedTools: Type.Array(Type.String(), {
      description: "the generic tools an Agent of this definition gets; the Workflow's control tools are added by the engine",
    }),
    model: Type.Union([Type.String(), Type.Null()], {
      description: "optional default model (`<provider>/<model>`) for a Slot binding that names none",
    }),
    environment: Type.Union([Type.String(), Type.Null()], {
      description: "optional default Environment id for a Slot binding that names none",
    }),
    reasoning: Type.Union([ReasoningLevel, Type.Null()], {
      description: "how much its model reasons; null = the Role's default (planners and reviewers `high`, others `off`)",
    }),
    body: Type.String({ minLength: 1, description: "the Agent's system prompt (the Markdown body of the file)" }),
    bundled: Type.Boolean({ description: "true for a definition pat-a-mat ships; a bundled definition can be edited and reset but not deleted" }),
    createdAt: Type.String({ format: "date-time" }),
    updatedAt: Type.String({ format: "date-time" }),
  },
  { $id: "AgentDefinition", additionalProperties: false },
);
export type AgentDefinition = Static<typeof AgentDefinition>;

/** One definition file that cannot be read or parsed: the file (relative to the data directory) and why. */
export const AgentDefinitionProblem = Type.Object(
  {
    file: Type.String({ description: "the file, relative to the data directory: `agent-definitions/<id>.md`" }),
    message: Type.String({ description: "a clear error with the file and line" }),
  },
  { $id: "AgentDefinitionProblem", additionalProperties: false },
);
export type AgentDefinitionProblem = Static<typeof AgentDefinitionProblem>;

/** `GET /api/agent-definitions`: every readable definition, and every unreadable file. */
export const AgentDefinitionListResponse = Type.Object(
  {
    definitions: Type.Array(AgentDefinition),
    problems: Type.Array(AgentDefinitionProblem, {
      description: "files that could not be read or parsed; the other definitions work normally",
    }),
  },
  { $id: "AgentDefinitionListResponse", additionalProperties: false },
);
export type AgentDefinitionListResponse = Static<typeof AgentDefinitionListResponse>;

/** `POST /api/agent-definitions`: create a definition. `id` is derived from `name` when absent. */
export const CreateAgentDefinitionRequest = Type.Object(
  {
    id: Type.Optional(AgentDefinitionId),
    name: Type.String({ minLength: 1, maxLength: 120 }),
    role: AgentRole,
    skills: Type.Optional(Type.Array(SkillName, { maxItems: 50 })),
    allowedTools: Type.Optional(Type.Array(Type.String(), { maxItems: 20 })),
    model: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
    environment: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 100 }), Type.Null()])),
    reasoning: Type.Optional(Type.Union([ReasoningLevel, Type.Null()])),
    body: Type.String({ minLength: 1, maxLength: 200_000 }),
  },
  { $id: "CreateAgentDefinitionRequest", additionalProperties: false },
);
export type CreateAgentDefinitionRequest = Static<typeof CreateAgentDefinitionRequest>;

/** `PUT /api/agent-definitions/{id}`: replace a definition's fields (the id comes from the path). */
export const UpdateAgentDefinitionRequest = Type.Object(
  {
    name: Type.String({ minLength: 1, maxLength: 120 }),
    role: AgentRole,
    skills: Type.Optional(Type.Array(SkillName, { maxItems: 50 })),
    allowedTools: Type.Optional(Type.Array(Type.String(), { maxItems: 20 })),
    model: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
    environment: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 100 }), Type.Null()])),
    reasoning: Type.Optional(Type.Union([ReasoningLevel, Type.Null()])),
    body: Type.String({ minLength: 1, maxLength: 200_000 }),
  },
  { $id: "UpdateAgentDefinitionRequest", additionalProperties: false },
);
export type UpdateAgentDefinitionRequest = Static<typeof UpdateAgentDefinitionRequest>;

/**
 * One Slot's binding at launch (ticket 18): the Agent definition that fills the
 * Slot, plus optional per-Slot overrides for its model, Environment and skills.
 * An omitted field falls back to the definition's default, and then to the
 * launch's Session-level field (`model`, `environment`, `skills`).
 */
export const SlotBinding = Type.Object(
  {
    definition: AgentDefinitionId,
    model: Type.Optional(Type.String({ minLength: 1, description: "overrides the definition's default model and the Session's" })),
    environment: Type.Optional(
      Type.String({ minLength: 1, maxLength: 100, description: "overrides the definition's default Environment and the Session's" }),
    ),
    skills: Type.Optional(
      Type.Array(SkillName, {
        maxItems: 50,
        description: "replaces the definition's default skills for this Slot (the Session's launch skills still apply to it)",
      }),
    ),
    compaction: Type.Optional(CompactionBinding),
    reasoning: Type.Optional(ReasoningLevel),
  },
  { $id: "SlotBinding", additionalProperties: false },
);
export type SlotBinding = Static<typeof SlotBinding>;

/** The per-Slot bindings of a launch: keyed by Slot id (e.g. `worker`, `reviewer`). */
export const SlotBindings = Type.Record(Type.String({ minLength: 1, maxLength: 64 }), SlotBinding, {
  $id: "SlotBindings",
  description: "one binding per Slot of the chosen Workflow, keyed by Slot id; a Slot may fall back to the Workflow's default binding",
});
export type SlotBindings = Static<typeof SlotBindings>;

/** One Slot of a Workflow, as `GET /api/workflows` reports it. */
export const WorkflowSlotInfo = Type.Object(
  {
    id: Type.String(),
    role: AgentRole,
    name: Type.String(),
  },
  { $id: "WorkflowSlotInfo", additionalProperties: false },
);
export type WorkflowSlotInfo = Static<typeof WorkflowSlotInfo>;

/**
 * One **Workflow option** (ticket 21), as `GET /api/workflows` reports it: a
 * named switch a launch may set in `options` to change how the Workflow runs.
 * Options are declared by the Workflow (they are code, not data); a launch that
 * names an option the chosen Workflow does not declare, or gives it a value of
 * the wrong type, is refused with `400` before anything is created.
 */
export const WorkflowOptionInfo = Type.Object(
  {
    name: Type.String({ description: "the option's key in `options`, e.g. `orchestratorWrites`" }),
    type: Type.Literal("boolean", { description: "the option's value type; `boolean` is the only one today" }),
    default: Type.Boolean({ description: "the value the Workflow uses when a launch names no value" }),
    description: Type.String({ description: "what the option changes, in one sentence" }),
    slots: Type.Array(Type.String(), {
      description: "the Slots of the Workflow whose Overlay the option changes, when it changes any",
    }),
  },
  { $id: "WorkflowOptionInfo", additionalProperties: false },
);
export type WorkflowOptionInfo = Static<typeof WorkflowOptionInfo>;

/** One Workflow this build runs, with the Slots a launch must bind and the options it accepts. */
export const WorkflowInfo = Type.Object(
  {
    name: Type.String(),
    title: Type.String(),
    slots: Type.Array(WorkflowSlotInfo),
    defaultBindings: Type.Record(Type.String(), Type.String(), {
      description: "the Agent definition id each Slot is bound to when a launch names none",
    }),
    options: Type.Array(WorkflowOptionInfo, {
      description: "the options a launch may set for this Workflow (ticket 21); empty when it declares none",
    }),
  },
  { $id: "WorkflowInfo", additionalProperties: false },
);
export type WorkflowInfo = Static<typeof WorkflowInfo>;

/** `GET /api/workflows`: every Workflow this build runs (workflows are code, not dashboard data). */
export const WorkflowListResponse = Type.Object(
  { workflows: Type.Array(WorkflowInfo) },
  { $id: "WorkflowListResponse", additionalProperties: false },
);
export type WorkflowListResponse = Static<typeof WorkflowListResponse>;

// ---------------------------------------------------------------------------
// Secrets (ticket 09)
// ---------------------------------------------------------------------------

/**
 * A named Secret, as the API reports it. **The value is never part of it** —
 * no route of the API returns a Secret's value, not even masked: `envVar` is
 * the only thing derived from it, and it is the name itself.
 */
export const Secret = Type.Object(
  {
    name: SecretName,
    envVar: Type.String({
      description: "the environment variable a Session's tool execs get the value as (today: the name itself)",
    }),
    createdAt: Type.Union([Type.String({ format: "date-time" }), Type.Null()], {
      description: "when the Factory first stored it (null for a value written into the secrets file by hand)",
    }),
    updatedAt: Type.Union([Type.String({ format: "date-time" }), Type.Null()], {
      description: "when its value was last set",
    }),
  },
  { $id: "Secret", additionalProperties: false },
);
export type Secret = Static<typeof Secret>;

/** `GET /api/secrets`: every stored Secret's metadata, by name. Never a value. */
export const SecretListResponse = Type.Object(
  { secrets: Type.Array(Secret) },
  { $id: "SecretListResponse", additionalProperties: false },
);
export type SecretListResponse = Static<typeof SecretListResponse>;

/**
 * `POST /api/secrets`: store a new named Secret. The value goes into the
 * owner-only secrets file and is never returned by anything.
 */
export const CreateSecretRequest = Type.Object(
  {
    name: SecretName,
    value: Type.String({ minLength: 1, maxLength: 8192, description: "the value to store; write-only" }),
  },
  { $id: "CreateSecretRequest", additionalProperties: false },
);
export type CreateSecretRequest = Static<typeof CreateSecretRequest>;

/** `PUT /api/secrets/{name}`: replace a stored Secret's value (write-only). */
export const SetSecretValueRequest = Type.Object(
  { value: Type.String({ minLength: 1, maxLength: 8192, description: "the new value; write-only" }) },
  { $id: "SetSecretValueRequest", additionalProperties: false },
);
export type SetSecretValueRequest = Static<typeof SetSecretValueRequest>;

// ---------------------------------------------------------------------------
// Git identities (ticket 30)
// ---------------------------------------------------------------------------

/** The name of the Secret a Git identity's fine-grained token lives in by default. */
export const DEFAULT_GIT_TOKEN_SECRET = "GH_TOKEN";

/** The GitHub host an identity acts on, unless its record names another. */
export const DEFAULT_GITHUB_HOST = "github.com";

/**
 * A **Git identity** (ticket 30): the account and credentials Agents use on a
 * code host — a GitHub bot user plus a fine-grained token stored as a named
 * Secret. **The token is never part of this record** and no route returns it:
 * `tokenSecret` is the name of the Secret that holds it and `hasToken` says
 * whether that Secret is stored.
 */
export const GitIdentity = Type.Object(
  {
    id: GitIdentityId,
    login: GitHubLogin,
    name: Type.String({
      description: "the git commit author and committer name: the Operator's choice, else the login",
    }),
    email: Type.String({
      description: "the git commit author and committer email: the Operator's choice, else `<login>@users.noreply.github.com`",
    }),
    host: Type.String({
      description: "the GitHub host this identity acts on (`github.com` unless the record names another); the credential helper answers for that host only",
    }),
    tokenSecret: SecretName,
    hasToken: Type.Boolean({
      description: "true when the fine-grained token's Secret is stored; the token itself is never returned",
    }),
    createdAt: Type.String({ format: "date-time" }),
    updatedAt: Type.String({ format: "date-time" }),
  },
  { $id: "GitIdentity", additionalProperties: false },
);
export type GitIdentity = Static<typeof GitIdentity>;

/** `GET /api/git-identities`: every Git identity, oldest first. Never a token. */
export const GitIdentityListResponse = Type.Object(
  { identities: Type.Array(GitIdentity) },
  { $id: "GitIdentityListResponse", additionalProperties: false },
);
export type GitIdentityListResponse = Static<typeof GitIdentityListResponse>;

/**
 * `POST /api/git-identities`: register a Git identity. The token is
 * write-only: it is validated like any Secret's value and stored as the named
 * Secret `tokenSecret` (`GH_TOKEN` unless the request names another).
 */
export const CreateGitIdentityRequest = Type.Object(
  {
    id: Type.Optional(GitIdentityId),
    login: GitHubLogin,
    name: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    email: Type.Optional(Type.String({ minLength: 3, maxLength: 320 })),
    host: Type.Optional(Type.String({ minLength: 1, maxLength: 255 })),
    tokenSecret: Type.Optional(SecretName),
    token: Type.String({
      minLength: 1,
      maxLength: 8192,
      description: "the fine-grained token; write-only, stored as the named Secret `tokenSecret`",
    }),
  },
  { $id: "CreateGitIdentityRequest", additionalProperties: false },
);
export type CreateGitIdentityRequest = Static<typeof CreateGitIdentityRequest>;

/**
 * `PUT /api/git-identities/{id}`: change an identity. `token` rotates the
 * token (it replaces the value of the identity's Secret); `tokenSecret` is
 * fixed once the identity exists.
 */
export const UpdateGitIdentityRequest = Type.Object(
  {
    login: Type.Optional(GitHubLogin),
    name: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    email: Type.Optional(Type.String({ minLength: 3, maxLength: 320 })),
    host: Type.Optional(Type.String({ minLength: 1, maxLength: 255 })),
    token: Type.Optional(Type.String({ minLength: 1, maxLength: 8192 })),
  },
  { $id: "UpdateGitIdentityRequest", additionalProperties: false },
);
export type UpdateGitIdentityRequest = Static<typeof UpdateGitIdentityRequest>;

// ---------------------------------------------------------------------------
// Projects (ticket 30)
// ---------------------------------------------------------------------------

/** The repository a Project is for: a clone URL (or host path) and its base branch. */
export const ProjectRepo = Type.Object(
  {
    url: Type.String({
      minLength: 1,
      maxLength: 2000,
      description: "the repository to clone: a URL, or a local path (what a `clone` Sandbox source accepts)",
    }),
    branch: Type.Union([Type.String({ minLength: 1, maxLength: 200 }), Type.Null()], {
      description: "the base branch the Project's Sessions clone; null means the repository's default branch",
    }),
  },
  { $id: "ProjectRepo", additionalProperties: false },
);
export type ProjectRepo = Static<typeof ProjectRepo>;

/**
 * A **Project** (ticket 30): a GitHub repository registered with the Factory,
 * together with the defaults its Sessions start from and its **Allowlist**.
 *
 * A launch that names a Project starts with these defaults filled in: the
 * Environment, the Workflow and its per-Slot bindings, skills, Secrets,
 * identity, recipients, the model, Workflow options, tree limits and token
 * budget, and the repository as a `clone` source. What the launch itself names
 * wins (see `docs/v2/api.md` for the merge rule of each field).
 */
export const Project = Type.Object(
  {
    id: ProjectId,
    name: Type.String({ description: "the Project's display name" }),
    repo: ProjectRepo,
    environment: Type.Union([Type.String(), Type.Null()], {
      description: "the id of the Environment the Project's Sessions run in; null = the built-in `default`",
    }),
    workflow: Type.Union([WorkflowName, Type.Null()], {
      description: "the Workflow the Project's Sessions run; null = the one-shot Workflow",
    }),
    model: Type.Union([Type.String(), Type.Null()], {
      description: "the model string the Project's Sessions default to; null = the launch must name one",
    }),
    bindings: SlotBindings,
    skills: Type.Array(SkillName, {
      description: "the skills every Session of the Project is given (the bundled `github` skill is added when the Session has an identity)",
    }),
    secrets: Type.Array(SecretName, {
      description: "the Secrets every Session of the Project is granted, by name",
    }),
    identity: Type.Union([GitIdentityId, Type.Null()], {
      description: "the Git identity the Project's Sessions act as; null = none",
    }),
    recipients: Type.Array(Type.String(), {
      description: "the email addresses the Project's Sessions notify; empty = the Operator's address",
    }),
    allowlist: Type.Array(Type.String(), {
      description:
        "the GitHub users whose comments this Project accepts as commands and trusted messages: ticket 31's watch " +
        "reads it to tell a trusted comment from an untrusted one, and ticket 34's `@mention` commands are read " +
        "only from these logins (an empty Allowlist trusts nobody)",
    }),
    replyToMentions: Type.Boolean({
      description:
        "answer a mention that is not a command with one polite comment on the issue (ticket 34); false, the " +
        "default, posts nothing on GitHub",
    }),
    options: Type.Record(Type.String({ minLength: 1, maxLength: 64 }), Type.Boolean(), {
      description: "default Workflow options for the Project's Sessions, by name",
    }),
    limits: SessionLimitsRequest,
    tokenBudget: Type.Union([Type.Integer({ minimum: MIN_TOKEN_BUDGET, maximum: MAX_TOKEN_BUDGET }), Type.Null()], {
      description: "the token budget the Project's Sessions default to; null = none",
    }),
    createdAt: Type.String({ format: "date-time" }),
    updatedAt: Type.String({ format: "date-time" }),
  },
  { $id: "Project", additionalProperties: false },
);
export type Project = Static<typeof Project>;

/** `GET /api/projects`: every Project, oldest first. */
export const ProjectListResponse = Type.Object(
  { projects: Type.Array(Project) },
  { $id: "ProjectListResponse", additionalProperties: false },
);
export type ProjectListResponse = Static<typeof ProjectListResponse>;

/**
 * `POST /api/projects`: register a Project. Everything but the repository is
 * optional; every record it names (Environment, Workflow, skills, Secrets,
 * identity, Agent definitions in the bindings, the model) is validated here.
 */
export const CreateProjectRequest = Type.Object(
  {
    id: Type.Optional(ProjectId),
    name: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    repo: Type.Object(
      {
        url: Type.String({ minLength: 1, maxLength: 2000 }),
        branch: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 200 }), Type.Null()])),
      },
      { additionalProperties: false },
    ),
    environment: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 100 }), Type.Null()])),
    workflow: Type.Optional(Type.Union([WorkflowName, Type.Null()])),
    model: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 200 }), Type.Null()])),
    bindings: Type.Optional(SlotBindings),
    skills: Type.Optional(Type.Array(SkillName, { maxItems: 50 })),
    secrets: Type.Optional(Type.Array(SecretName, { maxItems: 50 })),
    identity: Type.Optional(
      Type.Union([GitIdentityId, Type.Null()], {
        description:
          "the Git identity the Session's Agents act as (ticket 30); `null` means no identity even when the " +
          "Project names one, absent means the Project's default",
      }),
    ),
    recipients: Type.Optional(Type.Array(Type.String({ maxLength: 320 }), { maxItems: 20 })),
    allowlist: Type.Optional(Type.Array(Type.String({ maxLength: 100 }), { maxItems: 200 })),
    replyToMentions: Type.Optional(Type.Boolean()),
    options: Type.Optional(Type.Record(Type.String({ minLength: 1, maxLength: 64 }), Type.Boolean())),
    limits: Type.Optional(SessionLimitsRequest),
    tokenBudget: Type.Optional(
      Type.Union([Type.Integer({ minimum: MIN_TOKEN_BUDGET, maximum: MAX_TOKEN_BUDGET }), Type.Null()]),
    ),
  },
  { $id: "CreateProjectRequest", additionalProperties: false },
);
export type CreateProjectRequest = Static<typeof CreateProjectRequest>;

/** One readiness check of a Project: what was found and, when it is not fine, what to do. */
export const ReadinessCheck = Type.Object(
  {
    name: Type.String({
      description:
        "`environment`, `environment-tools`, `model`, `provider`, `secrets`, `skills`, `identity` or `mentions`",
    }),
    ok: Type.Boolean(),
    detail: Type.String({ description: "what was found, in one line" }),
    remediation: Type.String({ description: "what the Operator can do about it; empty when the check passed" }),
  },
  { $id: "ReadinessCheck", additionalProperties: false },
);
export type ReadinessCheck = Static<typeof ReadinessCheck>;

/** `GET /api/projects/{id}/readiness`: would a launch in the Project work now? It warns and never blocks. */
export const ProjectReadiness = Type.Object(
  {
    project: Type.String(),
    ready: Type.Boolean({ description: "true when every check passed" }),
    checks: Type.Array(ReadinessCheck),
  },
  { $id: "ProjectReadiness", additionalProperties: false },
);
export type ProjectReadiness = Static<typeof ProjectReadiness>;

/** `PUT /api/projects/{id}`: change a Project. A field left out keeps its value. */
export const UpdateProjectRequest = Type.Object(
  {
    name: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    repo: Type.Optional(
      Type.Object(
        {
          url: Type.String({ minLength: 1, maxLength: 2000 }),
          branch: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 200 }), Type.Null()])),
        },
        { additionalProperties: false },
      ),
    ),
    environment: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 100 }), Type.Null()])),
    workflow: Type.Optional(Type.Union([WorkflowName, Type.Null()])),
    model: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 200 }), Type.Null()])),
    bindings: Type.Optional(SlotBindings),
    skills: Type.Optional(Type.Array(SkillName, { maxItems: 50 })),
    secrets: Type.Optional(Type.Array(SecretName, { maxItems: 50 })),
    identity: Type.Optional(Type.Union([GitIdentityId, Type.Null()])),
    recipients: Type.Optional(Type.Array(Type.String({ maxLength: 320 }), { maxItems: 20 })),
    allowlist: Type.Optional(Type.Array(Type.String({ maxLength: 100 }), { maxItems: 200 })),
    replyToMentions: Type.Optional(Type.Boolean()),
    options: Type.Optional(Type.Record(Type.String({ minLength: 1, maxLength: 64 }), Type.Boolean())),
    limits: Type.Optional(SessionLimitsRequest),
    tokenBudget: Type.Optional(
      Type.Union([Type.Integer({ minimum: MIN_TOKEN_BUDGET, maximum: MAX_TOKEN_BUDGET }), Type.Null()]),
    ),
  },
  { $id: "UpdateProjectRequest", additionalProperties: false },
);
export type UpdateProjectRequest = Static<typeof UpdateProjectRequest>;

// ---------------------------------------------------------------------------
// Bindings and watches (ticket 31)
// ---------------------------------------------------------------------------

/** What a Binding is to: a pull request or an issue. */
export const BindingKind = Type.Union([Type.Literal("pr"), Type.Literal("issue")], { $id: "BindingKind" });
export type BindingKind = Static<typeof BindingKind>;

/**
 * Where a Binding stands: `open` while its pull request or issue is open,
 * `merged` once a pull request was merged and `closed` once it was closed (a
 * merged pull request is closed too, and says `merged`). A Binding that is
 * `merged` or `closed` is **finished**: the Factory wakes its Agent for
 * nothing else on it.
 */
export const BindingState = Type.Union(
  [Type.Literal("open"), Type.Literal("merged"), Type.Literal("closed")],
  { $id: "BindingState" },
);
export type BindingState = Static<typeof BindingState>;

/**
 * A **Binding** (ticket 31): the link between an **Agent** and the single pull
 * request or issue it is responsible for. An Agent creates one with its
 * `watch` control tool.
 *
 * **At most one Agent per pull request** (and per issue): the store carries a
 * unique key on `(host, owner, repo, kind, number)` (ignoring case), so a second
 * Binding to a pull request that already has one is refused with `409
 * already_bound` — by any Agent, of any Session. The Session that holds one
 * gives it back when it ends (completed, failed, aborted or archived):
 * `releasedAt` is set, the row stays, and the resource can be bound again.
 *
 * **One Binding per kind per Agent** (ticket 33): `(sessionId, agent, kind)`
 * is unique, so an Agent holds at most one pull request Binding and at most
 * one issue Binding — the issue worker of an epic run is bound to its issue
 * from the start and to its own pull request once it opens one, which is what
 * lets the pull request's `merged` event reach the very Agent that opened it.
 * A second Binding of the same kind is refused with `409 agent_already_bound`.
 * The rows cascade with the Session, so a deleted Session frees its pull
 * request and its issue.
 */
export const Binding = Type.Object(
  {
    id: Type.String({ description: "`bnd_` and twelve hex characters" }),
    sessionId: Type.String({ description: "the Session whose Agent is bound" }),
    agent: Type.String({
      description: "the bound Agent's key: its Slot id, or `<subagentId>.<slot>` for a Subagent's Agent",
    }),
    host: Type.String({ description: "the code host the resource lives on (`github.com` for a GitHub identity)" }),
    owner: Type.String(),
    repo: Type.String(),
    kind: BindingKind,
    number: Type.Integer({ minimum: 1, description: "the pull request or issue number" }),
    url: Type.String({ description: "the resource's web URL (what a notification's PR links report)" }),
    title: Type.Union([Type.String(), Type.Null()], {
      description: "the pull request's or issue's title when the Binding was made; null when unknown",
    }),
    state: BindingState,
    createdAt: Type.String({ format: "date-time" }),
    updatedAt: Type.String({ format: "date-time" }),
    finishedAt: Type.Union([Type.String({ format: "date-time" }), Type.Null()], {
      description: "when the pull request was merged or the resource closed; null while the Binding is open",
    }),
    releasedAt: Type.Union([Type.String({ format: "date-time" }), Type.Null()], {
      description:
        "when the Session ended and the resource became free for another one; null while this Binding holds it",
    }),
  },
  { $id: "Binding", additionalProperties: false },
);
export type Binding = Static<typeof Binding>;

/**
 * `POST /api/bindings` (ticket 31): bind one Agent of a Session to a GitHub
 * pull request or issue, exactly as that Agent's `watch` control tool would.
 * A second Binding to the same pull request is `409 already_bound`; an Agent
 * that already holds a Binding is `409 agent_already_bound`.
 */
export const CreateBindingRequest = Type.Object(
  {
    sessionId: Type.String({ minLength: 1, maxLength: 100 }),
    agent: Type.String({
      minLength: 1,
      maxLength: 200,
      description: "the Agent to bind: a Slot id (`worker`), or `<subagentId>.<slot>` for a Subagent's Agent",
    }),
    github: Type.Union([Type.Literal("pr"), Type.Literal("issue")], {
      description: "the kind of resource: `pr` for a pull request, `issue` for an issue",
    }),
    ref: Type.String({
      minLength: 1,
      maxLength: 500,
      description: "the resource: its URL, `<owner>/<repo>#<n>`, or `#<n>` inside a Project",
    }),
  },
  { $id: "CreateBindingRequest", additionalProperties: false },
);
export type CreateBindingRequest = Static<typeof CreateBindingRequest>;

/** `GET /api/bindings`: every Binding, oldest first; `?sessionId=` narrows to one Session's. */
export const BindingListResponse = Type.Object(
  { bindings: Type.Array(Binding) },
  { $id: "BindingListResponse", additionalProperties: false },
);
export type BindingListResponse = Static<typeof BindingListResponse>;

// ---------------------------------------------------------------------------
// Mentions, and what the GitHub poller is doing
// ---------------------------------------------------------------------------

/**
 * What a mention of the bot came to:
 *
 * - `received`: not settled yet; it is being worked on, or waits for its next
 *   try (`nextAttemptAt`), and a restart takes it up again;
 * - `started`: a Session was started for it (`sessionId`);
 * - `routed`: it was passed to the Agent bound to the resource (`sessionId`);
 * - `replied`: nothing was started, and one comment said why (`replyCommentId`);
 * - `refused`: the bound Agent takes no more messages;
 * - `ignored`: it is not a command for this Factory;
 * - `failed`: it was a command, and starting the Session failed for good.
 */
export const MentionAction = Type.Union(
  [
    Type.Literal("received"),
    Type.Literal("started"),
    Type.Literal("routed"),
    Type.Literal("replied"),
    Type.Literal("refused"),
    Type.Literal("ignored"),
    Type.Literal("failed"),
  ],
  { $id: "MentionAction" },
);
export type MentionAction = Static<typeof MentionAction>;

/** One mention of the bot on GitHub, and what the Factory did about it. */
export const Mention = Type.Object(
  {
    id: Type.String({ description: "unique per mention, e.g. `comment:8012959272`, `issue:owner/repo#12`" }),
    place: Type.Union(
      [Type.Literal("issue"), Type.Literal("review"), Type.Literal("review_summary"), Type.Literal("body")],
      {
        description:
          "where it was written: a conversation comment, an inline review comment, a review, or the description of a new issue",
      },
    ),
    owner: Type.String(),
    repo: Type.String(),
    number: Type.Integer({ description: "the issue's or pull request's number" }),
    resourceKind: BindingKind,
    url: Type.String({ description: "the issue's or pull request's web URL" }),
    commentUrl: Type.Union([Type.String(), Type.Null()], { description: "the comment's own web URL, when known" }),
    actor: Type.Union([Type.String(), Type.Null()], { description: "the GitHub login who wrote it" }),
    text: Type.Union([Type.String(), Type.Null()], { description: "what was written; null for an old record" }),
    action: MentionAction,
    sessionId: Type.Union([Type.String(), Type.Null()], {
      description: "the Session it started or was passed to",
    }),
    detail: Type.Union([Type.String(), Type.Null()], { description: "what happened, in a sentence" }),
    replyCommentId: Type.Union([Type.Integer(), Type.Null()], {
      description: "the comment the Factory answered with, when it did",
    }),
    attempts: Type.Integer({ minimum: 0, description: "how many tries failed and were put off" }),
    nextAttemptAt: Type.Union([Type.String({ format: "date-time" }), Type.Null()], {
      description: "when a `received` mention is tried again; null when it is not waiting",
    }),
    createdAt: Type.String({ format: "date-time" }),
    updatedAt: Type.String({ format: "date-time" }),
  },
  { $id: "Mention", additionalProperties: false },
);
export type Mention = Static<typeof Mention>;

/** `GET /api/mentions`: the mentions of the bot, newest first. */
export const MentionListResponse = Type.Object(
  { mentions: Type.Array(Mention) },
  { $id: "MentionListResponse", additionalProperties: false },
);
export type MentionListResponse = Static<typeof MentionListResponse>;

/** Something that went wrong with GitHub, and when. */
export const GitHubPollError = Type.Object(
  { message: Type.String(), at: Type.String({ format: "date-time" }) },
  { $id: "GitHubPollError", additionalProperties: false },
);
export type GitHubPollError = Static<typeof GitHubPollError>;

/** What GitHub said is left of an identity's hourly request budget. */
export const GitHubRateBudget = Type.Object(
  {
    limit: Type.Union([Type.Integer(), Type.Null()]),
    remaining: Type.Union([Type.Integer(), Type.Null()]),
    resetAt: Type.Union([Type.String({ format: "date-time" }), Type.Null()]),
  },
  { $id: "GitHubRateBudget", additionalProperties: false },
);
export type GitHubRateBudget = Static<typeof GitHubRateBudget>;

/** One repository the Factory reads on GitHub. */
export const GitHubRepositoryStatus = Type.Object(
  {
    owner: Type.String(),
    repo: Type.String(),
    mentions: Type.Boolean({ description: "it is a Project's repository, read for mentions of the bot" }),
    bindings: Type.Integer({ minimum: 0, description: "how many of its pull requests and issues are watched" }),
    error: Type.Union([GitHubPollError, Type.Null()], { description: "why it could not be read; null when it was" }),
  },
  { $id: "GitHubRepositoryStatus", additionalProperties: false },
);
export type GitHubRepositoryStatus = Static<typeof GitHubRepositoryStatus>;

/**
 * What the poller is doing as one Git identity. `state`: `idle` (it has nothing
 * to read, or no token), `waiting` (not polled yet), `ok`, `failing` (the last
 * cycle ran into `lastError`) or `unauthorized` (GitHub refuses its token).
 */
export const GitHubIdentityStatus = Type.Object(
  {
    identity: Type.String({ description: "the Git identity's id" }),
    login: Type.String(),
    hasToken: Type.Boolean(),
    state: Type.Union([
      Type.Literal("idle"),
      Type.Literal("waiting"),
      Type.Literal("ok"),
      Type.Literal("failing"),
      Type.Literal("unauthorized"),
    ]),
    lastSuccessAt: Type.Union([Type.String({ format: "date-time" }), Type.Null()], {
      description: "when a cycle last read everything it had to",
    }),
    lastError: Type.Union([GitHubPollError, Type.Null()], {
      description: "the last thing that went wrong since the daemon started; it may be over",
    }),
    nextPollAt: Type.Union([Type.String({ format: "date-time" }), Type.Null()]),
    authenticationFailures: Type.Integer({ minimum: 0, description: "refusals of the token in a row" }),
    rateBudget: Type.Union([GitHubRateBudget, Type.Null()], { description: "null before the first answer" }),
    lastCycleRequests: Type.Integer({ minimum: 0 }),
    lastCycleChargedRequests: Type.Integer({
      minimum: 0,
      description: "the requests of the last cycle that count against the budget (a `304 Not Modified` does not)",
    }),
    repositories: Type.Array(GitHubRepositoryStatus),
  },
  { $id: "GitHubIdentityStatus", additionalProperties: false },
);
export type GitHubIdentityStatus = Static<typeof GitHubIdentityStatus>;

/** `GET /api/github/status`: what the Factory reads on GitHub, per Git identity. */
export const GitHubStatusResponse = Type.Object(
  {
    eventSource: Type.String({ description: "`polling` in production, `fake` in a test" }),
    intervalSeconds: Type.Union([Type.Integer(), Type.Null()], {
      description: "the ordinary time between two polls; null when nothing polls",
    }),
    identities: Type.Array(GitHubIdentityStatus),
  },
  { $id: "GitHubStatusResponse", additionalProperties: false },
);
export type GitHubStatusResponse = Static<typeof GitHubStatusResponse>;

/** `POST /api/git-identities/{id}/check`: ask GitHub whether an identity works, in a Project when one is named. */
export const CheckGitIdentityRequest = Type.Object(
  { project: Type.Optional(Type.String({ minLength: 1, maxLength: 64, description: "a Project id" })) },
  { $id: "CheckGitIdentityRequest", additionalProperties: false },
);
export type CheckGitIdentityRequest = Static<typeof CheckGitIdentityRequest>;

/** What GitHub says about a Git identity. No field ever carries the token. */
export const GitIdentityCheck = Type.Object(
  {
    identity: Type.String(),
    ok: Type.Boolean({ description: "true when `problems` is empty" }),
    login: Type.String({ description: "the login the identity is configured with: the handle a mention names" }),
    tokenLogin: Type.Union([Type.String(), Type.Null()], { description: "who the token belongs to" }),
    tokenKind: Type.Union(
      [Type.Literal("classic"), Type.Literal("fine-grained"), Type.Literal("other"), Type.Null()],
      { description: "told by the token's prefix; null without a token" },
    ),
    scopes: Type.Union([Type.Array(Type.String()), Type.Null()], {
      description: "a classic token's scopes; null when GitHub names none (a fine-grained token)",
    }),
    repository: Type.Union(
      [
        Type.Object(
          {
            owner: Type.String(),
            repo: Type.String(),
            readable: Type.Boolean(),
            push: Type.Union([Type.Boolean(), Type.Null()], {
              description: "whether the account may push; null when GitHub does not say",
            }),
          },
          { additionalProperties: false },
        ),
        Type.Null(),
      ],
      { description: "the Project's repository; null when no Project was named or it is not on GitHub" },
    ),
    problems: Type.Array(Type.String(), { description: "what is wrong, each with what to do about it" }),
  },
  { $id: "GitIdentityCheck", additionalProperties: false },
);
export type GitIdentityCheck = Static<typeof GitIdentityCheck>;

// ---------------------------------------------------------------------------
// Skills (ticket 10)
// ---------------------------------------------------------------------------

/** Where a skill came from: skills.sh, a local folder, or the Factory's own bundle (ticket 30). */
export const SkillSourceKind = Type.Union(
  [Type.Literal("skills.sh"), Type.Literal("local"), Type.Literal("bundled")],
  { $id: "SkillSourceKind" },
);
export type SkillSourceKind = Static<typeof SkillSourceKind>;

/** A skill's origin: its kind, the source it was installed from and, for skills.sh, the skill selected. */
export const SkillSource = Type.Object(
  {
    kind: SkillSourceKind,
    ref: Type.String({
      description:
        "skills.sh: the package as given (e.g. `anthropics/skills`); local: the host folder it was copied from; " +
        "bundled: the Factory's own name for it",
    }),
    skill: Type.Optional(
      Type.String({ description: "skills.sh only: the skill selected inside the package (`--skill`), if one was named" }),
    ),
  },
  { $id: "SkillSource", additionalProperties: false },
);
export type SkillSource = Static<typeof SkillSource>;

/**
 * One skill in the Skill library (ticket 10): the pinned copy of an Agent
 * Skill folder under `<data dir>/skills/<name>`, with what the Factory knows
 * about it. The copy is immutable by discipline: a pinned skill is not replaced
 * by an install unless the Operator says so (`repin`).
 */
export const Skill = Type.Object(
  {
    name: SkillName,
    description: Type.String({ description: "the one-line description from the skill's SKILL.md frontmatter" }),
    source: SkillSource,
    version: Type.String({
      description:
        "the resolved version: for a skills.sh skill the CLI's recorded commit (else its content hash); for a " +
        "local skill its content hash",
    }),
    contentHash: Type.String({
      pattern: "^[0-9a-f]{64}$",
      description: "SHA-256 of the library copy's files (sorted relative paths and bytes)",
    }),
    pinned: Type.Boolean({
      description: "true when the skill is pinned: an install of the same name is refused until `repin` is given",
    }),
    installedAt: Type.String({ format: "date-time" }),
    updatedAt: Type.String({ format: "date-time" }),
  },
  { $id: "Skill", additionalProperties: false },
);
export type Skill = Static<typeof Skill>;

/** `GET /api/skills`: every skill in the library, by name. */
export const SkillListResponse = Type.Object(
  { skills: Type.Array(Skill) },
  { $id: "SkillListResponse", additionalProperties: false },
);
export type SkillListResponse = Static<typeof SkillListResponse>;

/** Where `POST /api/skills` installs a skill from: a local host folder or a skills.sh package. */
export const SkillInstallSource = Type.Union(
  [
    Type.Object(
      {
        kind: Type.Literal("local"),
        path: Type.String({
          minLength: 1,
          maxLength: 4096,
          description: "an absolute path of a host folder holding a skill (a SKILL.md and its files)",
        }),
      },
      { $id: "LocalSkillSource", additionalProperties: false },
    ),
    Type.Object(
      {
        kind: Type.Literal("skills.sh"),
        ref: Type.String({
          minLength: 1,
          maxLength: 500,
          description: "a skills.sh package, e.g. `anthropics/skills` or a URL",
        }),
        skill: Type.Optional(
          Type.String({
            minLength: 1,
            maxLength: 100,
            description: "the skill inside the package when it holds several (`--skill`)",
          }),
        ),
      },
      { $id: "RegistrySkillSource", additionalProperties: false },
    ),
  ],
  { $id: "SkillInstallSource" },
);
export type SkillInstallSource = Static<typeof SkillInstallSource>;

/**
 * `POST /api/skills`: install a skill into the library. Installing a name that
 * is pinned is `409 skill_pinned` unless `repin` is true.
 */
export const InstallSkillRequest = Type.Object(
  {
    source: SkillInstallSource,
    pin: Type.Optional(Type.Boolean({ description: "pin the installed skill (default: keep the existing pin)" })),
    repin: Type.Optional(
      Type.Boolean({ description: "replace a pinned skill of the same name (default false)" }),
    ),
  },
  { $id: "InstallSkillRequest", additionalProperties: false },
);
export type InstallSkillRequest = Static<typeof InstallSkillRequest>;

/** `PUT /api/skills/{name}/pin`: pin or unpin a skill. */
export const PinSkillRequest = Type.Object(
  { pinned: Type.Boolean({ description: "true to pin the skill, false to unpin it" }) },
  { $id: "PinSkillRequest", additionalProperties: false },
);
export type PinSkillRequest = Static<typeof PinSkillRequest>;

/**
 * Where a new Sandbox's content comes from (`LaunchSessionRequest.source`,
 * ticket 07). All four sources are offered by the launch form:
 *
 * - `empty`: an empty Sandbox;
 * - `clone`: a `git clone` of `url`, optionally of one `branch` (credentials
 *   come with ticket 30's Git identity);
 * - `host-path`: a copy of the host directory `path`, which must be inside one
 *   of the Operator's Import roots (settings);
 * - `archive`: an uploaded tar archive, named by the `upload` id that
 *   `POST /api/uploads` returned.
 */
export const SandboxSourceSpec = Type.Union(
  [
    Type.Object(
      { kind: Type.Literal("empty") },
      { $id: "EmptySandboxSource", additionalProperties: false },
    ),
    Type.Object(
      {
        kind: Type.Literal("clone"),
        url: Type.String({ minLength: 1, maxLength: 2000, description: "repository URL or local path" }),
        branch: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: "the branch to check out" })),
      },
      { $id: "CloneSandboxSource", additionalProperties: false },
    ),
    Type.Object(
      {
        kind: Type.Literal("host-path"),
        path: Type.String({
          minLength: 1,
          maxLength: 4096,
          description: "an absolute host directory inside one of the Import roots",
        }),
      },
      { $id: "HostPathSandboxSource", additionalProperties: false },
    ),
    Type.Object(
      {
        kind: Type.Literal("archive"),
        upload: Type.String({
          pattern: "^upl_[0-9a-f]{12}$",
          description: "the id of an uploaded archive from `POST /api/uploads`",
        }),
      },
      { $id: "ArchiveSandboxSource", additionalProperties: false },
    ),
  ],
  { $id: "SandboxSourceSpec" },
);
export type SandboxSourceSpec = Static<typeof SandboxSourceSpec>;

/**
 * `POST /api/sessions`: launch a Session.
 *
 * `project` names a Project (ticket 30): its defaults fill every field the
 * launch leaves out — the repository as a `clone` source, the Environment, the
 * Workflow, the model, the per-Slot bindings, the skills, the Secrets granted,
 * the Git identity, the recipients, the Workflow options, the tree limits and
 * the token budget. What the launch names itself wins. `identity` names the
 * Git identity directly (it wins over the Project's), and `model` may be left
 * out when the Project names one.
 */
export const LaunchSessionRequest = Type.Object(
  {
    prompt: Type.String({ minLength: 1, description: "the task to carry out" }),
    epic: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 64,
        description:
          "the epic this Session runs (ticket 33): its slug or its whole GitHub label (`epic/<slug>`). The " +
          "multi-task Workflow's orchestrator then reads the epic's open issues and their `blocked_by` graph from " +
          "the GitHub API at launch, runs one Subagent per issue and starts an issue only once its blockers' pull " +
          "requests are merged. Needs the multi-task Workflow, a Project whose repository is a GitHub URL, and a " +
          "Git identity (`400 invalid_request`, `400 identity_required`, `400 epic_not_found` before anything is " +
          "created)",
      }),
    ),
    model: Type.Optional(
      Type.String({
        minLength: 1,
        description:
          "model string, `<provider>/<model>`; may be left out when the Project the launch names has a default",
      }),
    ),
    project: Type.Optional(ProjectId),
    exact: Type.Optional(
      Type.Boolean({
        description:
          "take the launch exactly as it is (default false): the Session is in `project`, and none of the Project's " +
          "defaults — its Secrets and skills included — is added to what the launch names. A field left out then " +
          "has the default a launch outside any Project gives it. The token Secret of the Session's Git identity " +
          "is granted either way",
      }),
    ),
    identity: Type.Optional(Type.Union([GitIdentityId, Type.Null()])),
    workflow: Type.Optional(WorkflowName),
    bindings: Type.Optional(
      SlotBindings,
    ),
    tiers: Type.Optional(
      Type.Array(Tier, {
        maxItems: 20,
        description:
          "named, alternative Slot binding sets (ticket 20) an orchestrator picks by name for its Subagents " +
          "(`propose_subagent {..., tier}`); a Tier's binding for a Slot id replaces what the Session's bindings " +
          "or the child Workflow's defaults would have given",
      }),
    ),
    options: Type.Optional(
      Type.Record(Type.String({ minLength: 1, maxLength: 64 }), Type.Boolean(), {
        description:
          "Workflow options (ticket 21): a named switch the chosen Workflow declares (see GET /api/workflows). " +
          "An option the Workflow does not declare, or a value that is not a boolean, is `400 invalid_request` " +
          "before anything is created. The multi-task Workflow's `orchestratorWrites` gives its orchestrator its " +
          "own Overlay to write in instead of a read-only view",
      }),
    ),
    autoApproveFinal: Type.Optional(
      Type.Boolean({ description: "skip waiting for Final approval (default false)" }),
    ),
    source: Type.Optional(SandboxSourceSpec),
    environment: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 100,
        description: "the id of the Environment the Session runs in; the built-in `default` Environment when absent",
      }),
    ),
    secrets: Type.Optional(
      Type.Array(SecretName, {
        maxItems: 50,
        description:
          "the names of the Secrets granted to the Session (ticket 09): every tool exec of every Agent of it " +
          "gets them as environment variables, and their literal values are redacted from tool output",
      }),
    ),
    skills: Type.Optional(
      Type.Array(SkillName, {
        maxItems: 50,
        description:
          "the skills of the Skill library to install into the Session's read-only /skills view before its " +
          "Agents start (ticket 10); a name that is not in the library is `400 unknown_skill`",
      }),
    ),
    recipients: Type.Optional(
      Type.Array(Type.String({ maxLength: 320 }), {
        maxItems: 20,
        description:
          "the email addresses this Session's notifications go to (ticket 15). Each must be a plain email " +
          "address (`400 invalid_recipient` otherwise); an empty or absent list means the Operator's address " +
          "from the notification settings",
      }),
    ),
    limits: Type.Optional(SessionLimitsRequest),
    tokenBudget: Type.Optional(
      Type.Union([Type.Integer({ minimum: MIN_TOKEN_BUDGET, maximum: MAX_TOKEN_BUDGET }), Type.Null()], {
        description:
          "an optional token budget (ticket 22): when the Session's usage totals come to this many tokens it is " +
          "paused (`pauseReason` `token_budget`) and the Operator is asked; absent or `null` means no budget",
      }),
    ),
  },
  { $id: "LaunchSessionRequest", additionalProperties: false },
);

export type LaunchSessionRequest = Static<typeof LaunchSessionRequest>;

// ---------------------------------------------------------------------------
// Environments (ticket 08)
// ---------------------------------------------------------------------------

/** An Environment id: a slug, the same shape as a Provider id. */
export const EnvironmentId = Type.String({
  pattern: "^[a-z0-9][a-z0-9-]{0,63}$",
  description: "the Environment's id, e.g. `default` or `rust`",
  $id: "EnvironmentId",
});

/** One Cache path: a path inside the Sandbox view, e.g. `/sandbox/target`. */
export const CachePath = Type.String({
  minLength: 1,
  maxLength: 400,
  description: "a path inside /sandbox (absolute, or relative to it) whose writes never enter the Sandbox",
  $id: "CachePath",
});

/** What one Container of an Environment may use. For each: null is the Factory's default for its host, 0 is no limit. */
export const ContainerLimits = Type.Object(
  {
    memoryMb: Type.Union([Type.Literal(0), Type.Integer({ minimum: 64, maximum: 16_777_216 }), Type.Null()], {
      description: "memory in MiB",
    }),
    cpus: Type.Union([Type.Literal(0), Type.Number({ minimum: 0.1, maximum: 4096 }), Type.Null()], {
      description: "CPUs; fractions are allowed",
    }),
    pids: Type.Union([Type.Literal(0), Type.Integer({ minimum: 32, maximum: 4_194_304 }), Type.Null()], {
      description: "processes and threads",
    }),
  },
  { $id: "ContainerLimits", additionalProperties: false },
);
export type ContainerLimits = Static<typeof ContainerLimits>;

/**
 * An **Environment**: a Dockerfile the Factory builds, plus an agent-facing
 * description that is injected into system prompts, its **Cache paths** and
 * the nested-Podman flag.
 *
 * The Dockerfile's content hash is the image tag
 * (`localhost/pat-a-mat/env:<hash12>`), so an edit makes a new image and an
 * unchanged Dockerfile reuses the image it already has. `built` says whether
 * the image exists for the Dockerfile as it is now; `buildLog` is the log of
 * the last build that ran.
 */
export const Environment = Type.Object(
  {
    id: EnvironmentId,
    name: Type.String({ description: "display name" }),
    description: Type.String({ description: "the agent-facing description injected into system prompts" }),
    dockerfile: Type.String({ description: "the Dockerfile's text (the file under the data directory is the source)" }),
    cachePaths: Type.Array(CachePath, {
      description: "paths inside /sandbox whose writes go to a per-Agent cache Overlay and never enter the Sandbox",
    }),
    nestedPodman: Type.Boolean({
      description: "true when Containers get the non-privileged setup that makes nested rootless Podman work",
    }),
    limits: ContainerLimits,
    builtIn: Type.Boolean({ description: "true for the built-in default Environment, which cannot be deleted" }),
    image: Type.Union([Type.String(), Type.Null()], {
      description: "the image reference of the last successful build, tagged by the Dockerfile's content hash",
    }),
    imageId: Type.Union([Type.String(), Type.Null()], { description: "the Podman image id the last build produced" }),
    dockerfileHash: Type.String({ description: "content hash of the Dockerfile as it is now" }),
    builtHash: Type.Union([Type.String(), Type.Null()], {
      description: "content hash of the Dockerfile the image was built from",
    }),
    built: Type.Boolean({ description: "true when the image exists for the Dockerfile as it is now" }),
    builtAt: Type.Union([Type.String(), Type.Null()], { description: "when the last build finished" }),
    buildLog: Type.String({ description: "the log of the last build that ran" }),
    buildError: Type.Union([Type.String(), Type.Null()], {
      description: "why the last build failed, or null when it worked",
    }),
    createdAt: Type.String({ format: "date-time" }),
    updatedAt: Type.String({ format: "date-time" }),
  },
  { $id: "Environment", additionalProperties: false },
);
export type Environment = Static<typeof Environment>;

/** `GET /api/environments`. */
export const EnvironmentListResponse = Type.Object(
  {
    environments: Type.Array(Environment),
    defaultLimits: Type.Object(
      { memoryMb: Type.Integer(), cpus: Type.Number(), pids: Type.Integer() },
      { additionalProperties: false, description: "what a limit left at null stands for on this host" },
    ),
  },
  { $id: "EnvironmentListResponse", additionalProperties: false },
);
export type EnvironmentListResponse = Static<typeof EnvironmentListResponse>;

/** `POST /api/environments`: create an Environment. */
export const CreateEnvironmentRequest = Type.Object(
  {
    id: Type.Optional(EnvironmentId),
    name: Type.String({ minLength: 1, maxLength: 100 }),
    dockerfile: Type.Optional(Type.String({ minLength: 1, maxLength: 100000 })),
    description: Type.Optional(Type.String({ maxLength: 20000 })),
    cachePaths: Type.Optional(Type.Array(CachePath, { maxItems: 20 })),
    nestedPodman: Type.Optional(Type.Boolean()),
    limits: Type.Optional(Type.Partial(ContainerLimits, { $id: undefined, additionalProperties: false })),
  },
  { $id: "CreateEnvironmentRequest", additionalProperties: false },
);
export type CreateEnvironmentRequest = Static<typeof CreateEnvironmentRequest>;

/** `PUT /api/environments/{id}`: edit an Environment. Absent fields keep their value. */
export const UpdateEnvironmentRequest = Type.Object(
  {
    name: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
    dockerfile: Type.Optional(Type.String({ minLength: 1, maxLength: 100000 })),
    description: Type.Optional(Type.String({ maxLength: 20000 })),
    cachePaths: Type.Optional(Type.Array(CachePath, { maxItems: 20 })),
    nestedPodman: Type.Optional(Type.Boolean()),
    limits: Type.Optional(Type.Partial(ContainerLimits, { $id: undefined, additionalProperties: false })),
  },
  { $id: "UpdateEnvironmentRequest", additionalProperties: false },
);
export type UpdateEnvironmentRequest = Static<typeof UpdateEnvironmentRequest>;

/**
 * `POST /api/environments/{id}/build`: build the Environment's image. The
 * response's body is the build log, streamed as `text/plain` while `podman
 * build` produces it; an unchanged Dockerfile reuses the image (`reused: true`
 * on the Environment) unless `force` is true.
 */
export const EnvironmentBuildRequest = Type.Object(
  {
    force: Type.Optional(
      Type.Boolean({ description: "build even when the image for this Dockerfile already exists" }),
    ),
  },
  { $id: "EnvironmentBuildRequest", additionalProperties: false },
);
export type EnvironmentBuildRequest = Static<typeof EnvironmentBuildRequest>;

/** `POST /api/uploads`: one uploaded archive, as the daemon recorded it. */
export const UploadResponse = Type.Object(
  {
    id: Type.String({ description: "`upl_` and twelve hex characters; name it in `source.upload`" }),
    name: Type.Union([Type.String(), Type.Null()], { description: "the Operator's file name, for display" }),
    bytes: Type.Integer({ minimum: 0 }),
    sha256: Type.String({ description: "SHA-256 of the uploaded bytes" }),
    createdAt: Type.String({ format: "date-time" }),
  },
  { $id: "UploadResponse", additionalProperties: false },
);
export type UploadResponse = Static<typeof UploadResponse>;

/**
 * The default idle grace period of a Container (ticket 12): 10 minutes. A
 * Container is stopped once its Agent has been idle for this long.
 */
export const DEFAULT_IDLE_GRACE_SECONDS = 600;
/** The shortest an idle grace period may be configured to (fractions are allowed, for tests). */
export const MIN_IDLE_GRACE_SECONDS = 0.1;
/** The longest an idle grace period may be configured to: one day. */
export const MAX_IDLE_GRACE_SECONDS = 86_400;

/**
 * The default free-space threshold of the disk guard, in bytes: 10 GB read as
 * 10 GiB (10 × 1024³ = 10 737 418 240 bytes), the unit `df -h` and `du -h`
 * print. When the data directory's filesystem has less free space than this,
 * the guard pauses every Session that is not yet terminal.
 */
export const DEFAULT_DISK_GUARD_FREE_BYTES = 10 * 1024 ** 3;
/** The lowest the threshold may be configured to: 0 disables the guard (free space is never below 0). */
export const MIN_DISK_GUARD_FREE_BYTES = 0;
/** The highest the threshold may be configured to: 1 PiB (1024⁵ bytes). */
export const MAX_DISK_GUARD_FREE_BYTES = 1024 ** 5;

/**
 * The SMTP settings for notification email (ticket 15), as
 * `GET /api/settings` reports them.
 *
 * The **password is not here**: it is a named Secret (`SMTP_PASSWORD`) in the
 * owner-only secrets file, and no API response ever carries its value —
 * `hasPassword` says whether one is stored. Every field is editable with
 * `PUT /api/settings`; the Gmail preset the Dashboard offers fills
 * `host: "smtp.gmail.com"`, `port: 465`, `secure: true` and
 * `username: <the Gmail address>`, and points the Operator at an app password
 * to store as the Secret.
 *
 * - `enabled`: email is sent at all. When it is off, every notification is
 *   recorded with the delivery status `skipped`;
 * - `host`, `port`, `secure`: the SMTP server. `secure: true` is implicit TLS
 *   (port 465); `secure: false` is STARTTLS (port 587);
 * - `username`: the SMTP login (for Gmail: the full address);
 * - `from`: the From address of the emails;
 * - `operatorEmail`: the **Operator's** own address. It is the default
 *   recipient of every Session (when a launch names none) and the only
 *   recipient of the owner-only notices (disk guard, crash).
 * - `hasPassword`: read-only — whether a Secret named `SMTP_PASSWORD` is
 *   stored. Never a value, never a mask.
 */
export const SmtpSettings = Type.Object(
  {
    enabled: Type.Boolean({ description: "true when notification email may be sent" }),
    host: Type.String({ description: "the SMTP server, e.g. `smtp.gmail.com`" }),
    port: Type.Integer({ minimum: 1, maximum: 65535, description: "the SMTP port (465 with `secure`, else 587)" }),
    secure: Type.Boolean({
      description: "true for implicit TLS (port 465); false for STARTTLS on a plain connection (port 587)",
    }),
    username: Type.String({ description: "the SMTP login (for Gmail: the full address)" }),
    from: Type.String({ description: "the From address of notification emails" }),
    operatorEmail: Type.String({
      description:
        "the Operator's own address: the default Session recipient and the only recipient of owner-only notices; " +
        "empty when not configured, in which case a Session launched without recipients sends no email",
    }),
    hasPassword: Type.Boolean({
      description: "whether a Secret named `SMTP_PASSWORD` is stored; the value is never part of any response",
    }),
  },
  { $id: "SmtpSettings", additionalProperties: false },
);
export type SmtpSettings = Static<typeof SmtpSettings>;

/** What `PUT /api/settings` accepts for the SMTP settings: every field optional, absent = keep. */
export const UpdateSmtpSettings = Type.Object(
  {
    enabled: Type.Optional(Type.Boolean()),
    host: Type.Optional(Type.String({ maxLength: 255 })),
    port: Type.Optional(Type.Integer({ minimum: 1, maximum: 65535 })),
    secure: Type.Optional(Type.Boolean()),
    username: Type.Optional(Type.String({ maxLength: 320 })),
    from: Type.Optional(Type.String({ maxLength: 320 })),
    operatorEmail: Type.Optional(Type.String({ maxLength: 320 })),
  },
  { $id: "UpdateSmtpSettings", additionalProperties: false },
);
export type UpdateSmtpSettings = Static<typeof UpdateSmtpSettings>;

/** The name of the Secret that holds the SMTP password (ticket 15). */
export const SMTP_PASSWORD_SECRET = "SMTP_PASSWORD";

/**
 * `GET /api/settings` and `PUT /api/settings`: the Operator's settings.
 *
 * - `importRoots`: the **Import roots** — host directories allowed to seed new
 *   Sandboxes, each an absolute path to an existing directory (ticket 07);
 * - `idleGraceSeconds`: how long an Agent must be idle before its Container is
 *   stopped (ticket 12). Default 600 (10 minutes); at least 0.1 and at most
 *   86400. Fractions are allowed, so a test can use a fraction of a second;
 * - `diskGuardFreeBytes`: the disk guard's free-space threshold, in bytes
 *   (ticket 14). Default 10 GB read as 10 GiB (10 737 418 240 bytes); 0
 *   disables the guard, and it may not be set above 1 PiB;
 * - `smtp`: the notification email settings (ticket 15), including the
 *   read-only `hasPassword`.
 */
export const Settings = Type.Object(
  {
    importRoots: Type.Array(Type.String({ description: "an absolute host directory" }), {
      maxItems: 100,
      description: "host directories a host-path Sandbox source may copy from",
    }),
    idleGraceSeconds: Type.Number({
      minimum: MIN_IDLE_GRACE_SECONDS,
      maximum: MAX_IDLE_GRACE_SECONDS,
      description:
        "how long an Agent must be idle before its Container is stopped (default 600 s: 10 minutes; " +
        "0.1 s to 86400 s, fractions allowed)",
    }),
    diskGuardFreeBytes: Type.Integer({
      minimum: MIN_DISK_GUARD_FREE_BYTES,
      maximum: MAX_DISK_GUARD_FREE_BYTES,
      description:
        "the disk guard's threshold: when the data filesystem has less free space than this, every non-terminal " +
        "Session is paused (default 10 GiB = 10737418240 bytes; 0 disables the guard)",
    }),
    smtp: SmtpSettings,
  },
  { $id: "Settings", additionalProperties: false },
);
export type Settings = Static<typeof Settings>;

/**
 * `PUT /api/settings`: change the settings. Every field is optional; a field
 * that is absent keeps the value it has, and an empty body changes nothing.
 */
export const UpdateSettingsRequest = Type.Object(
  {
    importRoots: Type.Optional(
      Type.Array(Type.String({ maxLength: 4096 }), {
        maxItems: 100,
        description: "the whole list, replacing what was stored",
      }),
    ),
    idleGraceSeconds: Type.Optional(
      Type.Number({
        minimum: MIN_IDLE_GRACE_SECONDS,
        maximum: MAX_IDLE_GRACE_SECONDS,
        description: "the idle grace period of a Container, in seconds (0.1 to 86400)",
      }),
    ),
    diskGuardFreeBytes: Type.Optional(
      Type.Integer({
        minimum: MIN_DISK_GUARD_FREE_BYTES,
        maximum: MAX_DISK_GUARD_FREE_BYTES,
        description: "the disk guard's free-space threshold, in bytes (0 to 1 PiB)",
      }),
    ),
    smtp: Type.Optional(UpdateSmtpSettings),
  },
  { $id: "UpdateSettingsRequest", additionalProperties: false },
);
export type UpdateSettingsRequest = Static<typeof UpdateSettingsRequest>;

/**
 * A human message the Operator sent to one Agent of a Session (ticket 12), as
 * the API reports it. `deliveredAt` is null while the message is still
 * **pending** — stored durably and not yet recorded in the Agent's transcript.
 */
/** Where a human message came from: the Operator, or a GitHub `@mention` (ticket 34). */
export const HumanMessageOrigin = Type.Union([Type.Literal("operator"), Type.Literal("github")], {
  $id: "HumanMessageOrigin",
});
export type HumanMessageOrigin = Static<typeof HumanMessageOrigin>;

export const HumanMessage = Type.Object(
  {
    id: Type.String({ description: "`hmsg_` and twelve hex characters" }),
    sessionId: Type.String(),
    slot: Type.String(),
    text: Type.String(),
    origin: HumanMessageOrigin,
    createdAt: Type.String({ format: "date-time" }),
    deliveredAt: Type.Union([Type.String({ format: "date-time" }), Type.Null()], {
      description: "when the message was recorded in the Agent's transcript; null while it is still pending",
    }),
  },
  { $id: "HumanMessage", additionalProperties: false },
);
export type HumanMessage = Static<typeof HumanMessage>;

/** `POST /api/sessions/{id}/agents/{slot}/messages`: a message from the Operator to one Agent. */
export const HumanMessageRequest = Type.Object(
  {
    text: Type.String({
      minLength: 1,
      maxLength: 100_000,
      description: "what the Operator wants to tell the Agent",
    }),
  },
  { $id: "HumanMessageRequest", additionalProperties: false },
);
export type HumanMessageRequest = Static<typeof HumanMessageRequest>;

/** `GET /api/sessions/{id}/agents/{slot}/messages`: every message sent to one Agent, oldest first. */
export const HumanMessageListResponse = Type.Object(
  { messages: Type.Array(HumanMessage) },
  { $id: "HumanMessageListResponse", additionalProperties: false },
);
export type HumanMessageListResponse = Static<typeof HumanMessageListResponse>;

/** `GET /api/sessions`: every Session, newest first. */
export const SessionListResponse = Type.Object(
  { sessions: Type.Array(Session) },
  { $id: "SessionListResponse", additionalProperties: false },
);
export type SessionListResponse = Static<typeof SessionListResponse>;

/** `POST /api/sessions/{id}/final-approval`: the Operator signs off. */
export const FinalApprovalRequest = Type.Object(
  { note: Type.Optional(Type.String({ description: "a free-form remark; recorded in the daemon log" })) },
  { $id: "FinalApprovalRequest", additionalProperties: false },
);
export type FinalApprovalRequest = Static<typeof FinalApprovalRequest>;

/**
 * `POST /api/sessions/{id}/pause`, `/resume` and `/abort`: pause a Session,
 * resume it, or abort it. They take no fields; an empty body is fine.
 */
export const SessionControlRequest = Type.Object(
  {},
  { $id: "SessionControlRequest", additionalProperties: false },
);
export type SessionControlRequest = Static<typeof SessionControlRequest>;

// ---------------------------------------------------------------------------
// Background Jobs (ticket 24)
// ---------------------------------------------------------------------------

/**
 * What a **Job** is doing, or what became of it (ticket 24):
 *
 * - `running`: its command is executing in the Agent's Container;
 * - `exited`: the command finished and its exit code is 0;
 * - `failed`: the command finished with a non-zero exit code;
 * - `killed`: the Agent's `job_kill` ended it (the exit code is the one the
 *   runner recorded — 143 for SIGTERM, 137 for SIGKILL — or null when no
 *   runner was left to write one);
 * - `interrupted`: the Container (and so the process) disappeared before the
 *   command finished — the Factory restarted and the Container could not be
 *   kept, or the Session ended while the Job was still alive. There is no exit
 *   code.
 */
export const JobStatus = Type.Union(
  [
    Type.Literal("running"),
    Type.Literal("exited"),
    Type.Literal("failed"),
    Type.Literal("killed"),
    Type.Literal("interrupted"),
  ],
  { $id: "JobStatus" },
);
export type JobStatus = Static<typeof JobStatus>;

/**
 * A **Job** (ticket 24): one background `bash` command of one Agent. Its
 * command runs detached in the Agent's Container, writing its output to a log
 * in the Agent's scratch space (`/scratch/jobs/<id>.log` inside the Container);
 * when it ends, a completion message is put in front of the Agent at its next
 * turn boundary, whether the Agent asked for one or not.
 */
export const Job = Type.Object(
  {
    id: Type.String({ description: "the Job's id within its Agent, e.g. `job-1`" }),
    sessionId: Type.String(),
    slot: Type.String({
      description: "the Agent the Job belongs to: a Slot id, or `<subagentId>.<slot>` for a Subagent's Agent",
    }),
    command: Type.String({ description: "the shell command, as the Agent wrote it" }),
    cwd: Type.String({ description: "the working directory the command runs in, inside the Container" }),
    status: JobStatus,
    exitCode: Type.Union([Type.Integer(), Type.Null()], {
      description: "the command's exit code once it finished; null while it runs, or when it was interrupted",
    }),
    startedAt: Type.String({ format: "date-time" }),
    finishedAt: Type.Union([Type.String({ format: "date-time" }), Type.Null()], {
      description: "when the Job ended; null while it runs",
    }),
    logPath: Type.String({
      description: "the Job's log inside the Container, e.g. `/scratch/jobs/job-1.log`",
    }),
    completionDelivered: Type.Boolean({
      description:
        "true once the completion message reached the Agent's transcript; false while it is still pending " +
        "(and always false for a Job the Agent killed itself: `job_kill` reports back in its own tool result)",
    }),
  },
  { $id: "Job", additionalProperties: false },
);
export type Job = Static<typeof Job>;

/** `GET /api/sessions/{id}/agents/{slot}/jobs`: every Job of one Agent, oldest first. */
export const JobListResponse = Type.Object(
  { jobs: Type.Array(Job) },
  { $id: "JobListResponse", additionalProperties: false },
);
export type JobListResponse = Static<typeof JobListResponse>;

/**
 * One Job as the Dashboard hears about it changing (a `job.updated` event): the
 * Agent's Jobs, in the `transcript` view of that Agent (and in the Session's
 * views), so the agent page's Jobs panel updates without polling.
 */
export const JobUpdatedEvent = Type.Object(
  {
    kind: Type.Literal("job.updated"),
    sessionId: Type.String(),
    slot: Type.String(),
    job: Job,
  },
  { $id: "JobUpdatedEvent", additionalProperties: false },
);
export type JobUpdatedEvent = Static<typeof JobUpdatedEvent>;

// ---------------------------------------------------------------------------
// Compaction (ticket 26)
// ---------------------------------------------------------------------------

/**
 * One compaction of one Agent's context, as the API reports it (ticket 26).
 *
 * `tokensBefore` and `tokensAfter` are the estimate of the context the model
 * request would carry before and after the strategy ran, in tokens, by the one
 * counting rule of the build (`src/compaction/tokens.ts`); `budget` is the
 * Agent's `promptBudget` for that model, which `tokensBefore` exceeded.
 * `overBudget` says the result was still over the budget and the request went
 * out anyway (the framework never re-runs a strategy). `costMicros` is the
 * estimated cost of the compaction model's calls, or null when the strategy
 * called no model (`truncation` does not) or the model was unpriced.
 *
 * Compaction changes only what is **sent** to the model: the Agent's transcript
 * keeps every entry, so `inspectPhase`, the wait, Job and child lookups, usage
 * and recovery read the whole conversation as they always did.
 */
export const Compaction = Type.Object(
  {
    id: Type.String({ description: "deterministic: `cmp_<sessionId>_<slot>_<seq>`" }),
    sessionId: Type.String(),
    agentId: Type.Union([Type.String(), Type.Null()], { description: "the Agent row id, when the Agent has one" }),
    slot: Type.String({ description: "the Agent's key: a Slot id, or `<subagentId>.<slot>`" }),
    seq: Type.Integer({ minimum: 1, description: "the compaction's ordinal for this Agent: 1, 2, 3 …" }),
    at: Type.String({ format: "date-time" }),
    request: Type.Integer({
      minimum: 1,
      description: "which model request of the Agent's conversation triggered it",
    }),
    strategy: CompactionStrategyName,
    tokensBefore: Type.Integer({ minimum: 0 }),
    tokensAfter: Type.Integer({ minimum: 0 }),
    budget: Type.Integer({ minimum: 0, description: "the prompt budget that was exceeded" }),
    overBudget: Type.Boolean({ description: "true when the result was still over the budget and the request went out anyway" }),
    compactionModel: Type.Union([Type.String(), Type.Null()], {
      description: "the compaction model the Slot named (`<provider>/<model>`), or null when it named none",
    }),
    costMicros: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()], {
      description: "the estimated cost of the compaction model's calls in micro-USD; null when no model was called or it was unpriced",
    }),
    usageKey: Type.Union([Type.String(), Type.Null()], {
      description:
        "the base of the usage records the compaction model's calls were recorded under " +
        "(`aux:compaction:<session>:<slot>:<seq>`, one key per call with `:<call>` appended); null when no model was called",
    }),
    notes: Type.Union([Type.String(), Type.Null()], { description: "the strategy's own short note" }),
  },
  { $id: "Compaction", additionalProperties: false },
);
export type Compaction = Static<typeof Compaction>;

/**
 * One option a Compaction strategy declares (ticket 27): its name, what it
 * means, its default and the whole-number range a Slot may set it in. The
 * launch form renders one number input per spec.
 */
export const CompactionOptionSpec = Type.Object(
  {
    name: Type.String({
      pattern: "^[a-z][A-Za-z0-9]{0,31}$",
      maxLength: 32,
      description: "the option's name, e.g. `thresholdPercent`",
    }),
    description: Type.String({ description: "one line saying what the option means" }),
    default: Type.Number({ description: "the value a Slot gets when it does not set the option" }),
    min: Type.Number({ description: "the smallest whole number a Slot may set" }),
    max: Type.Number({ description: "the largest whole number a Slot may set" }),
  },
  { $id: "CompactionOptionSpec", additionalProperties: false },
);
export type CompactionOptionSpec = Static<typeof CompactionOptionSpec>;

/** One Compaction strategy this build registers, as `GET /api/compaction-strategies` reports it (tickets 26–27). */
export const CompactionStrategyInfo = Type.Object(
  {
    name: CompactionStrategyName,
    description: Type.String({ description: "one line saying what the strategy does" }),
    requiresModel: Type.Boolean({
      description: "true when the strategy compacts with a model of its own (a Slot using it must name one)",
    }),
    options: Type.Array(CompactionOptionSpec, {
      description: "the options a Slot may set for this strategy in its compaction binding; none for `truncation`",
    }),
  },
  { $id: "CompactionStrategyInfo", additionalProperties: false },
);
export type CompactionStrategyInfo = Static<typeof CompactionStrategyInfo>;

/** `GET /api/compaction-strategies`: the Compaction strategies a Slot may be bound to, in registration order. */
export const CompactionStrategyListResponse = Type.Object(
  { strategies: Type.Array(CompactionStrategyInfo), default: CompactionStrategyName },
  { $id: "CompactionStrategyListResponse", additionalProperties: false },
);
export type CompactionStrategyListResponse = Static<typeof CompactionStrategyListResponse>;

/** `GET /api/sessions/{id}/agents/{slot}/compactions`: every compaction of one Agent, oldest first. */
export const CompactionListResponse = Type.Object(
  { compactions: Type.Array(Compaction) },
  { $id: "CompactionListResponse", additionalProperties: false },
);
export type CompactionListResponse = Static<typeof CompactionListResponse>;

/**
 * One compaction as the Dashboard hears about it (a `compaction` event): the
 * Agent's compactions, in the `transcript` view of that Agent (and in the
 * Session's views), so the agent page's Compaction panel updates without
 * polling.
 */
export const CompactionEvent = Type.Object(
  {
    kind: Type.Literal("compaction"),
    sessionId: Type.String(),
    slot: Type.String(),
    compaction: Compaction,
  },
  { $id: "CompactionEvent", additionalProperties: false },
);
export type CompactionEvent = Static<typeof CompactionEvent>;

// ---------------------------------------------------------------------------
// Transcripts
// ---------------------------------------------------------------------------

/**
 * Who produced a transcript entry: the system prompt, the Factory, the Agent,
 * a tool — or the Operator (`operator`, a human message the Operator sent to
 * this Agent, ticket 12).
 */
export const TranscriptSource = Type.Union(
  [
    Type.Literal("system-prompt"),
    Type.Literal("factory"),
    Type.Literal("operator"),
    Type.Literal("agent"),
    Type.Literal("tool"),
  ],
  { $id: "TranscriptSource" },
);
export type TranscriptSource = Static<typeof TranscriptSource>;

/**
 * Why the Factory sent a message into a conversation. `human` is a message the
 * Operator sent (ticket 12). Ticket 19's planned one-shot adds `plan` (the
 * worker's Plan phase), `plan-review` (the reviewer decides the Plan),
 * `task-review` (the reviewer decides one task's completion) and
 * `amendment-review` (the reviewer decides a proposed Plan amendment); its
 * worker task phase reuses `task`. `job-completed` is the implicit
 * subscription of ticket 24: the Factory's message that a background Job
 * ended, delivered at the Agent's next turn boundary whether the Agent asked
 * for it or not. It is not a nudge: it never counts against the Workflow's
 * nudge budget and a phase's opening message is still the one the phase is
 * waiting for. `wait-wake` is the wake message of a `wait` (ticket 25): the
 * message that says the wait is over and what happened — a Job's completion
 * message is a `job-completed` one, a human message a `human` one, and a
 * timer's or a Subagent's wake arrives as `wait-wake`. `subagent-spawned` is
 * the multi-task Workflow's opening after it started Subagents in the
 * background (ticket 25: `propose_subagent` with `wait: false`).
 *
 * Ticket 29's `handoff-restart` Compaction strategy adds three: `handoff-note`
 * (the handoff note the Agent wrote for itself), `handoff-state` (the Session
 * state the Factory reported) and `handoff-continue` (the instruction to
 * continue in the fresh context). They are the only entries that carry a
 * `handoffId`, they are inserted by the Factory in that order, and they are
 * what a recovered Agent replays in place of the history the handoff dropped.
 *
 * Ticket 32's planner Workflow adds `issues` (the planner's issue-set phase),
 * `issue-review` (the reviewer approves the issue set or asks for changes) and
 * `issue-creation` (the planner creates the approved issues on GitHub).
 */
export const TranscriptPurpose = Type.Union(
  [
    Type.Literal("task"),
    Type.Literal("review"),
    Type.Literal("changes-requested"),
    Type.Literal("nudge"),
    Type.Literal("skill-review"),
    Type.Literal("skill-approved"),
    Type.Literal("skill-rejected"),
    Type.Literal("plan"),
    Type.Literal("plan-review"),
    Type.Literal("task-review"),
    Type.Literal("amendment-review"),
    Type.Literal("subagent-result"),
    Type.Literal("human"),
    Type.Literal("job-completed"),
    Type.Literal("wait-wake"),
    Type.Literal("subagent-spawned"),
    Type.Literal("handoff-note"),
    Type.Literal("handoff-state"),
    Type.Literal("handoff-continue"),
    Type.Literal("issues"),
    Type.Literal("issue-review"),
    Type.Literal("issue-creation"),
    Type.Literal("issue-task"),
    Type.Literal("issue-pull-request"),
  ],
  { $id: "TranscriptPurpose" },
);
export type TranscriptPurpose = Static<typeof TranscriptPurpose>;

/** The role of the message the entry holds (the pi-ai message's own `role`). */
export const TranscriptRole = Type.Union(
  [Type.Literal("system"), Type.Literal("user"), Type.Literal("assistant"), Type.Literal("toolResult")],
  { $id: "TranscriptRole" },
);
export type TranscriptRole = Static<typeof TranscriptRole>;

/**
 * One line of an Agent's transcript: a message that was sent to or received
 * from the `AgentRuntime`, verbatim, with a gapless per-Agent sequence number,
 * a stable id and the time it was appended.
 */
export const TranscriptEntry = Type.Object(
  {
    seq: Type.Integer({ minimum: 1, description: "gapless order within the Agent's transcript" }),
    id: Type.String({ description: "stable identifier of this entry" }),
    at: Type.String({ format: "date-time", description: "when the daemon appended the entry" }),
    sessionId: Type.String(),
    agentId: Type.String(),
    slot: Type.String(),
    role: TranscriptRole,
    source: TranscriptSource,
    purpose: Type.Optional(TranscriptPurpose),
    humanMessageId: Type.Optional(
      Type.String({
        description:
          "for an `operator` message (ticket 12): the id of the human message this entry carries, so a " +
          "message interrupted by a crash is delivered exactly once",
      }),
    ),
    jobId: Type.Optional(
      Type.String({
        description:
          "for a `job-completed` message (ticket 24): the Job the message is about, so a completion " +
          "message interrupted by a crash is delivered exactly once",
      }),
    ),
    waitWakeId: Type.Optional(
      Type.String({
        description:
          "for a wake message of a `wait` (ticket 25): the wake the message delivers, so a wake interrupted " +
          "by a crash is delivered exactly once",
      }),
    ),
    handoffId: Type.Optional(
      Type.String({
        description:
          "for the three messages a `handoff-restart` Compaction inserts (ticket 29): the handoff they belong " +
          "to — the id of the compaction record that made it — so a recovered Agent can find the boundary and " +
          "replay the fresh context",
      }),
    ),
    message: Type.Unknown({ description: "the pi-ai message object, verbatim" }),
  },
  { $id: "TranscriptEntry", additionalProperties: false },
);
export type TranscriptEntry = Static<typeof TranscriptEntry>;

/**
 * `GET /api/sessions/{id}/agents/{slot}/transcript`: one page of an Agent's
 * transcript (ticket 11). A transcript is read through two cursors:
 *
 * - `nextCursor` is the `after` value of the next **newer** page (the last
 *   entry's seq), or null when this page reaches the newest entry;
 * - `prevCursor` is the `before` value of the next **older** page (the first
 *   entry's seq), or null when this page reaches entry 1.
 *
 * `hasMore` / `hasOlder` say the same thing as a boolean, `index` is the
 * 0-based position of `entries[0]` in the whole transcript (null when the page
 * is empty), `total` is how many entries the transcript holds so far and
 * `lastSeq` the seq of its newest entry (0 when empty). A page never holds more
 * than the page cap (`MAX_TRANSCRIPT_PAGE`), however big a `limit` it asked for.
 * Cursors are `seq` values: transcripts are append-only and `seq` is never
 * reused, so paging with a cursor never duplicates or skips an entry when more
 * entries are appended while a client pages.
 */
export const TranscriptPage = Type.Object(
  {
    agentId: Type.String(),
    slot: Type.String(),
    entries: Type.Array(TranscriptEntry),
    nextCursor: Type.Union([Type.String(), Type.Null()], {
      description: "pass this as `after` for the next newer page; null when this page reaches the newest entry",
    }),
    prevCursor: Type.Union([Type.String(), Type.Null()], {
      description: "pass this as `before` for the next older page; null when this page reaches entry 1",
    }),
    hasMore: Type.Boolean({ description: "true when the transcript holds entries newer than this page" }),
    hasOlder: Type.Boolean({ description: "true when the transcript holds entries older than this page" }),
    index: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()], {
      description: "0-based index of `entries[0]` within the transcript; null when `entries` is empty",
    }),
    total: Type.Integer({ minimum: 0, description: "entries in the Agent's transcript so far" }),
    lastSeq: Type.Integer({ minimum: 0, description: "the seq of the newest entry in the transcript so far; 0 when empty" }),
  },
  { $id: "TranscriptPage", additionalProperties: false },
);
export type TranscriptPage = Static<typeof TranscriptPage>;

// ---------------------------------------------------------------------------
// Live events (ticket 11): one WebSocket per client, a subscription per view
// ---------------------------------------------------------------------------

/**
 * What a Dashboard client subscribes to on the WebSocket (`/api/events`). One
 * subscription per view; the server sends an event only to clients whose
 * subscription covers it.
 *
 * - `overview`: the factory overview — a `session` event for every Session;
 * - `session`: one Session's page and controls — `session` events for that
 *   Session only;
 * - `transcript`: one Agent's transcript — `transcript.entry` and
 *   `transcript.delta` events for that Agent, plus `session` events for the
 *   Session it belongs to (its status badge and controls);
 * - `inbox`: what the header's needs-you badge, the owner-notice banner and
 *   the inbox page follow — every `notification` and `notice` (ticket 15) and
 *   the `session` and `session.removed` events that can open or clear an
 *   inbox item. A client that wants notifications subscribed to a view of its
 *   own rather than having them broadcast to every subscription, so the
 *   Dashboard subscribes to `inbox` beside the view of the page it is showing.
 */
export const EventView = Type.Union(
  [
    Type.Object({ kind: Type.Literal("overview") }, { additionalProperties: false }),
    Type.Object({ kind: Type.Literal("inbox") }, { additionalProperties: false }),
    Type.Object(
      { kind: Type.Literal("session"), sessionId: Type.String({ minLength: 1 }) },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        kind: Type.Literal("transcript"),
        sessionId: Type.String({ minLength: 1 }),
        slot: Type.String({ minLength: 1 }),
      },
      { additionalProperties: false },
    ),
  ],
  { $id: "EventView" },
);
export type EventView = Static<typeof EventView>;

/**
 * The first frame a client sends on the WebSocket: the API token. The token is
 * never put in the WebSocket URL (browsers cannot set an Authorization header
 * on a WebSocket, and a token in a URL ends up in logs and history); it arrives
 * in this frame instead. A connection that does not authenticate within the
 * timeout, or sends anything else first, is closed with code `4401`.
 */
export const EventAuthMessage = Type.Object(
  { type: Type.Literal("auth"), token: Type.String({ minLength: 1 }) },
  { $id: "EventAuthMessage", additionalProperties: false },
);
export type EventAuthMessage = Static<typeof EventAuthMessage>;

/** Subscribe to one view (idempotent). */
export const EventSubscribeMessage = Type.Object(
  { type: Type.Literal("subscribe"), view: EventView },
  { $id: "EventSubscribeMessage", additionalProperties: false },
);
export type EventSubscribeMessage = Static<typeof EventSubscribeMessage>;

/** Stop receiving events for one view. */
export const EventUnsubscribeMessage = Type.Object(
  { type: Type.Literal("unsubscribe"), view: EventView },
  { $id: "EventUnsubscribeMessage", additionalProperties: false },
);
export type EventUnsubscribeMessage = Static<typeof EventUnsubscribeMessage>;

/** Every frame a client may send. */
export const EventClientMessage = Type.Union(
  [EventAuthMessage, EventSubscribeMessage, EventUnsubscribeMessage],
  { $id: "EventClientMessage" },
);
export type EventClientMessage = Static<typeof EventClientMessage>;

/**
 * A Session changed: its status, `paused` flag, Agents, error, Secrets grant or
 * skills. Sent for an `overview` subscriber (every Session), a `session`
 * subscriber of that Session, and a `transcript` subscriber of an Agent of it.
 */
export const SessionEvent = Type.Object(
  { kind: Type.Literal("session"), session: Session },
  { $id: "SessionEvent", additionalProperties: false },
);
export type SessionEvent = Static<typeof SessionEvent>;

/** A finalized entry was appended to an Agent's transcript (ticket 11). */
export const TranscriptEntryEvent = Type.Object(
  {
    kind: Type.Literal("transcript.entry"),
    sessionId: Type.String(),
    slot: Type.String(),
    entry: TranscriptEntry,
  },
  { $id: "TranscriptEntryEvent", additionalProperties: false },
);
export type TranscriptEntryEvent = Static<typeof TranscriptEntryEvent>;

/**
 * Partial tokens of the assistant message that is streaming right now — the
 * one thing that is **not** in the JSONL transcript (only finalized messages
 * are written there).
 *
 * - `phase: "start"`: a new assistant message began streaming; the client
 *   clears whatever partial text it shows;
 * - `phase: "delta"`: append `text` to the partial message's field (`text` or
 *   `thinking`);
 * - `phase: "reset"`: the stream ended without recording an entry (the request
 *   was refused by the pause gate); the client drops its partial text.
 *
 * The final assistant message arrives as a `transcript.entry` event; its text
 * holds the whole answer and replaces the partial one.
 */
export const TranscriptDeltaEvent = Type.Object(
  {
    kind: Type.Literal("transcript.delta"),
    sessionId: Type.String(),
    slot: Type.String(),
    phase: Type.Union([Type.Literal("start"), Type.Literal("delta"), Type.Literal("reset")]),
    field: Type.Optional(Type.Union([Type.Literal("text"), Type.Literal("thinking")])),
    text: Type.Optional(Type.String()),
  },
  { $id: "TranscriptDeltaEvent", additionalProperties: false },
);
export type TranscriptDeltaEvent = Static<typeof TranscriptDeltaEvent>;

/**
 * What a notification is about (ticket 15).
 *
 * - `final_approval_needed`: a Session entered `awaiting_final_approval`;
 * - `session_blocked`: a Session became **blocked** — the Factory paused it
 *   for a reason of its own (today: the disk guard; ticket 22 adds the token
 *   budget). An Operator's own pause is not a block;
 * - `session_finished`: a Session completed (Final approval given or
 *   auto-approved);
 * - `session_failed`: a Session failed;
 * - `disk_guard`: the disk guard crossed its threshold and paused the factory
 *   — the **Owner only**;
 * - `crash`: the previous run of the daemon did not shut down cleanly — the
 *   **Owner only**;
 * - `question_asked`: an Agent is blocked and waits for an answer (`ask`);
 * - `pr_ready`: a pull request is ready for review (ticket 31);
 * - `github_access`: GitHub keeps refusing a Git identity's token, or a
 *   Project's repository to it — the **Owner only**.
 */
export const NotificationKind = Type.Union(
  [
    Type.Literal("final_approval_needed"),
    Type.Literal("session_blocked"),
    Type.Literal("session_finished"),
    Type.Literal("session_failed"),
    Type.Literal("disk_guard"),
    Type.Literal("crash"),
    Type.Literal("question_asked"),
    Type.Literal("pr_ready"),
    Type.Literal("github_access"),
  ],
  { $id: "NotificationKind" },
);
export type NotificationKind = Static<typeof NotificationKind>;

/** The kinds that are about the Factory itself and go to the Owner only. */
export const OWNER_ONLY_NOTIFICATION_KINDS: readonly NotificationKind[] = [
  "disk_guard",
  "crash",
  "github_access",
];

/**
 * How the email for one notification went (ticket 15): `pending` while it is
 * queued, `sent` when the mail transport took it, `failed` when the transport
 * refused it (the error is recorded), `skipped` when no email was attempted at
 * all — email is disabled or unconfigured, the password is missing, or the
 * Session has no recipients. A delivery outcome never contains a Secret's
 * value.
 */
export const EmailDeliveryStatus = Type.Union(
  [Type.Literal("pending"), Type.Literal("sent"), Type.Literal("failed"), Type.Literal("skipped")],
  { $id: "EmailDeliveryStatus" },
);
export type EmailDeliveryStatus = Static<typeof EmailDeliveryStatus>;

/** The email side of one notification. */
export const NotificationDelivery = Type.Object(
  {
    status: EmailDeliveryStatus,
    recipients: Type.Array(Type.String(), {
      description: "the addresses the email was (or was to be) sent to; empty when there were none",
    }),
    error: Type.Union([Type.String(), Type.Null()], {
      description: "why the email was skipped or failed; null when it was sent or is still pending",
    }),
    at: Type.Union([Type.String({ format: "date-time" }), Type.Null()], {
      description: "when the delivery outcome was recorded; null while it is pending",
    }),
  },
  { $id: "NotificationDelivery", additionalProperties: false },
);
export type NotificationDelivery = Static<typeof NotificationDelivery>;

/**
 * One notification (ticket 15): a durable record of a transition the Operator
 * (or a Session's recipients) were told about. It carries the **subject and
 * the body's first line**, not the whole email: the body is built once, when
 * the email is queued, and never stored.
 */
export const Notification = Type.Object(
  {
    id: Type.String({ description: "`ntf_` and twelve hex characters" }),
    kind: NotificationKind,
    sessionId: Type.Union([Type.String(), Type.Null()], {
      description: "the Session the notification is about; null for an owner-only notice",
    }),
    title: Type.String({ description: "the notification's title, sanitised to one line" }),
    message: Type.String({ description: "the one-paragraph text the Dashboard shows" }),
    createdAt: Type.String({ format: "date-time" }),
    readAt: Type.Union([Type.String({ format: "date-time" }), Type.Null()], {
      description: "when the Operator dismissed it; null while it is open. Owner-only notices and `session_failed` are dismissible",
    }),
    delivery: NotificationDelivery,
  },
  { $id: "Notification", additionalProperties: false },
);
export type Notification = Static<typeof Notification>;

/** `POST /api/settings/test-email`: how a test email to the Operator's own address went. */
export const TestEmailResponse = Type.Object(
  {
    status: Type.Union([Type.Literal("sent"), Type.Literal("failed"), Type.Literal("skipped")]),
    recipients: Type.Array(Type.String()),
    error: Type.Union([Type.String(), Type.Null()], {
      description: "why nothing was sent: what is missing in the settings, or the mail server's error",
    }),
  },
  { $id: "TestEmailResponse", additionalProperties: false },
);
export type TestEmailResponse = Static<typeof TestEmailResponse>;

/** `GET /api/notifications`: the notifications raised, newest first. */
export const NotificationListResponse = Type.Object(
  { notifications: Type.Array(Notification) },
  { $id: "NotificationListResponse", additionalProperties: false },
);
export type NotificationListResponse = Static<typeof NotificationListResponse>;

/**
 * One item of the Operator's **needs-you inbox** (ticket 15): something the
 * Operator has to do. Items are **derived**, not stored: a Final approval item
 * exists while its Session is `awaiting_final_approval`, a blocked item while
 * its Session is blocked, and an owner-notice item until the Operator dismisses
 * it — so an item never outlives the condition that raised it, and a restart
 * never brings a stale one back.
 *
 * `id` is `approval:<sessionId>`, `blocked:<sessionId>`, `failed:<sessionId>`,
 * `question:<questionId>` or `notice:<noticeId>`. A question's item lasts until it is answered. A failed Session's item lasts until it is dismissed.
 * (A Final approval item's id and a blocked item's can never collide: a blocked
 * item is only raised for a Session that is not awaiting Final approval.)
 */
export const InboxItemKind = Type.Union(
  [
    Type.Literal("final_approval_needed"),
    Type.Literal("session_blocked"),
    Type.Literal("session_failed"),
    Type.Literal("question_asked"),
    Type.Literal("disk_guard"),
    Type.Literal("crash"),
    Type.Literal("github_access"),
  ],
  { $id: "InboxItemKind" },
);
export type InboxItemKind = Static<typeof InboxItemKind>;

export const InboxItem = Type.Object(
  {
    id: Type.String({ description: "`approval:<sessionId>`, `blocked:<sessionId>`, `failed:<sessionId>`, `question:<questionId>` or `notice:<noticeId>`" }),
    kind: InboxItemKind,
    sessionId: Type.Union([Type.String(), Type.Null()], {
      description: "the Session to open; null for an owner-only notice",
    }),
    title: Type.String({ description: "one line: what the item is about" }),
    text: Type.String({ description: "what the Operator has to do, or why the Session is blocked" }),
    createdAt: Type.String({ format: "date-time" }),
    dismissible: Type.Boolean({
      description: "true for an owner notice and a failed Session (POST /api/inbox/{id}/dismiss); false for an item that clears itself",
    }),
  },
  { $id: "InboxItem", additionalProperties: false },
);
export type InboxItem = Static<typeof InboxItem>;

/** `GET /api/inbox`: the needs-you inbox and its count (what the Dashboard badges). */
export const InboxResponse = Type.Object(
  {
    items: Type.Array(InboxItem),
    count: Type.Integer({ minimum: 0, description: "how many items are open — the badge's number" }),
  },
  { $id: "InboxResponse", additionalProperties: false },
);
export type InboxResponse = Static<typeof InboxResponse>;

/** `POST /api/inbox/{id}/dismiss`: the Operator dismissed one owner notice. */
export const InboxDismissResponse = Type.Object(
  {
    id: Type.String(),
    dismissed: Type.Boolean({ description: "true once the item is gone; dismissing twice is a no-op" }),
    dismissedAt: Type.String({ format: "date-time" }),
  },
  { $id: "InboxDismissResponse", additionalProperties: false },
);
export type InboxDismissResponse = Static<typeof InboxDismissResponse>;

/**
 * An **owner notice** (ticket 14): a durable message for the Operator's eyes
 * only. The disk guard raises one when it pauses the factory and a daemon that
 * did not shut down cleanly raises one at the next start (ticket 15); both are
 * notifications that go to the Owner only. `sessionId` is null for a notice
 * that is not about one Session.
 */
export const OwnerNotice = Type.Object(
  {
    id: Type.String({ description: "`ntc_` and twelve hex characters" }),
    kind: Type.Union([Type.Literal("disk_guard"), Type.Literal("crash"), Type.Literal("github_access")], {
      $id: "OwnerNoticeKind",
    }),
    title: Type.String(),
    message: Type.String(),
    sessionId: Type.Union([Type.String(), Type.Null()], {
      description: "the Session the notice is about; null when it is about the Factory itself",
    }),
    createdAt: Type.String({ format: "date-time" }),
    readAt: Type.Union([Type.String({ format: "date-time" }), Type.Null()], {
      description: "when the Operator dismissed it; null while it is unread",
    }),
  },
  { $id: "OwnerNotice", additionalProperties: false },
);
export type OwnerNotice = Static<typeof OwnerNotice>;

/** `GET /api/notices`: every owner notice, newest first. */
export const NoticeListResponse = Type.Object(
  { notices: Type.Array(OwnerNotice) },
  { $id: "NoticeListResponse", additionalProperties: false },
);
export type NoticeListResponse = Static<typeof NoticeListResponse>;

/**
 * An owner notice was raised (ticket 14). It is delivered to every
 * subscription — a notice is about the Factory, not about one view.
 */
export const NoticeEvent = Type.Object(
  { kind: Type.Literal("notice"), notice: OwnerNotice },
  { $id: "NoticeEvent", additionalProperties: false },
);
export type NoticeEvent = Static<typeof NoticeEvent>;

/**
 * A notification was raised or its email delivery settled (ticket 15),
 * delivered to **every** subscription — a notification is about the Factory,
 * not about one view. An owner-only notification is published twice: as a
 * `notice` event (the existing owner-notice contract, which the Dashboard's
 * banner follows) and as this `notification` event (which the needs-you badge
 * and the browser notifications follow).
 */
export const NotificationEvent = Type.Object(
  { kind: Type.Literal("notification"), notification: Notification },
  { $id: "NotificationEvent", additionalProperties: false },
);
export type NotificationEvent = Static<typeof NotificationEvent>;

/**
 * A Session's record is gone (ticket 14): it was **deleted** or **purged**, so
 * `GET /api/sessions` no longer lists it and a client drops it from its list.
 * Sent for an `overview` subscription, that Session's `session` subscription
 * and the `transcript` subscriptions of its Agents.
 */
export const SessionRemovedEvent = Type.Object(
  { kind: Type.Literal("session.removed"), sessionId: Type.String() },
  { $id: "SessionRemovedEvent", additionalProperties: false },
);
export type SessionRemovedEvent = Static<typeof SessionRemovedEvent>;

/**
 * What a subscribed view can receive. `notice` and `session.removed` are
 * ticket 14's: an owner notice (delivered to every subscription) and the end
 * of a Session's record (a delete or a purge). `notification` is ticket 15's:
 * every notification (owner-only ones included), delivered to every
 * subscription.
 */
export const FactoryEvent = Type.Union(
  [
    SessionEvent,
    TranscriptEntryEvent,
    TranscriptDeltaEvent,
    JobUpdatedEvent,
    CompactionEvent,
    NoticeEvent,
    SessionRemovedEvent,
    NotificationEvent,
  ],
  { $id: "FactoryEvent" },
);
export type FactoryEvent = Static<typeof FactoryEvent>;

/** The server accepted the token; subscribe frames may follow. */
export const EventAuthOk = Type.Object(
  { type: Type.Literal("auth.ok") },
  { $id: "EventAuthOk", additionalProperties: false },
);
export type EventAuthOk = Static<typeof EventAuthOk>;

/** The server recorded a subscription (sent for every `subscribe`). */
export const EventSubscribed = Type.Object(
  { type: Type.Literal("subscribed"), view: EventView },
  { $id: "EventSubscribed", additionalProperties: false },
);
export type EventSubscribed = Static<typeof EventSubscribed>;

/** The server dropped a subscription (sent for every `unsubscribe`). */
export const EventUnsubscribed = Type.Object(
  { type: Type.Literal("unsubscribed"), view: EventView },
  { $id: "EventUnsubscribed", additionalProperties: false },
);
export type EventUnsubscribed = Static<typeof EventUnsubscribed>;

/**
 * One event frame. `seq` numbers the event frames of this connection from 1,
 * so a client can see a gap; a gap (or a `resync` frame) means the client
 * refetches its views over REST from the cursors it holds.
 */
export const EventFrame = Type.Object(
  {
    type: Type.Literal("event"),
    seq: Type.Integer({ minimum: 1, description: "event frame number within this connection, from 1" }),
    event: FactoryEvent,
  },
  { $id: "EventFrame", additionalProperties: false },
);
export type EventFrame = Static<typeof EventFrame>;

/**
 * The server dropped events for a slow client (its outbound buffer or queue
 * hit the bound) and is telling it to refetch: `lastSeq` is the last event
 * frame `seq` that was delivered before the drop. Events published while a
 * resync is pending are dropped too; normal delivery resumes after this frame.
 */
export const EventResync = Type.Object(
  {
    type: Type.Literal("resync"),
    lastSeq: Type.Integer({ minimum: 0, description: "the last event frame seq delivered before the drop" }),
  },
  { $id: "EventResync", additionalProperties: false },
);
export type EventResync = Static<typeof EventResync>;

/** A refused or malformed frame; a connection is closed after an auth error. */
export const EventServerError = Type.Object(
  { type: Type.Literal("error"), code: Type.String(), message: Type.String() },
  { $id: "EventServerError", additionalProperties: false },
);
export type EventServerError = Static<typeof EventServerError>;

/** Every frame the server may send. */
export const EventServerMessage = Type.Union(
  [EventAuthOk, EventSubscribed, EventUnsubscribed, EventFrame, EventResync, EventServerError],
  { $id: "EventServerMessage" },
);
export type EventServerMessage = Static<typeof EventServerMessage>;

// ---------------------------------------------------------------------------
// Providers, model metadata and Provider limits
// ---------------------------------------------------------------------------

/**
 * What kind of Provider a record describes:
 * - `catalog`: a Provider of pi-ai's model catalog (anthropic, openrouter,
 *   opencode, ...), configured with an API key;
 * - `custom`: an OpenAI-compatible endpoint, configured with a base URL, an
 *   API key and its model ids;
 * - `faux`: the built-in scripted Provider of tests and demos, which needs no
 *   key and whose turns come from `PAT_A_MAT_FAUX_SCRIPT`. It is seeded by the
 *   daemon and cannot be created or deleted through the API.
 */
export const ProviderKind = Type.Union(
  [Type.Literal("catalog"), Type.Literal("custom"), Type.Literal("faux")],
  { $id: "ProviderKind" },
);
export type ProviderKind = Static<typeof ProviderKind>;

/** A Provider id: the part of a model string before the `/`. */
export const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const ProviderId = Type.String({
  pattern: PROVIDER_ID_PATTERN.source,
  description: "the Provider's id, e.g. `anthropic` or `local-llama`",
  $id: "ProviderId",
});

/** A model id inside one Provider: the part of a model string after the `/`. */
export const ModelId = Type.String({
  minLength: 1,
  maxLength: 200,
  pattern: "^[^\\s/]+$",
  description: "the model's id, e.g. `claude-fable-5`",
  $id: "ModelId",
});

/**
 * A model's price, in US dollars per million tokens, as pi-ai's catalog
 * states it. Ticket 13 uses these to estimate what a Session costs.
 */
export const ModelPricing = Type.Object(
  {
    input: Type.Number({ minimum: 0 }),
    output: Type.Number({ minimum: 0 }),
    cacheRead: Type.Number({ minimum: 0 }),
    cacheWrite: Type.Number({ minimum: 0 }),
  },
  { $id: "ModelPricing", additionalProperties: false },
);
export type ModelPricing = Static<typeof ModelPricing>;

/** The metadata fields of a model the Operator can pin. */
export const MODEL_METADATA_FIELDS = ["name", "contextWindow", "maxTokens", "reasoningLevels", "cost"] as const;

/**
 * What the Operator may change about one model. `null` clears an override and
 * hands the field back to the discovered value.
 */
export const ModelMetadataPatch = Type.Object(
  {
    name: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
    contextWindow: Type.Optional(Type.Union([Type.Integer({ minimum: 1 }), Type.Null()])),
    maxTokens: Type.Optional(Type.Union([Type.Integer({ minimum: 1 }), Type.Null()])),
    reasoningLevels: Type.Optional(
      Type.Union([
        Type.Array(Type.String({ minLength: 1 }), { description: "the reasoning levels the model supports, e.g. `low`" }),
        Type.Null(),
      ]),
    ),
    cost: Type.Optional(Type.Union([ModelPricing, Type.Null()])),
  },
  { $id: "ModelMetadataPatch", additionalProperties: false },
);
export type ModelMetadataPatch = Static<typeof ModelMetadataPatch>;

/**
 * One model of a Provider: its context window, its output cap, its reasoning
 * levels and its price. Values come from discovery (pi-ai's catalog, or a
 * custom endpoint's model list) unless the Operator pinned them; `overrides`
 * names the fields the Operator pinned, so the Dashboard can say which values
 * are theirs. `null` means the value is unknown.
 */
export const ModelMetadata = Type.Object(
  {
    id: ModelId,
    name: Type.Union([Type.String(), Type.Null()]),
    contextWindow: Type.Union([Type.Integer(), Type.Null()]),
    maxTokens: Type.Union([Type.Integer(), Type.Null()]),
    reasoningLevels: Type.Array(Type.String(), {
      description: "the reasoning levels the model supports; empty when it does not reason",
    }),
    cost: Type.Union([ModelPricing, Type.Null()], { description: "price per million tokens, when known" }),
    overrides: Type.Array(Type.String({ description: "a pinned field name" })),
  },
  { $id: "ModelMetadata", additionalProperties: false },
);
export type ModelMetadata = Static<typeof ModelMetadata>;

/** A request budget: at most `requests` model requests per `windowMs` window. */
export const RequestBudget = Type.Object(
  {
    requests: Type.Integer({ minimum: 1, description: "how many requests one window allows" }),
    windowMs: Type.Integer({ minimum: 1, description: "the length of a window, in milliseconds" }),
  },
  { $id: "RequestBudget", additionalProperties: false },
);
export type RequestBudget = Static<typeof RequestBudget>;

/**
 * Adaptive backoff on 429 and usage-limit errors: the delay doubles with every
 * throttle and halves again after a successful request, up to `maxRetries`
 * retries per request.
 */
export const ThrottlePolicy = Type.Object(
  {
    baseMs: Type.Integer({ minimum: 0, description: "the delay of the first retry, in milliseconds" }),
    maxMs: Type.Integer({ minimum: 1, description: "the longest a single backoff may be, in milliseconds" }),
    maxRetries: Type.Integer({ minimum: 0, description: "how many times one request is retried" }),
    jitter: Type.Number({ minimum: 0, maximum: 1, description: "+-fraction the delay may vary by (0 = none)" }),
  },
  { $id: "ThrottlePolicy", additionalProperties: false },
);
export type ThrottlePolicy = Static<typeof ThrottlePolicy>;

/**
 * v1's outage retry policy, ported: transient provider and transport failures
 * are retried with exponential backoff until one outage has lasted `budgetMs`.
 * `budgetMs: 0` switches outage retries off.
 */
export const OutageRetryPolicy = Type.Object(
  {
    baseMs: Type.Integer({ minimum: 0, description: "the delay of the first retry, in milliseconds" }),
    maxMs: Type.Integer({ minimum: 1, description: "the longest a single backoff may be, in milliseconds" }),
    budgetMs: Type.Integer({ minimum: 0, description: "how long one outage is waited out before giving up" }),
    jitter: Type.Number({ minimum: 0, maximum: 1, description: "+-fraction the delay may vary by (0 = none)" }),
  },
  { $id: "OutageRetryPolicy", additionalProperties: false },
);
export type OutageRetryPolicy = Static<typeof OutageRetryPolicy>;

/** Provider limits as an Operator overrides them: absent fields keep their value. */
export const LimitOverrides = Type.Object(
  {
    concurrency: Type.Optional(
      Type.Union([Type.Integer({ minimum: 1 }), Type.Null()], {
        description: "most requests in flight at once; null = unlimited",
      }),
    ),
    requestBudget: Type.Optional(Type.Union([RequestBudget, Type.Null()], { description: "null = no budget" })),
    throttle: Type.Optional(ThrottlePolicy),
    outage: Type.Optional(OutageRetryPolicy),
  },
  { $id: "LimitOverrides", additionalProperties: false },
);
export type LimitOverrides = Static<typeof LimitOverrides>;

/**
 * The limits of a Provider: the concurrency semaphore, the request budget per
 * time window, the adaptive backoff on throttling and v1's outage retry
 * policy. `perModel` holds optional overrides, keyed by model id: a model's
 * value wins over the Provider's for that model alone. An empty override
 * (`{}`) for a model means "no override".
 */
export const ProviderLimits = Type.Object(
  {
    concurrency: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()], {
      description: "most requests in flight at once; null = unlimited",
    }),
    requestBudget: Type.Union([RequestBudget, Type.Null()], { description: "null = no budget" }),
    throttle: ThrottlePolicy,
    outage: OutageRetryPolicy,
    perModel: Type.Record(Type.String(), LimitOverrides, {
      description: "overrides per model id; a field set here wins over the Provider's value for that model",
    }),
  },
  { $id: "ProviderLimits", additionalProperties: false },
);
export type ProviderLimits = Static<typeof ProviderLimits>;

/** `PUT /api/providers/{id}/limits`: change some limits and keep the rest. */
export const ProviderLimitsRequest = Type.Object(
  {
    concurrency: Type.Optional(Type.Union([Type.Integer({ minimum: 1 }), Type.Null()])),
    requestBudget: Type.Optional(Type.Union([RequestBudget, Type.Null()])),
    throttle: Type.Optional(ThrottlePolicy),
    outage: Type.Optional(OutageRetryPolicy),
    perModel: Type.Optional(
      Type.Record(Type.String(), LimitOverrides, {
        description: "replaces the whole per-model override map; `{}` clears every override",
      }),
    ),
  },
  { $id: "ProviderLimitsRequest", additionalProperties: false },
);
export type ProviderLimitsRequest = Static<typeof ProviderLimitsRequest>;

/**
 * A configured Provider, as the API reports it. The API key is never part of
 * it: `hasKey` says whether the secrets file holds one, and `keyMask` is the
 * masked form (the last four characters of keys of eight characters or more,
 * `••••` otherwise).
 */
export const Provider = Type.Object(
  {
    id: ProviderId,
    name: Type.String(),
    kind: ProviderKind,
    /** The endpoint, for a custom Provider; the catalog's own URL for a catalog Provider; null for faux. */
    baseUrl: Type.Union([Type.String(), Type.Null()]),
    /** The pi-ai API the Provider's models are called through, e.g. `anthropic-messages`. */
    api: Type.Union([Type.String(), Type.Null()]),
    models: Type.Array(ModelMetadata, { description: "every model of the Provider, by model id" }),
    limits: ProviderLimits,
    hasKey: Type.Boolean({ description: "true when the secrets file holds an API key for the Provider" }),
    keyMask: Type.Union([Type.String(), Type.Null()], {
      description: "the masked form of the key, or null when the Provider has none",
    }),
    builtIn: Type.Boolean({ description: "true for the built-in faux Provider, which cannot be deleted" }),
    createdAt: Type.String({ format: "date-time" }),
    updatedAt: Type.String({ format: "date-time" }),
  },
  { $id: "Provider", additionalProperties: false },
);
export type Provider = Static<typeof Provider>;

/** `GET /api/providers`. */
export const ProviderListResponse = Type.Object(
  { providers: Type.Array(Provider) },
  { $id: "ProviderListResponse", additionalProperties: false },
);
export type ProviderListResponse = Static<typeof ProviderListResponse>;

/**
 * `POST /api/providers`: add a Provider.
 *
 * A catalog Provider takes the id of a pi-ai catalog Provider
 * (`GET /api/providers/catalog` lists them) and its API key. A custom
 * Provider takes an id of the Operator's choosing, a base URL and either the
 * model ids typed by hand or `discoverModels: true`, which asks the endpoint
 * for its model list (`GET <baseUrl>/models`).
 */
export const CreateProviderRequest = Type.Object(
  {
    kind: Type.Union([Type.Literal("catalog"), Type.Literal("custom")]),
    id: ProviderId,
    name: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
    baseUrl: Type.Optional(Type.String({ minLength: 1, maxLength: 2000 })),
    apiKey: Type.Optional(Type.String({ minLength: 1, maxLength: 10000 })),
    models: Type.Optional(Type.Array(ModelId, { maxItems: 500 })),
    discoverModels: Type.Optional(Type.Boolean()),
  },
  { $id: "CreateProviderRequest", additionalProperties: false },
);
export type CreateProviderRequest = Static<typeof CreateProviderRequest>;

/** `PATCH /api/providers/{id}`: rename a Provider or point a custom one somewhere else. */
export const UpdateProviderRequest = Type.Object(
  {
    name: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
    baseUrl: Type.Optional(Type.String({ minLength: 1, maxLength: 2000 })),
  },
  { $id: "UpdateProviderRequest", additionalProperties: false },
);
export type UpdateProviderRequest = Static<typeof UpdateProviderRequest>;

/**
 * `PUT /api/providers/{id}/key`: set the API key. The key is written to the
 * owner-only secrets file and is never returned — the response is the
 * `Provider`, with `hasKey` and the new `keyMask`.
 */
export const SetProviderKeyRequest = Type.Object(
  { apiKey: Type.String({ minLength: 1, maxLength: 10000 }) },
  { $id: "SetProviderKeyRequest", additionalProperties: false },
);
export type SetProviderKeyRequest = Static<typeof SetProviderKeyRequest>;

/** One Provider the Factory can add from pi-ai's catalog. */
export const CatalogProviderSummary = Type.Object(
  {
    id: Type.String(),
    name: Type.String(),
    baseUrl: Type.Union([Type.String(), Type.Null()]),
    modelCount: Type.Integer({ minimum: 0 }),
    /** True when the Factory already has a record for this Provider. */
    configured: Type.Boolean(),
  },
  { $id: "CatalogProviderSummary", additionalProperties: false },
);
export type CatalogProviderSummary = Static<typeof CatalogProviderSummary>;

/** `GET /api/providers/catalog`: the Providers this build can add from pi-ai's catalog. */
export const CatalogProviderListResponse = Type.Object(
  { providers: Type.Array(CatalogProviderSummary) },
  { $id: "CatalogProviderListResponse", additionalProperties: false },
);
export type CatalogProviderListResponse = Static<typeof CatalogProviderListResponse>;

/** One catalog Provider with its models' metadata. */
export const CatalogProvider = Type.Object(
  {
    id: Type.String(),
    name: Type.String(),
    baseUrl: Type.Union([Type.String(), Type.Null()]),
    models: Type.Array(ModelMetadata),
  },
  { $id: "CatalogProvider", additionalProperties: false },
);
export type CatalogProvider = Static<typeof CatalogProvider>;

/** `POST /api/providers/{id}/discover`: what a custom endpoint's model list gave. */
export const DiscoverModelsResponse = Type.Object(
  {
    provider: Provider,
    /** The model ids the endpoint returned, in the order it gave them. */
    discovered: Type.Array(ModelId),
    /** How many models the Provider has that the endpoint did not mention. */
    kept: Type.Integer({ minimum: 0, description: "models the Provider already had and the endpoint did not list" }),
  },
  { $id: "DiscoverModelsResponse", additionalProperties: false },
);
export type DiscoverModelsResponse = Static<typeof DiscoverModelsResponse>;

// ---------------------------------------------------------------------------
// Disk and retention (ticket 14)
// ---------------------------------------------------------------------------



/** One category of disk use: its name and what it holds right now. */
export const StorageBreakdown = Type.Object(
  {
    name: Type.String({ description: "the category, e.g. `layers`, `transcripts`, `caches`, `uploads`" }),
    bytes: Type.Integer({ minimum: 0, description: "apparent bytes of file contents and symlink targets" }),
    diskBytes: Type.Integer({ minimum: 0, description: "allocated bytes (st_blocks × 512), directories included" }),
  },
  { $id: "StorageBreakdown", additionalProperties: false },
);
export type StorageBreakdown = Static<typeof StorageBreakdown>;

/** One Layer of a Session's Sandbox store, measured on disk now. */
export const LayerStorage = Type.Object(
  {
    id: Type.String({ description: "the Layer id, e.g. `L0002`" }),
    kind: Type.Union([Type.Literal("base"), Type.Literal("checkpoint"), Type.Literal("flattened")]),
    inStack: Type.Boolean({ description: "true when the Layer is part of the Sandbox stack now (else a Checkpoint not integrated)" }),
    bytes: Type.Integer({ minimum: 0 }),
    diskBytes: Type.Integer({ minimum: 0 }),
    entries: Type.Integer({ minimum: 0, description: "files and directories in the Layer's tree" }),
  },
  { $id: "LayerStorage", additionalProperties: false },
);
export type LayerStorage = Static<typeof LayerStorage>;

/**
 * `GET /api/sessions/{id}/storage`, and one row of `GET /api/storage`: what
 * one Session uses on disk: every category under
 * `<data dir>/sessions/<sessionId>/` and each of its Sandbox Layers. A Session
 * with no directory any more (never ran, or purged) is all zeros.
 */
export const SessionStorage = Type.Object(
  {
    sessionId: Type.String(),
    archived: Type.Boolean({ description: "true when the Session is archived: its Layers, caches and scratch are gone" }),
    measuredAt: Type.String({ format: "date-time", description: "when the numbers were measured: they are reused for a short while" }),
    totalBytes: Type.Integer({ minimum: 0, description: "apparent bytes of the whole Session directory" }),
    totalDiskBytes: Type.Integer({ minimum: 0, description: "allocated bytes of the whole Session directory" }),
    categories: Type.Array(StorageBreakdown, {
      description: "one entry per category, in a fixed order, zeros included",
    }),
    layers: Type.Array(LayerStorage, { description: "each Layer of the Sandbox store, by Layer id" }),
  },
  { $id: "SessionStorage", additionalProperties: false },
);
export type SessionStorage = Static<typeof SessionStorage>;

/**
 * `GET /api/storage`: free space on the data filesystem, the disk guard's
 * state, what the Factory's data directory holds and what each Session and its
 * Layers use (ticket 14).
 *
 * `filesystem` is the filesystem the data directory lives on: `freeBytes` is
 * what is available to this user and `totalBytes` its whole size.
 */
export const StorageReport = Type.Object(
  {
    filesystem: Type.Object(
      {
        path: Type.String({ description: "the path measured: the data directory" }),
        freeBytes: Type.Integer({ minimum: 0 }),
        totalBytes: Type.Integer({ minimum: 0 }),
        usedBytes: Type.Integer({ minimum: 0, description: "totalBytes - freeBytes" }),
      },
      { additionalProperties: false },
    ),
    guard: Type.Object(
      {
        active: Type.Boolean({
          description:
            "true while the disk guard is active: free space crossed below the threshold and every non-terminal " +
            "Session was paused. Cleared when free space recovers; nothing is resumed by the guard",
        }),
        thresholdBytes: Type.Integer({ minimum: 0, description: "the threshold in force (`diskGuardFreeBytes`)" }),
        activatedAt: Type.Union([Type.String({ format: "date-time" }), Type.Null()], {
          description: "when the guard became active; null while it is not",
        }),
      },
      { additionalProperties: false },
    ),
    factory: Type.Object(
      {
        totalBytes: Type.Integer({ minimum: 0 }),
        totalDiskBytes: Type.Integer({ minimum: 0 }),
        categories: Type.Array(StorageBreakdown, {
          description: "every Session directory, the Skill library, helper copies, uploads, Environments and the database",
        }),
      },
      { additionalProperties: false },
    ),
    sessions: Type.Array(SessionStorage, {
      description: "every Session the Factory knows (archived ones included), newest first, and any leftover directory",
    }),
  },
  { $id: "StorageReport", additionalProperties: false },
);
export type StorageReport = Static<typeof StorageReport>;

/**
 * One git repository inside a Sandbox and the hazards it holds (ticket 14):
 *
 * - `uncommitted`: `git status --porcelain` lines (modified, staged and untracked paths);
 * - `unpushedCommits`: hashes of commits no remote has;
 * - `localOnlyBranches`: local branches with no remote branch of the same name;
 * - `stashes`: `git stash list` entries.
 */
export const GitRepoHazards = Type.Object(
  {
    path: Type.String({ description: "the repository's path inside the Sandbox; `\"\"` for the Sandbox root" }),
    uncommitted: Type.Array(Type.String()),
    unpushedCommits: Type.Array(Type.String()),
    localOnlyBranches: Type.Array(Type.String()),
    stashes: Type.Array(Type.String()),
    hasHazards: Type.Boolean(),
  },
  { $id: "GitRepoHazards", additionalProperties: false },
);
export type GitRepoHazards = Static<typeof GitRepoHazards>;

/** `GET /api/sessions/{id}/hazards`: the git hazard scan of every repository in the Session's Sandbox. */
export const GitHazardReport = Type.Object(
  {
    repos: Type.Array(GitRepoHazards, { description: "every repository found, sorted by path (empty when there is nothing to scan)" }),
    hasHazards: Type.Boolean(),
  },
  { $id: "GitHazardReport", additionalProperties: false },
);
export type GitHazardReport = Static<typeof GitHazardReport>;

/**
 * `POST /api/sessions/{id}/archive`, `/delete` and `/purge` take no fields
 * (like `/pause`, `/resume` and `/abort`): an empty body is fine.
 */

/**
 * A **Tombstone** (ticket 14): the small record a **delete** keeps of a
 * Session — what it was, when, how it ended, what it used and its PR links.
 * The Session's transcripts and Plans are gone; its usage records stay, so
 * `GET /api/usage` still counts them.
 *
 * `project` is the Project the Session was launched in (ticket 30) and is null
 * outside any Project; `prLinks` are the pull request URLs the Session's
 * Agents were bound to (ticket 31) and is empty when the Session never watched
 * one.
 */
export const Tombstone = Type.Object(
  {
    sessionId: Type.String({ description: "the id the Session had" }),
    workflow: WorkflowName,
    model: Type.String(),
    title: Type.String({
      description: "the Session's title: the first line of its prompt, at most 120 characters",
    }),
    project: Type.Union([Type.String(), Type.Null()], {
      description: "the Project the Session belonged to (ticket 30); null when it was launched outside any Project",
    }),
    createdAt: Type.String({ format: "date-time", description: "when the Session was launched" }),
    finishedAt: Type.Union([Type.String({ format: "date-time" }), Type.Null()], {
      description: "when the Session reached its terminal status",
    }),
    archivedAt: Type.Union([Type.String({ format: "date-time" }), Type.Null()], {
      description: "when the Session was archived before it was deleted; null when it never was",
    }),
    deletedAt: Type.String({ format: "date-time", description: "when the Session was deleted" }),
    outcome: Type.Object(
      {
        status: SessionStatus,
        error: Type.Union([Type.String(), Type.Null()], {
          description: "the Session's error text when it failed; null otherwise",
        }),
      },
      { additionalProperties: false },
    ),
    usage: UsageTotals,
    prLinks: Type.Array(Type.String(), {
      description:
        "the pull request URLs the Session's Agents were bound to, merged or not (ticket 31); empty when the " +
        "Session never watched one",
    }),
  },
  { $id: "Tombstone", additionalProperties: false },
);
export type Tombstone = Static<typeof Tombstone>;

/** `GET /api/tombstones`: every Tombstone, most recently deleted first. */
export const TombstoneListResponse = Type.Object(
  { tombstones: Type.Array(Tombstone) },
  { $id: "TombstoneListResponse", additionalProperties: false },
);
export type TombstoneListResponse = Static<typeof TombstoneListResponse>;

/** `POST /api/sessions/{id}/purge`: what purging a Session removed (ticket 14). */
export const PurgeResponse = Type.Object(
  {
    sessionId: Type.String(),
    /** The things that were found and removed, e.g. `session`, `tombstone`, `files`, `usageRecords`. */
    removed: Type.Array(Type.String()),
    usageRecordsRemoved: Type.Integer({ minimum: 0, description: "usage records deleted: they leave `GET /api/usage`" }),
    bytesFreed: Type.Integer({ minimum: 0, description: "apparent bytes of the Session directory that was removed" }),
  },
  { $id: "PurgeResponse", additionalProperties: false },
);
export type PurgeResponse = Static<typeof PurgeResponse>;


// ---------------------------------------------------------------------------
// First-run setup (ticket 17)
// ---------------------------------------------------------------------------

/** One check of the Podman check: what was found, and what to do about it when it failed. */
export const SetupCheck = Type.Object(
  {
    name: Type.String({ description: "the check: podman, rootless, subuid, fuse, storage or limits (on macOS: platform)" }),
    ok: Type.Boolean(),
    detail: Type.String({ description: "what was found, in one line" }),
    remediation: Type.String({
      description: "what the Operator can do about it; empty when the check passed",
    }),
  },
  { $id: "SetupCheck", additionalProperties: false },
);
export type SetupCheck = Static<typeof SetupCheck>;

/** The Podman check: whether rootless Podman is ready, check by check. */
export const PodmanCheckReport = Type.Object(
  {
    ok: Type.Boolean({ description: "true when every check passed" }),
    binary: Type.String({ description: "the binary that was run: podman, or $PAT_A_MAT_PODMAN when it is set" }),
    version: Type.Union([Type.String(), Type.Null()], {
      description: "the version the binary reported, or null when it did not run",
    }),
    checks: Type.Array(SetupCheck),
  },
  { $id: "PodmanCheckReport", additionalProperties: false },
);
export type PodmanCheckReport = Static<typeof PodmanCheckReport>;

/** The ids of the setup steps. */
export const SetupStepId = Type.Union(
  [Type.Literal("podman"), Type.Literal("provider"), Type.Literal("environment"), Type.Literal("git-identity")],
  { $id: "SetupStepId" },
);
export type SetupStepId = Static<typeof SetupStepId>;

/** One step of the first-run setup. */
export const SetupStep = Type.Object(
  {
    id: SetupStepId,
    title: Type.String(),
    done: Type.Boolean(),
    optional: Type.Boolean({ description: "true for a step that need not be done (git-identity: a Factory runs without one)" }),
    detail: Type.String({ description: "what the step found, or what still has to be done (where to add a Git identity)" }),
  },
  { $id: "SetupStep", additionalProperties: false },
);
export type SetupStep = Static<typeof SetupStep>;

/**
 * `GET /api/setup`: the first-run setup state. `needed` is true while the
 * Dashboard should show the setup flow: no setup was completed and the data
 * directory is not already configured (a Provider with a key and a built
 * Environment).
 */
export const SetupStatus = Type.Object(
  {
    needed: Type.Boolean({ description: "true while the Dashboard should show the setup flow" }),
    completedAt: Type.Union([Type.String({ format: "date-time" }), Type.Null()], {
      description: "when the Operator finished or skipped the flow; null before that",
    }),
    skipped: Type.Boolean({ description: "true when the Operator finished the flow without doing every step" }),
    podmanOk: Type.Union([Type.Boolean(), Type.Null()], {
      description: "whether the Podman check passed when the flow was completed; null before that",
    }),
    podman: PodmanCheckReport,
    steps: Type.Array(SetupStep),
    missing: Type.Array(Type.String(), { description: "the ids of the steps that are not done and not optional" }),
  },
  { $id: "SetupStatus", additionalProperties: false },
);
export type SetupStatus = Static<typeof SetupStatus>;

/** `POST /api/setup/complete`: mark the first-run setup as done (or skipped). */
export const CompleteSetupRequest = Type.Object(
  {
    skipped: Type.Optional(
      Type.Boolean({ description: "true when the Operator skipped the flow instead of finishing it" }),
    ),
  },
  { $id: "CompleteSetupRequest", additionalProperties: false },
);
export type CompleteSetupRequest = Static<typeof CompleteSetupRequest>;
