/**
 * The Dashboard's client for the daemon API.
 *
 * The API token is entered once in the page and kept in `localStorage`. It is
 * never put in a URL: every request carries it as an `Authorization: Bearer`
 * header. (Ticket 11 turns this into the real Dashboard, with a WebSocket
 * instead of polling; the token handling stays the same.)
 */

const TOKEN_KEY = "pat-a-mat.token";

export interface Health {
  status: "ok";
  name: string;
  version: string;
  startedAt: string;
  uptimeSeconds: number;
}

export interface ApiError {
  error: { code: string; message: string };
}

/**
 * Why a Session is paused (ticket 15). Only a Factory-imposed pause blocks it;
 * `token_budget` and `review_limit` come with ticket 22.
 */
export type PauseReason = "operator" | "disk_guard" | "token_budget" | "review_limit" | "provider_unavailable" | "agent_stuck";

/**
 * A Session's tree limits (ticket 22): `null` is unlimited. The daemon's
 * defaults are 6 for `maxDepth`, 16 for `maxConcurrentActiveAgents`, and no
 * cap on `maxTotalSpawned` or `maxReviewRejections`.
 */
export interface SessionLimits {
  maxDepth: number | null;
  maxConcurrentActiveAgents: number | null;
  maxTotalSpawned: number | null;
  maxReviewRejections: number | null;
}

/** `POST /api/sessions`'s `limits`: every field optional (absent = the daemon's default), `null` = unlimited. */
export interface SessionLimitsRequest {
  maxDepth?: number | null;
  maxConcurrentActiveAgents?: number | null;
  maxTotalSpawned?: number | null;
  maxReviewRejections?: number | null;
}

export type SessionStatus =
  | "worker_working"
  | "reviewer_reviewing"
  | "reviewer_skill_review"
  // The planned one-shot Workflow's own states (ticket 19).
  | "worker_planning"
  | "reviewer_plan_review"
  | "worker_task"
  | "reviewer_task_review"
  | "reviewer_amendment_review"
  // The multi-task Workflow's own state (ticket 20): its read-only
  // orchestrator delegating to Subagents; it shares `reviewer_reviewing`.
  | "orchestrator_working"
  // The epic-issue Workflow's own states (ticket 33): the worker implements one
  // issue of an epic, its reviewer accepts the work, the worker opens its pull
  // request and waits for the human to merge it.
  | "issue_working"
  | "issue_reviewing"
  | "issue_pull_request"
  // The planner Workflow's own states (ticket 32): the planner collects the
  // issue set, the reviewer decides it, the planner creates the approved issues.
  | "planner_planning"
  | "reviewer_issue_review"
  | "planner_creating"
  | "awaiting_final_approval"
  | "completed"
  | "failed"
  | "aborted";

/** The status of one task of a Plan (ticket 19). */
export type PlanTaskStatus = "pending" | "in_progress" | "done" | "removed";

/** The status of a Plan as a whole (ticket 19). */
export type PlanStatus = "draft" | "in_review" | "changes_requested" | "approved";

/** One task of a Session's Plan (ticket 19). */
export interface PlanTask {
  id: string;
  title: string;
  description: string;
  acceptanceCriteria: string[];
  status: PlanTaskStatus;
}

/** A Session's Plan (ticket 19): the ordered list of tasks with a status per task. */
export interface Plan {
  version: number;
  status: PlanStatus;
  title: string;
  summary: string;
  tasks: PlanTask[];
}

/**
 * The status of an issue set as a whole (ticket 32): `draft` while the planner
 * collects it, `in_review` with the reviewer, `changes_requested`, `approved`
 * (the planner may create the issues) or `created` (every issue exists).
 */
export type IssueSetStatus = "draft" | "in_review" | "changes_requested" | "approved" | "created";

/**
 * One issue of an epic (ticket 33), as the Factory read it from GitHub at
 * launch: its words, and its `blocked_by` edges — the blockers of the epic
 * (`blockedBy`), the blockers outside it (`externalBlockers`, which no run can
 * merge) and whether it sits in a dependency cycle (`inCycle`).
 */
export interface EpicIssue {
  number: number;
  title: string;
  url: string;
  author: string;
  labels: string[];
  body: string;
  blockedBy: number[];
  externalBlockers: number[];
  inCycle: boolean;
}

/** The issue graph of an epic run (ticket 33): `Session.epic`. */
export interface Epic {
  slug: string;
  label: string;
  owner: string;
  repo: string;
  issues: EpicIssue[];
}

/** One issue of an issue set (ticket 32): a tracer-bullet slice with its edges. */
export interface IssueSetIssue {
  id: string;
  title: string;
  description: string;
  acceptanceCriteria: string[];
  labels: string[];
  dependsOn: string[];
  /** The issue it became on GitHub, once the planner created it. */
  created: { number: number } | null;
}

/**
 * A planner Session's issue set (ticket 32): the GitHub issues a goal becomes,
 * grouped under an epic label, with the dependency edges between them.
 */
export interface IssueSet {
  version: number;
  status: IssueSetStatus;
  epic: string;
  title: string;
  summary: string;
  issues: IssueSetIssue[];
}

/** A skill installed into a Session's read-only /skills view (ticket 10). */
export interface SessionSkill {
  name: string;
  contentHash: string;
}

/** One Slot's compaction as resolved at launch and persisted on the Session (tickets 26–27). */
export interface ResolvedCompactionBinding {
  strategy: string;
  model: string | null;
  /** The effective options of the strategy, defaults filled in (e.g. `thresholdPercent`, `oldestPercent`). */
  options: Record<string, number>;
}

/** One Slot binding as resolved at launch (ticket 18): what the Slot's Agent runs with. */
export interface ResolvedSlotBinding {
  slot: string;
  role: AgentRole;
  definition: string;
  model: string;
  environment: string;
  image: string | null;
  skills: string[];
  allowedTools: string[];
  compaction: ResolvedCompactionBinding;
}

/** One Slot's binding in a launch request (ticket 18). Omitted fields fall back to the definition and the launch. */
export interface SlotBindingRequest {
  definition: string;
  model?: string;
  environment?: string;
  skills?: string[];
  /** How this Slot compacts its context (ticket 26): a strategy, an optional compaction model and its options (ticket 27). */
  compaction?: { strategy?: string; model?: string; options?: Record<string, number> };
}

/** Whether an Agent's Container is up right now (ticket 12). */
export type ContainerState = "running" | "stopped";

/** The token counts of one request, or of a rollup (ticket 13). */
export interface UsageTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

/**
 * What a group of model requests used and what it is estimated to have cost
 * (ticket 13). `costMicros` is in micro-USD (one millionth of a US dollar);
 * `unpricedRequests` counts the requests made on a model with no price, which
 * add tokens but no cost.
 */
export interface UsageTotals {
  requests: number;
  unpricedRequests: number;
  tokens: UsageTokens;
  costMicros: number;
}

/** `GET /api/usage`: one UTC day's usage, newest day first. */
export interface UsageDayTotal extends UsageTotals {
  day: string;
}

/** `GET /api/usage`: one Provider's usage. */
export interface UsageProviderTotal extends UsageTotals {
  providerId: string;
}

/** `GET /api/usage`: one Session's usage, whether or not its record still exists. */
export interface UsageSessionTotal extends UsageTotals {
  sessionId: string;
}

/** `GET /api/usage`: one Agent's usage. */
export interface UsageAgentTotal extends UsageTotals {
  sessionId: string;
  agentId: string;
  slot: string;
}

/** `GET /api/usage`: every recorded model request, rolled up every way (ticket 13). */
export interface UsageReport {
  totals: UsageTotals;
  byDay: UsageDayTotal[];
  byProvider: UsageProviderTotal[];
  bySession: UsageSessionTotal[];
  byAgent: UsageAgentTotal[];
}

/** A Slot's Role (ticket 18): the kind of part an Agent plays. */
export type AgentRole = "worker" | "reviewer" | "orchestrator" | "planner";

export interface AgentSummary {
  id: string;
  sessionId: string;
  slot: string;
  role: AgentRole;
  model: string;
  /**
   * `queued`: the Agent wants to make a model request and a Provider limit
   * holds it back. `waiting`: it called the `wait` control tool and is asleep
   * on the event bus (ticket 25) — no tokens, no Provider slot.
   */
  status: "idle" | "queued" | "waiting" | "working" | "done" | "failed";
  /**
   * `running` while a Container for the Agent is there; `stopped` when it is
   * not (never started, stopped after the idle grace period, or removed).
   */
  container: ContainerState;
  /** What this Agent's model requests used and are estimated to have cost (ticket 13). */
  usage: UsageTotals;
  createdAt: string;
  updatedAt: string;
}

export interface Session {
  id: string;
  workflow: string;
  prompt: string;
  model: string;
  /** The Project the Session was launched in (ticket 30); null outside any. */
  project: string | null;
  /** The Git identity the Session's Agents act as (ticket 30); null when it has none. */
  identity: string | null;
  autoApproveFinal: boolean;
  status: SessionStatus;
  /** True while the Session is paused: no new model requests until it is resumed. */
  paused: boolean;
  /**
   * Why the Session is paused (ticket 15): `operator` when the Operator paused
   * it, `disk_guard` when the disk guard did; null while it is not paused. A
   * pause the Factory imposed is what makes a Session **blocked**.
   */
  pauseReason: PauseReason | null;
  /** What exactly made the Factory pause the Session, e.g. the Provider's own error. */
  pauseDetail: string | null;
  /**
   * The email addresses this Session's notifications go to (ticket 15): the
   * list given at launch, or the Operator's address when the launch named
   * none. Empty when no Operator address was configured.
   */
  recipients: string[];
  /**
   * True once the Session was archived (ticket 14): its Layers, caches and
   * scratch are gone; its transcripts, Plans, reports and statistics stay and
   * its record is read-only.
   */
  archived: boolean;
  /** When it was archived; null while it has not been. */
  archivedAt: string | null;
  /** When it reached its terminal status (completed, failed or aborted); null while it runs. */
  finishedAt: string | null;
  /** The Environment the Session runs in. */
  environment: string;
  /** The image reference the Session runs in. */
  image: string | null;
  /** The Secrets granted to the Session, by name. Never their values. */
  secrets: string[];
  /** The skills installed into the Session's /skills view (ticket 10). */
  skills: SessionSkill[];
  error: string | null;
  /** What every model request of the Session used and is estimated to have cost (ticket 13). */
  usage: UsageTotals;
  createdAt: string;
  updatedAt: string;
  /** The per-Slot bindings the Session was launched with (ticket 18), in Slot order. */
  bindings: ResolvedSlotBinding[];
  /**
   * The Plan of a planned one-shot Session (ticket 19), with a status per
   * task; null for a Workflow with no Plan (one-shot) and until the worker's
   * first `begin_plan`.
   */
  plan: Plan | null;
  /**
   * The issue set of a planner Session (ticket 32); null for a Workflow that
   * has none and until the planner's first `begin_issue_set`.
   */
  issueSet: IssueSet | null;
  /** The issue graph of an epic run (ticket 33), read from GitHub at launch; null for every other Session. */
  epic: Epic | null;
  /** The Tiers defined at launch (ticket 20). */
  tiers: Tier[];
  /**
   * The effective options of the Session's Workflow (ticket 21), by name: the
   * Workflow's declared defaults with the launch's values applied
   * (`orchestratorWrites` is the multi-task Workflow's option).
   */
  options: Record<string, boolean>;
  /** The Session's effective tree limits (ticket 22): `null` is unlimited. */
  limits: SessionLimits;
  /**
   * The Session's token budget in tokens (ticket 22), or null for no budget.
   * When the Session's usage reaches it the Factory pauses the Session
   * (`pauseReason` `token_budget`); `setTokenBudget` raises it.
   */
  tokenBudget: number | null;
  /** Every Subagent of the Session (ticket 20), in proposal order; `parent` links them into a tree. */
  subagents: Subagent[];
  /** The Agents of the Session's own Slots, in Slot order. */
  agents: AgentSummary[];
}

// ---------------------------------------------------------------------------
// Tiers and Subagents (ticket 20)
// ---------------------------------------------------------------------------

/** One Slot's binding inside a Tier: every field is optional and replaces what the Session's binding gave. */
export interface TierSlotBinding {
  definition?: string;
  model?: string;
  environment?: string;
  skills?: string[];
}

/** A Tier (ticket 20): a named alternative set of Slot bindings, defined at launch. */
export interface Tier {
  name: string;
  bindings: Record<string, TierSlotBinding>;
}

/** The accepted result a Subagent handed back to its parent. */
export interface SubagentResult {
  summary: string;
  report: string;
  artifacts: string[];
}

/** Whether a Subagent's Checkpoints made it into the Sandbox stack (ticket 20). */
export type SubagentIntegration = "none" | "applied" | "conflict";

/** One Subagent (ticket 20): a child Workflow run the orchestrator proposed inside the Session. */
export interface Subagent {
  /** Deterministic id: `sa-1` for the root's first child, `sa-1-1` for the first child of `sa-1`. */
  id: string;
  /** The parent Subagent's id; null when the Session's own orchestrator proposed it. */
  parent: string | null;
  /** 1 for a child of the Session's own orchestrator. */
  depth: number;
  workflow: string;
  brief: string;
  tier: string | null;
  /** The child Workflow's state id while it runs; `completed`, `failed` or `aborted` when it ends. */
  status: SessionStatus;
  result: SubagentResult | null;
  verdict: string | null;
  integration: SubagentIntegration;
  conflictPaths: string[];
  error: string | null;
  checkpoints: string[];
  plan: Plan | null;
  bindings: ResolvedSlotBinding[];
  /** The Subagent's own Agents: their `slot` is the Agent id `<subagentId>.<slot>`. */
  agents: AgentSummary[];
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Agent definitions and Workflows (ticket 18)
// ---------------------------------------------------------------------------

/** One Agent definition: a Markdown file with frontmatter, editable in the Dashboard. */
export interface AgentDefinition {
  id: string;
  name: string;
  role: AgentRole;
  skills: string[];
  /** The generic tools the Agent gets; the Workflow's control tools are added by the engine. */
  allowedTools: string[];
  model: string | null;
  environment: string | null;
  /** The Agent's system prompt (the Markdown body). */
  body: string;
  bundled: boolean;
  createdAt: string;
  updatedAt: string;
}

/** A definition file that cannot be read or parsed: the file (relative to the data directory) and why. */
export interface AgentDefinitionProblem {
  file: string;
  message: string;
}

/** `GET /api/agent-definitions`: every readable definition, and every unreadable file. */
export interface AgentDefinitionList {
  definitions: AgentDefinition[];
  problems: AgentDefinitionProblem[];
}

/** `POST /api/agent-definitions` / `PUT /api/agent-definitions/{id}` body. */
export interface AgentDefinitionInput {
  id?: string;
  name: string;
  role: AgentRole;
  skills?: string[];
  allowedTools?: string[];
  model?: string | null;
  environment?: string | null;
  body: string;
}

/** One Slot of a Workflow, as `GET /api/workflows` reports it. */
export interface WorkflowSlotInfo {
  id: string;
  role: AgentRole;
  name: string;
}

/** One Workflow this build runs, with the Slots a launch must bind. */
/** One Workflow option a launch may set (ticket 21). */
export interface WorkflowOptionInfo {
  name: string;
  type: "boolean";
  default: boolean;
  description: string;
  /** The Slots whose Overlay the option changes, when it changes any. */
  slots: string[];
}

export interface WorkflowInfo {
  name: string;
  title: string;
  slots: WorkflowSlotInfo[];
  defaultBindings: Record<string, string>;
  /** The options a launch may set for this Workflow (ticket 21); empty when it declares none. */
  options: WorkflowOptionInfo[];
}

export interface TranscriptEntry {
  seq: number;
  id: string;
  at: string;
  sessionId: string;
  agentId: string;
  slot: string;
  role: "system" | "user" | "assistant" | "toolResult";
  /** `operator`: a human message the Operator sent to this Agent (ticket 12). */
  source: "system-prompt" | "factory" | "operator" | "agent" | "tool";
  purpose?:
    | "task"
    | "review"
    | "changes-requested"
    | "nudge"
    | "skill-review"
    | "skill-approved"
    | "skill-rejected"
    | "human"
    | "plan"
    | "plan-review"
    | "task-review"
    | "amendment-review"
    | "subagent-result"
    | "job-completed"
    | "wait-wake"
    | "subagent-spawned"
    | "handoff-note"
    | "handoff-state"
    | "handoff-continue"
    | "issues"
    | "issue-review"
    | "issue-creation";
  /** For an `operator` message: the id of the human message it carries. */
  humanMessageId?: string;
  /** For the three messages a `handoff-restart` Compaction inserts (ticket 29): the handoff they belong to. */
  handoffId?: string;
  message: unknown;
}

/**
 * One page of an Agent's transcript (ticket 11). `nextCursor` is the `after`
 * cursor of the next newer page (null at the newest entry); `prevCursor` is the
 * `before` cursor of the next older page (null at entry 1). A page never holds
 * more than the server's page cap, whatever `limit` it asked for.
 */
export interface TranscriptPage {
  agentId: string;
  slot: string;
  entries: TranscriptEntry[];
  nextCursor: string | null;
  prevCursor: string | null;
  hasMore: boolean;
  hasOlder: boolean;
  /** 0-based index of `entries[0]` in the whole transcript; null when the page is empty. */
  index: number | null;
  total: number;
  lastSeq: number;
}

// ---------------------------------------------------------------------------
// Live events over the one WebSocket (`/api/events`, ticket 11)
// ---------------------------------------------------------------------------

/** What a Dashboard client subscribes to on the WebSocket: one subscription per view. */
export type EventView =
  | { kind: "overview" }
  | { kind: "inbox" }
  | { kind: "session"; sessionId: string }
  | { kind: "transcript"; sessionId: string; slot: string };

/** A Session changed: status, pause, Agents, error, Secrets grant or skills. */
export interface SessionEvent {
  kind: "session";
  session: Session;
}

/** A finalized entry was appended to an Agent's transcript. */
export interface TranscriptEntryEvent {
  kind: "transcript.entry";
  sessionId: string;
  slot: string;
  entry: TranscriptEntry;
}

/**
 * Partial tokens of the assistant message streaming right now — never part of
 * the JSONL transcript. `start` clears the partial text, `delta` appends to
 * `field` (`text` or `thinking`), `reset` drops it; the final message arrives
 * as a `transcript.entry` event.
 */
export interface TranscriptDeltaEvent {
  kind: "transcript.delta";
  sessionId: string;
  slot: string;
  phase: "start" | "delta" | "reset";
  field?: "text" | "thinking";
  text?: string;
}

/** An owner notice was raised (ticket 14). Delivered to every subscription. */
export interface NoticeEvent {
  kind: "notice";
  notice: OwnerNotice;
}

/** A Session's record is gone: it was deleted or purged (ticket 14). */
export interface SessionRemovedEvent {
  kind: "session.removed";
  sessionId: string;
}

/** A notification was raised (ticket 15). Delivered to every subscription. */
export interface NotificationEvent {
  kind: "notification";
  notification: Notification;
}

/** A background Job changed (ticket 24): started, ended, delivered or interrupted. */
export interface JobUpdatedEvent {
  kind: "job.updated";
  sessionId: string;
  slot: string;
  job: Job;
}

/** An Agent's context was compacted (ticket 26). */
export interface CompactionEvent {
  kind: "compaction";
  sessionId: string;
  slot: string;
  compaction: Compaction;
}

export type FactoryEvent =
  | SessionEvent
  | TranscriptEntryEvent
  | TranscriptDeltaEvent
  | JobUpdatedEvent
  | CompactionEvent
  | NoticeEvent
  | SessionRemovedEvent
  | NotificationEvent;

/** A frame the server sends on `/api/events`. */
export type EventServerFrame =
  | { type: "auth.ok" }
  | { type: "subscribed"; view: EventView }
  | { type: "unsubscribed"; view: EventView }
  | { type: "event"; seq: number; event: FactoryEvent }
  | { type: "resync"; lastSeq: number }
  | { type: "error"; code: string; message: string };

export type ProviderKind = "catalog" | "custom" | "faux";

export interface ModelPricing {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** One model of a Provider: its context window, output cap, reasoning levels and price. */
export interface ModelMetadata {
  id: string;
  name: string | null;
  contextWindow: number | null;
  maxTokens: number | null;
  reasoningLevels: string[];
  cost: ModelPricing | null;
  /** The fields the Operator pinned; the rest come from discovery. */
  overrides: string[];
}

export interface RequestBudget {
  requests: number;
  windowMs: number;
}

export interface ThrottlePolicy {
  baseMs: number;
  maxMs: number;
  maxRetries: number;
  jitter: number;
}

export interface OutageRetryPolicy {
  baseMs: number;
  maxMs: number;
  budgetMs: number;
  jitter: number;
}

export interface LimitOverrides {
  concurrency?: number | null;
  requestBudget?: RequestBudget | null;
  throttle?: ThrottlePolicy;
  outage?: OutageRetryPolicy;
}

export interface ProviderLimits {
  concurrency: number | null;
  requestBudget: RequestBudget | null;
  throttle: ThrottlePolicy;
  outage: OutageRetryPolicy;
  perModel: Record<string, LimitOverrides>;
}

/** Where a skill came from (ticket 10). */
export interface SkillSource {
  kind: "skills.sh" | "local" | "bundled";
  ref: string;
  /** skills.sh only: the skill selected inside the package. */
  skill?: string;
}

/** One skill in the Skill library. */
export interface Skill {
  name: string;
  description: string;
  source: SkillSource;
  version: string;
  contentHash: string;
  pinned: boolean;
  installedAt: string;
  updatedAt: string;
}

/** `GET /api/skills`: every skill in the library, by name. */
export async function fetchSkills(token: string, signal?: AbortSignal): Promise<Skill[]> {
  const body = await request<{ skills: Skill[] }>(token, "/api/skills", signal === undefined ? {} : { signal });
  return body.skills;
}

/** `POST /api/skills` with a local host folder. */
export async function addLocalSkill(
  token: string,
  path: string,
  options: { pin?: boolean; repin?: boolean } = {},
): Promise<Skill> {
  return await request<Skill>(token, "/api/skills", {
    method: "POST",
    body: JSON.stringify({ source: { kind: "local", path }, ...options }),
  });
}

/** `POST /api/skills` from skills.sh (the daemon runs the `skills` CLI on the host). */
export async function installSkillFromRegistry(
  token: string,
  ref: string,
  options: { skill?: string; pin?: boolean; repin?: boolean } = {},
): Promise<Skill> {
  const source: { kind: "skills.sh"; ref: string; skill?: string } = { kind: "skills.sh", ref };
  if (options.skill !== undefined && options.skill.trim() !== "") source.skill = options.skill.trim();
  return await request<Skill>(token, "/api/skills", {
    method: "POST",
    body: JSON.stringify({
      source,
      ...(options.pin === undefined ? {} : { pin: options.pin }),
      ...(options.repin === undefined ? {} : { repin: options.repin }),
    }),
  });
}

/** `PUT /api/skills/{name}/pin`: pin or unpin a skill. */
export async function pinSkill(token: string, name: string, pinned: boolean): Promise<Skill> {
  return await request<Skill>(token, `/api/skills/${encodeURIComponent(name)}/pin`, {
    method: "PUT",
    body: JSON.stringify({ pinned }),
  });
}

/** `DELETE /api/skills/{name}`: remove a skill from the library. */
export async function removeSkill(token: string, name: string): Promise<void> {
  await request<null>(token, `/api/skills/${encodeURIComponent(name)}`, { method: "DELETE" });
}

/** A configured Provider. The API key is never here — only `hasKey` and the mask. */
export interface Provider {
  id: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string | null;
  api: string | null;
  models: ModelMetadata[];
  limits: ProviderLimits;
  hasKey: boolean;
  keyMask: string | null;
  builtIn: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CatalogProviderSummary {
  id: string;
  name: string;
  baseUrl: string | null;
  modelCount: number;
  configured: boolean;
}

/**
 * A named Secret, as the API reports it. **The value is never here** — the
 * value fields of the Dashboard are write-only.
 */
export interface Secret {
  name: string;
  /** The environment variable a Session's tool execs get the value as (the name itself). */
  envVar: string;
  createdAt: string | null;
  updatedAt: string | null;
}

/** Where a new Sandbox's content comes from (ticket 07). */
export type SandboxSourceSpec =
  | { kind: "empty" }
  | { kind: "clone"; url: string; branch?: string }
  | { kind: "host-path"; path: string }
  | { kind: "archive"; upload: string };

/**
 * An Environment: a Dockerfile the Factory builds, an agent-facing description
 * that is injected into system prompts, its Cache paths and the nested-Podman
 * flag. Images are tagged by the Dockerfile's content hash.
 */
export interface Environment {
  id: string;
  name: string;
  description: string;
  dockerfile: string;
  cachePaths: string[];
  nestedPodman: boolean;
  builtIn: boolean;
  image: string | null;
  imageId: string | null;
  dockerfileHash: string;
  builtHash: string | null;
  built: boolean;
  builtAt: string | null;
  buildLog: string;
  buildError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EnvironmentChange {
  name?: string;
  dockerfile?: string;
  description?: string;
  cachePaths?: string[];
  nestedPodman?: boolean;
}

/**
 * The notification email settings (ticket 15). The SMTP **password is not
 * here**: it is the named Secret `SMTP_PASSWORD`, stored in the owner-only
 * secrets file; `hasPassword` only says whether one is stored.
 */
export interface SmtpSettings {
  enabled: boolean;
  host: string;
  port: number;
  /** True for implicit TLS (port 465); false for STARTTLS on a plain connection (port 587). */
  secure: boolean;
  username: string;
  from: string;
  /** The Operator's own address: the default Session recipient and the owner-notice recipient. */
  operatorEmail: string;
  hasPassword: boolean;
}

/** `PUT /api/settings`: the SMTP fields are all optional; an absent one keeps its value. */
export interface UpdateSmtpSettings {
  enabled?: boolean;
  host?: string;
  port?: number;
  secure?: boolean;
  username?: string;
  from?: string;
  operatorEmail?: string;
}

/** The Operator's settings: the Import roots, the idle grace period, the disk guard threshold and the SMTP settings. */
export interface Settings {
  importRoots: string[];
  /** How long an Agent must be idle before its Container is stopped (default 600 s). */
  idleGraceSeconds: number;
  /** The disk guard's free-space threshold in bytes (default 10 GiB = 10737418240; 0 disables it). */
  diskGuardFreeBytes: number;
  /** The notification email settings (ticket 15). */
  smtp: SmtpSettings;
}

/** `PUT /api/settings`: every field is optional; an absent one keeps its value. */
export interface SettingsUpdate {
  importRoots?: string[];
  idleGraceSeconds?: number;
  diskGuardFreeBytes?: number;
  smtp?: UpdateSmtpSettings;
}

/** One category of disk use (ticket 14). */
export interface StorageBreakdown {
  name: string;
  bytes: number;
  diskBytes: number;
}

/** One Layer of a Session's Sandbox store, measured now (ticket 14). */
export interface LayerStorage {
  id: string;
  kind: "base" | "checkpoint" | "flattened";
  /** True when the Layer is part of the Sandbox stack now (else a Checkpoint not integrated). */
  inStack: boolean;
  bytes: number;
  diskBytes: number;
  entries: number;
}

/** What one Session uses on disk right now (ticket 14). */
export interface SessionStorage {
  sessionId: string;
  archived: boolean;
  totalBytes: number;
  totalDiskBytes: number;
  categories: StorageBreakdown[];
  layers: LayerStorage[];
}

/** `GET /api/storage`: free space, the disk guard, the data directory and every Session (ticket 14). */
export interface StorageReport {
  filesystem: { path: string; freeBytes: number; totalBytes: number; usedBytes: number };
  guard: { active: boolean; thresholdBytes: number; activatedAt: string | null };
  factory: { totalBytes: number; totalDiskBytes: number; categories: StorageBreakdown[] };
  sessions: SessionStorage[];
}

/** One git repository inside a Sandbox and the hazards it holds (ticket 14). */
export interface GitRepoHazards {
  path: string;
  uncommitted: string[];
  unpushedCommits: string[];
  localOnlyBranches: string[];
  stashes: string[];
  hasHazards: boolean;
}

/** `GET /api/sessions/{id}/hazards`: the git hazard scan of a Session's Sandbox (ticket 14). */
export interface GitHazardReport {
  repos: GitRepoHazards[];
  hasHazards: boolean;
}

/** A Tombstone: what a deleted Session leaves behind (ticket 14). */
export interface Tombstone {
  sessionId: string;
  workflow: string;
  model: string;
  title: string;
  project: string | null;
  createdAt: string;
  finishedAt: string | null;
  archivedAt: string | null;
  deletedAt: string;
  outcome: { status: SessionStatus; error: string | null };
  usage: UsageTotals;
  prLinks: string[];
}

/** `POST /api/sessions/{id}/purge`: what purging removed (ticket 14). */
export interface PurgeResponse {
  sessionId: string;
  removed: string[];
  usageRecordsRemoved: number;
  bytesFreed: number;
}

/** An owner notice: a durable message for the Operator only (ticket 14, ticket 15's crash). */
export interface OwnerNotice {
  id: string;
  kind: "disk_guard" | "crash";
  title: string;
  message: string;
  sessionId: string | null;
  createdAt: string;
  readAt: string | null;
}

/** What a notification is about (ticket 15). */
export type NotificationKind =
  | "final_approval_needed"
  | "session_blocked"
  | "session_finished"
  | "session_failed"
  | "disk_guard"
  | "crash"
  | "pr_ready";

/** How the email for one notification went (ticket 15). */
export interface NotificationDelivery {
  status: "pending" | "sent" | "failed" | "skipped";
  recipients: string[];
  error: string | null;
  at: string | null;
}

/** One notification the Factory raised (ticket 15): its record, without the email's body. */
export interface Notification {
  id: string;
  kind: NotificationKind;
  sessionId: string | null;
  title: string;
  message: string;
  createdAt: string;
  readAt: string | null;
  delivery: NotificationDelivery;
}

/** One item of the Operator's needs-you inbox (ticket 15). Derived, never stored. */
export interface InboxItem {
  /** `approval:<sessionId>`, `blocked:<sessionId>` or `notice:<noticeId>`. */
  id: string;
  kind: "final_approval_needed" | "session_blocked" | "disk_guard" | "crash";
  sessionId: string | null;
  title: string;
  text: string;
  createdAt: string;
  /** True for an owner notice, which `POST /api/inbox/{id}/dismiss` dismisses. */
  dismissible: boolean;
}

/** `GET /api/inbox`: the open items and the count the Dashboard badges. */
export interface InboxResponse {
  items: InboxItem[];
  count: number;
}

/** What a Job is doing, or what became of it (ticket 24). */
export type JobStatus = "running" | "exited" | "failed" | "killed" | "interrupted";

/** One background Job of an Agent (ticket 24): a detached `bash` command of its Container. */
export interface Job {
  id: string;
  sessionId: string;
  slot: string;
  command: string;
  cwd: string;
  status: JobStatus;
  /** The command's exit code once it finished; null while it runs or when it was interrupted. */
  exitCode: number | null;
  startedAt: string;
  finishedAt: string | null;
  logPath: string;
  /** True once the Job's completion message reached the Agent's transcript. */
  completionDelivered: boolean;
}

/** One compaction of an Agent's context (ticket 26): what it did to the context the request carried. */
export interface Compaction {
  id: string;
  sessionId: string;
  agentId: string | null;
  slot: string;
  /** The compaction's ordinal for this Agent: 1, 2, 3 … */
  seq: number;
  at: string;
  /** Which model request of the Agent's conversation triggered it. */
  request: number;
  strategy: string;
  /** The estimate of the context before the compaction, in tokens. */
  tokensBefore: number;
  /** The estimate of what was sent instead, in tokens. */
  tokensAfter: number;
  /** The prompt budget that was exceeded. */
  budget: number;
  /** True when the result was still over the budget and the request went out anyway. */
  overBudget: boolean;
  /** The compaction model the Slot named (`<provider>/<model>`), or null when it named none. */
  compactionModel: string | null;
  /** The estimated cost of the compaction model's calls in micro-USD; null when no model was called or it was unpriced. */
  costMicros: number | null;
  usageKey: string | null;
  notes: string | null;
}

/** A human message the Operator sent to one Agent of a Session (ticket 12). */
export interface HumanMessage {
  id: string;
  sessionId: string;
  slot: string;
  text: string;
  /** `operator` (the Operator) or `github` (an `@mention` routed to a bound Agent, ticket 34). */
  origin: "operator" | "github";
  createdAt: string;
  /** When the message reached the Agent's transcript; null while it is still pending. */
  deliveredAt: string | null;
}

/** One uploaded archive, as `POST /api/uploads` answers. */
export interface UploadRecord {
  id: string;
  name: string | null;
  bytes: number;
  sha256: string;
  createdAt: string;
}

export interface ModelMetadataPatch {
  name?: string | null;
  contextWindow?: number | null;
  maxTokens?: number | null;
  reasoningLevels?: string[] | null;
  cost?: ModelPricing | null;
}

/** The token the Operator entered, or null. */
export function storedToken(): string | null {
  try {
    return window.localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function storeToken(token: string): void {
  try {
    window.localStorage.setItem(TOKEN_KEY, token);
  } catch {
    // A browser that refuses localStorage still works for this page view.
  }
}

export function forgetToken(): void {
  try {
    window.localStorage.removeItem(TOKEN_KEY);
  } catch {
    // ignore
  }
}

async function request<T>(token: string, path: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(path, { ...init, headers: { ...headers, ...(init.headers ?? {}) } });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      body !== null && typeof body === "object" && "error" in body
        ? (body as ApiError).error.message
        : `HTTP ${response.status}`;
    throw new Error(message);
  }
  return body as T;
}

/** `GET /api/providers`: every configured Provider. */
export async function fetchProviders(token: string, signal?: AbortSignal): Promise<Provider[]> {
  const body = await request<{ providers: Provider[] }>(token, "/api/providers", signal === undefined ? {} : { signal });
  return body.providers;
}

/** `GET /api/providers/catalog`: the Providers this build can add from pi-ai's catalog. */
export async function fetchCatalog(token: string, signal?: AbortSignal): Promise<CatalogProviderSummary[]> {
  const body = await request<{ providers: CatalogProviderSummary[] }>(
    token,
    "/api/providers/catalog",
    signal === undefined ? {} : { signal },
  );
  return body.providers;
}

/** `POST /api/providers`: add a catalog Provider or a custom OpenAI-compatible endpoint. */
export async function createProvider(
  token: string,
  body: {
    kind: "catalog" | "custom";
    id: string;
    name?: string;
    baseUrl?: string;
    apiKey?: string;
    models?: string[];
    discoverModels?: boolean;
  },
): Promise<Provider> {
  return await request<Provider>(token, "/api/providers", { method: "POST", body: JSON.stringify(body) });
}

/** `PATCH /api/providers/{id}`: rename a Provider or change a custom one's base URL. */
export async function updateProvider(
  token: string,
  id: string,
  body: { name?: string; baseUrl?: string },
): Promise<Provider> {
  return await request<Provider>(token, `/api/providers/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

/** `DELETE /api/providers/{id}`: delete a Provider, its models and its key. */
export async function deleteProvider(token: string, id: string): Promise<void> {
  await request<null>(token, `/api/providers/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/** `PUT /api/providers/{id}/key`: set the API key. The key never comes back. */
export async function setProviderKey(token: string, id: string, apiKey: string): Promise<Provider> {
  return await request<Provider>(token, `/api/providers/${encodeURIComponent(id)}/key`, {
    method: "PUT",
    body: JSON.stringify({ apiKey }),
  });
}

/** `DELETE /api/providers/{id}/key`: forget the API key. */
export async function deleteProviderKey(token: string, id: string): Promise<Provider> {
  return await request<Provider>(token, `/api/providers/${encodeURIComponent(id)}/key`, { method: "DELETE" });
}

/** `PUT /api/providers/{id}/limits`: change the concurrency cap, the budget or the retry policies. */
export async function setProviderLimits(token: string, id: string, body: unknown): Promise<Provider> {
  return await request<Provider>(token, `/api/providers/${encodeURIComponent(id)}/limits`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

/** `PUT /api/providers/{id}/models/{modelId}`: pin (or clear) model metadata. */
export async function putModelMetadata(
  token: string,
  id: string,
  modelId: string,
  patch: ModelMetadataPatch,
): Promise<Provider> {
  return await request<Provider>(
    token,
    `/api/providers/${encodeURIComponent(id)}/models/${encodeURIComponent(modelId)}`,
    { method: "PUT", body: JSON.stringify(patch) },
  );
}

/** `DELETE /api/providers/{id}/models/{modelId}`: drop a model from a Provider. */
export async function deleteModelMetadata(token: string, id: string, modelId: string): Promise<Provider> {
  return await request<Provider>(
    token,
    `/api/providers/${encodeURIComponent(id)}/models/${encodeURIComponent(modelId)}`,
    { method: "DELETE" },
  );
}

/** `POST /api/providers/{id}/discover`: ask a custom endpoint for its model list. */
export async function discoverModels(token: string, id: string): Promise<Provider> {
  const body = await request<{ provider: Provider }>(
    token,
    `/api/providers/${encodeURIComponent(id)}/discover`,
    { method: "POST", body: JSON.stringify({}) },
  );
  return body.provider;
}

/** Call `GET /api/health` with the token. */
export async function fetchHealth(token: string, signal?: AbortSignal): Promise<Health> {
  return await request<Health>(token, "/api/health", signal === undefined ? {} : { signal });
}

/** `GET /api/usage`: the usage report — totals overall and per day, Provider, Session and Agent (ticket 13). */
export async function fetchUsage(token: string, signal?: AbortSignal): Promise<UsageReport> {
  return await request<UsageReport>(token, "/api/usage", signal === undefined ? {} : { signal });
}

/** `GET /api/sessions`: every Session, newest first. */
export async function fetchSessions(token: string, signal?: AbortSignal): Promise<Session[]> {
  const body = await request<{ sessions: Session[] }>(token, "/api/sessions", signal === undefined ? {} : { signal });
  return body.sessions;
}

/** `GET /api/sessions/{id}`. */
export async function fetchSession(token: string, id: string, signal?: AbortSignal): Promise<Session> {
  return await request<Session>(token, `/api/sessions/${encodeURIComponent(id)}`, signal === undefined ? {} : { signal });
}

/** `GET /api/environments`: every Environment. */
export async function fetchEnvironments(token: string, signal?: AbortSignal): Promise<Environment[]> {
  const body = await request<{ environments: Environment[] }>(
    token,
    "/api/environments",
    signal === undefined ? {} : { signal },
  );
  return body.environments;
}

/** `POST /api/environments`: create an Environment. */
export async function createEnvironment(
  token: string,
  body: EnvironmentChange & { id?: string },
): Promise<Environment> {
  return await request<Environment>(token, "/api/environments", { method: "POST", body: JSON.stringify(body) });
}

/** `PUT /api/environments/{id}`: edit an Environment. */
export async function updateEnvironment(token: string, id: string, body: EnvironmentChange): Promise<Environment> {
  return await request<Environment>(token, `/api/environments/${encodeURIComponent(id)}`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

/** `DELETE /api/environments/{id}`: delete an Environment. */
export async function deleteEnvironment(token: string, id: string): Promise<void> {
  await request<null>(token, `/api/environments/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/**
 * `POST /api/environments/{id}/build`: build the Environment's image and stream
 * its build log. `onLog` is called with every chunk as it arrives; the log has
 * ended when the promise settles, and the Environment record holds the result.
 */
export async function buildEnvironment(
  token: string,
  id: string,
  options: { force?: boolean; onLog?: (chunk: string) => void; signal?: AbortSignal } = {},
): Promise<void> {
  const response = await fetch(`/api/environments/${encodeURIComponent(id)}/build`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(options.force === true ? { force: true } : {}),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => null);
    const message =
      body !== null && typeof body === "object" && "error" in body
        ? (body as ApiError).error.message
        : `HTTP ${response.status}`;
    throw new Error(message);
  }
  const reader = response.body?.getReader();
  if (reader === undefined) {
    options.onLog?.(await response.text());
    return;
  }
  const decoder = new TextDecoder();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value !== undefined && value.length > 0) options.onLog?.(decoder.decode(value, { stream: true }));
  }
  const rest = decoder.decode();
  if (rest !== "") options.onLog?.(rest);
}

/** `POST /api/sessions`: launch a Session with a prompt, a model and a Sandbox source. */
export async function launchSession(
  token: string,
  request_: {
    prompt: string;
    /** The model; may be left out when `project` names a Project with a default model (ticket 30). */
    model?: string;
    /** The Project whose defaults fill what the launch leaves out (ticket 30). */
    project?: string;
    /** The Git identity the Session acts as (ticket 30); `null` means none even when the Project names one. */
    identity?: string | null;
    workflow?: string;
    /** One binding per Slot of the Workflow, keyed by Slot id (ticket 18). */
    bindings?: Record<string, SlotBindingRequest>;
    /** The Tiers an orchestrator may pick for its Subagents (ticket 20). */
    tiers?: Tier[];
    /** The Workflow's options (ticket 21), e.g. `{ orchestratorWrites: true }`. */
    options?: Record<string, boolean>;
    autoApproveFinal?: boolean;
    source?: SandboxSourceSpec;
    environment?: string;
    /** The Secrets granted to the Session, by name. */
    secrets?: string[];
    skills?: string[];
    /** The email addresses this Session's notifications go to (default: the Operator's address). */
    recipients?: string[];
    /** The tree limits (ticket 22): absent fields take the daemon's defaults, `null` is unlimited. */
    limits?: SessionLimitsRequest;
    /** The token budget in tokens (ticket 22); absent or null means no budget. */
    tokenBudget?: number | null;
  },
  signal?: AbortSignal,
): Promise<Session> {
  return await request<Session>(token, "/api/sessions", {
    method: "POST",
    body: JSON.stringify(request_),
    ...(signal === undefined ? {} : { signal }),
  });
}

/** `GET /api/agent-definitions`: every Agent definition, bundled ones first, and any unreadable file (ticket 18). */
export async function fetchAgentDefinitions(token: string, signal?: AbortSignal): Promise<AgentDefinitionList> {
  return await request<AgentDefinitionList>(token, "/api/agent-definitions", signal === undefined ? {} : { signal });
}

/** `POST /api/agent-definitions`: create a custom Agent definition. */
export async function createAgentDefinition(token: string, input: AgentDefinitionInput): Promise<AgentDefinition> {
  return await request<AgentDefinition>(token, "/api/agent-definitions", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

/** `PUT /api/agent-definitions/{id}`: replace an Agent definition's fields (a bundled one included). */
export async function updateAgentDefinition(
  token: string,
  id: string,
  input: AgentDefinitionInput,
): Promise<AgentDefinition> {
  return await request<AgentDefinition>(token, `/api/agent-definitions/${encodeURIComponent(id)}`, {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

/** `DELETE /api/agent-definitions/{id}`: delete a custom definition (a bundled one cannot be deleted). */
export async function deleteAgentDefinition(token: string, id: string): Promise<void> {
  await request<null>(token, `/api/agent-definitions/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/** `POST /api/agent-definitions/{id}/reset`: restore a bundled definition to the shipped text. */
export async function resetAgentDefinition(token: string, id: string): Promise<AgentDefinition> {
  return await request<AgentDefinition>(token, `/api/agent-definitions/${encodeURIComponent(id)}/reset`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

/** `GET /api/workflows`: the Workflows this build runs and the Slots a launch must bind (ticket 18). */
export async function fetchWorkflows(token: string, signal?: AbortSignal): Promise<WorkflowInfo[]> {
  const body = await request<{ workflows: WorkflowInfo[] }>(token, "/api/workflows", signal === undefined ? {} : { signal });
  return body.workflows;
}

/** One option a Compaction strategy declares (ticket 27): a whole number in a range, with a default. */
export interface CompactionOptionSpec {
  name: string;
  description: string;
  default: number;
  min: number;
  max: number;
}

/** One Compaction strategy a Slot may be bound to (tickets 26–27). */
export interface CompactionStrategyInfo {
  name: string;
  description: string;
  /** True when the strategy compacts with a model of its own, so the Slot must name one. */
  requiresModel: boolean;
  /** The options a Slot may set for this strategy (`threshold-summary`'s X and N); empty for `truncation`. */
  options: CompactionOptionSpec[];
}

/** `GET /api/compaction-strategies`: the Compaction strategies a Slot may be bound to (ticket 26). */
export async function fetchCompactionStrategies(
  token: string,
  signal?: AbortSignal,
): Promise<{ strategies: CompactionStrategyInfo[]; default: string }> {
  return await request<{ strategies: CompactionStrategyInfo[]; default: string }>(
    token,
    "/api/compaction-strategies",
    signal === undefined ? {} : { signal },
  );
}

/** `GET /api/secrets`: every stored Secret's metadata. The API never returns a value. */
export async function fetchSecrets(token: string, signal?: AbortSignal): Promise<Secret[]> {
  const body = await request<{ secrets: Secret[] }>(token, "/api/secrets", signal === undefined ? {} : { signal });
  return body.secrets;
}

/** `POST /api/secrets`: store a new named Secret. The value is write-only. */
export async function createSecret(token: string, name: string, value: string): Promise<Secret> {
  return await request<Secret>(token, "/api/secrets", {
    method: "POST",
    body: JSON.stringify({ name, value }),
  });
}

/** `PUT /api/secrets/{name}`: replace a stored Secret's value. The value is write-only. */
export async function setSecretValue(token: string, name: string, value: string): Promise<Secret> {
  return await request<Secret>(token, `/api/secrets/${encodeURIComponent(name)}`, {
    method: "PUT",
    body: JSON.stringify({ value }),
  });
}

/** `DELETE /api/secrets/{name}`: delete a named Secret. */
export async function deleteSecret(token: string, name: string): Promise<void> {
  await request<null>(token, `/api/secrets/${encodeURIComponent(name)}`, { method: "DELETE" });
}

/** `GET /api/settings`: the Operator's settings (the Import roots). */
export async function fetchSettings(token: string, signal?: AbortSignal): Promise<Settings> {
  return await request<Settings>(token, "/api/settings", signal === undefined ? {} : { signal });
}

/** `PUT /api/settings`: change the Import roots, the idle grace period, the disk guard threshold or the SMTP settings. */
export async function saveSettings(
  token: string,
  settings: SettingsUpdate,
): Promise<Settings> {
  return await request<Settings>(token, "/api/settings", { method: "PUT", body: JSON.stringify(settings) });
}

/** `POST /api/sessions/{id}/agents/{slot}/messages`: send a human message to one Agent (ticket 12). */
export async function sendHumanMessage(
  token: string,
  sessionId: string,
  slot: string,
  text: string,
  signal?: AbortSignal,
): Promise<HumanMessage> {
  return await request<HumanMessage>(
    token,
    `/api/sessions/${encodeURIComponent(sessionId)}/agents/${encodeURIComponent(slot)}/messages`,
    { method: "POST", body: JSON.stringify({ text }), ...(signal === undefined ? {} : { signal }) },
  );
}

/** `GET /api/sessions/{id}/agents/{slot}/jobs`: the Agent's background Jobs, oldest first (ticket 24). */
export async function fetchJobs(
  token: string,
  sessionId: string,
  slot: string,
  signal?: AbortSignal,
): Promise<Job[]> {
  const body = await request<{ jobs: Job[] }>(
    token,
    `/api/sessions/${encodeURIComponent(sessionId)}/agents/${encodeURIComponent(slot)}/jobs`,
    signal === undefined ? {} : { signal },
  );
  return body.jobs;
}

/** `GET /api/sessions/{id}/agents/{slot}/compactions`: the Agent's compaction log, oldest first (ticket 26). */
export async function fetchCompactions(
  token: string,
  sessionId: string,
  slot: string,
  signal?: AbortSignal,
): Promise<Compaction[]> {
  const body = await request<{ compactions: Compaction[] }>(
    token,
    `/api/sessions/${encodeURIComponent(sessionId)}/agents/${encodeURIComponent(slot)}/compactions`,
    signal === undefined ? {} : { signal },
  );
  return body.compactions;
}

/** `POST /api/uploads`: send an archive's bytes and get the id to launch with. */
export async function uploadArchive(token: string, file: File): Promise<UploadRecord> {
  const response = await fetch(`/api/uploads?name=${encodeURIComponent(file.name)}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream" },
    body: await file.arrayBuffer(),
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      body !== null && typeof body === "object" && "error" in body
        ? (body as ApiError).error.message
        : `HTTP ${response.status}`;
    throw new Error(message);
  }
  return body as UploadRecord;
}

/** `GET /api/sessions/{id}/export`: the Session's Sandbox as a tar archive. */
export async function fetchSessionExport(
  token: string,
  id: string,
): Promise<{ blob: Blob; filename: string }> {
  const response = await fetch(`/api/sessions/${encodeURIComponent(id)}/export`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => null);
    const message =
      body !== null && typeof body === "object" && "error" in body
        ? (body as ApiError).error.message
        : `HTTP ${response.status}`;
    throw new Error(message);
  }
  const disposition = response.headers.get("Content-Disposition") ?? "";
  const match = /filename="([^"]+)"/.exec(disposition);
  return { blob: await response.blob(), filename: match?.[1] ?? `pat-a-mat-${id}.tar` };
}

/** `POST /api/sessions/{id}/pause`: stop new model requests for the Session. */
export async function pauseSession(token: string, id: string, signal?: AbortSignal): Promise<Session> {
  return await sessionControl(token, id, "pause", signal);
}

/** `POST /api/sessions/{id}/resume`: let a paused Session carry on. */
export async function resumeSession(token: string, id: string, signal?: AbortSignal): Promise<Session> {
  return await sessionControl(token, id, "resume", signal);
}

/**
 * `PUT /api/sessions/{id}/budget`: set (or clear, with null) a Session's token
 * budget (ticket 22). Raising it above what the Session has used clears a
 * `token_budget` block and lets the Session carry on.
 */
export async function setTokenBudget(
  token: string,
  id: string,
  tokenBudget: number | null,
  signal?: AbortSignal,
): Promise<Session> {
  return await request<Session>(token, `/api/sessions/${encodeURIComponent(id)}/budget`, {
    method: "PUT",
    body: JSON.stringify({ tokenBudget }),
    ...(signal === undefined ? {} : { signal }),
  });
}

/** `POST /api/sessions/{id}/abort`: end the Session in the terminal `aborted` status. */
export async function abortSession(token: string, id: string, signal?: AbortSignal): Promise<Session> {
  return await sessionControl(token, id, "abort", signal);
}

async function sessionControl(
  token: string,
  id: string,
  action: "pause" | "resume" | "abort",
  signal?: AbortSignal,
): Promise<Session> {
  return await request<Session>(token, `/api/sessions/${encodeURIComponent(id)}/${action}`, {
    method: "POST",
    body: JSON.stringify({}),
    ...(signal === undefined ? {} : { signal }),
  });
}

/** `POST /api/sessions/{id}/final-approval`: the Operator signs off. */
export async function giveFinalApproval(token: string, id: string, signal?: AbortSignal): Promise<Session> {
  return await request<Session>(token, `/api/sessions/${encodeURIComponent(id)}/final-approval`, {
    method: "POST",
    body: JSON.stringify({}),
    ...(signal === undefined ? {} : { signal }),
  });
}

/**
 * `GET /api/sessions/{id}/agents/{slot}/transcript`: one page of an Agent's
 * transcript by cursor. `after` pages towards newer entries, `before` pages
 * towards older ones; without either the oldest page comes back.
 */
export async function fetchTranscript(
  token: string,
  id: string,
  slot: string,
  query: { after?: number; before?: number; limit?: number } = {},
  signal?: AbortSignal,
): Promise<TranscriptPage> {
  const params = new URLSearchParams();
  if (query.after !== undefined) params.set("after", String(query.after));
  if (query.before !== undefined) params.set("before", String(query.before));
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  const suffix = params.toString();
  return await request<TranscriptPage>(
    token,
    `/api/sessions/${encodeURIComponent(id)}/agents/${encodeURIComponent(slot)}/transcript${suffix === "" ? "" : `?${suffix}`}`,
    signal === undefined ? {} : { signal },
  );
}

// ---------------------------------------------------------------------------
// Disk and retention (ticket 14)
// ---------------------------------------------------------------------------

/** `GET /api/storage`: free space, the guard, the data directory and every Session's disk use. */
export async function fetchStorage(token: string, signal?: AbortSignal): Promise<StorageReport> {
  return await request<StorageReport>(token, "/api/storage", signal === undefined ? {} : { signal });
}

/** `GET /api/tombstones`: every Tombstone a delete left, most recent first. */
export async function fetchTombstones(token: string, signal?: AbortSignal): Promise<Tombstone[]> {
  const body = await request<{ tombstones: Tombstone[] }>(
    token,
    "/api/tombstones",
    signal === undefined ? {} : { signal },
  );
  return body.tombstones;
}

/** `GET /api/notices`: the owner notices, newest first. */
export async function fetchNotices(token: string, signal?: AbortSignal): Promise<OwnerNotice[]> {
  const body = await request<{ notices: OwnerNotice[] }>(token, "/api/notices", signal === undefined ? {} : { signal });
  return body.notices;
}

/** `POST /api/notices/{id}/read`: the Operator dismissed a notice. */
export async function markNoticeRead(token: string, id: string): Promise<OwnerNotice> {
  return await request<OwnerNotice>(token, `/api/notices/${encodeURIComponent(id)}/read`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

/** `GET /api/inbox`: the Operator's needs-you inbox (ticket 15). */
export async function fetchInbox(token: string, signal?: AbortSignal): Promise<InboxResponse> {
  return await request<InboxResponse>(token, "/api/inbox", signal === undefined ? {} : { signal });
}

/** `POST /api/inbox/{id}/dismiss`: dismiss one owner notice. A derived item answers `409`. */
export async function dismissInboxItem(
  token: string,
  id: string,
): Promise<{ id: string; dismissed: boolean; dismissedAt: string }> {
  return await request<{ id: string; dismissed: boolean; dismissedAt: string }>(
    token,
    `/api/inbox/${encodeURIComponent(id)}/dismiss`,
    { method: "POST", body: JSON.stringify({}) },
  );
}

/** `GET /api/sessions/{id}/hazards`: the git hazard scan of a Session's Sandbox (a warning, not a block). */
export async function fetchSessionHazards(token: string, id: string, signal?: AbortSignal): Promise<GitHazardReport> {
  return await request<GitHazardReport>(
    token,
    `/api/sessions/${encodeURIComponent(id)}/hazards`,
    signal === undefined ? {} : { signal },
  );
}

/** `POST /api/sessions/{id}/archive`: remove the Layers, caches and scratch, keep transcripts, Plans and stats. */
export async function archiveSession(token: string, id: string): Promise<Session> {
  return await request<Session>(token, `/api/sessions/${encodeURIComponent(id)}/archive`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

/** `POST /api/sessions/{id}/delete`: also remove transcripts and Plans, keeping a Tombstone. */
export async function deleteSession(token: string, id: string): Promise<Tombstone> {
  return await request<Tombstone>(token, `/api/sessions/${encodeURIComponent(id)}/delete`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

/** `POST /api/sessions/{id}/purge`: remove everything, usage records included. Cannot be undone. */
export async function purgeSession(token: string, id: string): Promise<PurgeResponse> {
  return await request<PurgeResponse>(token, `/api/sessions/${encodeURIComponent(id)}/purge`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

// ---------------------------------------------------------------------------
// First-run setup (ticket 17)
// ---------------------------------------------------------------------------

/** One check of the Podman check: what was found, and what to do about it when it failed. */
export interface SetupCheck {
  name: string;
  ok: boolean;
  detail: string;
  remediation: string;
}

/** The Podman check: whether rootless Podman is ready, check by check. */
export interface PodmanCheckReport {
  ok: boolean;
  binary: string;
  version: string | null;
  checks: SetupCheck[];
}

/** One step of the first-run setup. */
export interface SetupStep {
  id: "podman" | "provider" | "environment" | "git-identity";
  title: string;
  done: boolean;
  optional: boolean;
  detail: string;
}

/** `GET /api/setup`: the first-run setup state. */
export interface SetupStatus {
  needed: boolean;
  completedAt: string | null;
  skipped: boolean;
  podmanOk: boolean | null;
  podman: PodmanCheckReport;
  steps: SetupStep[];
  missing: string[];
}

/** `GET /api/setup`: what a fresh data directory still needs. */
export async function fetchSetup(token: string, signal?: AbortSignal): Promise<SetupStatus> {
  return await request<SetupStatus>(token, "/api/setup", signal === undefined ? {} : { signal });
}

/** `POST /api/setup/complete`: mark the first-run setup as finished (or skipped). */
export async function completeSetup(token: string, options: { skipped?: boolean } = {}): Promise<SetupStatus> {
  return await request<SetupStatus>(token, "/api/setup/complete", {
    method: "POST",
    body: JSON.stringify(options.skipped === true ? { skipped: true } : {}),
  });
}

/** `POST /api/setup/check`: run the Podman check again. */
export async function checkPodman(token: string): Promise<PodmanCheckReport> {
  return await request<PodmanCheckReport>(token, "/api/setup/check", { method: "POST", body: JSON.stringify({}) });
}

// ---------------------------------------------------------------------------
// Git identities and Projects (ticket 30)
// ---------------------------------------------------------------------------

/**
 * A Git identity: a GitHub bot user plus the fine-grained token stored as a
 * named Secret. **The token is write-only** — no API response carries it;
 * `tokenSecret` is the Secret it lives in and `hasToken` says whether it is
 * stored.
 */
export interface GitIdentity {
  id: string;
  login: string;
  name: string;
  email: string;
  host: string;
  tokenSecret: string;
  hasToken: boolean;
  createdAt: string;
  updatedAt: string;
}

/** `POST /api/git-identities`: the token is write-only. */
export interface GitIdentityInput {
  id?: string;
  login: string;
  name?: string;
  email?: string;
  host?: string;
  tokenSecret?: string;
  token: string;
}

/** `PUT /api/git-identities/{id}`: a `token` rotates the token. */
export interface GitIdentityChange {
  login?: string;
  name?: string;
  email?: string;
  host?: string;
  token?: string;
}

/** A Project: a repository plus the defaults a launch in it starts from and its Allowlist (ticket 30). */
export interface Project {
  id: string;
  name: string;
  repo: { url: string; branch: string | null };
  environment: string | null;
  workflow: string | null;
  model: string | null;
  bindings: Record<string, SlotBindingRequest>;
  skills: string[];
  secrets: string[];
  identity: string | null;
  recipients: string[];
  allowlist: string[];
  /** Whether a mention that is not a command gets one polite reply (ticket 34). */
  replyToMentions: boolean;
  options: Record<string, boolean>;
  limits: SessionLimitsRequest;
  tokenBudget: number | null;
  createdAt: string;
  updatedAt: string;
}

/** `POST /api/projects`. */
export interface ProjectInput {
  id?: string;
  name?: string;
  repo: { url: string; branch?: string | null };
  environment?: string | null;
  workflow?: string | null;
  model?: string | null;
  bindings?: Record<string, SlotBindingRequest>;
  skills?: string[];
  secrets?: string[];
  identity?: string | null;
  recipients?: string[];
  allowlist?: string[];
  replyToMentions?: boolean;
  options?: Record<string, boolean>;
  limits?: SessionLimitsRequest;
  tokenBudget?: number | null;
}

/** `GET /api/git-identities`: every Git identity. Never a token. */
export async function fetchGitIdentities(token: string, signal?: AbortSignal): Promise<GitIdentity[]> {
  const body = await request<{ identities: GitIdentity[] }>(
    token,
    "/api/git-identities",
    signal === undefined ? {} : { signal },
  );
  return body.identities;
}

/** `POST /api/git-identities`: register a Git identity (the token is write-only). */
export async function createGitIdentity(token: string, input: GitIdentityInput): Promise<GitIdentity> {
  return await request<GitIdentity>(token, "/api/git-identities", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

/** `PUT /api/git-identities/{id}`: change an identity; a `token` rotates it. */
export async function updateGitIdentity(token: string, id: string, change: GitIdentityChange): Promise<GitIdentity> {
  return await request<GitIdentity>(token, `/api/git-identities/${encodeURIComponent(id)}`, {
    method: "PUT",
    body: JSON.stringify(change),
  });
}

/** `DELETE /api/git-identities/{id}`: delete an identity and its token Secret. */
export async function deleteGitIdentity(token: string, id: string): Promise<void> {
  await request<null>(token, `/api/git-identities/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/** `GET /api/projects`: every Project. */
export async function fetchProjects(token: string, signal?: AbortSignal): Promise<Project[]> {
  const body = await request<{ projects: Project[] }>(token, "/api/projects", signal === undefined ? {} : { signal });
  return body.projects;
}

/** `POST /api/projects`: register a Project. */
export async function createProject(token: string, input: ProjectInput): Promise<Project> {
  return await request<Project>(token, "/api/projects", { method: "POST", body: JSON.stringify(input) });
}

/** `PUT /api/projects/{id}`: change a Project. */
export async function updateProject(token: string, id: string, change: ProjectInput): Promise<Project> {
  return await request<Project>(token, `/api/projects/${encodeURIComponent(id)}`, {
    method: "PUT",
    body: JSON.stringify(change),
  });
}

/** `DELETE /api/projects/{id}`: delete a Project. */
export async function deleteProject(token: string, id: string): Promise<void> {
  await request<null>(token, `/api/projects/${encodeURIComponent(id)}`, { method: "DELETE" });
}
