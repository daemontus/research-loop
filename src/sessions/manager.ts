/**
 * The Factory's Session manager: launch a Session, run its Workflow, report
 * its state and its Agents' transcripts, pause, resume and abort it, take the
 * Operator's Final approval — and pick every unfinished Session up again after
 * the Factory restarts.
 *
 * A Session runs in the background of the daemon: `launch` validates
 * everything it can (the model string, the fare of the Environment image),
 * stores the Session and its Agents, and returns at once. The Workflow then
 * drives the Agents through their `AgentRuntime` conversations, keeping the
 * store and the agents' statuses up to date, and removes the Containers when
 * it is done.
 *
 * **Durability.** An Agent's transcript (append-only JSONL, one stream per
 * Agent) is the conversation's source of truth: the messages, the Factory
 * messages with their purpose, the tool calls and their results. The store
 * holds the launch parameters (prompt, model, auto-approval, Workflow) and the
 * Session's status and `paused` flag. On a restart the manager reopens each
 * Agent of every unfinished Session, replays its transcript into the runtime,
 * records a tool result saying "interrupted" for any tool call that was in
 * flight when the Factory died, and continues the phase the status names —
 * nothing is re-sent and no turn is repeated.
 *
 * The Workflow itself is a module under `src/workflows/` (ticket 18: the
 * generic engine `runWorkflow`, with `one-shot.ts` as its built-in example);
 * this class supplies the engine's host: one phase per Agent turn, a view per
 * state, the control handoff that moves the state machine on, a nudge when a
 * turn ends without one, and the idempotent effects a transition may call.
 *
 * **Secrets (ticket 09).** A Session records the **names** of the Secrets it
 * was granted; a value is never stored on the Session, in SQLite, in a launch
 * request or in a log line. The values are read from the owner-only secrets
 * file when they are needed: each tool exec of each Agent of the Session gets
 * them as environment variables (`Container.exec(argv, {env})`, and nowhere
 * else), and their literal values are redacted from all tool output before it
 * is stored, sent to the LLM or returned by the API. Recovery re-reads the
 * grant names from the Session row, so a restarted daemon injects the same
 * Secrets.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { AgentTool } from "@earendil-works/pi-agent-core";
import { clampThinkingLevel, normalizeContext } from "@earendil-works/pi-ai";
import type { AssistantMessage, Message, ToolResultMessage } from "@earendil-works/pi-ai";

import type {
  CompactionModelRequest,
  CompactionModelResponse,
  CompactionProvider,
  CompactionStrategyEntry,
} from "../compaction/types.ts";
import {
  CompactionRegistry,
  DEFAULT_COMPACTION_STRATEGY,
  defaultCompactionRegistry,
  resolveCompactionOptions,
  truncationEntry,
} from "../compaction/registry.ts";
import { createCompactionProvider } from "../compaction/provider.ts";
import { renderHandoffState } from "./handoff-state.ts";
import { replayedEntries } from "./handoff-replay.ts";
import { contextBudgetFor } from "../compaction/tokens.ts";
import { ManagedContainer } from "../container/managed.ts";
import { resolveLimits } from "../container/limits.ts";
import { NESTED_PODMAN_CONFIG, PodmanRuntime, containerName } from "../container/podman.ts";
import type { CacheMount, Container, ContainerRuntime, EnvironmentImage } from "../container/types.ts";
import { prepareHarnessHelpers, nestedPodmanConfigFile, type HarnessHelpers } from "../environments/harness-helpers.ts";
import { EnvironmentService } from "../environments/service.ts";
import { measureDir } from "../sandbox/format.ts";
import { SessionCaches, derivedPathsOf, ensureCacheMountPoints } from "./caches.ts";
import { systemPromptFor } from "./environment-prompt.ts";
import type {
  AgentRow,
  AgentWaitRow,
  BindingRow,
  CompactionRow,
  FactoryStore,
  HumanMessageRow,
  JobRow,
  SessionRow,
  TombstoneRow,
  UsageRow,
  WaitWakeRow,
} from "../daemon/store.ts";
import { conflict, errorMessage, notFound, FactoryError } from "../errors.ts";
import { parseModelSpec, resolveModel } from "../models/model.ts";
import type { AgentHooks } from "../providers/limits.ts";
import { ProviderService } from "../providers/service.ts";
import { containerWithSecretEnv, secretEnvOf } from "../secrets/exec-env.ts";
import { Redactor, type SecretValue } from "../secrets/redact.ts";
import { SecretFile } from "../secrets/secrets-file.ts";
import { SecretsService } from "../secrets/service.ts";
import { PiAgentRuntime, isFailedTurn } from "../runtime/pi-agent-runtime.ts";
import type { AgentConversation, AgentRuntime, ResolvedModel, RunOutcome } from "../runtime/types.ts";
import { removeTree, unmountViewsUnder } from "../sandbox/fuse.ts";
import { cleanupOrphanViews } from "../sandbox/orphans.ts";
import {
  createSandbox,
  createSandboxAsync,
  openSandbox,
  sandboxStoreRoot,
  storeFilePath,
  type SandboxStore,
} from "../sandbox/store.ts";
import { SandboxError, type ExportResult, type Overlay } from "../sandbox/types.ts";
import type { SandboxSource } from "../sandbox/types.ts";
import { SettingsService } from "../settings.ts";
import { SetupService } from "../setup/service.ts";
import {
  DiskGuard,
  DEFAULT_DISK_GUARD_INTERVAL_MS,
  statfsProbe,
  testDiskGuardCap,
  type FreeSpaceProbe,
} from "../storage/disk.ts";
import { StorageService } from "../storage/service.ts";
import { GITHUB_SKILL_NAME, SkillsService, sessionSkillsDir, sweepSessionSkillDirs } from "../skills/service.ts";
import { sessionCachesRoot } from "./caches.ts";
import { isValidSkillName, type SkillListing } from "../skills/skill-files.ts";
import { UploadStore } from "../uploads.ts";
import {
  AGENT_GENERIC_TOOLS,
  DEFAULT_GITHUB_HOST,
  SMTP_PASSWORD_SECRET,
  TERMINAL_SESSION_STATUSES,
  UsageTotals as UsageTotalsSchema,
  type AgentRole,
  type AgentStatus,
  type AgentSummary,
  type Binding,
  type BindingState,
  type Compaction,
  type CompactionBinding,
  type Epic,
  type CompactionStrategyListResponse,
  type ContainerState,
  type ResolvedCompactionBinding,
  type Environment,
  type GitHazardReport,
  type HumanMessage,
  type HumanMessageOrigin,
  type InboxDismissResponse,
  type Job,
  type JobStatus,
  type InboxResponse,
  type LaunchSessionRequest,
  type Notification,
  type OwnerNotice,
  type PurgeResponse,
  type SandboxSourceSpec,
  type ResolvedSlotBinding,
  type Session,
  type SessionIssue,
  type SessionLimits,
  type SlotBinding,
  type SlotBindings,
  type SessionStatus,
  type Subagent,
  type Tier,
  type TierSlotBinding,
  type SessionStorage,
  type StorageReport,
  type Tombstone,
  type TranscriptEntry,
  type TranscriptPage,
  type TranscriptPurpose,
  type UsageReport,
  type UsageTotals,
  type WorkflowName,
} from "../schema.ts";
import { Value } from "typebox/value";
import {
  effectiveRates,
  emptyUsageTotals,
  estimateCostMicros,
  tokenCountsOf,
  tokenTotal,
  type TokenCounts,
} from "../usage/cost.ts";
import {
  DEFAULT_TRANSCRIPT_PAGE,
  MAX_TRANSCRIPT_PAGE,
  TranscriptWriter,
  readTranscript,
  transcriptPath,
} from "../transcripts/transcript.ts";
import type { FactoryEventSink } from "../daemon/events.ts";
import { failureText, makeGenericTools } from "../tools/generic.ts";
import { makeJobTools, type JobToolAgent } from "../tools/jobs.ts";
import {
  JOB_ALIVE_SCRIPT,
  JOB_KILL_WAIT_MS,
  JOB_START_TIMEOUT_MS,
  commandExcerpt,
  formatJobOutput,
  jobCompletionMessage,
  jobContainerFile,
  jobFiles,
  jobLogPath,
  jobRunnerArgv,
  jobSignalScript,
  jobStatusText,
  readExitCode,
  readJobLog,
  readJobPid,
  type JobLogQuery,
} from "../jobs/jobs.ts";
import { JobWatcher, type WatchedJob } from "../jobs/watcher.ts";
import {
  bindControlTools,
  newControlState,
  offeredControlTools,
  type ControlState,
  type ControlToolSeat,
  type Handoff,
  type SleepPreparation,
} from "./control-tools.ts";
import { EventBus, WAIT_EVENT_KINDS, newWakeId, type WaitEvent, type WaitEventKind } from "./bus.ts";
import {
  WAIT_TOOL_NAME,
  childFinishedWakeText,
  parseWaitArgs,
  type WaitRequest,
  planWait,
  timerWakeText,
  waitAcceptedText,
  waitControlTool,
  waitDescription,
  type WaitPlan,
} from "./wait.ts";
import { SessionGate } from "./gate.ts";
import {
  defaultSessionLimits,
  resolveSessionLimits,
  resolveTokenBudget,
  reviewRejectionLimitMessage,
  subagentLimitRefusal,
} from "./limits.ts";
import { humanMessageText, toHumanMessage } from "./human.ts";
import { sessionTitleOf, type AcceptedResult } from "../notifications/content.ts";
import { NotificationService, type RaiseNotificationInput } from "../notifications/service.ts";
import type { MailTransport } from "../notifications/mail.ts";
import { normalizeEmailRecipients } from "../notifications/recipients.ts";
import { IdleMonitor } from "./idle.ts";
import { AgentDefinitionService, DEFAULT_REASONING } from "../agents/definitions.ts";
import { GitIdentitiesService, type ResolvedGitIdentity } from "../github/identity.ts";
import { ProjectsService } from "../projects/service.ts";
import { cloneCredentialsFor } from "../github/credential-helper.ts";
import {
  GITHUB_API_URL_ENV,
  GitHubApiClient,
  GitHubApiError,
  parseGitHubRepo,
  parseIssueReference,
  parseWatchReference,
  type GitHubIssue,
  type IssueReference,
} from "../github/api.ts";
import {
  PollingEventSource,
  type BindingGitHubEvent,
  type EventSource,
  type GitHubEvent,
  type MentionGitHubEvent,
  type MentionSource,
  type WatchObservation,
  type WatchTarget,
} from "../github/event-source.ts";
import { eventSourceFromEnv } from "../github/fake-event-source.ts";
import { composeIssuePrompt } from "../github/issue-prompt.ts";
import { clonedBranch, isCloneOf, sessionIssueOf, type IssueOrigin } from "../github/issue-session.ts";
import { githubWakeText, isAllowlisted, waitKindOfEvent, watchAcceptedText } from "../github/watch.ts";
import {
  mentionReplyText,
  mentionRoutedText,
  mentionsBot,
  parseMentionCommand,
  repoSlugOf,
  type MentionReplyProblem,
} from "../github/mention.ts";
import { watchControlTool } from "./watch.ts";
import {
  MAX_NUDGES,
  MAX_PHASE_REQUESTS,
  effectiveSlot,
  nudgeMessage,
  runWorkflow,
  type PhaseRequest,
  type ReviewRejectionBlock,
  type WorkflowEngineHost,
} from "../workflows/engine.ts";
import { WorkflowRegistry, type RegisteredWorkflow } from "../workflows/registry.ts";
import { ONE_SHOT_WORKFLOW } from "../workflows/one-shot.ts";
import { PLANNER_WORKFLOW } from "../workflows/planner.ts";
import { INTEGRATION_TIER, MULTI_TASK_WORKFLOW } from "../workflows/multi-task.ts";
import { parseIssueStarts } from "../workflows/epic-start.ts";
import { buildEpic, epicIssueOf, parseEpicLabel } from "../epic/graph.ts";
import { conflictEntries, renderConflictReport } from "../sandbox/conflicts.ts";
import type {
  EpicHost,
  SkillProposal,
  SlotSpec,
  SubagentOutcome,
  SubagentRequest,
  ViewRequest,
  WorkflowBinding,
  WorkflowHost,
} from "../workflows/types.ts";
/** Most entries one transcript page returns (re-exported from the transcript pager). */
export { MAX_TRANSCRIPT_PAGE, DEFAULT_TRANSCRIPT_PAGE };

/**
 * What the model is told about a tool call that was in flight when the Factory
 * stopped. It is recorded as an error tool result, once, and then replayed
 * with the rest of the conversation.
 */
export const INTERRUPTED_TOOL_RESULT =
  "Interrupted: the pat-a-mat Factory stopped (a crash or a restart) while this tool call was in flight, " +
  "so its result is unknown. The call never reported back; check whatever state it may have left behind " +
  "before relying on it or running it again.";

/** Thrown inside a run when the daemon is shutting down. */
class SessionClosed extends Error {}
/** Thrown inside a run when the Operator aborted the Session. */
class SessionAborted extends Error {}

/** One Agent of a running Session. */
interface AgentRun {
  /**
   * The Agent's id: its Slot id for an Agent of the Session's own Workflow
   * (`worker`, `orchestrator`, ...), `<subagentId>.<slot>` for a Subagent's
   * Agent (ticket 20). It is the Agent's directory under
   * `sessions/<id>/agents/`, its row's `slot` in the store, the `slot` of its
   * transcript entries and the key a human message names.
   */
  slot: string;
  role: AgentRole;
  /** The Slot of the Workflow this Agent fills: its overlay kind and Notes name. */
  spec: SlotSpec;
  /** The name of the Notes directory this Agent was given (already scoped to its Subagent), if any. */
  notesName?: string;
  agentId: string;
  /** The Environment this Agent's Container runs in (per-Slot, ticket 18). */
  environment: Environment;
  /** The image this Agent's Container runs in. */
  image: EnvironmentImage;
  container: ManagedContainer;
  transcript: TranscriptWriter;
  control: ControlState;
  conversation: AgentConversation;
  /** Every entry of this Agent's transcript, in order: the conversation's source of truth. */
  entries: TranscriptEntry[];
  /** The Cache path views mounted into this Agent's Container. */
  cacheMounts: readonly CacheMount[];
  /**
   * True while the Agent is idle (ticket 12): no model request in flight, no
   * tool executing, not queued for a Provider slot and not parked at the pause
   * gate waiting to make one — the idle monitor stops its Container after the
   * grace period.
   */
  idle: boolean;
}

/** What one Slot of a running Session was launched with (ticket 18). */
interface RunningSlot {
  binding: ResolvedSlotBinding;
  environment: Environment;
  image: EnvironmentImage;
}

/**
 * One Workflow run inside a Session (ticket 20): the Session's own run (id
 * null) or a Subagent's child run (id `sa-1`, `sa-1-1`, ...). A child run has
 * its own Slots, Agents, persistent Overlays and Workflow data inside the
 * same Session and Sandbox; its Agents' ids are `<subagentId>.<slot>` and its
 * Notes and persistent Overlays are named with the same prefix, so a nested
 * Subagent of the same Workflow never collides with its parent.
 */
interface RunScope {
  /** null for the Session's own Workflow run; the Subagent's id for a child. */
  id: string | null;
  workflow: RegisteredWorkflow;
  /** The GitHub issue this run delivers as one pull request; null for every other run. */
  issue: SessionIssue | null;
  /** What each of this run's Slots runs with. */
  slots: Map<string, RunningSlot>;
  /** Each Slot's Agent of this run, by Slot id. */
  agents: Map<string, AgentRun>;
  /** Each persistent Slot's Overlay of this run, by Slot id. */
  overlays: Map<string, Overlay>;
  /** The run's Workflow data (rebuilt by replaying its transitions). */
  data: unknown;
  /** The run's prompt: the Session's prompt at the root, the brief of a Subagent. */
  prompt: string;
  /**
   * True when the handoff of this run's last phase came from the Agent's
   * transcript rather than from a model request now (ticket 22): a recovery
   * replay is not a new rejection, so the review-rejection limit does not
   * block the Session again for it.
   */
  replayedHandoff: boolean;
  /**
   * The Slot of the Agent whose phase of this run ran last: the Agent whose
   * control tool call the run's current transition is answering (ticket 25: a
   * background Subagent's outcome is handed to it).
   */
  lastAgent: string | null;
}

/** A Session the daemon is running now. */
interface RunningSession {
  id: string;
  /** Set when the Factory is shutting down: the run stops without failing the Session. */
  closed: boolean;
  /** Set when the Operator aborted the Session: the run ends in `aborted`. */
  aborted: boolean;
  /** Holds back new model requests while the Session is paused. */
  gate: SessionGate;
  /** Set when the Operator gives Final approval: the run stops waiting for it. */
  approved: boolean;
  /**
   * Wakes the run when it waits for Final approval: a Final approval, a human
   * message for one of its Agents (ticket 12), a resume, an abort or a Factory
   * shutdown.
   */
  wake: (() => void) | null;
  /** The conversation whose turn is running, for an abort on shutdown. */
  active: AgentConversation | null;
  /** What each Slot of the Session's own Workflow was launched with (ticket 18). */
  slots: Map<string, RunningSlot>;
  /** The Session's own Workflow run and every Subagent's child run, by Subagent id (null = root). */
  scopes: Map<string | null, RunScope>;
  /** Every Subagent record of the Session, in proposal order (persisted on the Session, ticket 20). */
  subagents: Subagent[];
  /** The effective Workflow options of the Session (ticket 21), by name. */
  options: Record<string, boolean>;
  /**
   * Integrations a Subagent's own Workflow asked for while it ran inside a
   * batch (ticket 21): `subagentId -> Slot ids`, in the order they were asked
   * for. They are applied when the whole batch is over, in proposal order, so
   * the Layer order of siblings is deterministic under replay.
   */
  pendingIntegrations: Map<string, string[]>;
  /** The Notes names opened for this Session (scoped to Subagents), to clean up on failure or abort. */
  notes: Set<string>;
  /** Every Slot Environment's Cache paths, as the Sandbox store's derived paths. */
  derivedPaths: string[];
  agents: AgentRun[];
  /** The Session's Sandbox store, opened for the run. */
  store: SandboxStore | null;
  /** The Session's Cache path overlays (ticket 08). */
  caches: SessionCaches | null;
  /** The names of the Secrets granted to the Session (always names, never values). */
  grants: string[];
  /**
   * The Git identity the Session acts as (ticket 30), by id — read from the
   * Session row when the run opens, so a recovered Session authenticates the
   * same way; null when the Session has no identity.
   */
  identityId: string | null;
  /**
   * The runs of the Subagents this Session started in the background (ticket
   * 25: `propose_subagent` with `wait: false`). They are followed so that a
   * Session cannot complete out from under a running child.
   */
  background: Map<Promise<unknown>, { parent: string | null; ids: readonly string[] }>;
  /**
   * Set when the Session's own run is over and its background Subagents must
   * stop with it: `#checkStopped` then ends them like a Factory shutdown does.
   */
  stopping: boolean;
  done: Promise<void>;
}

/** What one phase of the Workflow is. */
interface PhaseSpec {
  /** The Agent whose turn it is. */
  agent: AgentRun;
  /** The Subagent the phase belongs to, or null for the Session's own Workflow run (ticket 20). */
  scopeId: string | null;
  /** The Session status the phase runs in (also the Workflow's state name). */
  status: string;
  /** The control tools the Agent may call in this phase. */
  legal: readonly string[];
  /** The purpose of the Factory message that opens a round of this phase. */
  purpose: TranscriptPurpose;
  /** Which round of the phase this is, 1-based: the handoff that ends it. */
  round: number;
  /** The message that opens the phase, built from what came before it. */
  opening: () => string;
  /**
   * Re-open the phase's view (ticket 25): an Agent that wakes from a wait gets
   * a throw-away view of the Sandbox **as it is now** — what a Subagent
   * integrated while it waited is in it. Nothing is refreshed for a persistent
   * Overlay (it is the Agent's own) or a Review view of a Checkpoint (the
   * Checkpoint does not move, and the round's writes are the reviewer's).
   */
  refreshView?: () => Promise<void>;
}

/** One step of a phase: continue the conversation as it stands, send a Factory message, or wait. */
type PhaseStep =
  | { kind: "continue" }
  /** Put the Agent to wait on the event bus (ticket 25): its `wait` call was accepted. */
  | { kind: "wait"; wait: WaitPlan }
  /** A restart found the phase asleep on a `wait` call: wake it, or wait again. */
  | { kind: "resume-wait" }
  | {
      kind: "send";
      text: string;
      purpose: TranscriptPurpose;
      /** Set for a human message the Operator sent (ticket 12). */
      humanMessageId?: string;
      /** Set for a Job's completion message (ticket 24). */
      jobId?: string;
      /** Set for the wake message of a `wait` (ticket 25). */
      waitWakeId?: string;
    };

/** What an Agent's transcript shows about a phase. */
interface PhaseInspection {
  /** The handoff the phase produced before the restart, if it ran already. */
  handoff: Handoff | null;
  /**
   * What the phase does next: send its opening, continue the conversation,
   * nudge — or, when the Agent's last turn ended in a `wait` call (ticket 25),
   * `wait`: the Agent is waiting, and is not a turn that needs a nudge.
   */
  next: "send" | "continue" | "nudge" | "wait";
  /** Nudges already delivered in this phase. */
  nudges: number;
}

/**
 * An Agent id as it addresses a transcript, a human message or a live-event
 * view (ticket 20): a Slot id at the root (`worker`), `<subagentId>.<slot>`
 * in a Subagent (`sa-1.worker`). It is a host directory name under
 * `sessions/<id>/agents/`, so it may not hold a path separator or `..`, and
 * it stays inside one URL segment.
 */
const AGENT_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}(?:\.[A-Za-z0-9][A-Za-z0-9_-]{0,63})?$/;

/** Why an Agent id is not usable as a transcript key or URL segment, or null when it is. */
function agentKeyProblem(value: string): string | null {
  if (value === "") return "the Agent id is empty";
  if (value.length > 129) return "the Agent id is longer than 129 characters";
  if (value.includes("/") || value.includes("\\")) return "the Agent id may not hold a path separator";
  if (value.includes("..")) return "the Agent id may not hold \"..\"";
  if (!AGENT_KEY_PATTERN.test(value)) {
    return (
      "the Agent id may only hold letters, digits, underscore and dash, with at most one dot between the " +
      "Subagent id and the Slot id"
    );
  }
  return null;
}

/**
 * The deterministic id of a Subagent's own Agent row (ticket 20): the same
 * Agent id of the same Session always gets the same row id, so a replay after
 * a crash keeps one identity for its usage rows and never creates a second
 * Agent for the same transcript.
 */
function nestedAgentId(sessionId: string, agentKey: string): string {
  const digest = crypto.createHash("sha256").update(`${sessionId}:${agentKey}`).digest("hex").slice(0, 8);
  return `agt_${digest}`;
}

/** A fresh Workflow run scope (the root run, or a Subagent's child run). */
function newRunScope(
  id: string | null,
  workflow: RegisteredWorkflow,
  slots: Map<string, RunningSlot>,
  data: unknown,
  prompt: string,
  issue: SessionIssue | null,
): RunScope {
  return {
    id,
    workflow,
    slots,
    agents: new Map(),
    overlays: new Map(),
    data,
    prompt,
    issue,
    replayedHandoff: false,
    lastAgent: null,
  };
}

/** The Agent id of a Slot of a run (ticket 20): `<subagentId>.<slot>` in a Subagent, the Slot id at the root. */
function agentKeyOf(scopeId: string | null, slotId: string): string {
  return scopeId === null ? slotId : `${scopeId}.${slotId}`;
}

/**
 * True when an Agent's recorded status is one a run puts back to `idle` when it
 * stops: it was working, queued for a Provider slot, or waiting on the event
 * bus (ticket 25).
 */
function isBusyStatus(status: string): boolean {
  return status === "working" || status === "queued" || status === "waiting";
}

/**
 * The Binding `comment` event a **mention** on a bound resource stands for
 * (ticket 34): what makes an untrusted mention keep ticket 31's
 * untrusted-comment rule. Its id is the comment's own (`comment:<id>`), so it
 * is the same wake the Binding's comment event would have recorded.
 */
function derivedCommentEvent(binding: BindingRow, event: MentionGitHubEvent): BindingGitHubEvent {
  // An inline review comment keeps its own identity: `review_comment:<id>`,
  // worded as an inline review comment by `githubWakeText` — exactly the wake
  // ticket 31's own event would have recorded.
  const kind = event.commentKind === "review" ? "review_comment" : "comment";
  return {
    kind,
    id: `${kind}:${String(event.commentId)}`,
    bindingId: binding.id,
    sessionId: binding.sessionId,
    agent: binding.agent,
    owner: event.owner,
    repo: event.repo,
    number: event.number,
    url: binding.url,
    actor: event.actor,
    body: event.body,
    reviewState: null,
    ciStatus: null,
    ciConclusion: null,
    at: event.at,
  };
}

/** The key a waiting Agent's wake resolver is filed under (ticket 25). */
function sleeperKey(sessionId: string, slot: string): string {
  return `${sessionId}\u0000${slot}`;
}

/** The Notes name a Slot of a run uses: `<subagentId>.<name>` in a Subagent, the name at the root. */
function scopedNameOf(scopeId: string | null, name: string): string {
  return scopeId === null ? name : `${scopeId}.${name}`;
}

/**
 * The outcome a finished Subagent record hands back to its parent orchestrator
 * (ticket 20). `conflictReport` is the both-versions text of a Conflict
 * (ticket 21), read from the Session's data directory by the caller.
 */
function outcomeOfSubagent(
  record: Subagent,
  conflictReport: string | null,
  pullRequest: BindingRow | null,
): SubagentOutcome {
  const status: SubagentOutcome["status"] =
    record.status === "completed" ? "completed" : record.status === "aborted" ? "aborted" : "failed";
  return {
    id: record.id,
    parent: record.parent,
    depth: record.depth,
    workflow: record.workflow,
    brief: record.brief,
    tier: record.tier,
    status,
    result: record.result,
    verdict: record.verdict,
    integration: record.integration,
    conflictPaths: [...record.conflictPaths],
    conflictReport: record.integration === "conflict" ? conflictReport : null,
    error: record.error,
    pullRequest: pullRequest === null ? null : toWorkflowBinding(pullRequest),
  };
}

/**
 * Where the Conflict report of one Subagent's Checkpoint is kept (ticket 21):
 * `<home>/sessions/<sessionId>/subagents/<subagentId>/conflict-<checkpoint>.md`.
 * It is written once, when the Conflict happens, and read back whenever the
 * Subagent's outcome is handed to its parent — so a restart that replays the
 * transition hands the orchestrator the same text it would have got before the
 * crash.
 */
function conflictReportFile(home: string, sessionId: string, subagentId: string, checkpointId: string): string {
  return path.join(home, "sessions", sessionId, "subagents", subagentId, `conflict-${checkpointId}.md`);
}

/** The Conflict reports of one Subagent, in Checkpoint order, or null when it had no Conflict. */
function readConflictReport(home: string, sessionId: string, subagentId: string): string | null {
  const dir = path.join(home, "sessions", sessionId, "subagents", subagentId);
  let names: string[];
  try {
    names = fs.readdirSync(dir).sort();
  } catch {
    return null;
  }
  const reports: string[] = [];
  for (const name of names) {
    if (!name.startsWith("conflict-") || !name.endsWith(".md")) continue;
    try {
      reports.push(fs.readFileSync(path.join(dir, name), "utf8"));
    } catch {
      continue;
    }
  }
  return reports.length === 0 ? null : reports.join("\n\n");
}

/** Options for the Factory's Session manager. */
export interface FactoryOptions {
  /** Data directory. */
  home: string;
  store: FactoryStore;
  /** Environment the daemon was started with (read for the faux script path). */
  env?: NodeJS.ProcessEnv;
  /** The AgentRuntime; defaults to the pi-agent-core one. */
  runtime?: AgentRuntime;
  /** The ContainerRuntime; defaults to rootless Podman. */
  containers?: ContainerRuntime;
  /** The Provider records; defaults to the ones in the store, with `<home>/secrets.json`. */
  providers?: ProviderService;
  /** The named Secrets; defaults to the ones in `<home>/secrets.json`. */
  secrets?: SecretsService;
  /** The Environments; defaults to the ones in the store, built by the ContainerRuntime. */
  environments?: EnvironmentService;
  /** The Skill library; defaults to `<home>/skills` with the `skills` CLI on the host. */
  skills?: SkillsService;
  /** The Agent definitions; defaults to the files under `<home>/agent-definitions`. */
  agentDefinitions?: AgentDefinitionService;
  /**
   * Extra Workflows to register beside the built-ins (ticket 18). A test
   * hands in a small Workflow of its own to prove the engine is generic; the
   * daemon never passes any.
   */
  workflows?: readonly RegisteredWorkflow[];
  /**
   * Extra Compaction strategies to register beside the built-in `truncation`
   * (ticket 26). Tickets 27–29 register theirs here; a test registers a
   * strategy of its own to prove the framework's model, usage and cost
   * accounting. The daemon passes nothing, so a Slot may only name a strategy
   * this build registers (`truncation`).
   */
  compactionStrategies?: readonly CompactionStrategyEntry[];
  /**
   * Where live events go (ticket 11: the daemon's WebSocket hub). Absent in
   * tests that do not care; the Factory then publishes nothing.
   */
  events?: FactoryEventSink;
  /**
   * Where free space is read from (ticket 14). The daemon passes nothing and
   * the Factory measures the data directory's filesystem with `statfs`; a test
   * hands it a **fake probe** to move free space up and down and watch the disk
   * guard react. The seam is this constructor option only — it is not a
   * setting, not an environment variable and not an API field.
   */
  freeSpace?: FreeSpaceProbe;
  /** How many model requests one phase may make before the Operator is asked (default `MAX_PHASE_REQUESTS`). */
  maxPhaseRequests?: number;
  /** How often the disk guard looks at free space once started (default 30 s). */
  diskGuardIntervalMs?: number;
  /**
   * A mail transport for notification email (ticket 15), chosen explicitly by
   * a test. The daemon passes nothing: the Factory then uses the SMTP settings
   * with the `SMTP_PASSWORD` Secret, or the **test-only** fake selected by
   * `PAT_A_MAT_MAIL_TRANSPORT`. This option is the in-process seam a unit test
   * uses; it is not reachable from configuration, the API or a Session.
   */
  mailTransport?: MailTransport;
  /**
   * The GitHub API's base URL (ticket 30): `https://api.github.com` in
   * production, and a loopback fake GitHub server in tests. Defaults to
   * `PAT_A_MAT_GITHUB_API_URL` and then to the real API.
   */
  githubApiUrl?: string;
  /**
   * Where GitHub events come from (ticket 31). The Factory's own is the
   * **polling** `EventSource` over `github` (its base URL is the injected
   * one); an in-process test hands in a **fake** one and pushes events itself,
   * which is how an end-to-end test drives a real daemon with no network and
   * no clock. This is a constructor seam only: it is not a setting, not an
   * environment variable and not an API field.
   */
  eventSource?: EventSource;
  log?: (line: string) => void;
}

function newSessionId(): string {
  return `ses_${crypto.randomBytes(6).toString("hex")}`;
}

/** A fresh Binding id: `bnd_ab12cd34ef56` (ticket 31). */
function newBindingId(): string {
  return `bnd_${crypto.randomBytes(6).toString("hex")}`;
}

/** One Binding as the API reports it: the store's row is the schema's shape. */
function toBinding(row: BindingRow): Binding {
  return {
    id: row.id,
    sessionId: row.sessionId,
    agent: row.agent,
    host: row.host,
    owner: row.owner,
    repo: row.repo,
    kind: row.kind,
    number: row.number,
    url: row.url,
    title: row.title,
    state: row.state,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    finishedAt: row.finishedAt,
  };
}

function newAgentId(): string {
  return `agt_${crypto.randomBytes(4).toString("hex")}`;
}

/**
 * The key a Slot's compaction model resolves under (ticket 26). A compaction
 * model is resolved exactly like an Agent's model, except that its faux script
 * key is `<slot>:compaction`: a scripted compaction model has turns of its own
 * and never eats the Agent's.
 */
function compactionModelSlotKey(slot: string): string {
  return `${slot}:compaction`;
}

/** Resolve one Slot's compaction model (ticket 26): any configured Provider's model. */
function resolveCompactionModel(
  spec: string,
  options: { slot: string; env: NodeJS.ProcessEnv; providers?: ProviderService },
): ResolvedModel {
  return resolveModel(spec.trim(), {
    slot: compactionModelSlotKey(options.slot),
    env: options.env,
    ...(options.providers === undefined ? {} : { providers: options.providers }),
  });
}

/**
 * The `CompactionModel` handle of a resolved model (ticket 26): one
 * `complete()` call is one model request of the compaction model, answered with
 * its text and the token counts it reported. A request that fails or is aborted
 * throws, which the compaction provider treats as a failed compaction (the
 * request then goes out uncompacted).
 */
function compactionModelHandle(
  resolved: ResolvedModel,
  /** Stays the same for the Agent, so the Provider can cache what its compactions have in common. */
  conversationId: string,
): {
  providerId: string;
  modelId: string;
  spec: string;
  complete: (
    request: CompactionModelRequest,
    options?: { signal?: AbortSignal },
  ) => Promise<CompactionModelResponse>;
} {
  return {
    providerId: resolved.provider,
    modelId: resolved.modelId,
    spec: resolved.spec,
    complete: async (request, options) => {
      const context = normalizeContext({
        ...(request.systemPrompt === undefined ? {} : { systemPrompt: request.systemPrompt }),
        messages: [...request.messages],
      });
      const stream = await resolved.streamSimple(resolved.model, context, {
        sessionId: conversationId,
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
        ...(request.maxOutputTokens === undefined ? {} : { maxTokens: request.maxOutputTokens }),
      });
      const message = await stream.result();
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        throw new Error(
          `the compaction model ${resolved.spec} answered ${message.stopReason}` +
            `${message.errorMessage === undefined ? "" : `: ${message.errorMessage}`}`,
        );
      }
      const text = message.content
        .filter((block) => block.type === "text")
        .map((block) => (block as { text?: string }).text ?? "")
        .join("\n");
      const usage = (message as { usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } })
        .usage;
      return {
        text,
        usage: {
          input: usage?.input ?? 0,
          output: usage?.output ?? 0,
          cacheRead: usage?.cacheRead ?? 0,
          cacheWrite: usage?.cacheWrite ?? 0,
        },
      };
    },
  };
}

/** True when a Session is over: it never runs again. */
export function isTerminalStatus(status: string): boolean {
  return (TERMINAL_SESSION_STATUSES as readonly string[]).includes(status);
}

/**
 * A Session's **title** (ticket 14): the first non-blank line of its prompt,
 * its runs of whitespace squashed to one space, at most 120 characters. There
 * is no title field on a Session yet, so this is what a Tombstone reports and
 * what the Dashboard shows for a Session that has no prompt to show. The one
 * implementation lives in `src/notifications/content.ts` (ticket 15).
 */
export { sessionTitleOf };

function toTombstone(row: TombstoneRow): Tombstone {
  let usage: unknown;
  try {
    usage = JSON.parse(row.usage);
  } catch (error) {
    throw new Error(`the Tombstone of ${row.sessionId} holds unreadable usage: ${errorMessage(error)}`);
  }
  if (!Value.Check(UsageTotalsSchema, usage)) {
    throw new Error(`the Tombstone of ${row.sessionId} holds usage that does not match the UsageTotals schema`);
  }
  let prLinks: unknown = [];
  try {
    prLinks = JSON.parse(row.prLinks);
  } catch (error) {
    void error;
  }
  return {
    sessionId: row.sessionId,
    workflow: row.workflow as WorkflowName,
    model: row.model,
    title: row.title,
    project: row.project,
    createdAt: row.createdAt,
    finishedAt: row.finishedAt,
    archivedAt: row.archivedAt,
    deletedAt: row.deletedAt,
    outcome: { status: row.outcomeStatus as SessionStatus, error: row.outcomeError },
    usage,
    prLinks: Array.isArray(prLinks) ? prLinks.filter((link): link is string => typeof link === "string") : [],
  };
}

/** "12.3 GB", "512 MB", "0 B": bytes for a log line or a notice message. */
export function formatBytesForLog(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "kB", "MB", "GB", "TB", "PB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return unit === 0 ? `${value} B` : `${value.toFixed(1)} ${units[unit] as string}`;
}

/** The hazard scan of one store, turning its errors into the API's answers. */
function scanHazardsOf(store: SandboxStore): GitHazardReport {
  try {
    return store.scanGitHazards();
  } catch (error) {
    if (error instanceof SandboxError) {
      if (error.code === "git_unavailable") throw new FactoryError(503, "git_unavailable", error.message);
      throw new FactoryError(500, "internal_error", `the Sandbox could not be scanned: ${error.message}`);
    }
    throw error;
  }
}

/**
 * The API's answer for a Sandbox source that cannot be used: a `400` naming
 * what was wrong (an Import root denial, a bad URL or archive, an oversized
 * archive, an entry that cannot be imported). Anything else is a `500`.
 */
function sourceError(error: unknown): FactoryError {
  if (error instanceof FactoryError) return error;
  if (error instanceof SandboxError) {
    switch (error.code) {
      case "import_root_denied":
        return new FactoryError(400, "import_root_denied", error.message);
      case "invalid_source":
        return new FactoryError(400, "invalid_source", error.message);
      case "unsupported_entry":
        return new FactoryError(400, "unsupported_entry", error.message);
      case "archive_too_large":
        return new FactoryError(400, "archive_too_large", error.message);
      default:
        return new FactoryError(500, "internal_error", `the Sandbox could not be created: ${error.message}`);
    }
  }
  return new FactoryError(500, "internal_error", errorMessage(error));
}

/** Export a Sandbox store, turning a store error into the API's answer. */
function exportSandbox(store: SandboxStore): ExportResult {
  try {
    return store.export();
  } catch (error) {
    if (error instanceof SandboxError) {
      if (error.code === "invalid_argument") {
        throw conflict("invalid_state", `the Sandbox cannot be exported: ${error.message}`);
      }
      throw new FactoryError(500, "internal_error", `the Sandbox could not be exported: ${error.message}`);
    }
    throw error;
  }
}

function toAgentSummary(row: AgentRow, container: ContainerState, usage: UsageTotals): AgentSummary {
  return {
    id: row.id,
    sessionId: row.sessionId,
    slot: row.slot,
    role: row.role as AgentRole,
    model: row.model,
    status: row.status as AgentStatus,
    container,
    usage,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toSession(
  row: SessionRow,
  agents: AgentSummary[],
  subagents: Subagent[],
  usage: UsageTotals,
): Session {
  return {
    id: row.id,
    workflow: row.workflow as WorkflowName,
    prompt: row.prompt,
    model: row.model,
    project: row.project,
    identity: row.identity,
    autoApproveFinal: row.autoApproveFinal,
    status: row.status as SessionStatus,
    paused: row.paused,
    pauseReason: row.pauseReason as Session["pauseReason"],
    pauseDetail: row.pauseDetail,
    recipients: row.recipients,
    archived: row.archived,
    archivedAt: row.archivedAt,
    finishedAt: row.finishedAt,
    environment: row.environment,
    image: row.image,
    secrets: row.secrets,
    skills: row.skills.map((entry) => ({ name: entry.name, contentHash: entry.contentHash })),
    error: row.error,
    usage,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    bindings: row.bindings,
    limits: { ...row.limits },
    tokenBudget: row.tokenBudget,
    plan: row.plan,
    issueSet: row.issueSet,
    epic: row.epic,
    issue: row.issue,
    tiers: row.tiers,
    options: { ...row.options },
    subagents,
    agents,
  };
}

function invalid(message: string): FactoryError {
  return new FactoryError(400, "invalid_request", message);
}

/** One Binding row as a Workflow sees it (ticket 33). */
function toWorkflowBinding(row: BindingRow): WorkflowBinding {
  return { kind: row.kind, owner: row.owner, repo: row.repo, number: row.number, url: row.url, state: row.state };
}

/** A Session's limits in one log line (ticket 22): `null` (unlimited) as `unlimited`. */
function limitsSummary(limits: SessionLimits): string {
  const show = (value: number | null): string => (value === null ? "unlimited" : String(value));
  return (
    `depth ${show(limits.maxDepth)}, concurrent active Agents ${show(limits.maxConcurrentActiveAgents)}, ` +
    `total spawned ${show(limits.maxTotalSpawned)}, review rejections ${show(limits.maxReviewRejections)}`
  );
}

/**
 * The generic tools a Slot's Agent is actually given (ticket 21): its Agent
 * definition's `allowedTools`, except that a Slot its Workflow declares
 * `read-only` and a Workflow option turns into a writer (`SlotSpec.overlayWhen`)
 * gets **every** generic tool the Factory offers. The definition of a
 * read-only Slot — the bundled `orchestrator`, say — lists read tools because
 * the Slot is read-only; when the Session is launched with `orchestratorWrites`
 * the orchestrator has an Overlay of its own to write in, and a tool list that
 * cannot write would make the option useless.
 */
function allowedToolsFor(
  slot: SlotSpec,
  declaration: SlotSpec,
  definition: { allowedTools: readonly string[] },
  options: Readonly<Record<string, boolean>> | undefined,
): string[] {
  if (declaration.overlay === "read-only" && slot.overlay !== "read-only") return [...AGENT_GENERIC_TOOLS];
  return [...definition.allowedTools];
}

/**
 * Resolve a launch's Workflow options (ticket 21): the effective set is the
 * Workflow's declared defaults with the launch's `options` applied. A key the
 * Workflow does not declare, or a value that is not a boolean, is a
 * `400 invalid_request` — raised before the Session, its Sandbox or its Agents
 * exist.
 */
function resolveWorkflowOptions(
  workflow: RegisteredWorkflow,
  requested: Readonly<Record<string, boolean>> | undefined,
): Record<string, boolean> {
  const declared = workflow.options ?? {};
  const names = Object.keys(declared);
  const effective: Record<string, boolean> = {};
  for (const [name, spec] of Object.entries(declared)) effective[name] = spec.default;
  for (const [name, value] of Object.entries(requested ?? {})) {
    if (declared[name] === undefined) {
      throw invalid(
        `the ${workflow.name} Workflow has no option ${JSON.stringify(name)}: ` +
          (names.length === 0
            ? "it declares no options"
            : `its options are ${names.map((entry) => JSON.stringify(entry)).join(", ")}`),
      );
    }
    if (typeof value !== "boolean") {
      throw invalid(
        `the option ${JSON.stringify(name)} of the ${workflow.name} Workflow is a ${declared[name]?.type ?? "boolean"}: ` +
          "give `true` or `false`",
      );
    }
    effective[name] = value;
  }
  return effective;
}

/** The text of a replayed system-prompt entry, or null when there is none. */
function systemPromptOf(entry: TranscriptEntry | undefined): string | null {
  if (entry === undefined || entry.role !== "system") return null;
  const content = (entry.message as { content?: unknown }).content;
  if (typeof content === "string") return content.trim() === "" ? null : content;
  if (!Array.isArray(content)) return null;
  const text = content
    .filter(
      (block): block is { type: string; text: string } =>
        typeof block === "object" &&
        block !== null &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string",
    )
    .map((block) => block.text)
    .join("");
  return text.trim() === "" ? null : text;
}

/**
 * The skills one Slot's Agent is told about: the ones its binding gives it,
 * plus any the Session gained at runtime (a skill no Slot's binding names).
 * Another Slot's default skills are not this Slot's.
 */
function slotSkillListing(
  binding: ResolvedSlotBinding,
  bindings: readonly ResolvedSlotBinding[],
  sessionSkills: readonly SkillListing[],
): SkillListing[] {
  const own = new Set(binding.skills);
  const others = new Set<string>();
  for (const other of bindings) {
    if (other.slot === binding.slot) continue;
    for (const name of other.skills) if (!own.has(name)) others.add(name);
  }
  return sessionSkills.filter((skill) => own.has(skill.name) || !others.has(skill.name));
}

/** A list of skill names without duplicates, in order. */
function uniqueSkills(names: readonly string[]): string[] {
  const out: string[] = [];
  for (const name of names) if (!out.includes(name)) out.push(name);
  return out;
}

/** Every Cache path any Slot's Environment declares, as the Sandbox store's derived paths. */
function derivedPathsForSlots(slots: Map<string, RunningSlot>): string[] {
  const paths = new Set<string>();
  for (const slot of slots.values()) {
    for (const derived of derivedPathsOf(slot.environment)) paths.add(derived);
  }
  return [...paths];
}

/**
 * Wait for `promise`, but no longer than `ms`. The timer is cleared as soon as
 * the promise settles, so a bounded wait never keeps the process alive: a
 * daemon that has stopped its Sessions must be able to exit at once.
 */
async function waitAtMost(promise: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  await Promise.race([promise, timeout]);
  if (timer !== undefined) clearTimeout(timer);
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Wait for a Job's pid file to appear (ticket 24): the runner writes it as soon
 * as it has started the command. Null when there is still none after `ms`.
 */
async function waitForPid(pidFile: string, ms: number): Promise<number | null> {
  const deadline = Date.now() + ms;
  for (;;) {
    const pid = readJobPid(pidFile);
    if (pid !== null) return pid;
    if (Date.now() >= deadline) return null;
    await sleepMs(50);
  }
}

/**
 * Wait for a Job's exit file (ticket 24): the runner writes it when the command
 * has ended. Null when there is still none after `ms`.
 */
async function waitForExitCode(exitFile: string, ms: number): Promise<number | null> {
  const deadline = Date.now() + ms;
  for (;;) {
    const code = readExitCode(exitFile);
    if (code !== null) return code;
    if (Date.now() >= deadline) return null;
    await sleepMs(50);
  }
}

/** A cursor or limit query parameter: a non-negative integer, or a 400. */
function integerParam(name: string, raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  if (!/^\d+$/.test(raw.trim())) throw invalid(`${name} must be a non-negative integer (got ${JSON.stringify(raw)})`);
  const value = Number.parseInt(raw.trim(), 10);
  if (value < min || value > max) throw invalid(`${name} must be between ${min} and ${max} (got ${value})`);
  return value;
}

/**
 * Parse the transcript page's `limit` (ticket 11): default 200; a positive
 * integer above the cap is clamped to the cap, anything else is a 400. A page
 * never holds a whole transcript, however large a `limit` it asked for.
 */
function transcriptLimit(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_TRANSCRIPT_PAGE;
  if (!/^\d+$/.test(raw.trim())) throw invalid(`limit must be a positive integer (got ${JSON.stringify(raw)})`);
  const value = Number.parseInt(raw.trim(), 10);
  if (value < 1) throw invalid(`limit must be a positive integer (got ${value})`);
  return Math.min(value, MAX_TRANSCRIPT_PAGE);
}

/** A tool call of the conversation that has no tool result yet. */
interface OpenToolCall {
  id: string;
  name: string;
}

/**
 * The tool calls in a conversation that no tool result answers: what was in
 * flight when the Factory stopped. Order is the order of the calls.
 */
export function openToolCalls(messages: readonly Message[]): OpenToolCall[] {
  const answered = new Set<string>();
  for (const message of messages) {
    if (message.role === "toolResult") answered.add(message.toolCallId);
  }
  const open: OpenToolCall[] = [];
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const block of message.content) {
      if (block.type === "toolCall" && !answered.has(block.id)) open.push({ id: block.id, name: block.name });
    }
  }
  return open;
}

/** The tool result the Factory records for a call a crash interrupted. */
export function interruptedToolResult(call: OpenToolCall): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: call.id,
    toolName: call.name,
    content: [{ type: "text", text: INTERRUPTED_TOOL_RESULT }],
    isError: true,
    timestamp: Date.now(),
  };
}

/** The last entry of a phase that is an actual message (failed requests are skipped). */
function effectiveTail(entries: readonly TranscriptEntry[]): TranscriptEntry | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index] as TranscriptEntry;
    if (isFailedTurn(entry.message as Message)) continue;
    return entry;
  }
  return undefined;
}

/** The tool call of an earlier assistant turn that a tool result answers. */
function toolCallOf(
  entries: readonly TranscriptEntry[],
  before: number,
  toolCallId: string,
): { name: string; args: Record<string, unknown> } | null {
  for (let index = before - 1; index >= 0; index -= 1) {
    const message = (entries[index] as TranscriptEntry).message as Message;
    if (message.role !== "assistant") continue;
    for (const block of message.content) {
      if (block.type === "toolCall" && block.id === toolCallId) {
        return { name: block.name, args: block.arguments as Record<string, unknown> };
      }
    }
  }
  return null;
}

/**
 * Read a phase out of an Agent's transcript: has it already handed over (the
 * `round`-th handoff of its legal control tools)? Has its opening message been
 * delivered? And what is the next thing the loop does?
 *
 * The transcript is the only state this needs, which is what makes a restart
 * idempotent: running it twice on the same transcript gives the same answer.
 */
export function inspectPhase(
  entries: readonly TranscriptEntry[],
  spec: { slot: string; legal: readonly string[]; purpose: TranscriptPurpose; round: number; waitTool?: string },
): PhaseInspection {
  const handoffs: number[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index] as TranscriptEntry;
    if (entry.role !== "toolResult") continue;
    const message = entry.message as ToolResultMessage;
    if (message.isError === true || !spec.legal.includes(message.toolName)) continue;
    handoffs.push(index);
  }
  if (handoffs.length >= spec.round) {
    const index = handoffs[spec.round - 1] as number;
    const entry = entries[index] as TranscriptEntry;
    const message = entry.message as ToolResultMessage;
    const call = toolCallOf(entries, index, message.toolCallId);
    if (call === null) {
      throw new Error(`the ${spec.slot} transcript holds a ${message.toolName} result without its tool call`);
    }
    return {
      handoff: { tool: message.toolName, params: call.args, at: entry.at },
      next: "continue",
      nudges: 0,
    };
  }
  // The phase's activity is what the Agent did since its last handoff: the
  // opening message, the turns it answered and the nudges it was given.
  const start = handoffs.length === 0 ? 0 : (handoffs[handoffs.length - 1] as number) + 1;
  const phase = entries.slice(start);
  const delivered = phase.some(
    (entry) => entry.role === "user" && entry.source === "factory" && entry.purpose === spec.purpose,
  );
  const nudges = nudgesSinceProgress(phase);
  if (!delivered) return { handoff: null, next: "send", nudges: 0 };
  const tail = effectiveTail(phase);
  if (tail === undefined || tail.role === "user") return { handoff: null, next: "continue", nudges };
  if (tail.role === "toolResult") {
    // A `wait` call ends the turn with its result in the transcript (ticket
    // 25): the Agent is **waiting**, not between turns. Recovery puts it back
    // on the bus (or delivers the wake it is owed); it is never a turn that
    // ended without a control tool, so it is never nudged.
    const result = tail.message as ToolResultMessage;
    if (result.isError !== true && result.toolName === (spec.waitTool ?? WAIT_TOOL_NAME)) {
      return { handoff: null, next: "wait", nudges };
    }
    return { handoff: null, next: "continue", nudges };
  }
  if (tail.role === "assistant") {
    const hasToolCalls = (tail.message as AssistantMessage).content.some((block) => block.type === "toolCall");
    // A tool call whose result the crash swallowed was answered with an
    // interrupted result when the Agent was reopened, so a turn with tool
    // calls cannot be the tail here; `continue` is the safe answer anyway.
    return { handoff: null, next: hasToolCalls ? "continue" : "nudge", nudges };
  }
  return { handoff: null, next: "continue", nudges };
}

/**
 * How many nudges in a row an Agent has been given without doing any work in
 * between. A tool call that succeeded is work, so an Agent that needs an
 * occasional nudge over a long task never runs out of them.
 */
export function nudgesSinceProgress(phase: readonly TranscriptEntry[]): number {
  let nudges = 0;
  for (let index = phase.length - 1; index >= 0; index -= 1) {
    const entry = phase[index] as TranscriptEntry;
    if (entry.role === "toolResult" && (entry.message as ToolResultMessage).isError !== true) break;
    if (entry.role === "user" && entry.source === "factory" && entry.purpose === "nudge") nudges += 1;
  }
  return nudges;
}

function tooManyRequests(slot: string, requests: number): string {
  return `${slot} made ${requests} model requests without handing anything over`;
}

/** The Factory: everything the daemon does with Sessions. */
export class Factory {
  #home: string;
  #store: FactoryStore;
  #env: NodeJS.ProcessEnv;
  #runtime: AgentRuntime;
  #containers: ContainerRuntime;
  #providers: ProviderService;
  #log: (line: string) => void;
  #running = new Map<string, RunningSession>();
  #closed = false;
  #shutdown = new AbortController();
  #settings: SettingsService;
  #uploads: UploadStore;
  #environments: EnvironmentService;
  #secrets: SecretsService;
  #skills: SkillsService;
  #definitions: AgentDefinitionService;
  /** The Git identities (ticket 30): the bot user plus the Secret its token lives in. */
  #identities: GitIdentitiesService;
  /** The Projects (ticket 30): repositories with the defaults a launch in them starts from. */
  #projects: ProjectsService;
  /** The GitHub REST client (ticket 30): the seam tickets 31–34 build on. */
  #github: GitHubApiClient;
  /** Where GitHub events come from (ticket 31): the polling source, or a test's fake one. */
  #eventSource: EventSource;
  #workflows: WorkflowRegistry;
  /** The Compaction strategies a Slot may name (ticket 26): `truncation`, plus any a test registered. */
  #compactionStrategies: CompactionRegistry;
  #helpers: HarnessHelpers | null | undefined;
  #nestedConfig: string | null = null;
  #events: FactoryEventSink | undefined;
  #idle: IdleMonitor;
  #freeSpace: FreeSpaceProbe;
  #diskGuardIntervalMs: number;
  #diskGuard: DiskGuard;
  /** Test-only cap on the guard's threshold (see `testDiskGuardCap`); null in production. */
  #diskGuardCap: number | null;
  #storage: StorageService;
  #notifications: NotificationService;
  #setup: SetupService;
  /** The one watcher that notices when a background Job ends (ticket 24). */
  #jobs: JobWatcher;
  /** The event bus every wait is woken by (ticket 25). */
  #bus: EventBus;
  /**
   * The resolvers of the Agents that are waiting right now (ticket 25), keyed
   * by Session and Agent: an event that matches an Agent's wait, an abort, a
   * Factory shutdown, or the end of the Session calls its resolver.
   */
  #sleepers = new Map<string, () => void>();
  /** How many model requests one phase may make before the Operator is asked (`MAX_PHASE_REQUESTS`). */
  #maxPhaseRequests: number;
  /**
   * The issues a `@mention` Session is being launched for right now (ticket
   * 34), keyed `<owner>/<repo>#<number>`: two mentions of one unbound issue
   * that arrive together would otherwise both launch. The store's unique
   * `bindings_resource` is the durable backstop; this is the first.
   */
  #mentionLaunches = new Set<string>();

  constructor(options: FactoryOptions) {
    this.#home = path.resolve(options.home);
    this.#store = options.store;
    this.#env = options.env ?? process.env;
    const rawLog = options.log ?? (() => {});
    const secretFile = new SecretFile(path.join(this.#home, "secrets.json"));
    this.#secrets = options.secrets ?? new SecretsService({ secrets: secretFile, store: this.#store, log: rawLog });
    // No line the Factory logs may carry a Secret's value: every line passes
    // the redactor of all stored Secrets first.
    this.#log = (line: string): void => rawLog(this.#secrets.redactAll(line));
    this.#events = options.events;
    if (this.#events !== undefined) {
      // Every store write that changes a Session or one of its Agents becomes a
      // live event for the Dashboard's WebSocket subscribers (ticket 11).
      this.#store.setChangeListener((sessionId) => this.#sessionChanged(sessionId));
    }
    this.#runtime = options.runtime ?? new PiAgentRuntime();
    this.#maxPhaseRequests = options.maxPhaseRequests ?? MAX_PHASE_REQUESTS;
    this.#containers = options.containers ?? new PodmanRuntime({ env: this.#env, log: this.#log });
    this.#providers =
      options.providers ??
      new ProviderService({
        store: this.#store,
        secrets: secretFile,
        log: this.#log,
      });
    // The idle monitor (ticket 12): one timer for the Factory that stops the
    // Container of every Agent that has been idle for the idle grace period.
    this.#idle = new IdleMonitor({
      graceMs: () => this.#settings.idleGraceMs(),
      log: this.#log,
    });
    // A settings change re-plans the idle timer at once, so a shorter grace
    // period applies to Agents that are already idle; and the disk guard takes
    // one check right away, so a raised threshold acts at once (ticket 14).
    this.#settings = new SettingsService(this.#store, {
      onChange: () => {
        this.#idle.reconfigure();
        if (this.#diskGuard.armed) this.#diskGuard.check();
      },
      // The SMTP password is a named Secret (ticket 15): the settings report
      // whether one is stored, and the mail transport reads the value; it is
      // never stored in the settings table, in SQLite or in a response.
      smtpPassword: () => this.#secrets.values([SMTP_PASSWORD_SECRET])[0]?.value ?? null,
    });
    this.#notifications = new NotificationService({
      store: this.#store,
      settings: this.#settings,
      secrets: this.#secrets,
      home: this.#home,
      env: this.#env,
      log: this.#log,
      ...(this.#events === undefined ? {} : { events: this.#events }),
      ...(options.mailTransport === undefined ? {} : { transport: options.mailTransport }),
    });
    this.#freeSpace = options.freeSpace ?? statfsProbe(this.#home);
    this.#diskGuardIntervalMs = options.diskGuardIntervalMs ?? DEFAULT_DISK_GUARD_INTERVAL_MS;
    // A Factory that was handed a fake free-space probe (a test driving the
    // guard) keeps the Operator's threshold exactly: the test decides what
    // free space is, so there is nothing host-dependent to cap.
    this.#diskGuardCap = options.freeSpace === undefined ? testDiskGuardCap(this.#env) : null;
    // The disk guard (ticket 14): when free space on the data filesystem drops
    // below the Operator's threshold, every Session that is not finished is
    // paused and the owner is notified; new launches are refused while it is
    // active. Nothing resumes on its own when free space recovers.
    this.#diskGuard = new DiskGuard({
      probe: this.#freeSpace,
      thresholdBytes: () => this.#diskGuardThreshold(),
      onBelow: () => this.#pauseAllForDiskGuard(),
      log: this.#log,
    });
    this.#storage = new StorageService({
      home: this.#home,
      store: this.#store,
      isOver: isTerminalStatus,
      log: this.#log,
    });
    this.#uploads = new UploadStore(this.#home);
    this.#environments =
      options.environments ??
      new EnvironmentService({
        home: this.#home,
        store: this.#store,
        containers: this.#containers,
        log: this.#log,
      });
    this.#environments.ensureBuiltin();
    // The Git identities (ticket 30): their records in SQLite, their tokens in
    // the named Secrets of the secrets file. Constructed before the setup
    // service, whose optional `git-identity` step reports whether one exists.
    this.#identities = new GitIdentitiesService({ store: this.#store, secrets: this.#secrets, log: this.#log });
    // The first-run setup (ticket 17): what a fresh data directory still needs.
    this.#setup = new SetupService({
      store: this.#store,
      providers: this.#providers,
      environments: this.#environments,
      env: this.#env,
      gitIdentities: () => this.#identities.list().map((identity) => identity.login),
      log: this.#log,
    });
    this.#skills =
      options.skills ??
      new SkillsService({
        home: this.#home,
        store: this.#store,
        env: this.#env,
        log: this.#log,
      });
    // The Agent definitions (ticket 18): plain files under the data directory,
    // seeded with the bundled ones when missing. Seeding happens here, on every
    // start, so an existing data directory gains any new bundled definition
    // and an edited one is never overwritten.
    this.#definitions =
      options.agentDefinitions ?? new AgentDefinitionService({ home: this.#home, log: this.#log });
    // The Workflows this Factory can run (ticket 18): the built-ins, plus any
    // a test registered. An authoring error in a definition throws here.
    this.#workflows = new WorkflowRegistry(options.workflows ?? []);
    // The Compaction strategies (ticket 26): v1's truncation heuristics, plus
    // any a test registered. A name nothing registered is refused at launch.
    this.#compactionStrategies = defaultCompactionRegistry(options.compactionStrategies ?? []);
    // The Projects (ticket 30): a repository plus the defaults a launch in it
    // starts from. Every record one names is checked when it is written.
    this.#projects = new ProjectsService({
      store: this.#store,
      workflows: this.#workflows,
      environments: this.#environments,
      skills: this.#skills,
      secrets: this.#secrets,
      identities: this.#identities,
      definitions: this.#definitions,
      compactionStrategies: this.#compactionStrategies,
      validateModel: (spec: string): void => {
        // A Project's model is checked the way a Tier's is: the string must
        // parse and a Provider other than the faux one must exist. It is not
        // resolved through a Slot — a faux script names the Slots a Session
        // actually has, and a Project is written before any Session exists.
        const parsed = parseModelSpec(spec);
        if (parsed === null) {
          throw invalid(`invalid model string ${JSON.stringify(spec)}: it must look like \`<provider>/<model>\``);
        }
        if (parsed.provider !== "faux") this.#providers.endpoint(parsed.provider, parsed.modelId);
      },
      log: this.#log,
    });
    // The GitHub REST client (ticket 30): its base URL is the real API unless
    // the environment (or a test) points it at a fake one. No request is made
    // until a Session needs an issue fetched.
    this.#github = new GitHubApiClient({
      baseUrl: options.githubApiUrl ?? this.#env[GITHUB_API_URL_ENV] ?? undefined,
      log: this.#log,
    });
    // The bundled skills (ticket 30): the Factory's own, seeded into the
    // library with the source kind `bundled`. Idempotent: a missing one is
    // installed, one whose bundled files changed is refreshed unless pinned.
    this.#skills.ensureBundledSkills();
    // Background Jobs (ticket 24): one watcher for the Factory, which notices
    // from the exit file in the Agent's scratch space that a Job's command
    // ended, and — much more rarely — asks the runtime whether a Job's
    // Container is still there.
    this.#jobs = new JobWatcher({
      containerExists: async (name: string): Promise<boolean> =>
        this.#containers.containerExists === undefined ? true : await this.#containers.containerExists(name),
      onExit: (job, exitCode) => {
        this.#jobEnded(job, exitCode);
      },
      onLost: (job) => {
        this.#jobLost(job);
      },
      log: this.#log,
    });
    // The event bus (ticket 25): every wait of every Agent of this Factory
    // listens here, and the timers of the waits are the bus's own (cancellable,
    // and unref'd so a wait pending for days never keeps the daemon alive).
    this.#bus = new EventBus({ log: this.#log });
    this.#bus.subscribe((event) => this.#onWaitEvent(event));
    // GitHub events (ticket 31): the polling `EventSource`, unless a test
    // handed in the fake one. It polls nothing until a Session's Agent has
    // `watch`ed a pull request or issue, and it is stopped in `close()`.
    this.#eventSource =
      options.eventSource ??
      eventSourceFromEnv(this.#env, this.#log) ??
      new PollingEventSource({
        targets: () => this.#watchTargets(),
        github: this.#github,
        tokenFor: (target) => this.#tokenForTarget(target),
        mentions: () => this.#mentionSources(),
        observe: (target, observation) => {
          this.#observeBinding(target, observation);
        },
        log: this.#log,
      });
    try {
      void this.#eventSource.start((event) => this.#onGitHubEvent(event));
    } catch (error) {
      this.#log(`github events: the ${this.#eventSource.name} EventSource could not start: ${errorMessage(error)}`);
    }
  }

  /** The Agent definitions: editable Markdown files with frontmatter (ticket 18). */
  get agentDefinitions(): AgentDefinitionService {
    return this.#definitions;
  }

  /** The Workflows this build runs (ticket 18): they are code, not dashboard data. */
  get workflows(): WorkflowRegistry {
    return this.#workflows;
  }

  /** The Skill library: installed skills, pins, and each Session's `/skills` view. */
  get skills(): SkillsService {
    return this.#skills;
  }

  /** The Git identities (ticket 30): the bot users and the Secrets their tokens live in. */
  get gitIdentities(): GitIdentitiesService {
    return this.#identities;
  }

  /** The Projects (ticket 30): repositories with the defaults a launch in them starts from. */
  get projects(): ProjectsService {
    return this.#projects;
  }

  /** The GitHub REST client (ticket 30): the seam tickets 31–34 extend. */
  get github(): GitHubApiClient {
    return this.#github;
  }

  /** The Environments: their Dockerfiles, descriptions, Cache paths and build state. */
  get environments(): EnvironmentService {
    return this.#environments;
  }

  /** The Provider records: keys, model metadata and Provider limits. */
  get providers(): ProviderService {
    return this.#providers;
  }

  /** The named Secrets: their values (in the owner-only file), names and metadata. */
  get secrets(): SecretsService {
    return this.#secrets;
  }

  /**
   * Redact every stored Secret's value from text — for the daemon log and for
   * API error bodies, which are not tied to one Session's grants.
   */
  redactAll(text: string): string {
    return this.#secrets.redactAll(text);
  }

  /** The Operator's settings: the Import roots and the Container idle grace period. */
  get settings(): SettingsService {
    return this.#settings;
  }

  /** The first-run setup: the Podman check, the steps and whether the flow is needed (ticket 17). */
  get setup(): SetupService {
    return this.#setup;
  }

  /**
   * The idle monitor (ticket 12): the one timer that stops an idle Agent's
   * Container after the grace period. Exposed for diagnostics and tests.
   */
  get idle(): IdleMonitor {
    return this.#idle;
  }

  /** The archives the Operator uploaded, waiting for the launch that consumes them. */
  get uploads(): UploadStore {
    return this.#uploads;
  }

  /** Every Session, newest first. */
  listSessions(): Session[] {
    return this.#store.listSessions().map((row) => this.#sessionOf(row));
  }

  /** One Session. Throws a 404 `FactoryError` when there is no such Session. */
  getSession(id: string): Session {
    const row = this.#requireSession(id);
    return this.#sessionOf(row);
  }

  /** One stored Session as the API reports it, with its Agents, Subagents and usage (tickets 13, 20). */
  #sessionOf(row: SessionRow): Session {
    const { agents, nested } = this.#agentViews(row.id);
    const subagents = row.subagents.map((subagent) => ({
      ...subagent,
      agents: nested.get(subagent.id) ?? [],
    }));
    return toSession(row, agents, subagents, this.#store.usageTotalsForSession(row.id));
  }

  /**
   * A Session's Agents as the API reports them, with whether a Container is up
   * right now: the Session's own Slots (`agents`) and, keyed by Subagent id,
   * each Subagent's own Agents (ticket 20).
   */
  #agentViews(sessionId: string): { agents: AgentSummary[]; nested: Map<string, AgentSummary[]> } {
    const usage = this.#store.usageTotalsByAgentInSession(sessionId);
    const live = this.#running.get(sessionId);
    const agents: AgentSummary[] = [];
    const nested = new Map<string, AgentSummary[]>();
    for (const row of this.#store.listAgents(sessionId)) {
      const agent = live?.agents.find((candidate) => candidate.slot === row.slot);
      const summary = toAgentSummary(
        row,
        agent?.container.hasContainer === true ? "running" : "stopped",
        usage.get(row.id) ?? emptyUsageTotals(),
      );
      if (row.subagentId === null) {
        agents.push(summary);
        continue;
      }
      const list = nested.get(row.subagentId) ?? [];
      list.push(summary);
      nested.set(row.subagentId, list);
    }
    return { agents, nested };
  }

  /**
   * Refuse an Agent id that is not a safe key (ticket 20): it becomes a
   * directory name under the Session's data and a URL segment, so a path
   * separator, `..` or anything outside the documented charset is a `400`.
   */
  #requireAgentKey(slot: string): void {
    const problem = agentKeyProblem(slot);
    if (problem !== null) throw invalid(`invalid Agent id ${JSON.stringify(slot)}: ${problem}`);
  }

  #requireSession(id: string): SessionRow {
    const row = this.#store.getSession(id);
    if (row === null) throw notFound(`no Session ${id}`);
    return row;
  }

  /**
   * An archived Session is read-only (ticket 14): it keeps its transcripts,
   * Plans, reports and statistics and nothing else, so pausing, resuming,
   * aborting, approving, messaging or exporting it is a `409 invalid_state`.
   * Archiving it again is fine (it changes nothing), and its transcript stays
   * readable.
   */
  #requireNotArchived(row: SessionRow, action: string): void {
    if (!row.archived) return;
    throw conflict(
      "invalid_state",
      `the Session ${row.id} is archived, so it cannot be ${action}: an archived Session keeps only its ` +
        "transcripts, Plans, reports and statistics, and its record is read-only",
    );
  }

  // -- usage and cost (ticket 13) -----------------------------------------

  /**
   * Record one model request's usage: its token counts, the price that applies
   * to its model **now** and the cost estimate that follows from it. The row
   * keeps that price and cost for good, so editing a price later changes the
   * estimates of later requests only.
   *
   * `requestKey` is the record's idempotence key. For a request whose
   * assistant message is a transcript entry the Factory passes
   * `transcript:<entry id>` (see `#recordAssistantUsage`), so replaying a
   * transcript after a restart can never count the same request twice. A model
   * call the Factory makes outside an Agent's transcript — compaction
   * (tickets 26–29) — passes a key of its own, e.g. `aux:<id>`.
   *
   * Returns null when the request reported no tokens at all (there is nothing
   * to record), and `recorded: false` when the key had been recorded before.
   */
  recordUsage(input: {
    requestKey: string;
    sessionId?: string | null;
    agentId?: string | null;
    slot?: string | null;
    providerId: string;
    modelId: string;
    tokens: TokenCounts;
    /** When the response was finalized; now by default. */
    at?: string;
  }): { recorded: boolean; row: UsageRow } | null {
    if (tokenTotal(input.tokens) === 0) return null;
    const declared = this.#providers.modelPrice(input.providerId, input.modelId);
    const price = declared === null ? null : effectiveRates(declared);
    const costMicros = price === null ? null : estimateCostMicros(input.tokens, price);
    const result = this.#store.recordUsage({
      requestKey: input.requestKey,
      ...(input.at === undefined ? {} : { at: input.at }),
      sessionId: input.sessionId ?? null,
      agentId: input.agentId ?? null,
      slot: input.slot ?? null,
      providerId: input.providerId,
      modelId: input.modelId,
      tokensInput: input.tokens.input,
      tokensOutput: input.tokens.output,
      tokensCacheRead: input.tokens.cacheRead,
      tokensCacheWrite: input.tokens.cacheWrite,
      price,
      costMicros,
    });
    // A new usage record changes the Session's usage totals: publish the
    // Session so the Dashboard's cost updates live (ticket 11's session event).
    if (result.recorded && input.sessionId !== undefined && input.sessionId !== null) {
      this.#sessionChanged(input.sessionId);
      // …and it may have exhausted the Session's token budget (ticket 22):
      // this is the one hook every model request's usage goes through, an
      // Agent's transcript entries and a later compaction's own calls alike.
      this.#checkTokenBudget(input.sessionId);
    }
    return result;
  }

  // -- token budget (ticket 22) --------------------------------------------

  /**
   * Set (or clear) a Session's token budget. `null` removes the budget. The
   * budget may be raised (or lowered) while the Session runs, while it is
   * paused and while it is blocked; a terminal or archived Session keeps the
   * budget it had (`409 invalid_state`).
   *
   * When a Session is blocked on its token budget and the new budget is
   * unlimited or above what the Session has already used, the block **clears**
   * and the Session carries on: the pause and its gate go, the needs-you
   * inbox item clears and the Session makes its next model request. Raising
   * the budget to a value the usage has already reached leaves it blocked (and
   * blocks it at once if it was not); so does lowering the budget below what
   * the Session has used.
   */
  setTokenBudget(sessionId: string, tokenBudget: number | null): Session {
    const row = this.#requireSession(sessionId);
    this.#requireNotArchived(row, "given a token budget");
    if (isTerminalStatus(row.status)) {
      throw conflict(
        "invalid_state",
        `the Session ${sessionId} is ${row.status}, so its token budget cannot be changed`,
      );
    }
    const checked = resolveTokenBudget(tokenBudget);
    if (!checked.ok) throw invalid(checked.reason);
    const next = checked.tokenBudget;
    this.#store.setSessionTokenBudget(sessionId, next);
    this.#log(
      `session ${sessionId}: token budget ${next === null ? "removed (no budget)" : `set to ${next} tokens`}`,
    );
    this.#checkTokenBudget(sessionId);
    return this.getSession(sessionId);
  }

  /**
   * The Session's token budget check, run after every new usage record and
   * after a budget change: when the Session has a budget and its usage totals
   * have come to it or past it (`>=`), a non-terminal Session is **blocked** —
   * paused with the reason `token_budget`, its pause gate closed so no Agent of
   * it starts another model request, and its recipients told once per
   * crossing. When a raised budget no longer holds, the block clears.
   *
   * It is idempotent: the pause is set and the notification raised only when
   * the Session is not already blocked on its budget, and the usage records
   * are written one at a time, so two Agents finishing together produce one
   * pause and one notification.
   */
  #checkTokenBudget(sessionId: string): void {
    const row = this.#store.getSession(sessionId);
    if (row === null || row.archived) return;
    const used = this.#store.usageTotalsForSession(sessionId).tokens.total;
    const budget = row.tokenBudget;
    const exhausted = budget !== null && used >= budget;
    if (isTerminalStatus(row.status)) return;
    if (!exhausted) {
      if (row.paused && row.pauseReason === "token_budget") {
        // The budget was raised (or removed) above what the Session has used:
        // the block is over and the Session carries on.
        this.#store.setSessionPaused(sessionId, false);
        const running = this.#running.get(sessionId);
        running?.gate.resume();
        running?.wake?.();
        this.#log(
          `session ${sessionId}: the token budget is no longer exhausted (${used} of ${String(budget)} tokens); ` +
            "resuming",
        );
      }
      return;
    }
    if (row.paused && row.pauseReason === "token_budget") return;
    this.#store.setSessionPaused(sessionId, true, "token_budget");
    this.#running.get(sessionId)?.gate.pause();
    this.#log(
      `session ${sessionId}: the token budget is exhausted (${used} of ${budget} tokens); blocking the Session for the Operator`,
    );
    const detail = `the Session has used ${used} tokens, reaching its token budget of ${budget}`;
    this.#notify({
      kind: "session_blocked",
      dedupeKey: `session_blocked:${sessionId}:token_budget:${budget}:${used}`,
      sessionId,
      reason: "token_budget",
      detail,
      message:
        `The Session is blocked: ${detail}. The Factory paused it so it makes no further model requests. Raise ` +
        "the budget (PUT /api/sessions/{id}/budget) to let it carry on, or abort it.",
    });
  }

  /** The usage report `GET /api/usage` serves: totals overall and per day, Provider, Session and Agent. */
  usageReport(): UsageReport {
    return this.#store.usageReport();
  }

  // -- disk and retention (ticket 14) --------------------------------------

  /** The disk guard: free space, its threshold and its one timer. */
  get diskGuard(): DiskGuard {
    return this.#diskGuard;
  }

  /**
   * Start the disk guard: one check right away, then one every `intervalMs`.
   * The daemon calls it once the unfinished Sessions of the previous run are
   * recovered, so a Factory that starts on a full disk pauses them at once.
   * Arming a guard that is already armed never starts a second loop, and
   * `close()` stops the timer.
   */
  startDiskGuard(intervalMs: number = this.#diskGuardIntervalMs): void {
    this.#diskGuard.check();
    this.#diskGuard.arm(intervalMs);
  }

  /**
   * The threshold the guard compares free space against, in bytes: the
   * Operator's `disk.guardFreeBytes` setting (default 10 GiB), capped by the
   * test-only `PAT_A_MAT_TEST_DISK_GUARD_FREE_BYTES` when a test daemon set it
   * (see `testDiskGuardCap`). In production the cap is null and this is
   * exactly the setting. The Setting itself is never changed, and
   * `GET /api/storage` and the refused-launch error keep reporting the
   * Operator's Setting, so the API says what the Operator configured.
   */
  #diskGuardThreshold(): number {
    const chosen = this.#settings.diskGuardFreeBytes();
    return this.#diskGuardCap === null ? chosen : Math.min(chosen, this.#diskGuardCap);
  }

  /** `GET /api/sessions/{id}/storage`: what one Session uses on disk. */
  async sessionStorage(sessionId: string): Promise<SessionStorage> {
    const row = this.#store.getSession(sessionId);
    if (row === null) throw notFound(`no Session ${sessionId}`);
    return await this.#storage.sessionStorage(row);
  }

  /** `GET /api/storage`: free space, the guard, the data directory and every Session with its Layers. */
  async storageReport(): Promise<StorageReport> {
    let freeBytes = this.#diskGuard.freeBytes ?? 0;
    let totalBytes = this.#diskGuard.totalBytes ?? 0;
    try {
      freeBytes = this.#freeSpace.freeBytes();
      totalBytes = this.#freeSpace.totalBytes();
    } catch (error) {
      this.#log(`storage: free space could not be read: ${errorMessage(error)}`);
    }
    return await this.#storage.report({
      freeBytes,
      totalBytes,
      guard: {
        active: this.#diskGuard.active,
        activatedAt: this.#diskGuard.activatedAt,
        thresholdBytes: this.#settings.diskGuardFreeBytes(),
      },
    });
  }

  /**
   * The disk guard became active: free space crossed below the threshold.
   * Every Session that is not finished is paused — a Session that is already
   * paused keeps its pause, an `awaiting_final_approval` one is paused too, a
   * completed, failed or aborted one is left alone — and the owner is
   * notified. New launches are refused while the guard is active.
   */
  #pauseAllForDiskGuard(): void {
    const paused: string[] = [];
    let alreadyPaused = 0;
    let finished = 0;
    for (const row of this.#store.listSessions()) {
      if (isTerminalStatus(row.status)) {
        finished += 1;
        continue;
      }
      // A live run's gate is closed too: a Session whose row says paused but
      // whose run was not yet told must not make another model request.
      this.#running.get(row.id)?.gate.pause();
      if (row.paused) {
        alreadyPaused += 1;
        continue;
      }
      // The reason is recorded so the pause makes the Session **blocked**: the
      // needs-you inbox lists it until the Operator resumes it (ticket 15).
      this.#store.setSessionPaused(row.id, true, "disk_guard");
      paused.push(row.id);
    }
    this.#log(
      `disk guard: paused ${paused.length} Session(s)${alreadyPaused === 0 ? "" : ` (${alreadyPaused} were paused already)`}` +
        `${finished === 0 ? "" : `; ${finished} finished Session(s) untouched`}` +
        `${paused.length === 0 ? "" : `: ${paused.join(", ")}`}`,
    );
    const freeBytes = this.#diskGuard.freeBytes ?? 0;
    const thresholdBytes = this.#diskGuard.thresholdBytes;
    // The guard's own notice: the Owner only, one per crossing (the dedupe key
    // is the crossing's activation time, so a repeated check inside one
    // crossing can never raise a second one).
    const crossing = this.#diskGuard.activatedAt ?? new Date().toISOString();
    this.#notify({
      kind: "disk_guard",
      dedupeKey: `disk_guard:${crossing}`,
      sessionId: null,
      message:
        `The Factory's data filesystem has ${formatBytesForLog(freeBytes)} free, below the threshold of ` +
        `${formatBytesForLog(thresholdBytes)}. Every Session that was not finished was paused and new launches ` +
        "are refused until free space recovers. Nothing resumes on its own: free some space, then resume the " +
        "Sessions you want to continue.",
      freeBytes,
      thresholdBytes,
    });
    // Every Session the guard just paused is **blocked**. The disk guard
    // notifies the Owner only (SPEC, Notifications), so these go to the Owner's
    // address and never to a Session's recipients: the pause is the Factory's
    // disk, not the Session's work.
    for (const sessionId of paused) {
      const row = this.#store.getSession(sessionId);
      if (row === null) continue;
      this.#notify({
        kind: "session_blocked",
        dedupeKey: `session_blocked:${sessionId}:disk_guard:${crossing}`,
        sessionId,
        ownerOnly: true,
        reason: "disk_guard",
      });
    }
  }

  /** The notification service (ticket 15): raised notifications, email delivery and the needs-you inbox. */
  get notifications(): NotificationService {
    return this.#notifications;
  }

  /**
   * Raise one notification (ticket 15) for one transition. Deduplicated by its
   * key, published on the WebSocket, emailed to the Session's recipients (or
   * to the Owner only, for the owner-only kinds) and never fatal: the
   * notification service logs and carries on.
   */
  #notify(input: RaiseNotificationInput): Notification | null {
    try {
      return this.#notifications.raise(input).notification;
    } catch (error) {
      this.#log(`notification ${input.kind}: could not be raised: ${errorMessage(error)}`);
      return null;
    }
  }

  /** `GET /api/notices`: every owner notice (the disk guard's, a crash's), newest first. */
  notices(options: { unreadOnly?: boolean } = {}): OwnerNotice[] {
    return this.#notifications.notices(options);
  }

  /** `POST /api/notices/{id}/read`: the Operator dismissed a notice. Idempotent. */
  markNoticeRead(id: string): OwnerNotice {
    return this.#notifications.markNoticeRead(id);
  }

  /** `GET /api/inbox`: the needs-you inbox — Final approvals, blocked Sessions and open owner notices. */
  inbox(): InboxResponse {
    return this.#notifications.inbox();
  }

  /** `POST /api/inbox/{id}/dismiss`: dismiss one owner notice. A derived item is a `409 invalid_state`. */
  dismissInboxItem(id: string): InboxDismissResponse {
    return this.#notifications.dismiss(id);
  }

  /** `GET /api/notifications`: the notifications raised, newest first. */
  notificationList(options: { sessionId?: string } = {}): Notification[] {
    return this.#notifications.list(options);
  }

  /**
   * Raise the **crash** notice (ticket 15): the previous run of the daemon
   * wrote its running marker and never removed it, so it did not shut down
   * cleanly. Owner-only — stored, published and emailed to the Owner's
   * address, and listed by the needs-you inbox until the Operator dismisses
   * it. `previous` is what the marker said (its `startedAt` is the dedupe key:
   * one notice per unclean run, however often the daemon restarts after it
   * without crashing again).
   */
  raiseCrashNotice(previous: { startedAt?: string | null; pid?: number | null }): Notification | null {
    const started = typeof previous.startedAt === "string" && previous.startedAt !== "" ? previous.startedAt : "unknown";
    return this.#notify({
      kind: "crash",
      dedupeKey: `crash:${started}`,
      sessionId: null,
      message:
        "The previous run of the Factory daemon did not shut down cleanly" +
        `${previous.pid === null || previous.pid === undefined ? "" : ` (process ${previous.pid})`}` +
        `${typeof previous.startedAt === "string" ? `, started at ${previous.startedAt}` : ""}. ` +
        "Every Session that was still going was recovered from its transcripts at startup; check the daemon " +
        "log for what happened.",
    });
  }

  /** `GET /api/tombstones`: every Tombstone, most recently deleted first. */
  tombstones(): Tombstone[] {
    return this.#store.listTombstones().map(toTombstone);
  }

  /**
   * `GET /api/sessions/{id}/hazards`: the git hazard scan of every repository
   * in a Session's Sandbox — uncommitted changes, commits not pushed to any
   * remote, local-only branches and stashes, per repository. It is a
   * **warning** the Dashboard shows before an archive or a delete; neither
   * action is blocked by a hazard.
   *
   * The scan runs host `git` against a throw-away read-only view mounted over
   * the Sandbox's current Layer stack (the store's `scanGitHazards`), so
   * nothing a scan does reaches the Sandbox: no Layer, Checkpoint or index file
   * changes. A running Session's worker Overlay is not part of the stack, so
   * hazards that exist only in the worker's unsubmitted work are not seen — a
   * finished Session's work is in its Layers. An archived Session has no Layers
   * to scan and reports nothing; a Session with no Sandbox either.
   */
  sessionHazards(sessionId: string): GitHazardReport {
    const row = this.#requireSession(sessionId);
    const live = this.#running.get(sessionId)?.store ?? null;
    if (live !== null) return scanHazardsOf(live);
    const root = sandboxStoreRoot(this.#home, sessionId);
    if (!fs.existsSync(storeFilePath(root))) return { repos: [], hasHazards: false };
    if (row.archived) return { repos: [], hasHazards: false };
    const store = openSandbox({ root }, { log: this.#log, garbageCollect: false });
    try {
      return scanHazardsOf(store);
    } finally {
      store.close();
    }
  }

  /**
   * `POST /api/sessions/{id}/archive`: reclaim a finished Session's disk space
   * and keep its record. Removes the Sandbox's Layers, Overlays, views, Notes,
   * exports and scratch, the Session's Cache path directories, its Agents'
   * scratch and its `/skills` view; keeps the transcripts, Plans, reports and
   * statistics (the Session row, its usage records and its transcript files),
   * so `GET /api/sessions/{id}` and its transcript stay readable and the
   * Session shows as archived (`archived: true`).
   *
   * A Session that is not finished cannot be archived (`409 invalid_state`):
   * abort it first. Archiving is idempotent — an archived Session comes back
   * unchanged, with the `archivedAt` it had. An archived Session is read-only:
   * pause, resume, abort, Final approval, a human message and an export are all
   * `409 invalid_state`.
   */
  archiveSession(sessionId: string): Session {
    const row = this.#requireSession(sessionId);
    if (row.archived) return this.getSession(sessionId);
    this.#requireRetirable(row, "archived");
    this.#dropSandbox(sessionId);
    this.#store.setSessionArchived(sessionId, true);
    this.#log(`session ${sessionId}: archived (Layers, caches and scratch removed; transcripts, Plans and statistics kept)`);
    return this.getSession(sessionId);
  }

  /**
   * `POST /api/sessions/{id}/delete`: like an archive, but the transcripts and
   * Plans go too, and a **Tombstone** keeps the Session's identity and its
   * numbers — title, Project (ticket 30), dates, usage and cost, outcome and
   * the pull request links its Agents were bound to (tickets 30 and 31).
   *
   * Deletes the Session's whole directory, removes its Session row (its Agents
   * and human messages go with it) and stores the Tombstone. **Usage records
   * are kept**: `GET /api/usage` totals do not move, and the deleted Session
   * still appears in usage history, marked as tombstoned. Deleting is
   * idempotent: the same call again returns the Tombstone the first one stored.
   * A Session that is not finished cannot be deleted (`409 invalid_state`).
   */
  deleteSession(sessionId: string): Tombstone {
    const existing = this.#store.getTombstone(sessionId);
    const row = this.#store.getSession(sessionId);
    if (existing !== null) {
      // A delete whose Session row a crash left behind: finish the job.
      if (row !== null) {
        if (!isTerminalStatus(row.status)) this.#requireRetirable(row, "deleted");
        this.#removeSessionDir(sessionId);
        this.#store.deleteSession(sessionId);
      }
      this.#store.deleteNotificationsForSession(sessionId);
      return toTombstone(existing);
    }
    if (row === null) throw notFound(`no Session ${sessionId}`);
    this.#requireRetirable(row, "deleted");
    this.#removeSessionDir(sessionId);
    const stored = this.#store.putTombstone({
      sessionId: row.id,
      workflow: row.workflow,
      model: row.model,
      title: sessionTitleOf(row.prompt),
      // The Project the Session was launched in (ticket 30); null outside any.
      project: row.project,
      createdAt: row.createdAt,
      finishedAt: row.finishedAt,
      archivedAt: row.archivedAt,
      deletedAt: new Date().toISOString(),
      outcomeStatus: row.status,
      outcomeError: row.error,
      usage: this.#store.usageTotalsForSession(row.id),
      // The pull requests the Session's Agents were bound to (ticket 31): the
      // Tombstone keeps them after the Bindings themselves cascade away with
      // the Session row.
      prLinks: this.#store
        .listBindings({ sessionId: row.id })
        .filter((binding) => binding.kind === "pr")
        .map((binding) => binding.url),
    });
    this.#store.deleteSession(row.id);
    // A delete takes the Session's notifications with it (ticket 15): no
    // record of it stays in the inbox or in GET /api/notifications. Owner
    // notices have no Session and stay.
    const notificationsRemoved = this.#store.deleteNotificationsForSession(row.id);
    this.#log(
      `session ${sessionId}: deleted (files, transcripts and Plans removed; a Tombstone keeps title, dates, ` +
        `outcome and usage; the usage records stay; ${notificationsRemoved} notification(s) removed)`,
    );
    this.#sessionRemoved(sessionId);
    return toTombstone(stored);
  }

  /**
   * `POST /api/sessions/{id}/purge`: remove **everything** the Session left —
   * its directory (transcripts and Plans included), its Session row, its
   * Tombstone if it was deleted and its usage records, so its totals leave
   * `GET /api/usage` for good. It is the one action that undoes usage history,
   * and it cannot be undone: there is nothing left to archive, delete, export
   * or look up afterwards, and a second purge is `404 not_found`.
   *
   * Purge also finishes a **delete**: the id of a deleted Session can be purged
   * to drop its Tombstone and its usage records. A Session that is not
   * finished cannot be purged (`409 invalid_state`): abort it first.
   */
  purgeSession(sessionId: string): PurgeResponse {
    const row = this.#store.getSession(sessionId);
    if (row !== null) this.#requireRetirable(row, "purged");
    const tombstone = this.#store.getTombstone(sessionId);
    const dir = path.join(this.#home, "sessions", sessionId);
    const hadDir = fs.existsSync(dir);
    const usageRecords = this.#store.countUsageForSession(sessionId);
    const notificationRows = this.#store.listNotifications({ sessionId }).length;
    if (row === null && tombstone === null && usageRecords === 0 && !hadDir && notificationRows === 0) {
      throw notFound(`no Session ${sessionId}`);
    }
    const removed: string[] = [];
    const bytesFreed = hadDir ? this.#removeSessionDir(sessionId) : 0;
    if (hadDir) removed.push("files");
    if (tombstone !== null) {
      this.#store.deleteTombstone(sessionId);
      removed.push("tombstone");
    }
    if (row !== null) {
      this.#store.deleteSession(sessionId);
      removed.push("session");
    }
    const usageRecordsRemoved = this.#store.deleteUsageForSession(sessionId);
    if (usageRecordsRemoved > 0) removed.push("usageRecords");
    // A purge takes the Session's notifications too (ticket 15) — including
    // any a delete left behind (a purge of a deleted Session).
    const notificationsRemoved = this.#store.deleteNotificationsForSession(sessionId);
    if (notificationsRemoved > 0) removed.push("notifications");
    this.#log(
      `session ${sessionId}: purged (removed ${removed.join(", ") || "nothing"}; ` +
        `${usageRecordsRemoved} usage record(s) deleted, so its totals leave the usage history)`,
    );
    if (row !== null) this.#sessionRemoved(sessionId);
    return { sessionId, removed, usageRecordsRemoved, bytesFreed };
  }

  /** Archive, delete and purge take a Session that is over: a live one is a `409`. */
  #requireRetirable(row: SessionRow, what: string): void {
    if (!isTerminalStatus(row.status) || this.#running.has(row.id)) {
      throw conflict(
        "invalid_state",
        `the Session ${row.id} is ${row.status}, so it cannot be ${what}: a Session can be archived, deleted or ` +
          "purged only once it is over (completed, failed or aborted). Abort it first",
      );
    }
  }

  /** Publish that a Session's record is gone (`session.removed`, ticket 14). */
  #sessionRemoved(sessionId: string): void {
    try {
      this.#events?.sessionRemoved(sessionId);
    } catch (error) {
      this.#log(`session ${sessionId}: the removal event could not be published: ${errorMessage(error)}`);
    }
  }

  /**
   * Take a Session's Sandbox away (an archive): archive the store — its Layers,
   * Overlays, views, Notes, exports and scratch go — and remove everything else
   * that is neither a transcript nor a Plan: the Session's Cache path
   * directories, its Agents' scratch spaces and its `/skills` view. A Session
   * with no store (one that never got to run) is fine; nothing here throws.
   */
  #dropSandbox(sessionId: string): void {
    this.#storage.forget(sessionId);
    const root = sandboxStoreRoot(this.#home, sessionId);
    try {
      if (fs.existsSync(storeFilePath(root))) {
        const live = this.#running.get(sessionId)?.store ?? null;
        const store = live ?? openSandbox({ root }, { log: this.#log, garbageCollect: false });
        try {
          store.archive();
        } finally {
          if (live === null) store.close();
        }
      }
    } catch (error) {
      this.#log(`session ${sessionId}: could not archive its Sandbox store: ${errorMessage(error)}`);
    }
    for (const dir of [sessionCachesRoot(this.#home, sessionId), sessionSkillsDir(this.#home, sessionId)]) {
      this.#removeDir(dir);
    }
    const agentsDir = path.join(this.#home, "sessions", sessionId, "agents");
    let slots: string[] = [];
    try {
      slots = fs.readdirSync(agentsDir);
    } catch {
      slots = [];
    }
    for (const slot of slots) this.#removeDir(path.join(agentsDir, slot, "scratch"));
  }

  /** Remove a Session's whole directory and report the bytes it freed. */
  #removeSessionDir(sessionId: string): number {
    this.#storage.forget(sessionId);
    const dir = path.join(this.#home, "sessions", sessionId);
    let bytes = 0;
    try {
      bytes = measureDir(dir).bytes;
    } catch {
      bytes = 0;
    }
    this.#removeDir(dir);
    return bytes;
  }

  /** Remove one directory of a Session, unmounting any view a crash left mounted inside it. */
  #removeDir(dir: string): void {
    try {
      unmountViewsUnder(dir, this.#log);
    } catch (error) {
      this.#log(`could not unmount a view under ${dir}: ${errorMessage(error)}`);
    }
    try {
      removeTree(dir);
    } catch (error) {
      this.#log(`could not remove ${dir}: ${errorMessage(error)}`);
    }
  }

  /**
   * One page of an Agent's transcript (ticket 11). `after` returns the entries
   * newer than that `seq`; `before` returns the page just older than it;
   * `limit` is the page size (default 200, clamped to `MAX_TRANSCRIPT_PAGE` —
   * a page never holds a whole transcript). No request re-reads the file: the
   * transcript pager keeps a line-offset index per transcript.
   */
  transcript(
    sessionId: string,
    slot: string,
    query: { after?: string; before?: string; limit?: string } = {},
  ): TranscriptPage {
    this.#requireAgentKey(slot);
    if (this.#store.getSession(sessionId) === null) throw notFound(`no Session ${sessionId}`);
    const agent = this.#store.getAgent(sessionId, slot);
    if (agent === null) {
      throw notFound(`the Session ${sessionId} has no Agent in Slot ${JSON.stringify(slot)}`);
    }
    const hasAfter = query.after !== undefined && query.after.trim() !== "";
    const hasBefore = query.before !== undefined && query.before.trim() !== "";
    if (hasAfter && hasBefore) throw invalid("pass either `after` or `before`, not both");
    const limit = transcriptLimit(query.limit);
    const file = transcriptPath(this.#home, sessionId, slot);
    if (hasBefore) {
      const before = integerParam("before", query.before, 1, 1, Number.MAX_SAFE_INTEGER);
      return readTranscript(file, { before, limit, agentId: agent.id, slot });
    }
    const after = integerParam("after", query.after, 0, 0, Number.MAX_SAFE_INTEGER);
    return readTranscript(file, { after, limit, agentId: agent.id, slot });
  }

  /**
   * Send a human message to one Agent of a Session (ticket 12).
   *
   * The message is stored first, as a **pending** human message, so a daemon
   * restart delivers what is still pending; then it is delivered:
   *
   * - an Agent parked at `awaiting_final_approval` **wakes at once**: it runs a
   *   turn with the message (a Factory message with purpose `human`, source
   *   `operator`) and the Session returns to waiting for Final approval;
   * - an Agent in a phase gets it at its **next turn boundary**: after the turn
   *   in progress ends and after the phase's opening message has been sent,
   *   before any nudge;
   * - a **paused** Session delivers nothing until it is resumed.
   *
   * A terminal Session (`completed`, `failed` or `aborted`) takes no message:
   * that is `409 invalid_state`. An unknown Session or Slot is `404 not_found`.
   * An empty (or blank) message is `400 invalid_request`.
   */
  sendHumanMessage(
    sessionId: string,
    slot: string,
    text: string,
    options: { origin?: HumanMessageOrigin } = {},
  ): HumanMessage {
    this.#requireAgentKey(slot);
    const row = this.#requireSession(sessionId);
    this.#requireNotArchived(row, "sent a human message");
    if (this.#store.getAgent(sessionId, slot) === null) {
      throw notFound(`the Session ${sessionId} has no Agent in Slot ${JSON.stringify(slot)}`);
    }
    if (isTerminalStatus(row.status)) {
      throw conflict("invalid_state", `the Session ${sessionId} is ${row.status}, so it cannot take a human message`);
    }
    if (text.trim() === "") throw invalid("the message must not be empty");
    const origin: HumanMessageOrigin = options.origin ?? "operator";
    const message = this.#store.createHumanMessage({ sessionId, slot, text, origin });
    this.#log(
      `session ${sessionId}: ${
        origin === "github" ? "a GitHub @mention" : "the Operator"
      } sent a message to the ${slot} (${message.text.length} characters)`,
    );
    // A human message is an event on the bus (ticket 25): an Agent waiting for
    // `human_message` is woken by it and reads the message next.
    this.#bus.publish({ kind: "human_message", sessionId, agent: slot, ref: message.id });
    // Wake the run: at `awaiting_final_approval` it delivers the message now; in
    // a phase the turn boundary picks it up; a paused Session keeps it pending.
    this.#running.get(sessionId)?.wake?.();
    return toHumanMessage(message);
  }

  /** Every human message the Operator sent to one Agent, oldest first (pending and delivered). */
  humanMessages(sessionId: string, slot: string): HumanMessage[] {
    this.#requireAgentKey(slot);
    this.#requireSession(sessionId);
    if (this.#store.getAgent(sessionId, slot) === null) {
      throw notFound(`the Session ${sessionId} has no Agent in Slot ${JSON.stringify(slot)}`);
    }
    return this.#store
      .listHumanMessages(sessionId)
      .filter((message) => message.slot === slot)
      .map(toHumanMessage);
  }

  // -- Background Jobs (ticket 24) -----------------------------------------

  /**
   * Every background Job of one Agent of a Session, oldest first (ticket 24).
   * The Dashboard's agent page reads this, and so does the test of a Job that
   * outlived a restart.
   */
  jobs(sessionId: string, slot: string): Job[] {
    this.#requireAgentKey(slot);
    this.#requireSession(sessionId);
    if (this.#store.getAgent(sessionId, slot) === null) {
      throw notFound(`the Session ${sessionId} has no Agent in Slot ${JSON.stringify(slot)}`);
    }
    return this.#store.listJobs(sessionId, slot).map((row) => this.#jobView(row));
  }

  /** One Job of one Agent, as the API reports it, or null. */
  job(sessionId: string, slot: string, id: string): Job | null {
    const row = this.#store.getJob(sessionId, slot, id);
    return row === null ? null : this.#jobView(row);
  }

  /** One Job row as the API reports it. */
  #jobView(row: JobRow): Job {
    return {
      id: row.id,
      sessionId: row.sessionId,
      slot: row.slot,
      command: row.command,
      cwd: row.cwd,
      status: row.status,
      exitCode: row.exitCode,
      startedAt: row.startedAt,
      finishedAt: row.finishedAt,
      logPath: jobLogPath(row.id),
      completionDelivered: row.noticeAt !== null,
    };
  }

  /** Tell the live-event subscribers that one Agent's context was compacted (ticket 26). */
  #publishCompaction(row: CompactionRow): void {
    this.#events?.compaction({
      kind: "compaction",
      sessionId: row.sessionId,
      slot: row.slot,
      compaction: row as Compaction,
    });
  }

  /**
   * The Compaction strategies a Slot may be bound to
   * (`GET /api/compaction-strategies`, ticket 26): `truncation`,
   * `threshold-summary` (ticket 27), plus any this Factory was given, each with
   * the option specs (name, description, default, min, max) a Slot may set.
   */
  compactionStrategyList(): CompactionStrategyListResponse {
    return {
      strategies: this.#compactionStrategies.list().map((entry) => ({
        name: entry.name,
        description: entry.description,
        requiresModel: entry.requiresModel,
        options: (entry.options ?? []).map((spec) => ({
          name: spec.name,
          description: spec.description,
          default: spec.default,
          min: spec.min,
          max: spec.max,
        })),
      })),
      default: DEFAULT_COMPACTION_STRATEGY,
    };
  }

  /**
   * Every compaction of one Agent, oldest first: the compaction log of the
   * Agent page (`GET /api/sessions/{id}/agents/{slot}/compactions`, ticket 26).
   * `slot` is the Agent's key — a Slot id, or `<subagentId>.<slot>`.
   */
  compactions(sessionId: string, slot: string): Compaction[] {
    this.#requireAgentKey(slot);
    this.#requireSession(sessionId);
    if (this.#store.getAgent(sessionId, slot) === null) {
      throw notFound(`the Session ${sessionId} has no Agent in Slot ${JSON.stringify(slot)}`);
    }
    return this.#store.listCompactions(sessionId, slot) as Compaction[];
  }

  /** Tell the live-event subscribers that one Job changed (ticket 24). */
  #publishJob(row: JobRow): void {
    this.#events?.jobUpdated({
      kind: "job.updated",
      sessionId: row.sessionId,
      slot: row.slot,
      job: this.#jobView(row),
    });
  }

  /**
   * Start one background Job of one Agent (ticket 24): a detached `bash`
   * command in the Agent's Container, writing its output to
   * `/scratch/jobs/<id>.log` and its exit code to `/scratch/jobs/<id>.exit`.
   * The call returns the Job as soon as the command has started — it never
   * waits for it. The Job is recorded first, so an idle grace period that
   * expires while the command starts cannot stop the Container under it.
   */
  async #startJob(
    running: RunningSession,
    input: { slot: string; container: Container; command: string; cwd: string; slotOverlay: string },
  ): Promise<Job> {
    const sessionId = running.id;
    this.#checkStopped(running);
    const detached = input.container.execDetached;
    if (detached === undefined) {
      throw new Error("this Container runtime cannot run a command detached, so it cannot start a background Job");
    }
    const id = this.#store.nextJobId(sessionId, input.slot);
    const files = jobFiles(this.#home, sessionId, input.slot, id);
    fs.mkdirSync(files.dir, { recursive: true, mode: 0o700 });
    const row = this.#store.createJob({
      sessionId,
      slot: input.slot,
      id,
      command: input.command,
      cwd: input.cwd,
      startedAt: new Date().toISOString(),
      // What the daemon needs to keep this Job's Container alive across a
      // restart: the host paths of its bind mounts.
      mountPaths: input.container.mounts.map((mount) => mount.host),
      slotOverlay: input.slotOverlay,
    });
    // The runner runs inside the Container, so every path it is given is a
    // Container path: all three files are in the Agent's scratch directory,
    // which is the host directory `files.dir` mounted at /scratch/jobs.
    const argv = jobRunnerArgv({
      log: jobContainerFile(id, "log"),
      exitFile: jobContainerFile(id, "exit"),
      pidFile: jobContainerFile(id, "pid"),
      cwd: input.cwd,
      command: input.command,
    });
    let failure: string | null = null;
    try {
      const result = await detached.call(input.container, argv, { timeoutMs: JOB_START_TIMEOUT_MS });
      if (result.exitCode !== 0) failure = failureText(result);
    } catch (error) {
      failure = errorMessage(error);
    }
    if (failure !== null) {
      this.#store.deleteJob(sessionId, input.slot, id);
      throw new Error(`could not start the background Job: ${failure}`);
    }
    this.#jobs.track({
      sessionId,
      slot: input.slot,
      id,
      exitFile: files.exitFile,
      container: input.container.name,
    });
    this.#log(
      `session ${sessionId}: ${input.slot} started background job ${id} (${commandExcerpt(input.command, 60)})`,
    );
    this.#publishJob(row);
    return this.#jobView(row);
  }

  /**
   * Stop one running Job (ticket 24): SIGTERM to its whole process group
   * inside the Container, then SIGKILL if it is still there a couple of
   * seconds later, and `job_kill` returns once the command is gone. The Job
   * becomes `killed` with whatever exit code the runner recorded (143 for a
   * SIGTERM, 137 for a SIGKILL); no completion message follows, because the
   * tool result is the report.
   */
  async #killJob(
    sessionId: string,
    slot: string,
    container: Container,
    job: Job,
  ): Promise<{ ok: boolean; message: string }> {
    if (job.status !== "running") {
      return { ok: true, message: `${job.id} is already over: ${jobStatusText(job)}. Nothing to kill.` };
    }
    const files = jobFiles(this.#home, sessionId, slot, job.id);
    // It may have ended between the Agent's read and this call.
    const early = readExitCode(files.exitFile);
    if (early !== null) {
      const ended = this.#finishJob({ sessionId, slot, id: job.id }, early === 0 ? "exited" : "failed", early);
      return {
        ok: true,
        message: `${job.id} had already finished before the kill: ${jobStatusText(
          ended === null ? job : this.#jobView(ended),
        )}.`,
      };
    }
    const pid = await waitForPid(files.pidFile, 1_000);
    if (pid === null) {
      // No pid file: the runner never got as far as starting the command (its
      // Container is gone, or it died before writing the file).
      const late = readExitCode(files.exitFile);
      if (late !== null) {
        const ended = this.#finishJob({ sessionId, slot, id: job.id }, late === 0 ? "exited" : "failed", late);
        return {
          ok: true,
          message: `${job.id} had already finished: ${jobStatusText(ended === null ? job : this.#jobView(ended))}.`,
        };
      }
      return {
        ok: false,
        message:
          `could not stop ${job.id}: it has no process to signal (it never wrote a pid file — its Container ` +
          "may be gone). job_status shows what is known about it.",
      };
    }
    // The kill owns this Job from here: the exit file the signal produces is
    // this call's to read, so the watcher stops watching before the signal goes
    // out. Its tick could otherwise land between the runner's exit file and
    // the code read below and record the Job as `failed`. A Job that survives
    // the kill is watched again.
    this.#jobs.untrack(sessionId, slot, job.id);
    const watchAgain = (): void => {
      this.#jobs.track({ sessionId, slot, id: job.id, exitFile: files.exitFile, container: container.name });
    };
    let code: number | null = null;
    try {
      await container.exec(["bash", "-c", jobSignalScript("TERM"), "pat-a-mat", String(pid)], { timeoutMs: 15_000 });
    } catch (error) {
      this.#log(`session ${sessionId}: could not signal job ${job.id}: ${errorMessage(error)}`);
    }
    code = await waitForExitCode(files.exitFile, JOB_KILL_WAIT_MS);
    if (code === null) {
      // SIGTERM did not end it: SIGKILL the whole process group.
      try {
        await container.exec(["bash", "-c", jobSignalScript("KILL"), "pat-a-mat", String(pid)], { timeoutMs: 15_000 });
      } catch (error) {
        this.#log(`session ${sessionId}: could not SIGKILL job ${job.id}: ${errorMessage(error)}`);
      }
      code = await waitForExitCode(files.exitFile, JOB_KILL_WAIT_MS);
    }
    if (code === null) {
      // No exit file even after SIGKILL: the runner died with the command, or
      // the Container went away. Ask the Container whether the group is gone.
      let alive = false;
      try {
        const check = await container.exec(["bash", "-c", JOB_ALIVE_SCRIPT, "pat-a-mat", String(pid)], {
          timeoutMs: 15_000,
        });
        alive = check.exitCode === 0;
      } catch {
        alive = false;
      }
      if (alive) {
        watchAgain();
        return {
          ok: false,
          message: `could not stop ${job.id}: its process group ${String(pid)} is still alive in the Container`,
        };
      }
    }
    this.#finishJob({ sessionId, slot, id: job.id }, "killed", code);
    this.#log(
      `session ${sessionId}: ${slot} killed background job ${job.id} (exit code ${code === null ? "unknown" : String(code)})`,
    );
    return {
      ok: true,
      message:
        `killed ${job.id}` +
        (code === null ? " (its process group is gone; no exit code was recorded)" : ` (exit code ${String(code)})`) +
        ". Its output is still in the log; no completion message will follow.",
    };
  }

  /**
   * Record that a Job ended — or was declared over — and tell the Dashboard.
   * Only a running Job is finished; a second call (a race between the exit
   * file and a liveness check) changes nothing and returns null.
   */
  #finishJob(
    job: { sessionId: string; slot: string; id: string },
    status: JobStatus,
    exitCode: number | null,
  ): JobRow | null {
    const current = this.#store.getJob(job.sessionId, job.slot, job.id);
    this.#jobs.untrack(job.sessionId, job.slot, job.id);
    if (current === null || current.status !== "running") return null;
    const row = this.#store.finishJob(job.sessionId, job.slot, job.id, {
      status,
      exitCode,
      finishedAt: new Date().toISOString(),
    });
    if (row !== null) {
      this.#publishJob(row);
      // A Job that ended is an event on the bus (ticket 25): an Agent waiting
      // for `job_completed` is woken by it, with this Job's completion message.
      this.#bus.publish({ kind: "job_completed", sessionId: job.sessionId, agent: job.slot, ref: row.id });
    }
    return row;
  }

  /** A watched Job's exit file appeared: it ended with that exit code. */
  #jobEnded(job: WatchedJob, exitCode: number): void {
    const row = this.#finishJob(job, exitCode === 0 ? "exited" : "failed", exitCode);
    if (row === null) return;
    this.#log(
      `session ${job.sessionId}: ${job.slot} background job ${job.id} ended with exit code ${String(exitCode)}`,
    );
    this.#afterJobEnded(job.sessionId, job.slot);
  }

  /** A watched Job's Container is gone and no exit file ever appeared: its process died with it. */
  #jobLost(job: WatchedJob): void {
    const row = this.#finishJob(job, "interrupted", null);
    if (row === null) return;
    this.#log(
      `session ${job.sessionId}: ${job.slot} background job ${job.id} was interrupted: its Container is gone`,
    );
    this.#afterJobEnded(job.sessionId, job.slot);
  }

  /**
   * A Job ended: an Agent that was idle with a live Job may now have no live
   * Job left, so the idle grace period starts again and its Container is
   * stopped when it runs out — a Container is never stopped **while** a Job is
   * alive, and it is not kept for ever once the Job is over (ticket 24).
   */
  #afterJobEnded(sessionId: string, slot: string): void {
    const running = this.#running.get(sessionId);
    if (running === undefined || running.closed || running.aborted) return;
    const agent = running.agents.find((candidate) => candidate.slot === slot);
    if (agent === undefined || !agent.idle) return;
    this.#rearmIdle(running, agent);
  }

  /**
   * One Agent's Container is gone: a Job of it that was still marked running
   * died with it (ticket 24). Interrupted, with no exit code; the Agent is
   * told at its next turn boundary.
   */
  #interruptAgentJobs(sessionId: string, slot: string, why: string): void {
    for (const row of this.#store.listRunningJobs(sessionId)) {
      if (row.slot !== slot) continue;
      const ended = this.#finishJob(row, "interrupted", null);
      if (ended === null) continue;
      this.#log(`session ${sessionId}: background job ${row.id} was interrupted: ${why}`);
      this.#afterJobEnded(sessionId, row.slot);
    }
  }

  /**
   * Every running Job of a Session is declared interrupted: its Container is
   * being removed (or is gone), so the command died with it. Nothing is
   * announced to an Agent of a Session that is already over.
   */
  #interruptSessionJobs(sessionId: string, why: string): void {
    for (const row of this.#store.listRunningJobs(sessionId)) {
      const ended = this.#finishJob(row, "interrupted", null);
      if (ended === null) continue;
      this.#log(`session ${sessionId}: background job ${row.id} was interrupted: ${why}`);
      this.#afterJobEnded(sessionId, row.slot);
    }
  }

  /** The Job facade one Agent's Job tools act through (ticket 24). */
  #jobToolAgent(running: RunningSession, slot: string, container: Container, slotOverlay: string): JobToolAgent {
    const sessionId = running.id;
    const view = (id: string): Job | null => {
      const row = this.#store.getJob(sessionId, slot, id);
      return row === null ? null : this.#jobView(row);
    };
    return {
      start: async (command, cwd) =>
        await this.#startJob(running, { slot, container, command, cwd, slotOverlay }),
      list: () => this.#store.listJobs(sessionId, slot).map((row) => this.#jobView(row)),
      find: (id) => view(id),
      output: (job, query: JobLogQuery) => {
        const files = jobFiles(this.#home, sessionId, slot, job.id);
        const read = readJobLog(files.log, query);
        // The Session's Secrets are replaced before the text is cut into
        // lines, and the Job tools' wrapper redacts once more on the way out.
        return this.#secrets.redactAll(formatJobOutput(job, query, read));
      },
      kill: async (job) => await this.#killJob(sessionId, slot, container, job),
    };
  }

  /**
   * The Agent's oldest Job whose completion message has not reached its
   * transcript, or null. A Job whose completion entry is already in the
   * transcript was delivered before a crash: it is marked delivered and never
   * sent a second time.
   */
  #pendingJobNotice(running: RunningSession, slot: string): JobRow | null {
    if (running.closed || running.aborted) return null;
    const agent = running.agents.find((candidate) => candidate.slot === slot);
    if (agent === undefined) return null;
    for (const job of this.#store.pendingJobNotices(running.id, slot)) {
      if (agent.entries.some((entry) => entry.jobId === job.id)) {
        this.#store.markJobNoticeDelivered(running.id, slot, job.id);
        continue;
      }
      return job;
    }
    return null;
  }

  /** What `bash` with `background: true` returns: the Job's id and where its log is. */
  #startedJobText(job: Job): string {
    return (
      `Started background job ${job.id} (log: ${job.logPath}).\n` +
      "It runs detached in this Container, in the working directory this call used. You will get a message when it " +
      `finishes; meanwhile job_status {"job_id": "${job.id}"} shows it, job_output reads its output and ` +
      "job_kill stops it."
    );
  }

  /** The completion message of one Job, as the Agent receives it (a Secret's value is redacted). */
  #jobNoticeText(row: JobRow): string {
    return this.#secrets.redactAll(
      jobCompletionMessage({
        id: row.id,
        command: row.command,
        status: row.status,
        exitCode: row.exitCode,
        startedAt: row.startedAt,
        finishedAt: row.finishedAt,
        logPath: jobLogPath(row.id),
      }),
    );
  }

  // -- Waits and the event bus (ticket 25) ---------------------------------

  /**
   * One event on the bus (ticket 25): is the Agent it names waiting? Then the
   * wait is over, whichever kinds it named: every event carries something the
   * Agent is owed (a message, a review, a finished Job), and an Agent that
   * slept through it could sleep for ever. Everything else about an event is
   * delivered by the ordinary paths: a Job's completion message by `#pendingJobNotice`, a human
   * message by `#pendingHumanMessage`, a Subagent's outcome at the next turn
   * boundary.
   */
  #onWaitEvent(event: WaitEvent): void {
    const running = this.#running.get(event.sessionId);
    if (running === undefined || running.closed || running.aborted || running.stopping) return;
    const wait = this.#store.getAgentWait(event.sessionId, event.agent);
    if (wait === null) return;
    // A timer belongs to the wait that set it.
    if (event.kind === "timer" && event.ref !== wait.waitId) return;
    this.#wakeWaiter(running, wait, event);
  }

  /**
   * An event matched a waiting Agent: the wait is over. Its timer is cancelled
   * and its row dropped **first** (so a second event of the same wait matches
   * nothing), then the wake is made durable, and only then is the Agent
   * released: a crash between the match and the wake message loses nothing and
   * repeats nothing — the restarted Factory finds the wake owed and delivers
   * it once.
   */
  #wakeWaiter(running: RunningSession, wait: AgentWaitRow, event: WaitEvent): void {
    const sessionId = running.id;
    this.#bus.cancelTimer(wait.waitId);
    this.#store.deleteAgentWait(sessionId, wait.slot);
    const wake = this.#recordWake(sessionId, wait, event);
    this.#log(
      `session ${sessionId}: the ${event.kind} event woke the ${wait.slot} ` +
        `(it waited for ${wait.kinds.join(", ")}${wake === null ? "" : `; wake ${wake.id}`})`,
    );
    this.#wakeSleeper(sessionId, wait.slot);
  }

  /**
   * The durable record of a wake (ticket 25), for the kinds that have none of
   * their own. A Job's completion message is the wake message of a
   * `job_completed` wake — the same text ticket 24's implicit subscription
   * delivers, recorded here so it reaches the Agent once; a `timer` wake is
   * recorded with the timeout it came from. A human message is its own durable
   * record (`human_messages`, ticket 12), a Subagent's outcome was recorded
   * when the child finished, and a GitHub event's wake was recorded by
   * `#onGitHubEvent` when the event arrived (ticket 31), so none of those is
   * recorded twice: this returns null for them.
   */
  #recordWake(sessionId: string, wait: AgentWaitRow, event: WaitEvent): WaitWakeRow | null {
    const now = new Date().toISOString();
    if (event.kind === "job_completed") {
      const job = event.ref === null ? null : this.#store.getJob(sessionId, wait.slot, event.ref);
      if (job === null) return null;
      return this.#store.createWaitWake({
        id: newWakeId(),
        sessionId,
        slot: wait.slot,
        kind: event.kind,
        ref: job.id,
        waitId: wait.waitId,
        text: this.#jobNoticeText(job),
        createdAt: now,
      });
    }
    if (event.kind === "timer") {
      return this.#store.createWaitWake({
        id: newWakeId(),
        sessionId,
        slot: wait.slot,
        kind: "timer",
        ref: wait.waitId,
        waitId: wait.waitId,
        text: timerWakeText(wait.timeoutMs),
        createdAt: now,
      });
    }
    return null;
  }

  /**
   * Why a `wait` would never end by itself, or null when one of the things it
   * waits for can still happen. The Operator can always send a message, so only
   * a wait that names nothing possible is refused.
   */
  #hopelessWait(running: RunningSession, slot: string, request: WaitRequest): string | null {
    const possible = (kind: WaitEventKind): boolean => {
      switch (kind) {
        case "timer":
        case "human_message":
          return true;
        case "job_completed":
          return (
            this.#store.listRunningJobs(running.id).some((job) => job.slot === slot) ||
            this.#pendingJobNotice(running, slot) !== null
          );
        case "child_finished":
          return running.background.size > 0 || this.#pendingWaitWake(running, slot) !== null;
        default:
          return this.#store
            .listBindings({ sessionId: running.id })
            .some((binding) => binding.agent === slot && binding.state === "open");
      }
    };
    if (request.kinds.some(possible)) return null;
    const why: string[] = [];
    if (request.kinds.includes("job_completed")) why.push("you have no background Job running");
    if (request.kinds.includes("child_finished")) why.push("you have no Subagent running in the background");
    if (request.kinds.some((kind) => kind.startsWith("github_"))) {
      why.push("you watch no open pull request or issue (call `watch` first)");
    }
    return `nothing you want to wait for can happen: ${why.join("; ")}. Carry on with your work, or give a \`timeout\`.`;
  }

  /** Release one waiting Agent's resolver, if it is waiting. */
  #wakeSleeper(sessionId: string, slot: string): void {
    const resolve = this.#sleepers.get(sleeperKey(sessionId, slot));
    if (resolve === undefined) return;
    this.#sleepers.delete(sleeperKey(sessionId, slot));
    resolve();
  }

  /** Release every waiting Agent of a Session: it was aborted, stopped or is over. */
  #releaseSleepers(running: RunningSession): void {
    const prefix = `${running.id}\u0000`;
    for (const [key, resolve] of [...this.#sleepers]) {
      if (!key.startsWith(prefix)) continue;
      this.#sleepers.delete(key);
      resolve();
    }
  }

  /**
   * The oldest wake owed to one Agent (ticket 25), or null. A wake whose
   * message is already in the transcript was delivered before a crash: it is
   * marked delivered and never sent a second time.
   */
  #pendingWaitWake(running: RunningSession, slot: string): WaitWakeRow | null {
    if (running.closed || running.aborted) return null;
    const agent = running.agents.find((candidate) => candidate.slot === slot);
    if (agent === undefined) return null;
    for (const wake of this.#store.pendingWaitWakes(running.id, slot)) {
      if (agent.entries.some((entry) => entry.waitWakeId === wake.id)) {
        this.#store.markWaitWakeDelivered(wake.id);
        continue;
      }
      return wake;
    }
    return null;
  }

  /**
   * What an Agent is owed at a turn boundary, in this order (ticket 25): a wake
   * (a Job's completion message, a timer, a Subagent's outcome), then a Job's
   * completion message of its own (ticket 24), then a human message (ticket
   * 12). Null when there is nothing owed: the phase goes on, or the Agent is
   * nudged. None of these is a nudge or counts as one.
   */
  #boundaryStep(running: RunningSession, agent: AgentRun): PhaseStep | null {
    const wake = this.#pendingWaitWake(running, agent.slot);
    if (wake !== null) {
      this.#log(`session ${running.id}: delivering the ${wake.kind} wake ${wake.id} to ${agent.slot}`);
      return {
        kind: "send",
        text: wake.text,
        // A Job's completion message keeps the purpose of ticket 24; every
        // other wake is a `wait-wake`.
        purpose: wake.kind === "job_completed" ? "job-completed" : "wait-wake",
        waitWakeId: wake.id,
        ...(wake.kind === "job_completed" && wake.ref !== null ? { jobId: wake.ref } : {}),
      };
    }
    const notice = this.#pendingJobNotice(running, agent.slot);
    if (notice !== null) {
      this.#log(
        `session ${running.id}: delivering the completion message of ${notice.id} to ${agent.slot} ` +
          `(${jobStatusText(notice)}, exit code ${notice.exitCode === null ? "none" : String(notice.exitCode)})`,
      );
      return { kind: "send", text: this.#jobNoticeText(notice), purpose: "job-completed", jobId: notice.id };
    }
    const human = this.#pendingHumanMessage(running, agent.slot);
    if (human !== null) {
      this.#log(`session ${running.id}: delivering a human message to ${agent.slot}`);
      return {
        kind: "send",
        text: humanMessageText(human.text, human.origin),
        purpose: "human",
        humanMessageId: human.id,
      };
    }
    return null;
  }

  /**
   * Put one Agent to wait on the event bus (ticket 25) and return what it does
   * when it wakes: the wake message (or the message that was waiting for it) is
   * the next step of its phase.
   *
   * What the Agent waits for is durable before the Agent is released: the row
   * in `agent_waits` (its kinds, its timeout and the absolute deadline) and the
   * bus timer armed for that deadline. The Agent makes no model request while
   * it waits — no Provider slot, no tokens — and it counts as idle for the
   * Container's sake, so its Container is stopped after the idle grace period
   * unless it has a live Job (ticket 24). The next tool call after the wake
   * starts a new Container from the same spec: the files stay, the processes
   * do not.
   */
  async #putToWait(
    running: RunningSession,
    agent: AgentRun,
    wait: WaitPlan,
    spec: PhaseSpec,
  ): Promise<PhaseStep> {
    const sessionId = running.id;
    this.#store.saveAgentWait({
      sessionId,
      slot: agent.slot,
      waitId: wait.waitId,
      kinds: wait.kinds,
      timeoutMs: wait.timeoutMs,
      deadlineAt: wait.deadlineAt,
    });
    if (wait.deadlineAt !== null) {
      // The timer publishes on the bus like every other wake source; it fires
      // at the absolute deadline, so a restart re-arms it from that deadline
      // and never from the time that is left.
      this.#bus.scheduleTimer(wait.waitId, Date.parse(wait.deadlineAt), () => {
        this.#bus.publish({ kind: "timer", sessionId, agent: agent.slot, ref: wait.waitId });
      });
    }
    this.#store.setAgentStatus(sessionId, agent.slot, "waiting");
    this.#setAgentIdle(running, agent, true);
    this.#log(`session ${sessionId}: the ${agent.slot} is waiting for ${waitDescription(wait)}`);
    try {
      await new Promise<void>((resolve) => {
        this.#sleepers.set(sleeperKey(sessionId, agent.slot), resolve);
      });
    } finally {
      this.#bus.cancelTimer(wait.waitId);
      // A graceful shutdown keeps the wait row: it is the durable half of a
      // wait, and the next start puts the Agent back on the bus from it (with
      // the deadline it registered). Every other way out of the wait — a wake,
      // an abort, the end of the Session — drops it.
      if (!running.closed || running.aborted) this.#store.deleteAgentWait(sessionId, agent.slot);
    }
    this.#checkStopped(running);
    this.#log(`session ${sessionId}: the ${agent.slot} woke from its wait`);
    // The Sandbox may have moved while the Agent waited (a background Subagent
    // integrated its Checkpoint): a throw-away view is opened again.
    if (spec.refreshView !== undefined) await spec.refreshView();
    this.#checkStopped(running);
    this.#store.setAgentStatus(sessionId, agent.slot, "working");
    this.#setAgentIdle(running, agent, false);
    return this.#boundaryStep(running, agent) ?? { kind: "continue" };
  }

  /**
   * What a phase that ended in a `wait` call was waiting for (ticket 25): the
   * durable row while the Factory is still the one that recorded it, and
   * otherwise the transcript — the wait row is written just after the tool
   * result, so a crash in between leaves the call's arguments and the result's
   * date as the record, which is what the deadline is recomputed from.
   */
  #waitOfPhase(running: RunningSession, agent: AgentRun): WaitPlan | null {
    const saved = this.#store.getAgentWait(running.id, agent.slot);
    if (saved !== null) {
      const kinds = saved.kinds.filter((kind): kind is WaitEventKind =>
        (WAIT_EVENT_KINDS as readonly string[]).includes(kind),
      );
      if (kinds.length > 0) {
        return { waitId: saved.waitId, kinds, timeoutMs: saved.timeoutMs, deadlineAt: saved.deadlineAt };
      }
    }
    for (let index = agent.entries.length - 1; index >= 0; index -= 1) {
      const entry = agent.entries[index] as TranscriptEntry;
      if (entry.role !== "toolResult") continue;
      const message = entry.message as ToolResultMessage;
      if (message.isError === true || message.toolName !== WAIT_TOOL_NAME) continue;
      const call = toolCallOf(agent.entries, index, message.toolCallId);
      if (call === null) return null;
      const parsed = parseWaitArgs(call.args);
      if (!parsed.ok) return null;
      return planWait(parsed.request, Date.parse(entry.at));
    }
    return null;
  }

  /**
   * Hand one finished background Subagent's outcome to its parent Agent
   * (ticket 25): the outcome is recorded as a wake owed to it — it wakes the
   * Agent if it is waiting for `child_finished`, and is delivered at its next
   * turn boundary otherwise — and the `child_finished` event is published on
   * the bus. Exactly once either way.
   */
  #childFinished(running: RunningSession, parentAgent: string, outcome: SubagentOutcome): void {
    this.#store.createWaitWake({
      id: newWakeId(),
      sessionId: running.id,
      slot: parentAgent,
      kind: "child_finished",
      ref: outcome.id,
      waitId: null,
      text: this.#secrets.redactAll(childFinishedWakeText(outcome)),
      createdAt: new Date().toISOString(),
    });
    this.#bus.publish({ kind: "child_finished", sessionId: running.id, agent: parentAgent, ref: outcome.id });
  }

  // -- Watching GitHub and Bindings (ticket 31) -----------------------------

  /** `GET /api/bindings`: every Binding, oldest first; one Session's when it names one. */
  bindings(sessionId?: string): Binding[] {
    return this.#store
      .listBindings(sessionId === undefined ? {} : { sessionId })
      .map((row) => toBinding(row));
  }

  /**
   * The Bindings the `EventSource` polls: the ones whose pull request or issue
   * is still open. A Binding the GitHub events marked `merged` or `closed` is
   * finished and is not polled again.
   */
  #watchTargets(): WatchTarget[] {
    return this.#store.listOpenBindings().map((row) => ({
      bindingId: row.id,
      sessionId: row.sessionId,
      agent: row.agent,
      owner: row.owner,
      repo: row.repo,
      kind: row.kind,
      number: row.number,
      url: row.url,
    }));
  }

  /** The token the poller sends for one Binding's Session: its Git identity's, read fresh from the secrets file. */
  #tokenForTarget(target: WatchTarget): string | null {
    const row = this.#store.getSession(target.sessionId);
    if (row === null || row.identity === null) return null;
    const identity = this.#identities.resolve(row.identity);
    return identity?.token ?? null;
  }

  /**
   * What a poll observed about a watched resource (ticket 31): its title (kept
   * on the Binding) and, for a pull request that is open and not a draft, the
   * **"PR ready for review"** notification. The notification's dedupe key is
   * `pr_ready:<sessionId>:<pull request number>`, so the same Session and pull
   * request never notify twice — whether the Binding or a later poll observed
   * it.
   */
  #observeBinding(target: WatchTarget, observation: WatchObservation): void {
    const binding = this.#store.getBinding(target.bindingId);
    if (binding === null) return;
    if (observation.title !== "" && observation.title !== binding.title) {
      this.#store.updateBinding(binding.id, { title: observation.title });
    }
    if (binding.kind !== "pr" || observation.state !== "open" || observation.draft) return;
    this.#raisePrReady(binding.sessionId, binding.url, binding.number, observation.title || binding.title);
  }

  /**
   * Raise the "pull request ready for review" notification (ticket 31): a pull
   * request bound to a Session's Agent is **open and not a draft**. One per
   * Session and pull request however often it is observed.
   */
  #raisePrReady(sessionId: string, url: string, number: number, title: string | null): void {
    this.#notify({
      kind: "pr_ready",
      sessionId,
      dedupeKey: `pr_ready:${sessionId}:${number}`,
      lookUpResult: true,
      message:
        `Pull request ${url}${title === null || title === "" ? "" : ` (${title})`} is open and not a draft, so it ` +
        "is ready for review. Review it on GitHub and merge it when it is right: the Agent never merges. It is " +
        "woken by comments, reviews and CI results, and its Binding ends when the pull request is merged or closed.",
    });
  }

  /**
   * `watch`'s handler (ticket 31): the Factory's part of the control tool. A
   * refusal comes back as a reason — the same `Correction:` an illegal control
   * tool call gets — and nothing is stored.
   */
  async #bindWatch(running: RunningSession, slot: string, params: Record<string, unknown>): Promise<SleepPreparation> {
    const outcome = await this.#bindResource(running.id, slot, params);
    if (!outcome.ok) return { reason: outcome.message };
    return { accepted: outcome.text };
  }

  /**
   * Make the **Binding** of one Agent to one GitHub pull request or issue
   * (ticket 31): what both the `watch` control tool and `POST /api/bindings`
   * call, so the two can never disagree.
   *
   * It reads the reference (against the Session's Project's repository for the
   * shorthand forms), fetches the resource through the GitHub API client with
   * the Session's Git identity token, and stores the Binding. Two rules are the
   * store's own keys: **at most one Agent per pull request or issue**
   * (`already_bound`, `409`) and **one Binding per kind per Agent**
   * (`agent_already_bound`, ticket 33: one pull request and one issue at most).
   * Watching what this Agent already watches changes nothing and answers the
   * same again. The result carries the text an Agent is told.
   */
  async #bindResource(
    sessionId: string,
    agent: string,
    params: Record<string, unknown>,
  ): Promise<
    | { ok: true; binding: Binding; text: string; created: boolean }
    | { ok: false; status: number; code: string; message: string }
  > {
    const rawKind = params.github;
    if (rawKind !== "pr" && rawKind !== "issue") {
      return {
        ok: false,
        status: 400,
        code: "invalid_request",
        message:
          "`github` must be `pr` (a pull request) or `issue` (an issue); it was " + `${JSON.stringify(rawKind)}.`,
      };
    }
    const rawRef = params.ref;
    if (typeof rawRef !== "string") {
      return {
        ok: false,
        status: 400,
        code: "invalid_request",
        message: "`ref` must be the pull request or issue to watch: its URL, `<owner>/<repo>#<n>` or `#<n>`.",
      };
    }
    const sessionRow = this.#store.getSession(sessionId);
    if (sessionRow === null) {
      return { ok: false, status: 404, code: "not_found", message: `there is no Session ${sessionId}.` };
    }
    const project = sessionRow.project === null ? null : this.#projects.find(sessionRow.project);
    const parsed = parseWatchReference(rawKind, rawRef, { repo: project?.repo ?? null });
    if (!parsed.ok) return { ok: false, status: 400, code: "invalid_reference", message: parsed.reason };
    const reference = parsed.reference;
    const resolved = sessionRow.identity === null ? null : this.#identities.resolve(sessionRow.identity);
    if (resolved === null || resolved.token === null) {
      return {
        ok: false,
        status: 400,
        code: "identity_required",
        message:
          "this Session has no Git identity with a token, so it cannot watch GitHub: launch it in a Project with a " +
          "Git identity (or name one at launch).",
      };
    }
    // The resource itself, through the one GitHub API client: a reference that
    // names nothing is refused, not bound.
    let title: string | null = null;
    let state: BindingState = "open";
    let draft = false;
    const what = reference.kind === "pr" ? "pull request" : "issue";
    try {
      if (reference.kind === "pr") {
        const pull = await this.#github.getPull(reference.owner, reference.repo, reference.number, {
          token: resolved.token,
        });
        title = pull.title;
        state = pull.merged ? "merged" : pull.state === "closed" ? "closed" : "open";
        draft = pull.draft;
      } else {
        const issue = await this.#github.getIssue(reference.owner, reference.repo, reference.number, {
          token: resolved.token,
        });
        title = issue.title;
        state = issue.state === "closed" ? "closed" : "open";
      }
    } catch (error) {
      if (error instanceof GitHubApiError) {
        if (error.status === 404) {
          return {
            ok: false,
            status: 400,
            code: "binding_not_found",
            message:
              `the GitHub API answered 404 for the ${what} ${reference.url}: check the repository and the number, ` +
              `and that the Git identity ${JSON.stringify(resolved.identity.id)} can read it.`,
          };
        }
        return {
          ok: false,
          status: 502,
          code: "github_api_error",
          message: `the GitHub API answered ${error.status} for the ${what} ${reference.url}.`,
        };
      }
      this.#log(`session ${sessionId}: the watch of ${reference.url} failed: ${errorMessage(error)}`);
      return {
        ok: false,
        status: 502,
        code: "github_api_error",
        message: `the ${what} ${reference.url} could not be read.`,
      };
    }
    const textFor = (binding: BindingRow, current: BindingState, isDraft: boolean): string =>
      watchAcceptedText({
        kind: reference.kind,
        url: reference.url,
        owner: reference.owner,
        repo: reference.repo,
        number: reference.number,
        title: binding.title ?? title,
        draft: isDraft,
        state: current,
      });
    // The Agent's own Binding of this kind (ticket 33: one Binding per kind per
    // Agent — an epic's issue worker holds its issue and its own pull request).
    const mine = this.#store.getBindingForAgent(sessionId, agent, reference.kind);
    if (
      mine !== null &&
      mine.host === DEFAULT_GITHUB_HOST &&
      mine.owner === reference.owner &&
      mine.repo === reference.repo &&
      mine.kind === reference.kind &&
      mine.number === reference.number
    ) {
      // Already bound to exactly this: nothing is stored, the same answer.
      const current: BindingState = mine.state === "open" ? state : mine.state;
      return { ok: true, binding: toBinding(mine), text: textFor(mine, current, draft), created: false };
    }
    const existing = this.#store.getBindingByResource(
      DEFAULT_GITHUB_HOST,
      reference.owner,
      reference.repo,
      reference.kind,
      reference.number,
    );
    if (existing !== null) {
      return {
        ok: false,
        status: 409,
        code: "already_bound",
        message:
          `the ${what} ${reference.url} already has a Binding: at most one Agent is bound to a pull request or issue ` +
          `(Session ${existing.sessionId}, Agent ${existing.agent}).`,
      };
    }
    if (mine !== null) {
      return {
        ok: false,
        status: 409,
        code: "agent_already_bound",
        message:
          `this Agent is already bound to ${mine.url}: an Agent is responsible for one ` +
          `${what} at a time (it may hold one pull request Binding and one issue Binding).`,
      };
    }
    let binding: BindingRow;
    try {
      binding = this.#store.createBinding({
        id: newBindingId(),
        sessionId,
        agent,
        host: DEFAULT_GITHUB_HOST,
        owner: reference.owner,
        repo: reference.repo,
        kind: reference.kind,
        number: reference.number,
        url: reference.url,
        title,
      });
    } catch (error) {
      // The store's unique key is the rule's last word: a race between two
      // Sessions that watched the same pull request at once lands here.
      this.#log(`session ${sessionId}: the Binding to ${reference.url} was not stored: ${errorMessage(error)}`);
      return {
        ok: false,
        status: 409,
        code: "already_bound",
        message: `the ${what} ${reference.url} could not be bound: another Agent bound it first.`,
      };
    }
    if (state !== "open") binding = this.#store.updateBinding(binding.id, { state }) ?? binding;
    this.#log(
      `session ${sessionId}: the ${agent} is bound to ${what} ${reference.url} ` +
        `(Binding ${binding.id}, ${state}${draft ? ", a draft" : ""})`,
    );
    // "PR ready for review": the Binding observed it open and not a draft.
    if (reference.kind === "pr" && state === "open" && !draft) {
      this.#raisePrReady(sessionId, reference.url, reference.number, title);
    }
    return { ok: true, binding: toBinding(binding), text: textFor(binding, state, draft), created: true };
  }

  /**
   * `POST /api/bindings` (ticket 31): bind one Agent of a Session to a GitHub
   * pull request or issue, exactly as its `watch` control tool would.
   */
  async createBinding(
    sessionId: string,
    agent: string,
    params: Record<string, unknown>,
  ): Promise<{ binding: Binding; created: boolean }> {
    const outcome = await this.#bindResource(sessionId, agent, params);
    if (!outcome.ok) throw new FactoryError(outcome.status, outcome.code, outcome.message);
    return { binding: outcome.binding, created: outcome.created };
  }

  // -- Running an epic (ticket 33) ------------------------------------------

  /**
   * What one run's Workflow can ask the Factory about an **epic** (ticket 33):
   * the issue graph on the Session row, the Factory's check of a
   * `start_issues` call, and the Binding a Slot's Agent of this run holds.
   *
   * Everything is read from the Factory's own records — the Session row's
   * `epic` and the `bindings` table — so a Workflow never guesses whether a
   * blocker's pull request was merged, and a restart answers the same.
   */
  #epicHost(running: RunningSession, scope: RunScope): EpicHost {
    const sessionId = running.id;
    return {
      graph: () => this.#store.getSession(sessionId)?.epic ?? null,
      validateStart: (params) => this.#validateIssueStart(running, params),
      bindingOf: (slotId, kind) => {
        const binding = this.#store.getBindingForAgent(sessionId, agentKeyOf(scope.id, slotId), kind);
        return binding === null ? null : toWorkflowBinding(binding);
      },
    };
  }

  /**
   * The Factory's check of an epic orchestrator's `start_issues` call (ticket
   * 33). A refusal is the `Correction:` the orchestrator reads and nothing is
   * created. In order:
   *
   * - the Session was launched on an epic (else there are no issues to start);
   * - every issue is an **open issue of this epic**;
   * - it has **no Subagent yet** — the issue's Binding is the durable record of
   *   which worker owns it (one Subagent per issue);
   * - it can start at all: not in a dependency cycle, and not blocked by an
   *   open issue outside the epic (nothing this run does merges that);
   * - **every blocker's pull request is merged**: the blocker's issue Binding
   *   names its worker Agent, that Agent's pull request Binding says `merged`,
   *   or `open` (the human has not merged it yet) or `closed` (closed without
   *   merging: the blocked issue cannot start from a merged main).
   */
  #validateIssueStart(running: RunningSession, params: Record<string, unknown>): string | null {
    const row = this.#store.getSession(running.id);
    if (row === null) return "the Session is gone.";
    const epic = row.epic;
    if (epic === null) {
      return (
        "this Session was not launched on an epic: there are no issues to start with `start_issues`. Delegate " +
        "work with `propose_subagent` instead."
      );
    }
    const parsed = parseIssueStarts(params);
    if (!parsed.ok) return parsed.reason;
    const bindings = this.#store.listBindings({ sessionId: running.id });
    const issueBinding = (number: number): BindingRow | null =>
      bindings.find(
        (binding) =>
          binding.kind === "issue" &&
          binding.owner === epic.owner &&
          binding.repo === epic.repo &&
          binding.number === number,
      ) ?? null;
    for (const number of parsed.request.issues) {
      const issue = epicIssueOf(epic, number);
      if (issue === null) {
        return (
          `issue #${number} is not an open issue of the epic \`${epic.label}\` of ${epic.owner}/${epic.repo}. Its ` +
          `issues are ${epic.issues.map((entry) => `#${entry.number}`).join(", ")}.`
        );
      }
      const mine = issueBinding(number);
      if (mine !== null) {
        const worker = mine.agent.includes(".") ? mine.agent.slice(0, mine.agent.lastIndexOf(".")) : mine.agent;
        return (
          `issue #${number} already has its Subagent (${worker}): an issue gets one Subagent. Wait for it to finish ` +
          `with \`wait { "for": ["child_finished"] }\` instead of starting it again.`
        );
      }
      // An issue one Agent of **another** Session is bound to (a mention-started
      // work Session, ticket 34, or another epic run): the resource key is
      // global, so this run may not take it.
      const elsewhere = this.#store.getBindingByResource(
        DEFAULT_GITHUB_HOST,
        epic.owner,
        epic.repo,
        "issue",
        number,
      );
      if (elsewhere !== null) {
        return (
          `issue #${number} already has a Binding: Session ${elsewhere.sessionId}, Agent ${elsewhere.agent} is ` +
          `responsible for it, and at most one Agent is bound to an issue. Report it in your result instead of ` +
          `starting it.`
        );
      }
      if (issue.inCycle) {
        return (
          `issue #${number} waits on itself through a dependency cycle (blocked by ` +
          `${issue.blockedBy.map((entry) => `#${entry}`).join(", ")}): no Subagent can ever start it. Report it in ` +
          "your result instead."
        );
      }
      if (issue.externalBlockers.length > 0) {
        const names = issue.externalBlockers.map((entry) => `#${entry}`).join(", ");
        return (
          `issue #${number} is blocked by ${names}, which ` +
          `${issue.externalBlockers.length === 1 ? "is an open issue that is not part of this epic" : "are open issues that are not part of this epic"}: ` +
          `nothing this run does merges ${issue.externalBlockers.length === 1 ? "it" : "them"}, so #${number} cannot ` +
          "start. Report it in your result instead."
        );
      }
      for (const blocker of issue.blockedBy) {
        const blockerIssueBinding = issueBinding(blocker);
        if (blockerIssueBinding === null) {
          return (
            `issue #${number} is blocked by #${blocker}: #${blocker}'s pull request is not merged yet — it has no ` +
            "Subagent with a pull request on GitHub (it was not started, or its worker has not opened its pull " +
            `request yet). Start #${blocker} first if you have not, and wait for it with ` +
            `\`wait { "for": ["child_finished"] }\`; start #${number} after that.`
          );
        }
        const pr =
          bindings.find(
            (binding) => binding.agent === blockerIssueBinding.agent && binding.kind === "pr",
          ) ?? null;
        if (pr === null) {
          const subagentId = blockerIssueBinding.agent.includes(".")
            ? blockerIssueBinding.agent.slice(0, blockerIssueBinding.agent.lastIndexOf("."))
            : blockerIssueBinding.agent;
          const subagent = running.subagents.find((entry) => entry.id === subagentId) ?? null;
          if (subagent !== null && subagent.status === "failed") {
            return (
              `issue #${number} is blocked by #${blocker}, whose Subagent failed: ${subagent.error ?? "no reason " +
              "given"}. Report it in your result instead of starting #${number}.`
            );
          }
          return (
            `issue #${number} is blocked by #${blocker}, whose Subagent has not opened its pull request yet: wait ` +
            `for it to finish with \`wait { "for": ["child_finished"] }\`, then start #${number}.`
          );
        }
        if (pr.state === "merged") continue;
        if (pr.state === "closed") {
          return (
            `issue #${number} is blocked by #${blocker}, whose pull request ${pr.url} was closed without being ` +
            `merged: none of its work is on main, so #${number} cannot start from it. Report it in your result ` +
            "instead."
          );
        }
        return (
          `issue #${number} is blocked by #${blocker}: its pull request ${pr.url} is still open. The human merges ` +
          `pull requests — the Factory never does — so wait for the blocker's Subagent to finish ` +
          `(\`wait { "for": ["child_finished"] }\`) and start #${number} after that.`
        );
      }
    }
    return null;
  }

  /**
   * One GitHub event from the `EventSource` (ticket 31): a comment, a review,
   * a CI result, or the watched pull request being merged or closed.
   *
   * The event becomes a **wake owed to the bound Agent**: a durable
   * `wait_wakes` row (keyed by the Binding's Agent and the event's own id, so
   * an event can never be delivered twice) and a bus event of the kind a
   * `wait` names, which wakes the Agent if it is waiting for it and otherwise
   * delivers the message at the Agent's next turn boundary — nothing is lost
   * when a comment arrives while the Agent is in the middle of a turn.
   *
   * The message is built here, because the **trust** rule is the Factory's:
   * an author on the Session's Project Allowlist is a trusted message, anyone
   * else is untrusted input the Agent may only reply to or report.
   *
   * A `merged` or `closed` event **finishes the Binding** (state, finishedAt)
   * before the wake is recorded, so no further event is polled or delivered
   * for it; the wake message says the Binding is over and tells the Agent to
   * hand its result back. A **finished Binding ignores every later event**
   * (whatever an `EventSource` delivers for it): its state is final — a
   * `merged` Binding never becomes `closed` — and nothing wakes its Agent for
   * a pull request or issue whose life is over.
   */
  #onGitHubEvent(event: GitHubEvent): void {
    if (event.kind === "mention") return this.#onMentionEvent(event);
    const binding = this.#store.getBinding(event.bindingId);
    if (binding === null) return;
    // A finished Binding (merged or closed) is history: an event that arrives
    // for it afterwards — a stray comment, or a second state change for the
    // same pull request — neither changes it again nor wakes its Agent.
    if (binding.state !== "open") return;
    const row = this.#store.getSession(binding.sessionId);
    if (row === null) return;
    const resolved = row.identity === null ? null : this.#identities.resolve(row.identity);
    const login = resolved?.login ?? null;
    // The bot's own comments and reviews are not news for it.
    if (event.actor !== null && login !== null && event.actor.toLowerCase() === login.toLowerCase()) return;
    if (event.kind === "merged" || event.kind === "closed") {
      const next: BindingState = event.kind === "merged" ? "merged" : "closed";
      this.#store.updateBinding(binding.id, { state: next });
      this.#log(`session ${binding.sessionId}: the Binding ${binding.id} to ${binding.url} is finished (${next})`);
    }
    // A comment that names the bot handle is delivered by the **mention**
    // path (ticket 34), never twice: `@pat-a-mat …` is a command or a message
    // for the Agent, not a plain comment wake. The handle is the Project's
    // identity login — the one `#handleMention` reads — not the Session's own
    // identity, so a Session launched with an `identity` of its own neither
    // gets a mention twice nor misses one. A Session outside a Project, or in
    // one with no identity, has no handle and skips nothing.
    const handle = this.#mentionHandleOf(row.project);
    if (
      handle !== null &&
      (event.kind === "comment" || event.kind === "review_comment") &&
      mentionsBot(event.body ?? "", handle)
    ) {
      return;
    }
    this.#wakeBindingAgent(binding, event);
  }

  /**
   * Record the wake one **Binding** event owes its Agent and publish it on the
   * bus (ticket 31): a durable `wait_wakes` row keyed by the Agent and the
   * event's own id, so an event can never be delivered twice, and a bus event
   * of the kind a `wait` names, which wakes a waiting Agent and otherwise
   * delivers the message at its next turn boundary.
   *
   * The message is built here, because the **trust** rule is the Factory's: an
   * author on the Session's Project Allowlist is a trusted message, anyone else
   * is untrusted input the Agent may only reply to or report. Nothing is
   * recorded for a Session that is over (archived or terminal).
   */
  #wakeBindingAgent(binding: BindingRow, event: BindingGitHubEvent): string | null {
    const row = this.#store.getSession(binding.sessionId);
    if (row === null) return null;
    if (row.archived || isTerminalStatus(row.status)) return null;
    const project = row.project === null ? null : this.#projects.find(row.project);
    const allowlist = project?.allowlist ?? [];
    const resolved = row.identity === null ? null : this.#identities.resolve(row.identity);
    const login = resolved?.login ?? null;
    const kind = waitKindOfEvent(event.kind);
    const text = this.#secrets.redactAll(githubWakeText(event, { allowlist, login }));
    const trusted = isAllowlisted(event.actor, allowlist);
    this.#store.createWaitWake({
      id: newWakeId(),
      sessionId: binding.sessionId,
      slot: binding.agent,
      kind,
      ref: event.id,
      waitId: null,
      text,
      createdAt: new Date().toISOString(),
    });
    this.#log(
      `session ${binding.sessionId}: github ${event.kind} ${event.id} on ${binding.url} for the ${binding.agent}` +
        `${event.actor === null ? "" : ` (by @${event.actor}${trusted ? ", allowlisted" : ", untrusted"})`}` +
        ` -> ${kind}`,
    );
    this.#bus.publish({ kind, sessionId: binding.sessionId, agent: binding.agent, ref: event.id });
    return kind;
  }

  // -- `@mention` commands (ticket 34) --------------------------------------

  /**
   * The repositories whose **mentions** the poller reads (ticket 34): every
   * Project's repository, with the login and the token of the Git identity the
   * Project names. That login **is** the bot handle for that repository: a
   * mention has to name it, and a Project that names no identity has no handle
   * — so nothing of its repository is polled for mentions, and no mention on it
   * is ever a command.
   */
  #mentionSources(): MentionSource[] {
    const sources: MentionSource[] = [];
    for (const project of this.#projects.list()) {
      if (project.identity === null) continue;
      const identity = this.#identities.resolve(project.identity);
      if (identity === null || identity.token === null || identity.token === "") continue;
      const slug = repoSlugOf(project.repo.url);
      if (slug === null) continue;
      sources.push({ owner: slug.owner, repo: slug.repo, login: identity.login, token: identity.token });
    }
    return sources;
  }

  /**
   * The **bot handle** of a Project (ticket 34): the login of the Git identity
   * the Project names — never some other stored identity — or null when the
   * Project names none (or there is no Project). It is the one handle:
   * `#handleMention` reads it to decide whether a comment names the bot, and
   * `#onGitHubEvent` reads it to skip a Binding comment that the mention path
   * delivers instead, so the two can never disagree.
   */
  #mentionHandleOf(projectId: string | null): string | null {
    if (projectId === null) return null;
    const project = this.#projects.find(projectId);
    if (project === null || project.identity === null) return null;
    const identity = this.#identities.resolve(project.identity);
    return identity === null ? null : identity.login;
  }

  /**
   * One GitHub **mention** of the bot (ticket 34): a comment on an issue or
   * pull request whose text names the bot's login.
   *
   * The comment's own id is **claimed first**, in the store, with `INSERT OR
   * IGNORE`: that claim is the rule that one comment is handled once — across a
   * re-poll, a restart that replays the event file, and the two readers of a
   * comment that names a bound resource. A claim that changes nothing means the
   * comment was handled already: nothing is started, routed or replied to
   * twice.
   */
  #onMentionEvent(event: MentionGitHubEvent): void {
    const label = `${event.owner}/${event.repo}#${String(event.number)}`;
    const claimed = this.#store.claimMentionCommand({
      commentId: event.commentId,
      mentionId: event.id,
      owner: event.owner,
      repo: event.repo,
      number: event.number,
      resourceKind: event.resourceKind,
      actor: event.actor,
    });
    if (!claimed) {
      this.#log(
        `github mention ${event.id} on ${label} (comment ${String(event.commentId)}) was handled already: ` +
          "nothing is started, routed or replied to twice",
      );
      return;
    }
    void this.#handleMention(event).catch((error) => {
      const detail = errorMessage(error);
      this.#log(`github mention ${event.id} on ${label} failed: ${detail}`);
      this.#store.updateMentionCommand(event.commentId, { action: "failed", detail });
    });
  }

  /**
   * What one claimed mention comes to (ticket 34). In order:
   *
   * 1. the repository is not a Project (or more than one names it) — never a
   *    command, and **no reply**: there is no Project whose `replyToMentions`
   *    could ask for one;
   * 2. the Project names no Git identity — it has no bot handle to be named;
   * 3. the comment does not name that identity's login — not addressed to this
   *    bot, ignored in silence (it may be a conversation between humans);
   * 4. the comment is the bot's own — never a command;
   * 5. the mention is on a resource that **has a Binding**: an allowlisted
   *    author's mention is passed to the bound Agent as a message; anyone
   *    else's keeps ticket 31's untrusted-comment rule;
   * 6. the resource has no Binding: only an allowlisted author on an **issue**
   *    of the Project can be a command. `@<bot> <workflow> "<instructions>"`
   *    starts a Session bound to that issue; anything else — a user not on the
   *    Allowlist (an empty Allowlist trusts nobody), an unknown Workflow, a
   *    malformed command, a pull request — starts nothing and, when the Project
   *    has `replyToMentions` on, gets one polite reply.
   */
  async #handleMention(event: MentionGitHubEvent): Promise<void> {
    const label = `${event.owner}/${event.repo}#${String(event.number)}`;
    const named = event.actor === null ? "an unknown author" : `@${event.actor}`;
    const { project, ambiguous } = this.#projects.forRepository(event.owner, event.repo);
    if (project === null) {
      const detail =
        ambiguous.length > 0
          ? `the repository is named by more than one Project (${ambiguous.join(", ")}), so a mention there is not a command`
          : "the repository is not a Project, so a mention there is never a command";
      this.#log(
        `github mention ${event.id} on ${label} by ${named}: ${detail}; nothing was started, passed on or replied`,
      );
      this.#store.updateMentionCommand(event.commentId, { action: "ignored", detail });
      return;
    }
    const handle = this.#mentionHandleOf(project.id);
    if (handle === null) {
      const detail = `the Project ${JSON.stringify(project.id)} names no Git identity, so it has no bot handle for a mention to name`;
      this.#log(`github mention ${event.id} on ${label} by ${named}: ${detail}; nothing was started or replied`);
      this.#store.updateMentionCommand(event.commentId, { action: "ignored", detail });
      return;
    }
    if (!mentionsBot(event.body, handle)) {
      const detail = `the comment does not name @${handle}, the bot handle of the Project ${JSON.stringify(project.id)}`;
      this.#log(`github mention ${event.id} on ${label} by ${named}: ${detail}; ignored`);
      this.#store.updateMentionCommand(event.commentId, { action: "ignored", detail });
      return;
    }
    if (event.actor !== null && event.actor.toLowerCase() === handle.toLowerCase()) {
      const detail = "the comment is the bot's own";
      this.#store.updateMentionCommand(event.commentId, { action: "ignored", detail });
      return;
    }
    const allowlisted = isAllowlisted(event.actor, project.allowlist);
    const binding = this.#store.getBindingByResource(
      DEFAULT_GITHUB_HOST,
      event.owner,
      event.repo,
      event.resourceKind,
      event.number,
    );
    if (binding !== null) {
      if (allowlisted) {
        await this.#routeMentionToAgent(event, project, handle, binding, label);
        return;
      }
      // Someone not on the Allowlist mentioned the bot on a resource that has a
      // bound Agent: ticket 31's untrusted-comment rule, unchanged. The wake is
      // keyed by the comment's own id, so it is the same wake the Binding's
      // comment event would have recorded.
      const wake = this.#wakeBindingAgent(binding, derivedCommentEvent(binding, event));
      const detail =
        wake === null
          ? `the Session ${binding.sessionId} bound to ${binding.url} takes no more messages`
          : `passed to the ${binding.agent} of Session ${binding.sessionId} as an untrusted comment (${wake})`;
      this.#log(`github mention ${event.id} on ${label} by ${named}: ${detail}`);
      this.#store.updateMentionCommand(event.commentId, {
        action: wake === null ? "refused" : "routed",
        sessionId: binding.sessionId,
        detail,
      });
      return;
    }
    if (!allowlisted) {
      const detail = `${named} is not on the Allowlist of the Project ${JSON.stringify(project.id)}, so the mention is not a command`;
      this.#log(`github mention ${event.id} on ${label}: ${detail}`);
      await this.#refuseMention(event, project, handle, "ignored", detail, { kind: "not-allowlisted", actor: event.actor });
      return;
    }
    if (event.resourceKind === "pr") {
      const detail =
        "the mention is on a pull request with no Binding: a mention command starts a Session from an issue, and a " +
        "pull request belongs to the Agent that opened it";
      this.#log(`github mention ${event.id} on ${label} by ${named}: ${detail}; nothing was started`);
      await this.#refuseMention(event, project, handle, "ignored", detail, { kind: "pull-request" });
      return;
    }
    const parsed = parseMentionCommand(event.body, { botLogin: handle, workflows: this.#workflows.names() });
    if (parsed.kind !== "command") {
      const detail =
        parsed.kind === "unknown-workflow"
          ? `there is no Workflow ${JSON.stringify(parsed.workflow)}: this build runs ${this.#workflows.names().join(", ")}`
          : parsed.kind === "malformed"
            ? parsed.reason
            : "the comment does not name the bot";
      this.#log(`github mention ${event.id} on ${label} by ${named}: the mention is not a command: ${detail}`);
      await this.#refuseMention(
        event,
        project,
        handle,
        "ignored",
        detail,
        parsed.kind === "unknown-workflow"
          ? { kind: "unknown-workflow", workflow: parsed.workflow }
          : { kind: "malformed", reason: parsed.kind === "malformed" ? parsed.reason : detail },
      );
      return;
    }
    await this.#startMentionSession(event, project, handle, parsed, label);
  }

  /**
   * A mention that is not a command (ticket 34): logged, recorded, and — only
   * when the Project has `replyToMentions` on — answered with one polite
   * comment on GitHub. The comment's id was claimed before this ran, so a
   * mention gets at most one reply, ever.
   */
  async #refuseMention(
    event: MentionGitHubEvent,
    project: { id: string; replyToMentions: boolean },
    handle: string,
    action: "ignored" | "refused" | "failed",
    detail: string,
    problem: MentionReplyProblem,
  ): Promise<void> {
    const replyCommentId =
      project.replyToMentions ? await this.#replyToMention(event, handle, problem) : null;
    this.#store.updateMentionCommand(event.commentId, {
      action: replyCommentId === null ? action : "replied",
      detail: replyCommentId === null ? detail : `${detail}; replied with comment ${String(replyCommentId)}`,
      replyCommentId,
    });
  }

  /** Post one polite reply on the issue or pull request the mention was on; null when it could not be posted. */
  async #replyToMention(
    event: MentionGitHubEvent,
    handle: string,
    problem: MentionReplyProblem,
  ): Promise<number | null> {
    const label = `${event.owner}/${event.repo}#${String(event.number)}`;
    const { project } = this.#projects.forRepository(event.owner, event.repo);
    const identity = project?.identity == null ? null : this.#identities.resolve(project.identity);
    const token = identity?.token ?? null;
    if (token === null) {
      this.#log(`github mention ${event.id} on ${label}: no Git identity token to reply with`);
      return null;
    }
    const text = this.#secrets.redactAll(
      mentionReplyText(problem, { botLogin: handle, workflows: this.#workflows.names() }),
    );
    try {
      const comment = await this.#github.createIssueComment(event.owner, event.repo, event.number, text, { token });
      this.#log(
        `github mention ${event.id} on ${label}: replied to comment ${String(event.commentId)} with comment ` +
          `${String(comment.id)}`,
      );
      return comment.id;
    } catch (error) {
      this.#log(
        `github mention ${event.id} on ${label}: the reply to comment ${String(event.commentId)} failed: ` +
          `${errorMessage(error)}`,
      );
      return null;
    }
  }

  /**
   * Pass an allowlisted mention to the Agent a resource is bound to (ticket
   * 34): a **human message** (`origin: "github"`) to the Binding's Agent, so it
   * reaches an Agent that is working at its next turn boundary, wakes one that
   * is waiting, and wakes one parked at Final approval — and never starts a
   * second Session.
   *
   * A Binding that is finished (merged or closed), or a Session that is over
   * (terminal or archived), takes no message: that is refused and logged, never
   * silent, and the Project's `replyToMentions` adds one polite comment.
   */
  async #routeMentionToAgent(
    event: MentionGitHubEvent,
    project: { id: string; replyToMentions: boolean },
    handle: string,
    binding: BindingRow,
    label: string,
  ): Promise<void> {
    const named = event.actor === null ? "an unknown author" : `@${event.actor}`;
    if (binding.state !== "open") {
      const detail = `the Binding of the ${binding.agent} to ${binding.url} is finished (${binding.state}): there is nobody to pass a message to`;
      this.#log(`github mention ${event.id} on ${label} by ${named}: ${detail}`);
      await this.#refuseMentionRefusal(event, project, handle, binding.sessionId, detail, {
        kind: "finished-binding",
        state: binding.state,
      });
      return;
    }
    const row = this.#store.getSession(binding.sessionId);
    if (row === null) {
      const detail = `the Session ${binding.sessionId} bound to ${binding.url} is gone`;
      this.#log(`github mention ${event.id} on ${label} by ${named}: ${detail}`);
      this.#store.updateMentionCommand(event.commentId, { action: "refused", sessionId: binding.sessionId, detail });
      return;
    }
    if (row.archived || isTerminalStatus(row.status)) {
      const state = row.archived ? "archived" : row.status;
      const detail = `the Session ${row.id} bound to ${binding.url} is over (${state}): there is nobody to pass a message to`;
      this.#log(`github mention ${event.id} on ${label} by ${named}: ${detail}`);
      await this.#refuseMentionRefusal(event, project, handle, row.id, detail, {
        kind: "session-finished",
        status: state,
      });
      return;
    }
    if (this.#store.getAgent(row.id, binding.agent) === null) {
      const detail = `the Session ${row.id} has no Agent ${JSON.stringify(binding.agent)} to pass a message to`;
      this.#log(`github mention ${event.id} on ${label} by ${named}: ${detail}`);
      await this.#refuseMentionRefusal(event, project, handle, row.id, detail, { kind: "session-finished", status: row.status });
      return;
    }
    const parsed = parseMentionCommand(event.body, { botLogin: handle, workflows: this.#workflows.names() });
    const text = this.#secrets.redactAll(
      mentionRoutedText({
        url: binding.url,
        actor: event.actor,
        body: event.body,
        resourceKind: event.resourceKind === "pr" ? "pr" : "issue",
        command: parsed.kind === "command" ? { workflow: parsed.workflow, instructions: parsed.instructions } : null,
      }),
    );
    let message: HumanMessage;
    try {
      message = this.sendHumanMessage(row.id, binding.agent, text, { origin: "github" });
    } catch (error) {
      const detail = `the mention could not be passed to the ${binding.agent} of Session ${row.id}: ${errorMessage(error)}`;
      this.#log(`github mention ${event.id} on ${label} by ${named}: ${detail}`);
      this.#store.updateMentionCommand(event.commentId, { action: "refused", sessionId: row.id, detail });
      return;
    }
    const detail = `passed to the ${binding.agent} of Session ${row.id} as a human message (${message.id})`;
    this.#log(`github mention ${event.id} on ${label} by ${named}: ${detail}`);
    this.#store.updateMentionCommand(event.commentId, { action: "routed", sessionId: row.id, detail });
  }

  /** A refusal of a routed mention: logged, recorded, and replied to when the Project asks for replies. */
  async #refuseMentionRefusal(
    event: MentionGitHubEvent,
    project: { id: string; replyToMentions: boolean },
    handle: string,
    sessionId: string,
    detail: string,
    problem: MentionReplyProblem,
  ): Promise<void> {
    const replyCommentId = project.replyToMentions ? await this.#replyToMention(event, handle, problem) : null;
    this.#store.updateMentionCommand(event.commentId, {
      action: replyCommentId === null ? "refused" : "replied",
      sessionId,
      detail: replyCommentId === null ? detail : `${detail}; replied with comment ${String(replyCommentId)}`,
      replyCommentId,
    });
  }

  /**
   * Start a Session from a `@mention` command on an unbound issue of a Project
   * (ticket 34): through **`Factory.launch`**, as the Operator's own launch
   * would be, so the Project's defaults (model, Environment, Workflow
   * bindings, skills, Secrets, identity, recipients, limits and budget), the
   * Workflow and the instructions are all validated before anything exists — a
   * launch that cannot run leaves no Session, no Binding and no Sandbox.
   *
   * The new Session is then **bound to the issue** (`Factory.createBinding`),
   * with the Agent key of the Workflow's **first Slot** — the Session's primary
   * Agent (`worker` for the one-shot, planned one-shot and epic-issue
   * Workflows, `orchestrator` for the multi-task, `planner` for the planner).
   * That is the Agent a later mention on the issue is passed to. A Session that
   * cannot be bound (GitHub refused, or another Agent holds the issue) is
   * aborted rather than left running unattached.
   */
  async #startMentionSession(
    event: MentionGitHubEvent,
    project: { id: string; replyToMentions: boolean },
    handle: string,
    command: { workflow: string; instructions: string },
    label: string,
  ): Promise<void> {
    const named = event.actor === null ? "an unknown author" : `@${event.actor}`;
    const resourceKey = `${event.owner}/${event.repo}#${String(event.number)}`;
    if (this.#mentionLaunches.has(resourceKey)) {
      const detail = `a Session is already being started for ${resourceKey} by another mention: this mention starts nothing`;
      this.#log(`github mention ${event.id} on ${label} by ${named}: ${detail}`);
      this.#store.updateMentionCommand(event.commentId, { action: "ignored", detail });
      return;
    }
    this.#mentionLaunches.add(resourceKey);
    try {
      const issueUrl = event.url;
      let session: Session;
      try {
        session = await this.launch({
          project: project.id,
          workflow: command.workflow as WorkflowName,
          prompt: command.instructions,
        }, { url: issueUrl, from: named });
      } catch (error) {
        const reason = this.#secrets.redactAll(errorMessage(error));
        const detail = `the launch was refused: ${reason}`;
        this.#log(
          `github mention ${event.id} on ${label} by ${named}: ${detail}; no Session, no Binding and no Sandbox was ` +
            "left behind",
        );
        await this.#refuseMention(event, project, handle, "failed", detail, { kind: "launch-failed", reason });
        return;
      }
      const workflow = this.#workflows.get(command.workflow);
      const agent = workflow?.slots[0]?.id ?? "worker";
      try {
        const { binding } = await this.createBinding(session.id, agent, { github: "issue", ref: issueUrl });
        const detail =
          `started Session ${session.id} (${command.workflow}) bound to ${issueUrl} as the ${agent} ` +
          `(Binding ${binding.id})`;
        this.#log(`github mention ${event.id} on ${label} by ${named}: ${detail}`);
        this.#store.updateMentionCommand(event.commentId, { action: "started", sessionId: session.id, detail });
      } catch (error) {
        const reason = this.#secrets.redactAll(errorMessage(error));
        const detail = `the Session ${session.id} was launched and could not be bound to ${issueUrl}: ${reason}`;
        this.#log(`github mention ${event.id} on ${label} by ${named}: ${detail}; the Session is aborted`);
        try {
          await this.abort(session.id);
        } catch (abortError) {
          this.#log(`session ${session.id}: the abort after a failed mention Binding failed: ${errorMessage(abortError)}`);
        }
        // The reply says what happened in full: the Session ran, could not be
        // bound to the issue, and was aborted.
        await this.#refuseMention(event, project, handle, "failed", detail, { kind: "launch-failed", reason: detail });
      }
    } finally {
      this.#mentionLaunches.delete(resourceKey);
    }
  }

  /**
   * Run one Agent's conversation until its turn ends or the request cap cuts it
   * off. A model request the Provider refused or failed does not end anything:
   * the Session is paused with the Provider's own words, and once the Operator
   * resumes it the same request is made again.
   */
  async #converse(running: RunningSession, agent: AgentRun, run: () => Promise<RunOutcome>): Promise<RunOutcome> {
    let next = run;
    for (;;) {
      const outcome = await next();
      this.#checkStopped(running);
      if (outcome.reason === "aborted") throw new Error(`${agent.slot}: the model request was aborted`);
      if (outcome.reason !== "error") return outcome;
      const error = outcome.error ?? "unknown error";
      if (outcome.internal === true) throw new Error(`${agent.slot}: the conversation broke: ${error}`);
      await this.#pauseUntilResumed(running, agent, "provider_unavailable", `${agent.slot}: ${error}`);
      next = () => agent.conversation.continue();
    }
  }

  /**
   * Pause a Session because it needs the Operator, and park this Agent until it
   * is resumed. Nothing is thrown away: the Overlays, the conversation and the
   * Workflow's state stay, and the pause survives a restart like any other.
   */
  async #pauseUntilResumed(
    running: RunningSession,
    agent: AgentRun,
    reason: "provider_unavailable" | "agent_stuck",
    detail: string,
  ): Promise<void> {
    // The detail is stored, shown and mailed: a Secret's value must not be in it.
    const safe = this.#secrets.redactAll(detail);
    // Another Agent (or the Operator) may have paused the Session already; its
    // reason stands, and this Agent simply tries again after the resume.
    if (!running.gate.paused) {
      this.#log(`session ${running.id}: pausing for the Operator (${reason}): ${safe}`);
      this.#store.setSessionPaused(running.id, true, reason, safe);
      running.gate.pause();
      this.#notify({
        kind: "session_blocked",
        dedupeKey: `session_blocked:${running.id}:${reason}:${agent.entries.length}`,
        sessionId: running.id,
        reason,
        detail: safe,
        message:
          `The Session is paused: ${safe}. ` +
          (reason === "provider_unavailable"
            ? "Check the Provider's key, credit and model, then resume it: the Agent repeats the failed request."
            : "Read the Agent's transcript, send it a message if it needs help, then resume it.") +
          " No work was lost.",
      });
    }
    this.#setAgentIdle(running, agent, true);
    try {
      await running.gate.pass(new AbortController().signal);
    } catch (error) {
      this.#checkStopped(running);
      throw error;
    }
    this.#checkStopped(running);
    this.#setAgentIdle(running, agent, false);
  }

  /** Publish a Session's current record to the live-event sink (ticket 11). */
  #sessionChanged(sessionId: string): void {
    if (this.#events === undefined) return;
    try {
      const row = this.#store.getSession(sessionId);
      if (row === null) return;
      this.#events.sessionChanged(this.#sessionOf(row));
    } catch (error) {
      this.#log(`session ${sessionId}: the change event could not be published: ${errorMessage(error)}`);
    }
  }

  /**
   * Launch a Session. Validates everything it can up front — the model string
   * of every Slot, the default Environment image (built on first launch), and
   * the Sandbox source — so a launch that cannot run fails the request instead
   * of leaving a broken Session behind.
   *
   * The Sandbox's bottom Layer is filled from the source here, before the
   * Session is recorded: an Import root denial, an unusable archive or a clone
   * that fails is a `400` on the launch request and leaves no Session, no
   * Sandbox and no leftover upload behind.
   *
   * `origin` is the issue a mention was written on: the prompt is then what its
   * author asked for, and the issue itself is fetched beside it.
   */
  async launch(request: LaunchSessionRequest, origin: IssueOrigin | null = null): Promise<Session> {
    this.#requireLaunchPossible();
    // The Project this launch is in (ticket 30), when it names one: its
    // defaults fill every field the launch leaves out. A Project's records
    // were checked when it was written and are checked again here, so a Secret
    // or a skill deleted since then is the same `400` any launch would give.
    const project = request.project === undefined ? null : this.#projects.requireForLaunch(request.project);
    // An `exact` launch is taken as it is: the Session is still in its Project,
    // and none of the Project's defaults is added to what the launch names.
    const defaults = request.exact === true ? null : project;
    // The Git identity the Session acts as (ticket 30): the launch's own
    // (`null` meaning none even when the Project names one), else the
    // Project's. Its token Secret is granted to the Session, so its value is on
    // every tool exec and redacted everywhere, and the bundled `github` skill
    // is attached.
    const identityRef = request.identity !== undefined ? request.identity : (defaults?.identity ?? null);
    const resolvedIdentity = identityRef === null ? null : this.#requireIdentity(identityRef);
    const identity = resolvedIdentity === null ? null : resolvedIdentity.identity;
    // The model: the launch's, else the Project's. Every Slot gets it unless
    // its binding or its Agent definition names one.
    const model = request.model ?? defaults?.model ?? null;
    if (model === null) {
      throw invalid(
        "the launch names no model: give `model` (`<provider>/<model>`), or launch in a Project that has a default " +
          "model",
      );
    }
    const workflowName: string = request.workflow ?? (defaults?.workflow as string | null) ?? ONE_SHOT_WORKFLOW;
    const workflow = this.#workflows.get(workflowName);
    if (workflow === null) {
      throw invalid(
        `unknown Workflow ${JSON.stringify(workflowName)}: this build runs ` +
          this.#workflows.names().map((name) => JSON.stringify(name)).join(", "),
      );
    }
    // The planner Workflow (ticket 32) creates GitHub issues with `gh` as the
    // Session's Git identity: without one `gh` gets no token and nothing could
    // ever be created, so the launch is refused here, before anything exists.
    if (workflow.name === PLANNER_WORKFLOW && resolvedIdentity === null) {
      throw new FactoryError(
        400,
        "identity_required",
        "the planner Workflow creates GitHub issues as the Session's Git identity, and this launch has none: name " +
          "one with `identity`, or launch in a Project that has one",
      );
    }

    // Whose issues are instructions rather than untrusted data: the Project's
    // Allowlist, and the bot itself (a planner Session's issues were reviewed
    // and approved before it created them).
    const trustsIssueAuthor = (author: string): boolean =>
      isAllowlisted(author, [
        ...(project?.allowlist ?? []),
        ...(resolvedIdentity === null ? [] : [resolvedIdentity.login]),
      ]);

    // An epic run (ticket 33): the launch's `epic` names the GitHub label
    // `epic/<slug>` whose open issues this Session runs. The Workflow, the
    // label, the Project's repository and the Git identity are checked first;
    // then the issue graph is read through the GitHub API client, before
    // anything is created — a label that names no open issue is a
    // `400 epic_not_found`, not a Session with nothing to do.
    let epic: Epic | null = null;
    if (request.epic !== undefined) {
      if (workflow.name !== MULTI_TASK_WORKFLOW) {
        throw invalid(
          `\`epic\` runs an epic with the ${MULTI_TASK_WORKFLOW} Workflow: this launch's Workflow is ` +
            `${JSON.stringify(workflow.name)}. Leave \`epic\` out, or launch with workflow ` +
            `${JSON.stringify(MULTI_TASK_WORKFLOW)}`,
        );
      }
      const parsedEpic = parseEpicLabel(request.epic);
      if (!parsedEpic.ok) throw invalid(parsedEpic.reason);
      const repoRef = project === null ? null : parseGitHubRepo(project.repo.url);
      if (repoRef === null) {
        throw invalid(
          "an epic run reads the epic's issues and their blocked_by graph from the GitHub API, so the Session must " +
            "be launched in a Project whose repository is a GitHub URL (https://github.com/<owner>/<repo>): " +
            (project === null
              ? "this launch names no Project"
              : `this Project's repository is ${JSON.stringify(project.repo.url)}`),
        );
      }
      if (resolvedIdentity === null || resolvedIdentity.token === null) {
        throw new FactoryError(
          400,
          "identity_required",
          "an epic run reads the epic's issues from GitHub as the Session's Git identity, and this launch has none: " +
            "name one with `identity`, or launch in a Project that has one",
        );
      }
      epic = await this.#readEpic(parsedEpic, repoRef, resolvedIdentity.token);
      epic.issues = epic.issues.map((entry) => ({ ...entry, trusted: trustsIssueAuthor(entry.author) }));
    }

    // The Secrets the Operator grants to this Session, checked before anything
    // is created: a name with no stored Secret is a 400 and leaves no Session
    // and no Sandbox behind. Only the names are kept. A Project's grants come
    // first (the union), then the launch's own, then the identity's token.
    const grantNames = [
      ...(defaults?.secrets ?? []),
      ...(request.secrets ?? []),
      ...(resolvedIdentity === null ? [] : [resolvedIdentity.tokenSecret]),
    ];
    const grants = this.#secrets.requireGranted(grantNames);
    // Who the Session's notifications are emailed to (ticket 15): the launch's
    // list, else the Project's, else the Operator's own address. An address
    // that is not a plain email address is `400 invalid_recipient` before
    // anything is created; no Operator address and no list means no email.
    const recipientsInput =
      request.recipients ?? (defaults !== null && defaults.recipients.length > 0 ? defaults.recipients : undefined);
    const recipients = normalizeEmailRecipients(recipientsInput, this.#settings.operatorEmail());

    // The per-Slot bindings (ticket 18), resolved and validated before anything
    // is created: every Slot bound to an Agent definition of the Role the Slot
    // requires, with its model, Environment and skills resolved. A wrong Role,
    // an unknown definition, a missing binding, an unknown skill, a model that
    // cannot be used or an unknown/unbuilt Environment is a 400 here, leaving
    // no Session, no Sandbox, no consumed upload and no Container behind.
    //
    // A Project's binding for a Slot applies to a Slot the launch does not bind
    // itself (per Slot, the launch's binding replaces the Project's whole
    // binding): the two binding sets merged, the Project's underneath.
    const mergedBindings: SlotBindings = {
      ...(defaults?.bindings ?? {}),
      ...(request.bindings ?? {}),
    };
    // The skills: the union of the Project's, the launch's and each Slot's
    // (binding or definition) — and the bundled `github` skill for a Session
    // with a Git identity.
    const mergedSkills: string[] = [];
    for (const name of [
      ...(defaults?.skills ?? []),
      ...(request.skills ?? []),
      ...(resolvedIdentity === null ? [] : [GITHUB_SKILL_NAME]),
    ]) {
      if (!mergedSkills.includes(name)) mergedSkills.push(name);
    }
    // The launch as the defaults leave it: everything below reads this, so the
    // Slot bindings, the Environment, the skills and the model all see the
    // Project's defaults under the launch's own values.
    const effective: LaunchSessionRequest = {
      ...request,
      model,
      bindings: mergedBindings,
      skills: mergedSkills,
      ...(request.environment === undefined && defaults?.environment !== null && defaults?.environment !== undefined
        ? { environment: defaults.environment }
        : {}),
    };
    const options = resolveWorkflowOptions(workflow, { ...(defaults?.options ?? {}), ...(request.options ?? {}) });
    // The tree limits and the token budget (ticket 22) are checked before
    // anything exists: a value that is not a positive whole number (or null for
    // unlimited) is a `400 invalid_request`, leaving no Session, no Sandbox and
    // no consumed upload behind. A Project's limits apply field by field under
    // the launch's own.
    const limitsOutcome = resolveSessionLimits({ ...(defaults?.limits ?? {}), ...(request.limits ?? {}) });
    if (!limitsOutcome.ok) throw invalid(limitsOutcome.reason);
    const limits = limitsOutcome.limits;
    const budgetOutcome = resolveTokenBudget(
      request.tokenBudget !== undefined ? request.tokenBudget : (defaults?.tokenBudget ?? null),
    );
    if (!budgetOutcome.ok) throw invalid(budgetOutcome.reason);
    const tokenBudget = budgetOutcome.tokenBudget;
    const { bindings, slots } = await this.#resolveBindings(workflow, effective, options, model);
    // The Tiers defined at launch (ticket 20): their names, binding keys and
    // what the bindings name are checked before anything is created too.
    const tiers = await this.#resolveTiers(request.tiers ?? []);

    // The Sandbox source: the launch's own, else a clone of the Project's
    // repository (with its base branch when it names one).
    const source: SandboxSourceSpec | undefined =
      request.source ??
      (defaults === null
        ? undefined
        : { kind: "clone", url: defaults.repo.url, ...(defaults.repo.branch === null ? {} : { branch: defaults.repo.branch }) });

    // An **issue URL as the prompt** (ticket 30): a prompt that is a GitHub
    // issue reference is fetched through the GitHub API client — with the
    // Session's identity token — and becomes the task prompt. A prompt that
    // merely mentions an issue is a task, not a reference. A fetch that fails
    // is an error here, before anything is created.
    const issueReference = parseIssueReference(origin?.url ?? request.prompt, { repo: project?.repo ?? null });
    let prompt = request.prompt;
    if (issueReference !== null) {
      const text = await this.#fetchIssue(issueReference, resolvedIdentity);
      prompt = composeIssuePrompt(text, {
        trusted: trustsIssueAuthor(text.author),
        ...(origin === null ? {} : { instructions: { from: origin.from, text: request.prompt } }),
      });
    }
    // A Session started from an issue delivers it as one pull request when it
    // can: its Workflow has that phase, it acts as a Git identity, and its
    // Sandbox is a clone of the repository the issue is in.
    const delivers =
      issueReference !== null &&
      epic === null &&
      workflow.deliversIssue === true &&
      resolvedIdentity !== null &&
      resolvedIdentity.token !== null &&
      source?.kind === "clone" &&
      isCloneOf(source.url, issueReference);
    let issue: SessionIssue | null = null;

    // The Session's `/skills` view holds every skill any Slot was given: the
    // launch's own skills and each Slot's definition defaults (or binding
    // override), deduplicated by name.
    const chosenSkills = uniqueSkills(bindings.flatMap((binding) => binding.skills));
    const verifiedSkills = this.#skills.requireForLaunch(chosenSkills);

    const sessionId = newSessionId();
    const autoApproveFinal = request.autoApproveFinal === true;
    const status = workflow.initialState as SessionStatus;
    const upload = source?.kind === "archive" ? source.upload : null;
    const sessionDir = path.join(this.#home, "sessions", sessionId);
    const primary = bindings[0] as ResolvedSlotBinding;
    // A clone source of a Session with a Git identity authenticates as the
    // bot: the credential helper and the token ride in the clone process's
    // environment (ticket 07's `credentials` seam) and never on its argv.
    const cloneCredentials =
      resolvedIdentity === null || resolvedIdentity.token === null
        ? undefined
        : cloneCredentialsFor({
            login: resolvedIdentity.login,
            host: resolvedIdentity.host,
            token: resolvedIdentity.token,
          });
    try {
      const sandbox = await createSandboxAsync(
        {
          root: sandboxStoreRoot(this.#home, sessionId),
          source: this.#sandboxSourceOf(source),
          importRoots: this.#settings.importRoots(),
          ...(cloneCredentials === undefined ? {} : { credentials: cloneCredentials }),
        },
        { log: this.#log, derivedPaths: derivedPathsForSlots(slots), signal: this.#shutdown.signal },
      );
      // A clone can take many minutes: look again before the Session exists.
      this.#requireLaunchPossible();
      if (epic !== null || (delivers && issueReference !== null)) {
        // The branch the pull requests go into: the one the clone was asked
        // for, else the repository's default, which a fresh clone is on.
        const baseBranch =
          (source?.kind === "clone" ? source.branch : undefined) ??
          clonedBranch(sandbox.lowersOf(sandbox.stack().reverse()));
        if (epic !== null && baseBranch !== null) epic.baseBranch = baseBranch;
        if (delivers && issueReference !== null) {
          if (baseBranch === null) {
            throw invalid(
              `the clone of ${source.url} is on no branch, so there is nothing a pull request for ` +
                `${issueReference.url} could go into: name the Project's base branch`,
            );
          }
          issue = sessionIssueOf(issueReference, sessionId, baseBranch);
        }
      }
      // The Session's `/skills` view: one copy of each chosen skill in
      // `<home>/sessions/<sessionId>/skills`, bound read-only into every
      // Agent's Container at `/skills` (ticket 10).
      this.#skills.prepareSession(sessionId, verifiedSkills);
    } catch (error) {
      removeTree(sessionDir);
      throw sourceError(error);
    }
    // The upload has been copied into the Layer: it is consumed by this launch.
    if (upload !== null) this.#uploads.delete(upload);

    try {
      this.#store.createSession({
        id: sessionId,
        workflow: workflow.name,
        prompt,
        model,
        project: project?.id ?? null,
        identity: identity?.id ?? null,
        autoApproveFinal,
        status,
        environment: primary.environment,
        image: primary.image,
        secrets: grants,
        skills: verifiedSkills.map((skill) => ({ name: skill.name, contentHash: skill.contentHash })),
        bindings,
        tiers,
        options,
        recipients,
        limits,
        tokenBudget,
        epic,
        issue,
      });
      for (const binding of bindings) {
        this.#store.createAgent({
          id: newAgentId(),
          sessionId,
          slot: binding.slot,
          role: binding.role,
          model: binding.model,
          status: "idle",
        });
      }
    } catch (error) {
      removeTree(sessionDir);
      throw error;
    }
    const bindingLog = bindings
      .map((binding) => `${binding.slot}=${binding.definition}[${binding.model}]`)
      .join(" ");
    this.#log(
      `session ${sessionId}: launched (${workflow.name}, model ${model}, ` +
        `environment ${primary.environment} [${primary.image}], ` +
        `source ${source?.kind ?? "empty"}` +
        `${project === null ? "" : `, project ${project.id}`}` +
        `${identity === null ? "" : `, identity ${identity.id}`}` +
        `${issueReference === null ? "" : `, prompt from ${issueReference.url}`}` +
        `${issue === null ? "" : `, delivered from ${issue.branch} into ${issue.baseBranch}`}` +
        `${epic === null ? "" : `, epic ${epic.label} (${epic.issues.length} open issue${epic.issues.length === 1 ? "" : "s"})`}` +
        `${grants.length === 0 ? "" : `, Secrets granted: ${grants.join(", ")}`}` +
        `${verifiedSkills.length === 0 ? "" : `, skills: ${verifiedSkills.map((skill) => skill.name).join(", ")}`}` +
        `${autoApproveFinal ? ", final approval auto-approved" : ""}; slots ${bindingLog}` +
        `${tiers.length === 0 ? "" : `; Tiers: ${tiers.map((tier) => tier.name).join(", ")}`}` +
        `${Object.keys(options).length === 0 ? "" : `; options ${JSON.stringify(options)}`}` +
        `; limits ${limitsSummary(limits)}` +
        `${tokenBudget === null ? "" : `; token budget ${tokenBudget} tokens`})` +
        `${recipients.length === 0 ? "" : `; notifications go to ${recipients.join(", ")}`}`,
    );
    this.#startRun(sessionId, new SessionGate(false), slots, grants);
    return this.getSession(sessionId);
  }

  /** Refuse a launch while the Factory shuts down or the disk is nearly full. */
  #requireLaunchPossible(): void {
    if (this.#closed) throw conflict("shutting_down", "the Factory is shutting down and cannot launch a Session");
    // The disk guard (ticket 14): while free space is below the threshold the
    // guard has paused every Session and a new launch is refused, so a Factory
    // that is out of disk cannot be asked to fill it up again. Checked here —
    // and re-read once, as launching is a cheap moment to look — so the answer
    // is `409 disk_guard_active` rather than a Session that cannot run.
    if (this.#diskGuard.armed) this.#diskGuard.check();
    if (this.#diskGuard.active) {
      throw conflict(
        "disk_guard_active",
        `free disk space is below the disk guard's threshold (${this.#settings.diskGuardFreeBytes()} bytes), so ` +
          "the guard has paused every Session and refuses new launches. Free some space; the guard clears itself " +
          "when free space recovers, and Sessions you want to continue are resumed by the Operator",
      );
    }
  }

  /**
   * Read one epic from GitHub (ticket 33): the open issues of its label and the
   * issues that block each of them (GitHub's native `blocked_by`), through the
   * one GitHub API client and with the Session's Git identity token. A label
   * that names no open issue is a `400 epic_not_found`; a GitHub failure is a
   * `502 github_api_error`. Both leave no Session behind.
   */
  async #readEpic(
    epic: { slug: string; label: string },
    repo: { owner: string; repo: string },
    token: string,
  ): Promise<Epic> {
    const fail = (error: unknown): FactoryError | Error => {
      if (error instanceof GitHubApiError) {
        return new FactoryError(
          502,
          "github_api_error",
          `the GitHub API answered ${error.status} while reading the epic ${JSON.stringify(epic.label)} of ` +
            `${repo.owner}/${repo.repo}`,
        );
      }
      return error instanceof Error ? error : new Error(String(error));
    };
    let issues: GitHubIssue[];
    try {
      issues = await this.#github.listIssues(repo.owner, repo.repo, { labels: [epic.label], state: "open", token });
    } catch (error) {
      throw fail(error);
    }
    if (issues.length === 0) {
      throw new FactoryError(
        400,
        "epic_not_found",
        `no open issue of ${repo.owner}/${repo.repo} carries the label ${JSON.stringify(epic.label)}: an epic run ` +
          "starts from the open issues that label has on GitHub. Check the epic's name, or have the issues " +
          "created first (the planner Workflow does that)",
      );
    }
    const blockers = new Map<number, GitHubIssue[]>();
    for (const issue of issues) {
      try {
        blockers.set(issue.number, await this.#github.listBlockedBy(repo.owner, repo.repo, issue.number, { token }));
      } catch (error) {
        throw fail(error);
      }
    }
    return buildEpic(epic.slug, repo, issues, blockers);
  }

  /**
   * Resolve and validate the per-Slot bindings of a launch (ticket 18),
   * before anything is created. For each Slot of the Workflow: the binding
   * the launch gave it, or the Workflow's default binding (a Slot with neither
   * is `400 missing_slot_binding`); the Agent definition it names
   * (`400 unknown_agent_definition` or `400 invalid_agent_definition`), whose
   * Role must be the Slot's (`400 role_mismatch`); then the Slot's model
   * (`binding.model ?? definition.model ?? request.model`), its Environment
   * (`binding.environment ?? definition.environment ?? request.environment`),
   * and its skills (`binding.skills ?? definition.skills`, plus the launch's
   * own `skills`).
   */
  async #resolveBindings(
    workflow: RegisteredWorkflow,
    request: LaunchSessionRequest,
    options: Readonly<Record<string, boolean>>,
    launchModel: string,
  ): Promise<{ bindings: ResolvedSlotBinding[]; slots: Map<string, RunningSlot> }> {
    const requested = (request.bindings ?? {}) as Record<string, SlotBinding | undefined>;
    const slotIds = workflow.slots.map((slot) => slot.id);
    for (const key of Object.keys(requested)) {
      if (!slotIds.includes(key)) {
        throw invalid(
          `unknown Slot ${JSON.stringify(key)} for the ${workflow.name} Workflow (its Slots: ${slotIds.join(", ")})`,
        );
      }
    }
    const sessionSkills = this.#skills.requireForLaunch(request.skills ?? []);
    const sessionSkillNames = sessionSkills.map((skill) => skill.name);
    const bindings: ResolvedSlotBinding[] = [];
    const slots = new Map<string, RunningSlot>();
    const environmentCache = new Map<string, { environment: Environment; image: EnvironmentImage }>();
    for (const slot of workflow.slots) {
      const binding = requested[slot.id];
      const definitionId = binding?.definition ?? workflow.defaultBindings?.[slot.id]?.definition;
      if (definitionId === undefined) {
        throw new FactoryError(
          400,
          "missing_slot_binding",
          `the ${workflow.name} Workflow's Slot ${JSON.stringify(slot.id)} (${slot.role}) was not bound to an Agent ` +
            `definition: give bindings.${slot.id}.definition; GET /api/agent-definitions lists the definitions`,
        );
      }
      const definition = this.#definitions.resolveForLaunch(definitionId);
      if (definition.role !== slot.role) {
        throw new FactoryError(
          400,
          "role_mismatch",
          `the Agent definition ${JSON.stringify(definition.id)} has the Role ${definition.role}, but the Slot ` +
            `${JSON.stringify(slot.id)} of the ${workflow.name} Workflow requires a ${slot.role}`,
        );
      }
      const model = binding?.model ?? definition.model ?? launchModel;
      resolveModel(model, { slot: slot.id, env: this.#env, providers: this.#providers });
      const environmentRef = binding?.environment ?? definition.environment ?? request.environment;
      const cacheKey = environmentRef ?? "";
      let resolved = environmentCache.get(cacheKey);
      if (resolved === undefined) {
        const outcome = await this.#environments.resolveForLaunch(environmentRef);
        resolved = {
          environment: outcome.environment,
          image: { tag: outcome.image.tag, hash: outcome.image.hash, built: outcome.image.built },
        };
        environmentCache.set(cacheKey, resolved);
      }
      // The binding's own `skills` replace the definition's defaults; the
      // Session's launch skills apply to every Slot.
      const extraSkills = binding?.skills ?? definition.skills;
      this.#skills.requireForLaunch(extraSkills);
      const skills = [...sessionSkillNames];
      for (const name of extraSkills) if (!skills.includes(name)) skills.push(name);
      const compaction = this.#resolveCompaction(slot.id, binding?.compaction, model);
      const resolvedBinding: ResolvedSlotBinding = {
        slot: slot.id,
        role: slot.role,
        definition: definition.id,
        model,
        environment: resolved.environment.id,
        image: resolved.image.tag,
        skills,
        allowedTools: allowedToolsFor(effectiveSlot(slot, options), slot, definition, options),
        compaction,
        reasoning: binding?.reasoning ?? definition.reasoning ?? DEFAULT_REASONING[slot.role],
      };
      bindings.push(resolvedBinding);
      slots.set(slot.id, { binding: resolvedBinding, environment: resolved.environment, image: resolved.image });
    }
    return { bindings, slots };
  }

  /**
   * Validate the Tiers a launch defines (ticket 20) before anything is
   * created: each name, each binding's Slot-id key, and every definition,
   * model, Environment and skill a binding names. A Tier binding's Role can
   * only be checked against the child Slot whose Workflow an orchestrator
   * proposes later; that refusal is a `Correction:` on the proposal.
   */
  async #resolveTiers(raw: readonly Tier[]): Promise<Tier[]> {
    const out: Tier[] = [];
    const seen = new Set<string>();
    for (const tier of raw) {
      const name = typeof tier.name === "string" ? tier.name : "";
      if (!/^(?!.*\.\.)[a-z0-9][a-z0-9_-]{0,31}$/.test(name)) {
        throw invalid(
          `invalid Tier name ${JSON.stringify(name)}: use lower-case letters, digits, dash or underscore, ` +
            'at most 32 characters, and no ".."',
        );
      }
      if (seen.has(name)) throw invalid(`the launch names the Tier ${JSON.stringify(name)} twice`);
      seen.add(name);
      const bindings: Record<string, TierSlotBinding> = {};
      for (const [slotId, binding] of Object.entries(tier.bindings ?? {})) {
        if (!/^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(slotId)) {
          throw invalid(
            `the Tier ${name} has an unusable binding key ${JSON.stringify(slotId)}: it must be a Slot id ` +
              "(letters, digits, underscore or dash)",
          );
        }
        if (binding.definition !== undefined) this.#definitions.resolveForLaunch(binding.definition);
        if (binding.model !== undefined) {
          const parsed = parseModelSpec(binding.model);
          if (parsed === null) {
            throw invalid(
              `invalid model string ${JSON.stringify(binding.model)} in the Tier ${name}: it must look like ` +
                "`<provider>/<model>`",
            );
          }
          if (parsed.provider !== "faux") this.#providers.endpoint(parsed.provider, parsed.modelId);
        }
        if (binding.environment !== undefined) await this.#environments.resolveForLaunch(binding.environment);
        if (binding.skills !== undefined) this.#skills.requireForLaunch(binding.skills);
        bindings[slotId] = { ...binding };
      }
      out.push({ name, bindings });
    }
    return out;
  }

  /**
   * Resolve one Slot's compaction binding at launch (tickets 26–27), before
   * anything is created. In this order: the strategy must be one the registry
   * holds (`400 unknown_compaction_strategy`, naming what is registered); the
   * Slot's `options` must be ones the strategy declared, whole numbers inside
   * their ranges (`400 invalid_compaction_option`; a strategy that declares
   * none takes `{}` only); a strategy that needs the compaction model must be
   * given one (`400 compaction_model_required`); and the model must resolve
   * (`400 unsupported_model` / `invalid_request` / `provider_not_configured`,
   * like any other model string — the compaction model may be a model of
   * **any** configured Provider). The resolved binding persists the
   * **effective** options: every declared option, the Slot's value or the
   * strategy's default. A Slot that names no compaction truncates.
   */
  #resolveCompaction(
    slotId: string,
    requested: CompactionBinding | undefined,
    /** The Slot's own model: what a `handoff` strategy writes its note with when the Slot names no compaction model. */
    slotModel: string,
  ): ResolvedCompactionBinding {
    const strategy = requested?.strategy ?? DEFAULT_COMPACTION_STRATEGY;
    const entry = this.#compactionStrategies.get(strategy);
    if (entry === null) {
      const known = this.#compactionStrategies.names();
      throw new FactoryError(
        400,
        "unknown_compaction_strategy",
        `Slot ${JSON.stringify(slotId)} names the Compaction strategy ${JSON.stringify(strategy)}, which this build ` +
          `does not register: it registers ${known.map((name) => JSON.stringify(name)).join(", ")}`,
      );
    }
    let options: Record<string, number>;
    try {
      options = resolveCompactionOptions(entry, requested?.options);
    } catch (error) {
      throw new FactoryError(
        400,
        "invalid_compaction_option",
        `Slot ${JSON.stringify(slotId)}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const raw = requested?.model?.trim() ?? "";
    const model = raw === "" ? null : raw;
    if (entry.requiresModel && model === null) {
      throw new FactoryError(
        400,
        "compaction_model_required",
        `Slot ${JSON.stringify(slotId)} names the Compaction strategy ${JSON.stringify(strategy)}, which compacts ` +
          `with a model of its own: give bindings.${slotId}.compaction.model (for example \`faux/m1\`)`,
      );
    }
    if (model !== null) {
      // The compaction model resolves exactly like an Agent's model, with one
      // difference: its faux script key is `<slot>:compaction`, so a scripted
      // compaction model has turns of its own and never eats the Agent's.
      resolveCompactionModel(model, { slot: slotId, env: this.#env, providers: this.#providers });
    } else if (entry.handoff === true) {
      // Ticket 29: a strategy that restarts the Agent in a fresh context
      // writes its handoff note with the Agent's own model when the Slot named
      // no compaction model. Resolve it here too, under the same script key,
      // so a script that cannot serve the note is a `400` at launch rather
      // than a compaction that fails on every request.
      resolveCompactionModel(slotModel, { slot: slotId, env: this.#env, providers: this.#providers });
    }
    return { strategy, model, options };
  }

  /** Turn the API's source into the store's: an archive names an upload, the store a file. */
  /**
   * The Git identity a launch names, resolved with its token (ticket 30). An
   * identity whose token Secret is gone cannot authenticate anything, so it is
   * a `400 identity_without_token` before a Session exists.
   */
  #requireIdentity(id: string): ResolvedGitIdentity {
    const identity = this.#identities.requireForLaunch(id);
    const resolved = this.#identities.resolve(identity.id);
    if (resolved === null) throw new FactoryError(400, "unknown_identity", `there is no Git identity named ${JSON.stringify(id)}`);
    if (resolved.token === null) {
      throw new FactoryError(
        400,
        "identity_without_token",
        `the Git identity ${JSON.stringify(identity.id)} has no stored token: its Secret ` +
          `(${identity.tokenSecret}) is gone. Set the identity's token again (PUT /api/git-identities/${identity.id})`,
      );
    }
    return resolved;
  }

  /** The environment a Session's tool exec gets from its Git identity (ticket 30); null without one. */
  #identityExecEnv(running: RunningSession): Record<string, string> | null {
    if (running.identityId === null) return null;
    const resolved = this.#identities.resolve(running.identityId);
    if (resolved === null) return null;
    return this.#identities.execEnv(resolved);
  }

  /**
   * Fetch the GitHub issue an issue-URL prompt names (ticket 30), through the
   * GitHub API client with the Session's identity token. A 404 is a
   * `400 issue_not_found`; any other failure is a `502 github_api_error` —
   * both before anything is created. The message never carries the token.
   */
  async #fetchIssue(
    reference: IssueReference,
    identity: ResolvedGitIdentity | null,
  ): Promise<GitHubIssue> {
    if (identity === null) {
      throw new FactoryError(
        400,
        "issue_identity_required",
        `the prompt is the GitHub issue ${reference.url}, so the Factory has to fetch it: launch in a Project with a ` +
          "Git identity, or name one with `identity`",
      );
    }
    try {
      return await this.#github.getIssue(reference.owner, reference.repo, reference.number, {
        token: identity.token,
      });
    } catch (error) {
      if (error instanceof GitHubApiError) {
        if (error.status === 404) {
          throw new FactoryError(
            400,
            "issue_not_found",
            `GitHub issue ${reference.url} was not found: the GitHub API answered 404 (check the repository and the ` +
              "issue number, and that the identity's token can read it)",
          );
        }
        throw new FactoryError(
          502,
          "github_api_error",
          `the GitHub issue ${reference.url} could not be fetched: ${error.message}`,
        );
      }
      throw error;
    }
  }

  #sandboxSourceOf(source: SandboxSourceSpec | undefined): SandboxSource {
    if (source === undefined) return { kind: "empty" };
    switch (source.kind) {
      case "empty":
        return { kind: "empty" };
      case "clone":
        return {
          kind: "clone",
          url: source.url,
          ...(source.branch === undefined ? {} : { branch: source.branch }),
        };
      case "host-path":
        return { kind: "host-path", path: source.path };
      case "archive": {
        const file = this.#uploads.file(source.upload);
        if (file === null) {
          throw new FactoryError(
            400,
            "invalid_source",
            `there is no uploaded archive ${source.upload}; upload it with POST /api/uploads first`,
          );
        }
        return { kind: "archive", file };
      }
      default: {
        const unknown = source as { kind?: unknown };
        throw new FactoryError(400, "invalid_source", `unknown Sandbox source: ${JSON.stringify(unknown.kind)}`);
      }
    }
  }

  /**
   * Export a Session's Sandbox as a tar archive: the content of its current
   * Layer stack, and nothing else — no transcript, no Notes, no store
   * metadata. Work that is still only in an Agent's Overlay (a running
   * Session's unsubmitted changes) is not part of it. An archived Sandbox has
   * nothing to export (`409 invalid_state`).
   */
  exportSession(sessionId: string): ExportResult & { filename: string } {
    const row = this.#requireSession(sessionId);
    this.#requireNotArchived(row, "exported");
    const root = sandboxStoreRoot(this.#home, sessionId);
    const filename = `pat-a-mat-${sessionId}.tar`;
    const live = this.#running.get(sessionId)?.store ?? null;
    if (live !== null) {
      try {
        const exported = exportSandbox(live);
        this.#storage.forget(sessionId);
        return { ...exported, filename };
      } catch (error) {
        // A run that finished between the two lines closed its store; a fresh
        // handle on the same root exports the same Layers.
        if (!/was closed/.test(errorMessage(error))) throw error;
      }
    }
    if (!fs.existsSync(storeFilePath(root))) {
      throw conflict("invalid_state", `the Session ${sessionId} has no Sandbox to export`);
    }
    const store = openSandbox({ root }, { log: this.#log });
    try {
      const exported = exportSandbox(store);
      this.#storage.forget(sessionId);
      return { ...exported, filename };
    } finally {
      store.close();
    }
  }

  /**
   * Resume every Session that is not in a terminal state, once, when the
   * Factory starts: a crash or a restart must not lose a conversation. Each
   * Session continues from its transcripts in the phase its status names;
   * a Session that was paused stays paused (its gate holds every new model
   * request) until the Operator resumes it.
   *
   * Recovery is idempotent: nothing is resumed twice (a Session with a live
   * run is left alone), a finished Session is skipped, and a Session whose
   * transcript already holds the handoff of its phase does not repeat it.
   */
  async recover(): Promise<void> {
    const unfinished = this.#store.listSessions().filter((row) => !isTerminalStatus(row.status)).reverse();
    const unfinishedIds = new Set(unfinished.map((row) => row.id));
    // Background Jobs that were still running when the daemon stopped (ticket
    // 24): a Job whose command ended before the stop is simply recorded, one
    // whose Container is still there is **kept** — the process lives in the
    // Container, so the Container is not removed, its mounts are not
    // unmounted, and this Factory follows the Job's exit file again. Anything
    // else lost its process and is marked interrupted (and its Agent is told
    // at its next turn boundary).
    const keepContainers = new Map<string, Set<string>>();
    const keepPaths = new Set<string>();
    for (const job of this.#store.listRunningJobs()) {
      const files = jobFiles(this.#home, job.sessionId, job.slot, job.id);
      const early = readExitCode(files.exitFile);
      if (early !== null) {
        this.#jobEnded(
          { sessionId: job.sessionId, slot: job.slot, id: job.id, exitFile: files.exitFile, container: "" },
          early,
        );
        continue;
      }
      const container = containerName(job.sessionId, job.slot);
      // Only a Slot's persistent Overlay view can be kept: a scratch or review
      // Slot's view is throw-away and a new phase replaces the Container.
      const keepable = unfinishedIds.has(job.sessionId) && job.slotOverlay === "persistent";
      let exists = false;
      if (keepable) {
        try {
          exists =
            this.#containers.containerExists === undefined ? false : await this.#containers.containerExists(container);
        } catch (error) {
          this.#log(`session ${job.sessionId}: could not check the Container of background job ${job.id}: ${errorMessage(error)}`);
        }
      }
      if (keepable && exists) {
        const names = keepContainers.get(job.sessionId) ?? new Set<string>();
        names.add(container);
        keepContainers.set(job.sessionId, names);
        for (const hostPath of job.mountPaths) keepPaths.add(hostPath);
        this.#jobs.track({ sessionId: job.sessionId, slot: job.slot, id: job.id, exitFile: files.exitFile, container });
        this.#log(
          `session ${job.sessionId}: background job ${job.id} is still running in the kept Container ${container}; ` +
            "following its exit file again",
        );
        continue;
      }
      const ended = this.#finishJob(job, "interrupted", null);
      if (ended !== null) {
        this.#log(
          `session ${job.sessionId}: background job ${job.id} was interrupted when the Factory stopped: ` +
            (keepable ? "its Container is gone" : "its Container cannot be kept (a throw-away view)"),
        );
      }
    }
    // A crash left fuse-overlayfs views mounted and throw-away View
    // directories behind: unmount them and reset every Sandbox store. Overlay
    // upper directories of the Sessions about to resume are kept, and so is
    // every mount a kept Container is bound to.
    try {
      const summary = cleanupOrphanViews(this.#home, unfinishedIds, this.#log, keepPaths);
      if (
        summary.unmounted.length > 0 ||
        summary.viewsRemoved > 0 ||
        summary.layersRemoved > 0 ||
        summary.overlaysRemoved > 0
      ) {
        this.#log(
          `factory: cleaned up after a crash: ${summary.unmounted.length} orphan view mount(s) unmounted, ` +
            `${summary.viewsRemoved} Review view(s), ${summary.overlaysRemoved} Overlay(s), ` +
            `${summary.layersRemoved} unintegrated Checkpoint Layer(s) removed`,
        );
      }
    } catch (error) {
      this.#log(`factory: could not clean up orphaned Sandbox views: ${errorMessage(error)}`);
    }
    // A Session that is not being resumed has no `/skills` view: the copies of
    // its skills go (a completed, failed or aborted Session's view from before
    // a crash or a kill would otherwise linger).
    try {
      const swept = sweepSessionSkillDirs(this.#home, unfinishedIds);
      if (swept.length > 0) {
        this.#log(`factory: removed the /skills view of ${swept.length} finished Session(s): ${swept.join(", ")}`);
      }
    } catch (error) {
      this.#log(`factory: could not sweep finished Sessions' /skills views: ${errorMessage(error)}`);
    }
    if (unfinished.length === 0) return;
    for (const row of unfinished) {
      if (this.#running.has(row.id)) continue;
      const workflow = this.#workflows.get(row.workflow);
      if (workflow === null) {
        this.#failResume(row, `the Session runs the Workflow ${JSON.stringify(row.workflow)}, which this build does not have`);
        continue;
      }
      // The Session runs in the Environments it was launched in, with the
      // images it ran in — an edit of an Environment since then does not move
      // it. A Session recorded before ticket 18 has no bindings: it gets the
      // Workflow's default bindings with the Session's own model and
      // Environment.
      const bindings = row.bindings.length > 0 ? row.bindings : this.#fallbackBindings(row, workflow);
      let slots: Map<string, RunningSlot>;
      try {
        slots = await this.#resumeSlots(workflow, bindings);
      } catch (error) {
        // Nothing to run in: the Session cannot be resumed, and saying so is
        // better than picking another Environment behind the Operator's back.
        this.#failResume(row, `the Session could not be resumed: ${errorMessage(error)}`);
        continue;
      }
      const primary = slots.values().next().value as RunningSlot | undefined;
      this.#log(
        `session ${row.id}: resuming (${row.status}${row.paused ? ", paused" : ""}) after the Factory restarted, ` +
          `in environment ${primary?.environment.id ?? row.environment} [${primary?.image.tag ?? row.image ?? "?"}]`,
      );
      try {
        // A Container from before the crash may still be running, with the
        // tool call that was in flight still alive inside it. It is not
        // trusted: the call is reported as interrupted and the Container is
        // replaced on the next tool call. The Container of an Agent with a
        // running Job is the exception — it is kept (ticket 24).
        await this.#containers.removeSessionContainers(row.id, [...(keepContainers.get(row.id) ?? [])]);
      } catch (error) {
        this.#log(`session ${row.id}: could not clean up its Containers: ${errorMessage(error)}`);
      }
      // The Secrets the Session was granted are names on its row: the values
      // are read from the secrets file again as its Agents' tools run, so a
      // restarted Factory injects exactly the same ones.
      this.#startRun(row.id, new SessionGate(row.paused), slots, row.secrets);
    }
  }

  /** A Session that cannot be resumed fails, once, with its redacted reason. */
  #failResume(row: SessionRow, reason: string): void {
    const safe = this.#secrets.redactAll(reason);
    this.#log(`session ${row.id}: cannot be resumed: ${safe}`);
    this.#store.setSessionStatus(row.id, "failed", safe);
    this.#skills.removeSessionSkills(row.id);
    // A Container the last daemon kept for a running Job (ticket 24) is not
    // kept for a Session that cannot resume: the Job's process goes with it.
    this.#interruptSessionJobs(row.id, "its Session could not be resumed");
    void this.#containers.removeSessionContainers(row.id).catch((error: unknown) => {
      this.#log(`session ${row.id}: could not remove its Containers: ${errorMessage(error)}`);
    });
    // A Session that cannot be resumed has failed: its recipients are told
    // (ticket 15), once, like any other failure.
    this.#notifyForTransition(row.id, "session_failed", { reason: safe, lookUpResult: true });
  }

  /** A pre-ticket-18 Session's bindings: the Workflow's defaults with the Session's own model and Environment. */
  #fallbackBindings(row: SessionRow, workflow: RegisteredWorkflow): ResolvedSlotBinding[] {
    return workflow.slots.map((slot) => {
      const definitionId = workflow.defaultBindings?.[slot.id]?.definition ?? slot.id;
      let allowedTools: string[] = [...AGENT_GENERIC_TOOLS];
      try {
        const definition = this.#definitions.get(definitionId);
        if (definition !== null) allowedTools = [...definition.allowedTools];
      } catch {
        // A broken definition file must not stop a Session resuming: the
        // recorded transcript already holds its system prompt.
      }
      return {
        slot: slot.id,
        role: slot.role,
        definition: definitionId,
        model: row.model,
        environment: row.environment,
        image: row.image,
        skills: row.skills.map((entry) => entry.name),
        allowedTools,
        // A pre-ticket-18 Session predates compaction too: its Slots truncate.
        compaction: { strategy: DEFAULT_COMPACTION_STRATEGY, model: null, options: {} },
        reasoning: "off",
      };
    });
  }

  /** Resolve the Environments and images of a resumed Session's Slots. */
  async #resumeSlots(
    workflow: RegisteredWorkflow,
    bindings: readonly ResolvedSlotBinding[],
  ): Promise<Map<string, RunningSlot>> {
    const slots = new Map<string, RunningSlot>();
    for (const slot of workflow.slots) {
      const binding = bindings.find((entry) => entry.slot === slot.id);
      if (binding === undefined) {
        throw new Error(`it has no binding for the ${workflow.name} Slot ${JSON.stringify(slot.id)} (${slot.role})`);
      }
      if (binding.role !== slot.role) {
        throw new Error(
          `the binding of the Slot ${JSON.stringify(slot.id)} has the Role ${binding.role} but the ${workflow.name} ` +
            `Workflow requires a ${slot.role}`,
        );
      }
      const resumed = await this.#resumeEnvironment(binding.environment, binding.image);
      slots.set(slot.id, { binding, environment: resumed.environment, image: resumed.image });
    }
    return slots;
  }

  /**
   * What a Slot of a Session that is being resumed runs in: its Environment
   * and the image it ran in. The image has to be there (or, for the built-in
   * default Environment, be buildable as it always was); anything else fails
   * the Session's resume with a message that says why.
   */
  async #resumeEnvironment(
    environmentId: string,
    storedImage: string | null,
  ): Promise<{ environment: Environment; image: EnvironmentImage }> {
    const stored = this.#store.getEnvironment(environmentId);
    if (stored === null) {
      throw new Error(`the Environment ${environmentId} of this Session no longer exists`);
    }
    let environment = this.#environments.get(environmentId);
    const tag = storedImage ?? environment.image;
    if (tag !== null && (await this.#containers.imageExists(tag))) {
      return {
        environment,
        image: { tag, hash: environment.dockerfileHash, built: environment.built },
      };
    }
    if (!environment.builtIn) {
      throw new Error(`the image ${tag ?? "(none)"} of the Environment ${environmentId} is not in Podman's store`);
    }
    // The built-in default Environment has always been built when it is needed.
    const outcome = await this.#environments.build(environment.id);
    if (outcome.error !== null || outcome.environment.image === null) {
      throw new Error(`the default Environment image could not be built: ${outcome.error ?? "no image"}`);
    }
    environment = outcome.environment;
    return {
      environment,
      image: { tag: outcome.environment.image, hash: environment.dockerfileHash, built: environment.built },
    };
  }

  /**
   * Pause a Session: no Agent of it starts a new model request until it is
   * resumed. A request already in flight is allowed to finish. Pausing is
   * idempotent and durable — a paused Session stays paused across a restart.
   */
  async pause(sessionId: string): Promise<Session> {
    const row = this.#requireSession(sessionId);
    this.#requireNotArchived(row, "paused");
    if (isTerminalStatus(row.status)) {
      throw conflict("invalid_state", `the Session ${sessionId} is ${row.status}, so it cannot be paused`);
    }
    if (row.paused) return this.getSession(sessionId);
    // The Operator's own pause: recorded as such, so it is never listed as a
    // **blocked** Session in the needs-you inbox (ticket 15).
    this.#store.setSessionPaused(sessionId, true, "operator");
    this.#running.get(sessionId)?.gate.pause();
    this.#log(`session ${sessionId}: paused by the Operator`);
    return this.getSession(sessionId);
  }

  /**
   * Resume a paused Session: its Agents carry on exactly where they stopped.
   * Resuming a Session that is not paused changes nothing. A terminal Session
   * cannot be resumed.
   */
  async resume(sessionId: string): Promise<Session> {
    const row = this.#requireSession(sessionId);
    this.#requireNotArchived(row, "resumed");
    if (isTerminalStatus(row.status)) {
      throw conflict("invalid_state", `the Session ${sessionId} is ${row.status}, so it cannot be resumed`);
    }
    if (!row.paused) return this.getSession(sessionId);
    // A Session blocked on its token budget stays blocked until the budget is
    // raised: resuming it would make one more model request past the budget
    // (ticket 22).
    if (row.pauseReason === "token_budget" && row.tokenBudget !== null) {
      const used = this.#store.usageTotalsForSession(sessionId).tokens.total;
      if (used >= row.tokenBudget) {
        throw conflict(
          "invalid_state",
          `the Session ${sessionId} is blocked on its token budget (${used} of ${row.tokenBudget} tokens used): ` +
            `raise the budget first with PUT /api/sessions/${sessionId}/budget`,
        );
      }
    }
    this.#store.setSessionPaused(sessionId, false);
    const running = this.#running.get(sessionId);
    running?.gate.resume();
    // A resumed Session also delivers any human message that waited for it.
    running?.wake?.();
    this.#log(`session ${sessionId}: resumed by the Operator`);
    return this.getSession(sessionId);
  }

  /**
   * Abort a Session: it ends in the terminal `aborted` status, its Containers
   * are removed, and nothing of it makes another model request. Aborting a
   * Session that is paused releases the pause first. Aborting an already
   * aborted Session changes nothing; a `completed` or `failed` Session cannot
   * be aborted.
   */
  async abort(sessionId: string): Promise<Session> {
    const row = this.#requireSession(sessionId);
    this.#requireNotArchived(row, "aborted");
    if (isTerminalStatus(row.status)) {
      if (row.status === "aborted") return this.getSession(sessionId);
      throw conflict("invalid_state", `the Session ${sessionId} is ${row.status}, so it cannot be aborted`);
    }
    this.#log(`session ${sessionId}: aborted by the Operator`);
    this.#store.setSessionPaused(sessionId, false);
    const running = this.#running.get(sessionId);
    if (running === undefined) {
      // No run in this process: end the Session here.
      await this.#discardRun(sessionId);
      this.#skills.removeSessionSkills(sessionId);
      this.#abortStoredSubagents(sessionId);
      this.#store.setSessionStatus(sessionId, "aborted", null);
      return this.getSession(sessionId);
    }
    running.aborted = true;
    running.gate.abort();
    running.wake?.();
    running.active?.abort();
    // A waiting Agent is released by the abort: no wait and no timer of this
    // Session outlives it (ticket 25).
    this.#releaseSleepers(running);
    this.#store.clearSessionWaits(sessionId);
    await waitAtMost(running.done, 15_000);
    const settled = this.#store.getSession(sessionId);
    if (settled !== null && settled.status !== "aborted") {
      // The run did not settle in time; the Session is over all the same.
      this.#log(`session ${sessionId}: its run did not stop in time; ending it anyway`);
      this.#abortStoredSubagents(sessionId);
      this.#store.setSessionStatus(sessionId, "aborted", null);
    }
    return this.getSession(sessionId);
  }

  /**
   * Give Final approval to a Session that is waiting for it. A Session that is
   * not waiting for approval cannot be approved: that is a 409 (an aborted,
   * completed or failed Session included).
   *
   * The run finishes first — it removes the Containers and marks the Session
   * completed — and only then does the response report the final state, so a
   * Session the API calls `completed` has nothing left running.
   */
  async giveFinalApproval(sessionId: string, note?: string): Promise<Session> {
    const row = this.#requireSession(sessionId);
    this.#requireNotArchived(row, "given Final approval");
    if (row.status !== "awaiting_final_approval") {
      throw conflict(
        "invalid_state",
        `the Session ${sessionId} is ${row.status}, not awaiting Final approval, so Final approval cannot be given`,
      );
    }
    const trimmed = note?.trim();
    this.#log(
      `session ${sessionId}: Final approval given${trimmed === undefined || trimmed === "" ? "" : ` (${trimmed})`}`,
    );
    const running = this.#running.get(sessionId);
    if (running === undefined) {
      // No live run to wake (the daemon recovered it before it could wait).
      this.#store.setSessionPaused(sessionId, false);
      this.#store.setSessionStatus(sessionId, "completed", null);
      for (const agent of this.#store.listAgents(sessionId)) {
        this.#store.setAgentStatus(sessionId, agent.slot, "done");
      }
      // The finish notification still goes out; the accepted result is read
      // back from the worker's transcript, which is where it lives.
      this.#notifyForTransition(sessionId, "session_finished", { lookUpResult: true });
      return this.getSession(sessionId);
    }
    running.approved = true;
    running.wake?.();
    await waitAtMost(running.done, 15_000);
    return this.getSession(sessionId);
  }

  /**
   * Stop every running Session and remove its Containers. Called when the
   * daemon shuts down; the Sessions keep the status they had (and stay paused
   * if they were), so the next start resumes them.
   */
  async close(): Promise<void> {
    this.#closed = true;
    // A clone of a launch that is still under way.
    this.#shutdown.abort();
    // No idle timer may fire while the Factory stops: every Container goes with
    // its run, and the next start recovers the Sessions from their transcripts.
    this.#idle.close();
    // Nor may the Job watcher: a Job that is still running is followed again by
    // the next start (ticket 24).
    this.#jobs.close();
    // Nor the disk guard's timer (ticket 14): a loop that is still armed would
    // keep the daemon alive after it stopped its Sessions.
    this.#diskGuard.close();
    // Nor may a wait's timer or an armed wake: every waiting Agent is released
    // and the waits themselves stay in the store, so the next start puts the
    // Agent back on the bus (ticket 25).
    this.#bus.close();
    // Nor may the GitHub poller: its loop is stopped (a cycle in flight is
    // waited for) so a shutting-down daemon makes no request after it stops
    // (ticket 31). The Bindings stay in the store and the next start polls
    // them again.
    try {
      await this.#eventSource.stop();
    } catch (error) {
      this.#log(`github events: the ${this.#eventSource.name} EventSource did not stop cleanly: ${errorMessage(error)}`);
    }
    const running = [...this.#running.values()];
    for (const session of running) {
      session.closed = true;
      session.gate.close();
      session.wake?.();
      session.active?.abort();
      this.#releaseSleepers(session);
    }
    if (running.length > 0) {
      await waitAtMost(Promise.all(running.map((session) => session.done)).then(() => undefined), 15_000);
    }
    // Any notification email still queued goes out before the process exits
    // (ticket 15); a transport that hangs is bounded inside `flush`.
    await this.#notifications.flush();
  }

  /** Start the run of one Session. Never two runs for one Session. */
  #startRun(
    sessionId: string,
    gate: SessionGate,
    slots: Map<string, RunningSlot>,
    grants: readonly string[],
  ): void {
    if (this.#running.has(sessionId)) return;
    const running: RunningSession = {
      id: sessionId,
      closed: false,
      aborted: false,
      gate,
      approved: false,
      wake: null,
      active: null,
      slots,
      scopes: new Map(),
      subagents: [],
      options: {},
      pendingIntegrations: new Map(),
      notes: new Set(),
      derivedPaths: [],
      agents: [],
      store: null,
      caches: null,
      grants: [...grants],
      identityId: null,
      background: new Map(),
      stopping: false,
      done: Promise.resolve(),
    };
    this.#running.set(sessionId, running);
    running.done = this.#run(running)
      .catch((error: unknown) => {
        // `#run` reports its own failures; this is the last line of defence.
        if (error instanceof SessionAborted || running.aborted) {
          this.#store.setSessionPaused(sessionId, false);
          this.#abortSubagents(running);
          this.#setStatus(running, "aborted");
        } else if (!(error instanceof SessionClosed) && !running.closed) {
          this.#fail(running, errorMessage(error));
        }
      })
      .finally(() => {
        this.#running.delete(sessionId);
      });
  }

  /**
   * Run one Session's Workflow (ticket 18): open its Sandbox store, its
   * Agents (each in its own Environment, with its Agent definition's tools)
   * and the persistent views, then hand the state machine to the generic
   * engine (`runWorkflow`). Everything after the engine — disposal, flatten,
   * cleanup — is the same for every Workflow. A Subagent's child run (ticket
   * 20) is opened, executed and cleaned up inside `#runSubagent`, in the same
   * Sandbox store.
   */
  async #run(running: RunningSession): Promise<void> {
    const sessionId = running.id;
    const row = this.#store.getSession(sessionId);
    if (row === null) throw new Error(`the Session ${sessionId} disappeared from the store`);
    const workflow = this.#workflows.get(row.workflow);
    if (workflow === null) {
      throw new Error(
        `the Session ${sessionId} runs the Workflow ${JSON.stringify(row.workflow)}, which this build does not have`,
      );
    }
    running.subagents = row.subagents.map((subagent) => ({ ...subagent, agents: [] }));
    // The Git identity the Session acts as (ticket 30): read from the row, so a
    // recovered Session authenticates exactly as it did before the restart. A
    // deleted identity leaves the Session as one without an identity.
    running.identityId = row.identity;
    if (row.identity !== null && this.#identities.find(row.identity) === null) {
      this.#log(`session ${sessionId}: the Git identity ${row.identity} is gone; the Session runs without one`);
      running.identityId = null;
    }
    // The Workflow options the Session was launched with (ticket 21): the
    // effective set was stored on the Session, so a resumed Session runs with
    // the same options (the orchestrator's Overlay included).
    running.options = { ...row.options };
    // The Slots of the Workflow, each with its launch binding, Environment and
    // image: the bindings were resolved at launch and stored on the Session,
    // so recovery rebuilds exactly the Agents the Session had. A Slot's
    // overlay is the one its Workflow's option selects for this Session.
    const slotList = workflow.slots.map((slot) => {
      const slotRun = running.slots.get(slot.id);
      if (slotRun === undefined) {
        throw new Error(
          `the Session ${sessionId} has no binding for the ${workflow.name} Slot ${JSON.stringify(slot.id)} (${slot.role})`,
        );
      }
      return {
        slot: effectiveSlot(slot, running.options),
        binding: slotRun.binding,
        environment: slotRun.environment,
        image: slotRun.image,
      };
    });
    const environments = [...new Map(slotList.map((entry) => [entry.environment.id, entry.environment])).values()];
    running.derivedPaths = [...new Set(environments.flatMap((environment) => derivedPathsOf(environment)))];
    const derivedPaths = running.derivedPaths;
    const root = sandboxStoreRoot(this.#home, sessionId);
    const sandbox = fs.existsSync(storeFilePath(root))
      ? openSandbox({ root }, { log: this.#log, derivedPaths })
      : createSandbox({ root, source: { kind: "empty" } }, { log: this.#log, derivedPaths });
    running.store = sandbox;
    // The Session's Cache path overlays: every Agent gets its own views over
    // the shared caches of every Slot Environment, and none of them survives
    // this run.
    const cachePaths = [...new Set(environments.flatMap((environment) => environment.cachePaths))];
    const caches = new SessionCaches({ home: this.#home, sessionId, cachePaths, log: this.#log });
    running.caches = caches;
    let completed = false;

    try {
      this.#checkStopped(running);
      // Nothing of a previous run's per-Agent caches may survive into this one.
      caches.discardAgents();
      const rootScope = newRunScope(null, workflow, running.slots, workflow.initialData(), row.prompt, row.issue);
      running.scopes.set(null, rootScope);
      // Each persistent Slot works in its own Overlay over the Sandbox stack
      // (a resumed Session re-attaches the same Overlay, upper directory
      // included); each Slot with Notes gets its Notes directory.
      for (const { slot } of slotList) {
        if (slot.overlay === "persistent") {
          rootScope.overlays.set(slot.id, sandbox.openOverlay({ id: slot.id, label: slot.id }));
        }
      }
      // The skills this Session's `/skills` view holds (the ones chosen at
      // launch and any the reviewer has approved since): a copy that is missing
      // is restored from the library when the library still has it, and what
      // is actually there is listed in each Agent's system prompt — filtered
      // to what its Slot was bound with (plus anything installed at runtime).
      const sessionSkills = this.#skills.ensureSessionSkills(sessionId, row.skills);
      const bindings = slotList.map((entry) => entry.binding);
      const effects = this.#scopeEffects(running, rootScope);
      const host = this.#rootHost(running, rootScope, effects);
      for (const { slot, binding, environment, image } of slotList) {
        const agentRow = this.#store.getAgent(sessionId, slot.id);
        if (agentRow === null) throw new Error(`the Slot ${slot.id} has no Agent`);
        const overlay = rootScope.overlays.get(slot.id);
        const notesHost = slot.notes === undefined ? undefined : this.#openNotes(running, null, slot.notes);
        rootScope.agents.set(
          slot.id,
          this.#openAgent(running, {
            agentRow,
            slot,
            binding,
            modelSpec: binding.model,
            environment,
            image,
            caches,
            workflow,
            effects,
            prompt: row.prompt,
            data: rootScope.data,
            // The Slot's persistent Overlay view; a scratch or review Slot's
            // Container is pointed at the phase's view before its turn.
            sandboxHost: overlay === undefined ? path.join(root, "views", "pending") : overlay.view,
            stack: overlay?.stack ?? null,
            ...(notesHost === undefined ? {} : { notesHost }),
            definitionBody: this.#definitionBody(binding.definition),
            skillsListing: slotSkillListing(binding, bindings, sessionSkills),
          }),
        );
      }

      // The generic Workflow engine (ticket 18) drives the state machine. A
      // recovery replays it from the initial state; every phase whose handoff
      // is already in the transcript is answered from there, every effect is
      // idempotent, and the data is rebuilt by the transitions on the way.
      const outcome = await runWorkflow(workflow, host, rootScope.data);
      this.#checkStopped(running);
      if (outcome.outcome === "aborted") throw new SessionAborted();
      if (outcome.outcome === "failed") {
        throw new Error(outcome.message ?? `the ${workflow.name} Workflow ended in state ${outcome.state}`);
      }
      // A completed Session has nothing left running: a Subagent started in the
      // background (ticket 25: `wait: false`) is stopped with it — the
      // orchestrator submitted without waiting for it — and a bounded wait
      // gives it a moment to unwind before its Container goes.
      if (running.background.size > 0) {
        this.#log(
          `session ${sessionId}: the Session is over with ${running.background.size} background Subagent(s) still ` +
            "running; they are stopped with it",
        );
        running.stopping = true;
        this.#releaseSleepers(running);
        await waitAtMost(Promise.allSettled([...running.background.keys()]).then(() => undefined), 10_000);
        running.stopping = false;
      }
      // The Containers go first, then every persistent Overlay (of the
      // Session's own run and of its Subagents) is discarded, the stack is
      // flattened (a safe point: no view is mounted) and the status moves on.
      await this.#disposeContainers(running);
      for (const scope of running.scopes.values()) {
        for (const overlay of scope.overlays.values()) sandbox.discardOverlay(overlay);
      }
      for (const name of [...running.notes]) {
        try {
          sandbox.deleteNotes(name);
        } catch (error) {
          this.#log(`session ${sessionId}: could not delete the Notes ${name}: ${errorMessage(error)}`);
        }
      }
      running.notes.clear();
      await sandbox.flattenAsync();
      sandbox.close();
      completed = true;
      for (const agent of rootScope.agents.values()) {
        this.#store.setAgentStatus(sessionId, agent.slot, "done");
      }
      this.#setStatus(running, "completed");
      this.#log(`session ${sessionId}: ${outcome.log}`);
      this.#notifyForTransition(sessionId, "session_finished", {
        result: workflow.result?.(outcome.data) ?? null,
      });
    } catch (error) {
      if (error instanceof SessionAborted || running.aborted) {
        this.#store.setSessionPaused(sessionId, false);
        this.#abortSubagents(running);
        this.#setStatus(running, "aborted");
      } else if (error instanceof SessionClosed || running.closed) {
        this.#log(`session ${sessionId}: stopped because the Factory is shutting down`);
      } else {
        this.#fail(running, errorMessage(error));
      }
    } finally {
      // The Session is over for this run: no idle timer of its Agents may fire
      // any more (every Container goes with `#disposeContainers` below).
      this.#idle.clear(sessionId);
      // A graceful Factory shutdown lets a Container with a running Job live
      // on: the Job's process is inside it, and the restarted Factory adopts
      // the Container and follows the Job from its exit file (ticket 24).
      const keepForJobs = running.closed && !running.aborted && !completed;
      await this.#disposeContainers(running, { keepForJobs });
      if (!keepForJobs) {
        // Every other way out of a run removes the Containers: a Job that was
        // still running died with its Container.
        this.#interruptSessionJobs(sessionId, "its Session ended");
      }
      if (!completed) {
        if (running.closed && !running.aborted) {
          // Factory shutdown: keep the Overlay upper directories for the
          // resumed Session; only unmount every view — except the views of a
          // Container that was kept for a running Job.
          const keepViews = new Set<string>();
          if (keepForJobs) {
            for (const agent of running.agents) {
              if (this.#hasLiveJobs(sessionId, agent.slot)) keepViews.add(agent.container.view.sandbox);
            }
          }
          try {
            sandbox.close({ keepViews });
          } catch (error) {
            this.#log(`session ${sessionId}: could not close its Sandbox store: ${errorMessage(error)}`);
          }
        } else {
          // Failed or aborted: throw away the throw-away views and any
          // Overlay work that was never integrated.
          try {
            for (const viewId of [...sandbox.openViews()]) sandbox.discardView(viewId);
          } catch (error) {
            this.#log(`session ${sessionId}: could not discard a Review view: ${errorMessage(error)}`);
          }
          for (const scope of running.scopes.values()) {
            for (const overlay of scope.overlays.values()) {
              try {
                sandbox.discardOverlay(overlay);
              } catch (error) {
                this.#log(`session ${sessionId}: could not discard the ${overlay.id} Overlay: ${errorMessage(error)}`);
              }
            }
          }
          // A failed or aborted Session was never accepted: its Notes must not
          // pile up until the next daemon start sweeps them.
          for (const name of [...running.notes]) {
            try {
              sandbox.deleteNotes(name);
            } catch (error) {
              this.#log(`session ${sessionId}: could not delete the Notes ${name}: ${errorMessage(error)}`);
            }
          }
          running.notes.clear();
          try {
            sandbox.close();
          } catch (error) {
            this.#log(`session ${sessionId}: could not close its Sandbox store: ${errorMessage(error)}`);
          }
        }
      }
      // A Cache path overlay belongs to the Agent that wrote it: the views go
      // when the Agent finishes, and the Session's caches go when it ends. A
      // Factory shutdown keeps the shared cache for the resumed Session.
      try {
        const caches = running.caches;
        if (caches !== null) {
          if (completed || running.aborted || !running.closed) caches.removeAll();
          else caches.discardAgents();
        }
      } catch (error) {
        this.#log(`session ${sessionId}: could not clean up its Cache path overlays: ${errorMessage(error)}`);
      }
      this.#storage.forget(sessionId);
      // A wait, and a wake that is still owed, belongs to the Session's run: it
      // goes when the Session is over for good. A graceful shutdown keeps both,
      // so the restarted Factory puts the Agent back on the bus (ticket 25) —
      // from the absolute deadline, and delivering the wake exactly once.
      if (completed || running.aborted || !running.closed) this.#store.clearSessionWaits(sessionId);
      // The Session's `/skills` view goes when it is over (completed, failed or
      // aborted). A graceful Factory shutdown keeps it for the resumed Session,
      // like the persistent Overlays and the shared caches.
      if (completed || running.aborted || !running.closed) {
        try {
          this.#skills.removeSessionSkills(sessionId);
        } catch (error) {
          this.#log(`session ${sessionId}: could not remove its /skills view: ${errorMessage(error)}`);
        }
      }
      for (const agent of running.agents) {
        const current = this.#store.getAgent(sessionId, agent.slot);
        if (current !== null && isBusyStatus(current.status)) {
          this.#store.setAgentStatus(sessionId, agent.slot, "idle");
        }
        agent.transcript.close();
      }
    }
  }

  /** The Agent definition body a Slot's prompt is built from, or null when its file is gone or unreadable. */
  #definitionBody(id: string): string | null {
    try {
      return this.#definitions.get(id)?.body ?? null;
    } catch {
      return null;
    }
  }

  /** Open a Notes directory for a Slot of a run (scoped to its Subagent) and remember it for cleanup. */
  #openNotes(running: RunningSession, scopeId: string | null, name: string): string | undefined {
    const sandbox = running.store;
    if (sandbox === null) return undefined;
    const scoped = scopedNameOf(scopeId, name);
    const host = sandbox.openNotes(scoped);
    running.notes.add(scoped);
    return host;
  }

  /** Persist the Session's Subagent records (ticket 20). Their Agents stay rows of the agents table. */
  #saveSubagents(running: RunningSession): void {
    this.#store.setSessionSubagents(
      running.id,
      running.subagents.map((record) => ({ ...record, agents: [] })),
    );
  }

  /**
   * An Operator abort ends every Subagent of the Session too (ticket 20): a
   * non-terminal Subagent record becomes `aborted` (nothing of it resumes — an
   * aborted Session is terminal) and its Agents are left idle, like the root
   * Agents. Closing or crashing the Factory is different: it leaves the records
   * in flight so the next start resumes the child.
   */
  #abortSubagents(running: RunningSession): void {
    let changed = false;
    const now = new Date().toISOString();
    for (const record of running.subagents) {
      if (isTerminalStatus(record.status)) continue;
      record.status = "aborted";
      record.error = null;
      record.updatedAt = now;
      changed = true;
    }
    if (changed) this.#saveSubagents(running);
    for (const agent of running.agents) {
      const current = this.#store.getAgent(running.id, agent.slot);
      if (current !== null && isBusyStatus(current.status)) {
        this.#store.setAgentStatus(running.id, agent.slot, "idle");
      }
    }
  }

  /** Mark a stored Session's non-terminal Subagents `aborted` (an abort with no live run). */
  #abortStoredSubagents(sessionId: string): void {
    const row = this.#store.getSession(sessionId);
    if (row === null) return;
    if (!row.subagents.some((subagent) => !isTerminalStatus(subagent.status))) return;
    const now = new Date().toISOString();
    this.#store.setSessionSubagents(
      sessionId,
      row.subagents.map((subagent) =>
        isTerminalStatus(subagent.status)
          ? subagent
          : { ...subagent, status: "aborted" as SessionStatus, error: null, updatedAt: now, agents: [] },
      ),
    );
  }

  /** Change one Subagent record and persist it (a no-op when the Session has no such Subagent). */
  #updateSubagent(running: RunningSession, id: string, mutate: (record: Subagent) => void): void {
    const record = running.subagents.find((entry) => entry.id === id);
    if (record === undefined) return;
    mutate(record);
    record.updatedAt = new Date().toISOString();
    this.#saveSubagents(running);
  }

  /**
   * The Factory's side of one run's Workflow host: the effects a transition
   * may call (checkpoint, integrate, delete notes, install a skill, save the
   * Plan, propose a Subagent) scoped to the run — a Subagent's Checkpoints,
   * Notes and Overlays are its own, while the Sandbox, the skills and the
   * Secrets are the Session's.
   */
  #scopeEffects(running: RunningSession, scope: RunScope): WorkflowHost {
    const sessionId = running.id;
    const workflow = scope.workflow;
    const sandbox = running.store;
    if (sandbox === null) throw new Error(`the Session ${sessionId} has no Sandbox store open`);
    return {
      epic: this.#epicHost(running, scope),
      issue: scope.issue,
      options: running.options,
      limits: this.#limitsOf(running),
      log: (line) => this.#log(`session ${sessionId}${scope.id === null ? "" : `: ${scope.id}`}: ${line}`),
      checkpoint: async (slotId, options) => {
        const agent = scope.agents.get(slotId);
        const overlay = scope.overlays.get(slotId);
        if (agent === undefined || overlay === undefined) {
          throw new Error(
            `the ${workflow.name} Workflow asked to checkpoint the Slot ${JSON.stringify(slotId)}, which has no persistent Overlay`,
          );
        }
        // The worker's Container goes first: the store unmounts and remounts
        // the Overlay's view — and a Job still running in it dies with it. A
        // key the Overlay already holds is a **replay** (a Session resuming
        // after a restart): nothing is frozen and the view is not touched, so
        // a Container that is up — kept for a running Job (ticket 24) — stays.
        if (sandbox.checkpointForKey(overlay, options.key) === null) {
          await agent.container.remove();
        }
        const checkpoint = await sandbox.checkpointAsync(overlay, { label: options.label, key: options.key });
        if (scope.id !== null) {
          this.#updateSubagent(running, scope.id, (record) => {
            if (!record.checkpoints.includes(checkpoint.id)) {
              record.checkpoints = [...record.checkpoints, checkpoint.id];
            }
          });
        }
        return { id: checkpoint.id };
      },
      integrate: async (slotId) => {
        const overlay = scope.overlays.get(slotId);
        if (overlay === undefined) {
          throw new Error(
            `the ${workflow.name} Workflow asked to integrate the Slot ${JSON.stringify(slotId)}, which has no persistent Overlay`,
          );
        }
        if (scope.id !== null) {
          // A Subagent's Integrations are applied when its whole batch of
          // siblings is over, in proposal order (ticket 21): which sibling
          // becomes the Layer below the other is then the same on a replay
          // after a crash, whatever order the children resumed in.
          const queued = running.pendingIntegrations.get(scope.id) ?? [];
          if (!queued.includes(slotId)) queued.push(slotId);
          running.pendingIntegrations.set(scope.id, queued);
          this.#log(
            `session ${sessionId}: ${scope.id}: the ${slotId} Overlay's Checkpoints integrate when the batch is over`,
          );
          return;
        }
        await this.#integrateOverlay(running, scope, slotId);
      },
      deleteNotes: async (name) => {
        const scoped = scopedNameOf(scope.id, name);
        sandbox.deleteNotes(scoped);
        running.notes.delete(scoped);
      },
      installSkill: async (proposal) => await this.#installSkillForSession(running, proposal),
      // The Plan of a planned one-shot Session (ticket 19): saved on the
      // Session whenever the root Workflow changes it, and on the Subagent
      // record when a Subagent's own Workflow has a Plan (ticket 20), so the
      // API and the Dashboard show it live and a restart rebuilds the same one.
      savePlan: async (plan) => {
        if (scope.id === null) this.#store.setSessionPlan(sessionId, plan);
        else this.#updateSubagent(running, scope.id, (record) => { record.plan = plan; });
      },
      // The issue set of a planner Session (ticket 32): saved on the Session
      // whenever the planner Workflow changes it. A Subagent's own run has no
      // Session row of its own, so its issue set lives in the run's data only.
      saveIssueSet: async (issueSet) => {
        if (scope.id === null) this.#store.setSessionIssueSet(sessionId, issueSet);
        else this.#log(`session ${sessionId}: ${scope.id}: a Subagent's issue set is kept in its run only`);
      },
      skillLookup: (name) => {
        const current = this.#store.getSession(sessionId);
        return {
          library: this.#skills.find(name),
          inSession: current?.skills.some((entry) => entry.name === name) ?? false,
        };
      },
      validateSkillProposal: (params) => this.#validateSkillProposal(running, params),
      validateSubagentProposal: (params, context) => this.#validateSubagentProposal(running, scope, params, context),
      runSubagent: async (request) => await this.#runSubagent(running, scope, request),
      runSubagents: async (requests) => await this.#runSubagents(running, scope, requests),
      startSubagents: (requests) => this.#startSubagents(running, scope, requests),
      subagentOutcomes: () => this.#subagentOutcomes(running, scope),
      runningSubagents: () => this.#runningSubagents(running, scope),
    };
  }

  /**
   * Integrate every Checkpoint of one Slot's persistent Overlay into the
   * Sandbox stack, fast-forward only, with the Integration's exclusions.
   *
   * At the Session's own Workflow run a Conflict throws (the Session fails
   * naming the paths). Inside a Subagent it is not fatal (ticket 20): nothing
   * of that Checkpoint is applied, the later Checkpoints of the same Overlay
   * are left alone, the Subagent's record says `conflict` with the paths, and
   * the both-versions report is written for the orchestrator (ticket 21).
   */
  async #integrateOverlay(running: RunningSession, scope: RunScope, slotId: string): Promise<void> {
    const sessionId = running.id;
    const sandbox = running.store;
    if (sandbox === null) throw new Error(`the Session ${sessionId} has no Sandbox store open`);
    const overlay = scope.overlays.get(slotId);
    if (overlay === undefined) {
      throw new Error(
        `the ${scope.workflow.name} Workflow asked to integrate the Slot ${JSON.stringify(slotId)}, which has no persistent Overlay`,
      );
    }
    const caches = running.caches;
    // Whether the Sandbox ends up as exactly what this Agent saw, build output included.
    let asIs = overlay.checkpoints.length > 0;
    for (const checkpointId of overlay.checkpoints) {
      const result = await sandbox.integrateAsync(checkpointId, { freshTimes: caches !== null && !caches.empty });
      asIs &&= result.status === "applied" && result.asIs;
      if (result.status === "conflict") {
        if (scope.id === null) {
          throw new Error(
            `Integration Conflict: the Checkpoint ${checkpointId} changes paths that moved in the Sandbox ` +
              `since its base: ${result.paths.join(", ")}`,
          );
        }
        const paths = [...result.paths].sort();
        this.#log(
          `session ${sessionId}: ${scope.id}: Integration Conflict: the Checkpoint ${checkpointId} changes ` +
            `paths that moved in the Sandbox since its base: ${paths.join(", ")}`,
        );
        this.#writeConflictReport(running, scope.id, checkpointId, paths);
        this.#updateSubagent(running, scope.id, (record) => {
          record.integration = "conflict";
          record.conflictPaths = [...new Set([...record.conflictPaths, ...paths])].sort();
        });
        break;
      }
      if (scope.id !== null) {
        this.#updateSubagent(running, scope.id, (record) => {
          if (record.integration === "none") record.integration = "applied";
        });
      }
    }
    const agent = scope.agents.get(slotId);
    if (!asIs || agent === undefined || caches === null || caches.empty) return;
    // The accepted Agent's Cache paths serve the Agents after it. A Job still
    // writing there keeps them its own.
    if (this.#hasLiveJobs(sessionId, agent.slot)) return;
    try {
      await agent.container.remove();
      await caches.promote(agent.slot, sandbox.stack());
    } catch (error) {
      this.#log(`session ${sessionId}: could not share the Cache paths of ${agent.slot}: ${errorMessage(error)}`);
    }
  }

  /**
   * Write the Conflict report of one Subagent's Checkpoint (ticket 21): the
   * conflicting paths with **both versions** — what the Sandbox holds now and
   * what the Subagent produced — as bounded text, redacted of Secret values.
   * It is written once: a replay of the same Conflict reads the text the
   * orchestrator was given before the crash.
   */
  #writeConflictReport(running: RunningSession, subagentId: string, checkpointId: string, paths: readonly string[]): void {
    const sandbox = running.store;
    if (sandbox === null || paths.length === 0) return;
    const file = conflictReportFile(this.#home, running.id, subagentId, checkpointId);
    if (fs.existsSync(file)) return;
    try {
      const checkpoint = sandbox.checkpointInfo(checkpointId);
      // Both stacks top first (`lowersOf` takes them the way `readStackPath` does).
      const sandboxLowers = sandbox.lowersOf([...sandbox.stack()].reverse());
      const subagentLowers = sandbox.lowersOf([...checkpoint.base, checkpointId].reverse());
      const entries = conflictEntries(sandboxLowers, subagentLowers, paths);
      const text = this.#secrets.redactAll(renderConflictReport(checkpointId, entries));
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, `${text}\n`, { mode: 0o600 });
    } catch (error) {
      this.#log(
        `session ${running.id}: could not write the Conflict report of ${subagentId} (${checkpointId}): ` +
          `${errorMessage(error)}`,
      );
    }
  }

  /**
   * Apply the Integrations a batch of Subagents queued, in the order their
   * Subagents were proposed (ticket 21) — never in the order they finished.
   */
  async #applyPendingIntegrations(running: RunningSession, subagentIds: readonly string[]): Promise<void> {
    for (const id of subagentIds) {
      const slots = running.pendingIntegrations.get(id) ?? [];
      running.pendingIntegrations.delete(id);
      if (slots.length === 0) continue;
      const scope = running.scopes.get(id);
      if (scope === undefined) continue;
      for (const slotId of slots) {
        this.#checkStopped(running);
        await this.#integrateOverlay(running, scope, slotId);
      }
    }
  }

  /** The engine host of the Session's own Workflow run: its phases, status, Final approval and log. */
  #rootHost(running: RunningSession, scope: RunScope, effects: WorkflowHost): WorkflowEngineHost<unknown> {
    const sessionId = running.id;
    const workflow = scope.workflow;
    const row = this.#store.getSession(sessionId);
    if (row === null) throw new Error(`the Session ${sessionId} disappeared from the store`);
    return {
      prompt: scope.prompt,
      autoApproveFinal: row.autoApproveFinal,
      subagentId: null,
      data: () => scope.data,
      runPhase: async (request: PhaseRequest) => {
        const agent = scope.agents.get(request.slot);
        if (agent === undefined) {
          throw new Error(
            `the ${workflow.name} Workflow asked the Slot ${JSON.stringify(request.slot)} to act, but it has no Agent`,
          );
        }
        return await this.#runPhase(running, scope, agent, request);
      },
      setStatus: (state) => this.#setStatus(running, state),
      awaitFinalApproval: async (_state, result) => {
        // The Operator (and the Session's recipients) are told once per
        // Session: "Final approval needed", with the accepted result inline.
        this.#notifyForTransition(sessionId, "final_approval_needed", { result });
        await this.#awaitFinalApproval(running);
        running.wake = null;
        // The wait also ends when the Session is aborted or the Factory stops.
        this.#checkStopped(running);
      },
      blockForReviewRejectionLimit: (detail) => this.#blockForReviewLimit(running, scope, detail),
      effects,
      log: (line) => this.#log(`session ${sessionId}: ${line}`),
    };
  }

  /**
   * A Workflow-level check of one `propose_subagent` call (ticket 20): the
   * child Workflow exists, the brief is not blank, a named Tier exists in the
   * Session's launch configuration and the child's Slots can be bound (a
   * definition of the Slot's Role, a model, an Environment with an image and
   * skills). A refusal is a `Correction:` tool result and changes nothing.
   *
   * Ticket 22 adds the Session's tree limits: a proposal that would cross
   * `maxDepth`, `maxConcurrentActiveAgents` or `maxTotalSpawned` is refused
   * with the reason `subagentLimitRefusal` builds (which names the limit, the
   * count now, the count the proposal would make and what to do instead). The
   * limits count the whole call, so they are checked once, on its first child
   * (`context.index === 0`) with `context.batchSize` Subagents proposed.
   */
  #validateSubagentProposal(
    running: RunningSession,
    scope: RunScope,
    params: Record<string, unknown>,
    context: { index: number; batchSize: number } = { index: 0, batchSize: 1 },
  ): string | null {
    const row = this.#store.getSession(running.id);
    if (row === null) return "the Session is gone.";
    const sentence = (text: string): string => (/[.!?]$/.test(text) ? text : `${text}.`);
    const workflowName = typeof params.workflow === "string" ? params.workflow.trim() : "";
    if (workflowName === "") {
      return `give the child Workflow's name in \`workflow\` (this build runs: ${this.#workflows.names().join(", ")}).`;
    }
    const workflow = this.#workflows.get(workflowName);
    if (workflow === null) {
      return (
        `there is no Workflow ${JSON.stringify(workflowName)}: ` +
        `this build runs ${this.#workflows.names().map((name) => JSON.stringify(name)).join(", ")}.`
      );
    }
    const brief = typeof params.brief === "string" ? params.brief.trim() : "";
    if (brief === "") return "say what the Subagent should do in `brief`.";
    let tierName: string | null = null;
    if (params.tier !== undefined) {
      if (typeof params.tier !== "string" || params.tier.trim() === "") {
        return "`tier`, when given, must name a Tier of this Session's launch configuration.";
      }
      tierName = params.tier.trim();
    }
    if (context.index === 0) {
      const refusal = this.#subagentLimitRefusal(row, running, scope, Math.max(1, context.batchSize));
      if (refusal !== null) return refusal;
    }
    try {
      this.#childBindings(row, workflow, tierName);
    } catch (error) {
      if (error instanceof FactoryError) return sentence(error.message);
      throw error;
    }
    return null;
  }

  /**
   * The Session's effective tree limits (ticket 22), read from its row: the
   * limits are fixed at launch, so this is the same on a recovery replay.
   */
  #limitsOf(running: RunningSession): SessionLimits {
    return this.#store.getSession(running.id)?.limits ?? defaultSessionLimits();
  }

  /**
   * What the Session counts for a Subagent proposal made by `scope`
   * (ticket 22), and whether the proposal of `proposed` Subagents crosses one
   * of the limits. The counts are read live:
   *
   * - the proposal's parent depth is `scope`'s own depth (0 for the Session's
   *   own Workflow run, the Subagent's recorded depth for a child run);
   * - **active Agents** are the Agents of the Session whose status is
   *   `working` or `queued`, in every run **but the one proposing**: that
   *   run's Agent is the one calling `propose_subagent`, whose turn ends with
   *   the call, so it will not be working while its Subagents run;
   * - **spawned** is every Subagent record the Session holds, at every level
   *   (a recovered Session's records are on its row).
   */
  #subagentLimitRefusal(
    row: SessionRow,
    running: RunningSession,
    scope: RunScope,
    proposed: number,
  ): string | null {
    const limits = row.limits;
    const unlimited =
      limits.maxDepth === null && limits.maxConcurrentActiveAgents === null && limits.maxTotalSpawned === null;
    if (unlimited) return null;
    const parentDepth = scope.id === null ? 0 : (running.subagents.find((entry) => entry.id === scope.id)?.depth ?? 0);
    const activeAgents = this.#store
      .listAgents(running.id)
      .filter(
        (agent) =>
          (agent.status === "working" || agent.status === "queued") && (agent.subagentId ?? null) !== scope.id,
      ).length;
    const spawned = Math.max(running.subagents.length, row.subagents.length);
    return subagentLimitRefusal({ limits, parentDepth, activeAgents, spawned, proposed });
  }

  /**
   * The Session's own Workflow run reached its review-rejection limit
   * (ticket 22, v1's rejection cap for the main run: it went to the human
   * instead of looping again). The Session is **blocked**: paused with the
   * reason `review_limit` — so the derived needs-you inbox lists it — its
   * pause gate closes and its recipients are told, once per crossing. The run
   * parks at the gate before its next model request; resuming the Session lets
   * the work go on, and the reviewer's next rejection blocks it again.
   *
   * A rejection the transcript already held before a restart is **not** a new
   * crossing: the run that replayed it was already blocked (and resumed) for
   * it, so nothing is paused again.
   */
  #blockForReviewLimit(
    running: RunningSession,
    scope: RunScope,
    detail: ReviewRejectionBlock,
  ): void {
    const sessionId = running.id;
    const row = this.#store.getSession(sessionId);
    if (row === null) return;
    const phrase = reviewRejectionLimitMessage(detail.limit, detail.rejections, detail.tool, detail.item);
    if (scope.replayedHandoff) {
      this.#log(`session ${sessionId}: ${phrase} (a rejection the transcript already held: no new block)`);
      return;
    }
    if (isTerminalStatus(row.status)) return;
    this.#log(`session ${sessionId}: ${phrase}; blocking the Session for the Operator`);
    this.#store.setSessionPaused(sessionId, true, "review_limit", phrase);
    running.gate.pause();
    this.#notify({
      kind: "session_blocked",
      dedupeKey: `session_blocked:${sessionId}:review_limit:${detail.total}:${detail.limit}`,
      sessionId,
      reason: "review_limit",
      detail:
        `its reviewer rejected ${detail.item} ${detail.rejections} time(s) with ${detail.tool}, reaching this Session's ` +
        `maxReviewRejections limit of ${detail.limit}`,
      message:
        `The Session is blocked: its reviewer rejected ${detail.item} ${detail.rejections} time(s) with ` +
        `${detail.tool}, reaching this Session's maxReviewRejections limit of ${detail.limit}. The Factory ` +
        "paused it instead of looping again. Resume it to let the work go on (a further rejection of it blocks the Session " +
        "again), or abort it.",
    });
  }

  /**
   * Resolve the bindings of a child Workflow run (ticket 20). Precedence,
   * field by field:
   *
   * 1. the selected Tier's binding for the child Slot's id (`tier.bindings[slot]`);
   * 2. the Session's own binding for the same Slot id;
   * 3. the Session's binding with the same Role;
   * 4. the child Workflow's default binding for the Slot, else the bundled
   *    definition named after the Slot's Role;
   * 5. the definition's own defaults (`model`, `environment`, `skills`);
   * 6. the Session's launch model and Environment.
   *
   * `definition` comes from steps 1-4; `model`, `environment` and `skills`
   * take the first step that names them (with the definition's defaults and
   * the Session's launch values last). An unknown Tier, an unknown definition,
   * a Role mismatch, a malformed or unknown model, an unknown or unbuilt
   * Environment and an unknown skill throw a `FactoryError`.
   *
   * The Tier name `integration` always resolves (ticket 21): a launch's own
   * Tier of that name wins, and otherwise the multi-task Workflow's implicit
   * Tier binds the child's worker Slot to the bundled `integration-worker`
   * definition — the integration worker an orchestrator proposes for a
   * Conflict.
   */
  #childBindings(
    row: SessionRow,
    workflow: RegisteredWorkflow,
    tierName: string | null,
  ): { bindings: ResolvedSlotBinding[]; slots: Map<string, RunningSlot> } {
    let tier: Tier | null = null;
    if (tierName !== null) {
      // A Tier the launch defined wins; otherwise the multi-task Workflow's
      // implicit `integration` Tier (ticket 21) binds an integration worker.
      tier = row.tiers.find((entry) => entry.name === tierName) ?? null;
      if (tier === null && tierName === INTEGRATION_TIER.name) tier = INTEGRATION_TIER;
      if (tier === null) {
        const names = row.tiers.map((entry) => entry.name);
        throw new FactoryError(
          400,
          "unknown_tier",
          `this Session has no Tier ${JSON.stringify(tierName)}: ` +
            (names.length === 0 ? "it defines no Tiers" : `its Tiers are ${names.map((name) => JSON.stringify(name)).join(", ")}`) +
            `. The Tier \`${INTEGRATION_TIER.name}\` is always available: it binds a child's worker Slot to the ` +
            "bundled integration worker",
        );
      }
    }
    const bindings: ResolvedSlotBinding[] = [];
    const slots = new Map<string, RunningSlot>();
    for (const slot of workflow.slots) {
      const tierBinding = tier?.bindings[slot.id];
      const sessionSlot = row.bindings.find((binding) => binding.slot === slot.id);
      const sessionRole = row.bindings.find((binding) => binding.role === slot.role);
      const definitionId =
        tierBinding?.definition ??
        sessionSlot?.definition ??
        sessionRole?.definition ??
        workflow.defaultBindings?.[slot.id]?.definition ??
        slot.role;
      const definition = this.#definitions.resolveForLaunch(definitionId);
      if (definition.role !== slot.role) {
        throw new FactoryError(
          400,
          "role_mismatch",
          `the Agent definition ${JSON.stringify(definition.id)} has the Role ${definition.role}, but the Slot ` +
            `${JSON.stringify(slot.id)} of the ${workflow.name} Workflow requires a ${slot.role}` +
            `${tier === null ? "" : ` (Tier ${tier.name})`}`,
        );
      }
      const model = tierBinding?.model ?? sessionSlot?.model ?? sessionRole?.model ?? definition.model ?? row.model;
      const parsed = parseModelSpec(model);
      if (parsed === null) {
        throw invalid(
          `invalid model string ${JSON.stringify(model)} for Slot ${slot.id}: it must look like ` +
            "`<provider>/<model>`, e.g. `faux/m1`",
        );
      }
      if (parsed.provider !== "faux") this.#providers.endpoint(parsed.provider, parsed.modelId);
      const environmentId =
        tierBinding?.environment ??
        sessionSlot?.environment ??
        sessionRole?.environment ??
        definition.environment ??
        row.environment;
      if (this.#store.getEnvironment(environmentId) === null) {
        throw new FactoryError(
          400,
          "unknown_environment",
          `there is no Environment ${JSON.stringify(environmentId)}; GET /api/environments lists them`,
        );
      }
      const environment = this.#environments.get(environmentId);
      if (!environment.built || environment.image === null) {
        throw new FactoryError(
          400,
          "environment_not_built",
          `the Environment ${environmentId} has no image for its Dockerfile yet; build it first ` +
            `(POST /api/environments/${environmentId}/build)`,
        );
      }
      const extraSkills = tierBinding?.skills ?? sessionSlot?.skills ?? sessionRole?.skills ?? definition.skills;
      this.#skills.requireForLaunch(extraSkills);
      const skills: string[] = [];
      for (const name of extraSkills) if (!skills.includes(name)) skills.push(name);
      const resolved: ResolvedSlotBinding = {
        slot: slot.id,
        role: slot.role,
        definition: definition.id,
        model,
        environment: environment.id,
        image: environment.image,
        skills,
        allowedTools: allowedToolsFor(effectiveSlot(slot, row.options), slot, definition, row.options),
        // A child Workflow's Slot compacts the way the Session's binding for
        // the same Slot id (or else the same Role) does — its strategy, its
        // compaction model and its effective options (ticket 27); a child Slot
        // with neither truncates (ticket 26).
        compaction: sessionSlot?.compaction ??
          sessionRole?.compaction ?? { strategy: DEFAULT_COMPACTION_STRATEGY, model: null, options: {} },
        reasoning:
          tierBinding?.reasoning ??
          sessionSlot?.reasoning ??
          sessionRole?.reasoning ??
          definition.reasoning ??
          DEFAULT_REASONING[slot.role],
      };
      bindings.push(resolved);
      slots.set(slot.id, {
        binding: resolved,
        environment,
        image: { tag: environment.image, hash: environment.dockerfileHash, built: environment.built },
      });
    }
    return { bindings, slots };
  }

  /** Record a nested Agent's row idempotently: a replay finds the row of the same Agent id. */
  #ensureNestedAgent(
    sessionId: string,
    agentKey: string,
    slot: SlotSpec,
    binding: ResolvedSlotBinding,
    subagentId: string,
  ): AgentRow {
    const existing = this.#store.getAgent(sessionId, agentKey);
    if (existing !== null) return existing;
    return this.#store.createAgent({
      id: nestedAgentId(sessionId, agentKey),
      sessionId,
      slot: agentKey,
      role: slot.role,
      model: binding.model,
      status: "idle",
      subagentId,
    });
  }

  /**
   * The deterministic id of one Subagent of a proposal (tickets 20 and 21):
   * `sa-<key>` at the root, `<parentId>-<key>` nested. The multi-task Workflow
   * gives the `key` as the child's ordinal in proposal order, allocated before
   * any child starts, so a replay derives the same id — and with it the same
   * transcript paths, Agent rows, Overlay names and Checkpoint keys — whatever
   * order the children finish in.
   */
  #subagentIdOf(parentScope: RunScope, request: SubagentRequest): string {
    const id = parentScope.id === null ? `sa-${request.key}` : `${parentScope.id}-${request.key}`;
    const problem = agentKeyProblem(`${id}.slot`);
    if (problem !== null) throw new Error(`the Subagent id ${JSON.stringify(id)} cannot name its Agents: ${problem}`);
    return id;
  }

  /**
   * Run one Subagent (ticket 20): a child Workflow run in the same Session.
   * The single-proposal form of `propose_subagent` goes through here; it is a
   * batch of one.
   */
  async #runSubagent(
    running: RunningSession,
    parentScope: RunScope,
    request: SubagentRequest,
  ): Promise<SubagentOutcome> {
    const [outcome] = await this.#runSubagents(running, parentScope, [request]);
    return outcome as SubagentOutcome;
  }

  /**
   * Run a batch of Subagents **in parallel** (ticket 21): every child starts
   * at once, each in its own Overlay over the Sandbox as it is at proposal
   * time, and each has its own Agents, transcripts, reviewer and Notes.
   *
   * The outcomes come back in the order the Subagents were proposed, whatever
   * order the children finished in, and their Integrations are applied when
   * the whole batch is over — also in proposal order, so the Layer order is
   * the same on a replay after a crash. A batch in which any child was
   * aborted, closed or threw applies no pending Integration and rethrows: the
   * Session's run is stopping.
   */
  async #runSubagents(
    running: RunningSession,
    parentScope: RunScope,
    requests: readonly SubagentRequest[],
  ): Promise<SubagentOutcome[]> {
    this.#checkStopped(running);
    const ids = requests.map((request) => this.#subagentIdOf(parentScope, request));
    // The Session's tree limits (ticket 22) at the spawn point. The
    // `propose_subagent` validation already refused anything over them, with a
    // Correction the orchestrator reads; this is the second line, for a
    // Workflow that spawns without validating. Only the Subagents that do not
    // exist yet count, so a recovery replay of the same proposal is never
    // refused (and a Subagent already recorded is resumed, not spawned).
    const fresh = ids.filter((id) => !running.subagents.some((entry) => entry.id === id)).length;
    if (fresh > 0) {
      const row = this.#store.getSession(running.id);
      if (row !== null) {
        const refusal = this.#subagentLimitRefusal(row, running, parentScope, fresh);
        if (refusal !== null) throw new FactoryError(400, "limit_exceeded", refusal);
      }
    }
    const settled = await Promise.allSettled(
      requests.map((request) => this.#runOneSubagent(running, parentScope, request)),
    );
    const rejected = settled.find((entry): entry is PromiseRejectedResult => entry.status === "rejected");
    if (rejected !== undefined) throw rejected.reason;
    await this.#applyPendingIntegrations(running, ids);
    return ids.map((id) => {
      const record = running.subagents.find((entry) => entry.id === id);
      if (record === undefined) throw new Error(`the Subagent ${id} disappeared from the Session`);
      return this.#outcomeOf(running.id, record);
    });
  }

  /**
   * Start a batch of Subagents **in the background** (ticket 25:
   * `propose_subagent { …, wait: false }`): the children run now and the
   * parent Agent's turn goes on without them, its phase making its next model
   * request at once. The ids are allocated here, before any child starts, so a
   * replay names the same children.
   *
   * Each child's outcome is handed to the parent Agent when it finishes: a
   * durable wake that wipes the parent awake if it is waiting for
   * `child_finished`, and reaches it at its next turn boundary otherwise. The
   * batch's Integrations are applied when the whole batch is over, in proposal
   * order, as for a batch the parent waited for (ticket 21).
   */
  #startSubagents(running: RunningSession, parentScope: RunScope, requests: readonly SubagentRequest[]): string[] {
    this.#checkStopped(running);
    const ids = requests.map((request) => this.#subagentIdOf(parentScope, request));
    // The same second line as `#runSubagents`: a Workflow that spawns without
    // validating is refused before anything is created.
    const fresh = ids.filter((id) => !running.subagents.some((entry) => entry.id === id)).length;
    if (fresh > 0) {
      const row = this.#store.getSession(running.id);
      if (row !== null) {
        const refusal = this.#subagentLimitRefusal(row, running, parentScope, fresh);
        if (refusal !== null) throw new FactoryError(400, "limit_exceeded", refusal);
      }
    }
    // The Agent that proposed them: the one whose phase ran last in this run.
    const parentAgent = parentScope.lastAgent === null ? null : agentKeyOf(parentScope.id, parentScope.lastAgent);
    const task: Promise<unknown> = this.#runSubagents(running, parentScope, requests)
      .then((outcomes) => {
        if (parentAgent === null) return;
        for (const outcome of outcomes) this.#childFinished(running, parentAgent, outcome);
      })
      .catch((error: unknown) => {
        if (
          error instanceof SessionAborted ||
          error instanceof SessionClosed ||
          running.closed ||
          running.aborted ||
          running.stopping
        ) {
          return;
        }
        this.#log(
          `session ${running.id}: the background Subagents ${ids.join(", ")} stopped: ${errorMessage(error)}`,
        );
        // Their parent may be waiting for them: tell it how far each one got.
        if (parentAgent === null) return;
        for (const id of ids) {
          const record = running.subagents.find((entry) => entry.id === id);
          if (record === undefined) continue;
          this.#childFinished(running, parentAgent, this.#outcomeOf(running.id, record));
        }
      })
      .finally(() => {
        running.background.delete(task);
      });
    running.background.set(task, { parent: parentScope.id, ids });
    return ids;
  }

  /**
   * Every finished Subagent of one run of a Session (ticket 25): the durable
   * outcome of each child of this run, in the order they were proposed. A
   * Workflow reads it to see what its Subagents came to without having waited
   * for them — the multi-task Workflow hands the reviewer every outcome of the
   * orchestrator's Subagents, background ones included.
   */
  #subagentOutcomes(running: RunningSession, scope: RunScope): SubagentOutcome[] {
    return running.subagents
      .filter(
        (record) =>
          record.parent === scope.id &&
          (record.status === "completed" || record.status === "failed" || record.status === "aborted"),
      )
      .map((record) => this.#outcomeOf(running.id, record));
  }

  /**
   * The Subagents one run started in the background that are not over: those
   * still running, and those whose batch is, so that their work is not in the
   * Sandbox yet.
   */
  #runningSubagents(running: RunningSession, scope: RunScope): string[] {
    return [...running.background.values()].filter((batch) => batch.parent === scope.id).flatMap((batch) => batch.ids);
  }

  #outcomeOf(sessionId: string, record: Subagent): SubagentOutcome {
    return outcomeOfSubagent(
      record,
      readConflictReport(this.#home, sessionId, record.id),
      this.#store.getBindingForAgent(sessionId, agentKeyOf(record.id, "worker"), "pr"),
    );
  }

  /**
   * Run one child Workflow of a proposal to its terminal state and record what
   * it came to. A finished Subagent returns at once without running anything;
   * an interrupted one is resumed exactly as the Session's own run is (its
   * Agents' transcripts answer the phases already answered, its Checkpoints
   * and Notes are reopened by name). The child's own reviewer's acceptance
   * completes it (`autoApproveFinal` is on for a child run; the Session's Final
   * approval belongs to the Session's own Workflow).
   *
   * A child that fails does not fail the Session: its record says `failed` with
   * the redacted reason and the orchestrator is told. Only aborting or closing
   * the Factory stops a child run half-way.
   */
  async #runOneSubagent(
    running: RunningSession,
    parentScope: RunScope,
    request: SubagentRequest,
  ): Promise<void> {
    this.#checkStopped(running);
    const sessionId = running.id;
    const sandbox = running.store;
    if (sandbox === null) throw new Error(`the Session ${sessionId} has no Sandbox store open`);
    const row = this.#store.getSession(sessionId);
    if (row === null) throw new Error(`the Session ${sessionId} disappeared from the store`);
    const childWorkflow = this.#workflows.get(request.workflow);
    if (childWorkflow === null) {
      throw new Error(
        `the Subagent asked for the Workflow ${JSON.stringify(request.workflow)}, which this build does not have`,
      );
    }
    const id = this.#subagentIdOf(parentScope, request);
    const existing = running.subagents.find((entry) => entry.id === id);
    if (existing !== undefined) {
      const terminal = existing.status === "completed" || existing.status === "failed" || existing.status === "aborted";
      // A Subagent that already ended is not run again. One exception: it
      // completed, but its Checkpoints were frozen and never integrated — the
      // Factory stopped between the child's completion and the end of its
      // batch (ticket 21 applies a batch's Integrations only when the whole
      // batch is over). Its own Workflow is replayed once so its Integration is
      // asked for again: the transcripts answer every phase, so no model is
      // asked, and the Integration is idempotent.
      const integrationLost =
        existing.status === "completed" && existing.integration === "none" && existing.checkpoints.length > 0;
      if (terminal && !integrationLost) return;
    }
    const brief = request.brief;
    const tierName = request.tier === undefined || request.tier === "" ? null : request.tier;
    const { bindings, slots } = this.#childBindings(row, childWorkflow, tierName);
    // A child that stands for a GitHub issue (ticket 33: an epic's issue
    // worker): its worker Agent is **bound to the issue** before its run
    // starts, through the one `#bindResource` path `watch` uses, so the store's
    // own keys stay the rule and a replay finds the Binding it already holds
    // without asking GitHub anything.
    //
    // A Binding that cannot be made (GitHub answered an error, or another
    // Session bound the issue in the meantime) fails **this Subagent**: its
    // record says `failed` with the reason, so the outcome reaches its parent
    // as any failed child does (ticket 25's `child_finished`) instead of
    // leaving an epic's orchestrator waiting for a Subagent that never
    // started.
    let bindingFailure: string | null = null;
    if (request.binding !== undefined) {
      const workerSlot = childWorkflow.slots.find((slot) => slot.role === "worker") ?? childWorkflow.slots[0];
      if (workerSlot === undefined) {
        bindingFailure = `the Subagent ${id} could not be bound: the ${childWorkflow.name} Workflow declares no worker Slot`;
      } else {
        const agentKey = agentKeyOf(id, workerSlot.id);
        const project = row.project === null ? null : this.#projects.find(row.project);
        const parsed = parseWatchReference(request.binding.github, request.binding.ref, {
          repo: project?.repo ?? null,
        });
        if (!parsed.ok) {
          bindingFailure = `the Subagent ${id} could not be bound: ${parsed.reason}`;
        } else {
          const reference = parsed.reference;
          const held = this.#store.getBindingForAgent(sessionId, agentKey, request.binding.github);
          const same =
            held !== null &&
            held.owner === reference.owner &&
            held.repo === reference.repo &&
            held.number === reference.number;
          if (!same) {
            const outcome = await this.#bindResource(sessionId, agentKey, {
              github: request.binding.github,
              ref: reference.url,
            });
            if (!outcome.ok) {
              bindingFailure =
                `the Subagent ${id} could not be bound to the ${request.binding.github} ${reference.url}: ` +
                `${outcome.message}`;
            }
          }
        }
      }
    }
    if (existing === undefined) {
      const parent = parentScope.id === null ? null : running.subagents.find((entry) => entry.id === parentScope.id);
      const now = new Date().toISOString();
      const record: Subagent = {
        id,
        parent: parentScope.id,
        depth: parentScope.id === null ? 1 : (parent?.depth ?? 0) + 1,
        workflow: childWorkflow.name,
        brief,
        tier: tierName,
        status: childWorkflow.initialState as SessionStatus,
        result: null,
        verdict: null,
        integration: "none",
        conflictPaths: [],
        error: null,
        checkpoints: [],
        plan: null,
        bindings,
        agents: [],
        createdAt: now,
        updatedAt: now,
      };
      running.subagents.push(record);
      // Subagents of one batch start in parallel: list them by number, not by who was ready first.
      running.subagents.sort((left, right) => left.id.localeCompare(right.id, "en", { numeric: true }));
      this.#saveSubagents(running);
      this.#log(
        `session ${sessionId}: Subagent ${id} (${childWorkflow.name}, depth ${record.depth}` +
          `${tierName === null ? "" : `, Tier ${tierName}`}) starts: ${brief}`,
      );
    }
    if (bindingFailure !== null) {
      // An existing record that already finished (a replay) keeps its outcome;
      // a new one, or one still running, fails with the reason.
      const current = running.subagents.find((entry) => entry.id === id);
      if (
        current !== undefined &&
        (current.status === "completed" || current.status === "failed" || current.status === "aborted")
      ) {
        this.#log(`session ${sessionId}: ${bindingFailure} (the Subagent already ended ${current.status})`);
        return;
      }
      this.#updateSubagent(running, id, (record) => {
        record.status = "failed";
        record.error = this.#secrets.redactAll(bindingFailure);
      });
      this.#log(`session ${sessionId}: Subagent ${id} failed: ${bindingFailure}`);
      return;
    }
    const scope = newRunScope(id, childWorkflow, slots, childWorkflow.initialData(), brief, request.issue ?? null);
    running.scopes.set(id, scope);
    const effects = this.#scopeEffects(running, scope);
    // The child Workflow's Slots as this Session's options select them (ticket
    // 21): a nested multi-task child's orchestrator writes in its own Overlay
    // too when the Session was launched with `orchestratorWrites`.
    const childSlots = childWorkflow.slots.map((slot) => effectiveSlot(slot, running.options));
    for (const slot of childSlots) {
      if (slot.overlay === "persistent") {
        scope.overlays.set(slot.id, sandbox.openOverlay({ id: `${id}.${slot.id}`, label: `${id}.${slot.id}` }));
      }
    }
    const sessionSkills = this.#skills.ensureSessionSkills(sessionId, row.skills);
    const root = sandboxStoreRoot(this.#home, sessionId);
    const caches = running.caches;
    if (caches === null) throw new Error(`the Session ${sessionId} has no Cache path views`);
    for (const slot of childSlots) {
      const slotRun = slots.get(slot.id) as RunningSlot;
      const agentKey = agentKeyOf(id, slot.id);
      const agentRow = this.#ensureNestedAgent(sessionId, agentKey, slot, slotRun.binding, id);
      const overlay = scope.overlays.get(slot.id);
      const notesHost = slot.notes === undefined ? undefined : this.#openNotes(running, id, slot.notes);
      scope.agents.set(
        slot.id,
        this.#openAgent(running, {
          agentRow,
          slot,
          binding: slotRun.binding,
          modelSpec: slotRun.binding.model,
          environment: slotRun.environment,
          image: slotRun.image,
          caches,
          workflow: childWorkflow,
          effects,
          prompt: brief,
          data: scope.data,
          sandboxHost: overlay === undefined ? path.join(root, "views", "pending") : overlay.view,
          stack: overlay?.stack ?? null,
          ...(notesHost === undefined ? {} : { notesHost }),
          definitionBody: this.#definitionBody(slotRun.binding.definition),
          skillsListing: slotSkillListing(slotRun.binding, bindings, sessionSkills),
        }),
      );
    }
    const host: WorkflowEngineHost<unknown> = {
      prompt: brief,
      // A Subagent's own reviewer acceptance completes it: the Final approval
      // gate belongs to the Session's own Workflow.
      autoApproveFinal: true,
      // A child run (ticket 22): at the review-rejection limit its run fails
      // with the reason instead of blocking the Session (v1 ended the child).
      subagentId: id,
      data: () => scope.data,
      runPhase: async (req: PhaseRequest) => {
        const agent = scope.agents.get(req.slot);
        if (agent === undefined) {
          throw new Error(
            `the ${childWorkflow.name} Workflow asked the Slot ${JSON.stringify(req.slot)} to act, but it has no Agent`,
          );
        }
        return await this.#runPhase(running, scope, agent, req);
      },
      setStatus: (state) => {
        this.#updateSubagent(running, id, (record) => {
          record.status = state as SessionStatus;
        });
      },
      awaitFinalApproval: async () => {
        // Nothing to wait for: an approved child completes (see above).
      },
      // The engine ends a child's run at the cap (see `subagentId` above), so
      // this is never called for a Subagent.
      blockForReviewRejectionLimit: () => {
        this.#log(`session ${sessionId}: ${id}: the engine asked to block the Session for a review rejection`);
      },
      effects,
      log: (line) => this.#log(`session ${sessionId}: ${id}: ${line}`),
    };
    try {
      const result = await runWorkflow(childWorkflow, host, scope.data);
      this.#checkStopped(running);
      if (result.outcome === "completed") {
        const report = childWorkflow.result?.(result.data) ?? null;
        const verdict = childWorkflow.verdict?.(result.data) ?? null;
        this.#updateSubagent(running, id, (record) => {
          record.status = "completed";
          record.result = report;
          record.verdict = verdict;
          record.error = null;
        });
        this.#log(
          `session ${sessionId}: Subagent ${id} completed` +
            `${verdict === null ? "" : `: ${verdict}`}`,
        );
      } else if (result.outcome === "failed") {
        const message = this.#secrets.redactAll(
          result.message ?? `the ${childWorkflow.name} Workflow ended in state ${result.state}`,
        );
        this.#updateSubagent(running, id, (record) => {
          record.status = "failed";
          record.error = message;
        });
        this.#log(`session ${sessionId}: Subagent ${id} failed: ${message}`);
      } else {
        this.#updateSubagent(running, id, (record) => {
          record.status = "aborted";
          record.error = null;
        });
        this.#log(`session ${sessionId}: Subagent ${id} ended aborted`);
      }
    } catch (error) {
      if (running.aborted) throw new SessionAborted();
      if (running.closed) throw new SessionClosed();
      if (error instanceof SessionAborted || error instanceof SessionClosed) throw error;
      // A Subagent that fails or throws does not fail the Session: the
      // orchestrator is told why, and decides what to do about it.
      const message = this.#secrets.redactAll(errorMessage(error));
      this.#updateSubagent(running, id, (record) => {
        record.status = "failed";
        record.error = message;
      });
      this.#log(`session ${sessionId}: Subagent ${id} failed: ${message}`);
    }
    const record = running.subagents.find((entry) => entry.id === id) as Subagent;
    const agentStatus: AgentStatus =
      record.status === "completed" ? "done" : record.status === "failed" ? "failed" : "idle";
    for (const agent of scope.agents.values()) {
      this.#store.setAgentStatus(sessionId, agent.slot, agentStatus);
      this.#setAgentIdle(running, agent, true);
    }
  }

  /**
   * Run one Agent phase of a Workflow state: open the state's view (unless
   * the transcript already holds the phase's handoff), run the phase, and
   * release the view afterwards.
   */
  async #runPhase(
    running: RunningSession,
    scope: RunScope,
    agent: AgentRun,
    request: PhaseRequest,
  ): Promise<Handoff> {
    const spec: PhaseSpec = {
      agent,
      scopeId: scope.id,
      status: request.state,
      legal: request.legal,
      purpose: request.purpose,
      round: request.round,
      opening: () => request.text,
    };
    // The Agent whose turn this is: the run's current transition answers it
    // (ticket 25 hands a background Subagent's outcome back to it).
    scope.lastAgent = agent.slot;
    const inspection = inspectPhase(agent.entries, {
      slot: agent.slot,
      legal: request.legal,
      purpose: request.purpose,
      round: request.round,
    });
    // A phase the transcript already holds is answered from there: no view is
    // opened and no model is asked. (The review-rejection limit reads this:
    // a handoff the transcript already held is not a new rejection.)
    scope.replayedHandoff = inspection.handoff !== null;
    if (inspection.handoff !== null) return await this.#phase(running, spec);
    let view = await this.#openPhaseView(running, scope, agent, request.view);
    const viewKind = request.view ?? { kind: "slot" as const };
    const withView: PhaseSpec = {
      ...spec,
      // A wait puts the Agent to sleep in the middle of its phase (ticket 25):
      // when it wakes, a throw-away view of the Sandbox is opened again, so it
      // sees whatever was integrated while it waited.
      refreshView: async (): Promise<void> => {
        if (viewKind.kind === "review") return;
        await view?.release();
        view = await this.#openPhaseView(running, scope, agent, request.view);
      },
    };
    try {
      return await this.#phase(running, withView);
    } finally {
      await view?.release();
    }
  }

  /**
   * Put an Agent's `/sandbox` at the view a state asks for: its Slot's own
   * Overlay (persistent), a throw-away one (scratch), a read-only throw-away
   * view of the current stack (ticket 20: the multi-task orchestrator and
   * reviewer), or a fresh Review view on a Checkpoint. Returns what to release
   * when the phase is over; a persistent Overlay's view needs nothing.
   */
  async #openPhaseView(
    running: RunningSession,
    scope: RunScope,
    agent: AgentRun,
    viewRequest: ViewRequest | null,
  ): Promise<{ release: () => Promise<void> } | null> {
    const sandbox = running.store;
    if (sandbox === null) return null;
    const workflow = scope.workflow;
    const request: ViewRequest = viewRequest ?? { kind: "slot" };
    const slotId = agent.spec.id;
    if (request.kind === "slot") {
      if (agent.spec.overlay === "persistent") {
        const overlay = scope.overlays.get(slotId);
        if (overlay !== undefined) {
          ensureCacheMountPoints(overlay.view, agent.environment.cachePaths);
          return null;
        }
      }
      if (agent.spec.overlay === "read-only") {
        return await this.#openScratchOverlay(
          running,
          agent,
          { id: `${agent.slot}-readonly`, label: `${agent.slot} read-only view` },
          true,
        );
      }
      return await this.#openScratchOverlay(running, agent, { id: agent.slot, label: agent.slot });
    }
    if (request.kind === "scratch") {
      const id = scope.id === null ? request.id : `${scope.id}.${request.id}`;
      return await this.#openScratchOverlay(running, agent, { id, label: request.label });
    }
    if (request.kind === "read-only") {
      return await this.#openScratchOverlay(
        running,
        agent,
        { id: `${agent.slot}-readonly`, label: `${agent.slot} read-only view` },
        true,
      );
    }
    const checkpointId = request.checkpoint;
    if (checkpointId.trim() === "") {
      throw new Error(
        `the ${workflow.name} state ${JSON.stringify(agent.control.status)} asked for a Review view with no Checkpoint`,
      );
    }
    const notesName = request.notes === undefined ? undefined : scopedNameOf(scope.id, request.notes);
    const review = sandbox.openReviewView(checkpointId, notesName === undefined ? {} : { notes: notesName });
    await agent.container.remove();
    // The next round's Checkpoint holds only work done after this round.
    running.caches?.showStack(agent.slot, review.stack, { grows: true });
    this.#pointSandboxAt(agent, review.view, agent.environment);
    return {
      release: async (): Promise<void> => {
        // The reviewer's Container holds the view mount: remove it, then
        // discard the view (its writes vanish with the upper directory).
        await agent.container.remove();
        sandbox.discardView(review);
      },
    };
  }

  /**
   * A throw-away Overlay over the current Sandbox stack for one phase; its
   * writes vanish. With `readOnly`, the Container mounts the view read-only,
   * so an Agent of the Slot cannot change the Sandbox whatever its Agent
   * definition allows (ticket 20: the read-only orchestrator).
   */
  async #openScratchOverlay(
    running: RunningSession,
    agent: AgentRun,
    options: { id: string; label: string },
    readOnly = false,
  ): Promise<{ release: () => Promise<void> }> {
    const sandbox = running.store;
    if (sandbox === null) throw new Error(`the Session ${running.id} has no Sandbox store open`);
    // Both views in one go: the stack must not move on between them.
    await agent.container.remove();
    const overlay = sandbox.openOverlay(options);
    running.caches?.showStack(agent.slot, overlay.stack);
    this.#pointSandboxAt(agent, overlay.view, agent.environment, readOnly);
    return {
      release: async (): Promise<void> => {
        await agent.container.remove();
        sandbox.discardOverlay(overlay);
      },
    };
  }

  /** Throw when the run must stop instead of doing more work. */
  #checkStopped(running: RunningSession): void {
    if (running.aborted) throw new SessionAborted();
    if (running.closed || running.stopping) throw new SessionClosed();
  }

  /**
   * Dispose of every Container of a run for good. Safe to call twice. With
   * `keepForJobs`, a Container whose Agent still has a running Job is kept
   * (ticket 24): a graceful shutdown lets the Job run on, and the restarted
   * Factory adopts the Container and follows the Job from its exit file.
   */
  async #disposeContainers(running: RunningSession, options: { keepForJobs?: boolean } = {}): Promise<void> {
    for (const agent of running.agents) {
      if (options.keepForJobs === true && this.#hasLiveJobs(running.id, agent.slot)) {
        this.#log(
          `session ${running.id}: keeping the ${agent.slot} Container: background job of it is still running`,
        );
        continue;
      }
      try {
        await agent.container.dispose();
      } catch (error) {
        this.#log(`session ${running.id}: could not remove the Container of ${agent.slot}: ${errorMessage(error)}`);
      }
    }
  }

  /** Remove what a Session left running, without a live run to do it. */
  async #discardRun(sessionId: string): Promise<void> {
    try {
      await this.#containers.removeSessionContainers(sessionId);
    } catch (error) {
      this.#log(`session ${sessionId}: could not remove its Containers: ${errorMessage(error)}`);
    }
    // Its Containers are gone: any Job that was still running died with them.
    this.#interruptSessionJobs(sessionId, "its Session was aborted");
    for (const agent of this.#store.listAgents(sessionId)) {
      if (isBusyStatus(agent.status)) {
        this.#store.setAgentStatus(sessionId, agent.slot, "idle");
      }
    }
    // No wait of it outlives it either (ticket 25).
    this.#store.clearSessionWaits(sessionId);
    this.#skills.removeSessionSkills(sessionId);
  }

  /**
   * A Workflow-level check of one `propose_skill_install` call (ticket 10):
   * the name must be a safe skill name, there must be a reason, the Session
   * must not already have that skill, and a skill that is not in the library
   * needs a skills.sh source in `from`. A refusal is a `Correction:` tool
   * result and changes nothing.
   */
  #validateSkillProposal(running: RunningSession, params: Record<string, unknown>): string | null {
    const name = typeof params.name === "string" ? params.name.trim() : "";
    const reason = typeof params.reason === "string" ? params.reason.trim() : "";
    const from = typeof params.from === "string" ? params.from.trim() : "";
    if (name === "") return "give the skill's name in `name`.";
    if (!isValidSkillName(name)) {
      return (
        `the skill name ${JSON.stringify(name)} is not a safe name: use lower-case letters, digits, dot, ` +
        'underscore or dash, at most 64 characters, starting with a letter or digit, and no "..".'
      );
    }
    if (reason === "") return "say why the Session needs the skill in `reason`.";
    if (from !== "") {
      if (from.startsWith("-")) return "the skills.sh source in `from` must not start with \"-\".";
      if (from.length > 500) return "the skills.sh source in `from` is too long (at most 500 characters).";
      // eslint-disable-next-line no-control-regex
      if (/[\u0000-\u001f\u007f]/.test(from)) return "the skills.sh source in `from` must not hold control characters.";
    }
    const row = this.#store.getSession(running.id);
    const hasCopy = fs.existsSync(path.join(sessionSkillsDir(this.#home, running.id), name, "SKILL.md"));
    if ((row?.skills.some((entry) => entry.name === name) ?? false) && hasCopy) {
      return `this Session already has the skill ${name} at /skills/${name}; there is nothing to propose.`;
    }
    if (this.#skills.find(name) === null && from === "") {
      return (
        `there is no skill named ${name} in the Skill library; give its skills.sh source in \`from\` ` +
        '(for example "owner/repo" or "owner/repo@skill"), or propose a skill that is already in the library.'
      );
    }
    return null;
  }

  /**
   * Install a skill the reviewer approved for one Session: the library copy
   * when the library has it, else the skills.sh source the worker named; its
   * files are copied into the Session's `/skills` view (visible in the running
   * Containers at once) and recorded on the Session. Never throws: a failure
   * is reported to the worker.
   */
  async #installSkillForSession(
    running: RunningSession,
    proposal: SkillProposal,
  ): Promise<{ ok: true; name: string; description: string } | { ok: false; error: string }> {
    let skill = this.#skills.find(proposal.name);
    if (skill === null) {
      if (proposal.from === undefined) {
        return {
          ok: false,
          error: `there is no skill named ${proposal.name} in the Skill library and no skills.sh source was given`,
        };
      }
      let ref = proposal.from;
      let selector: string | undefined;
      const at = proposal.from.lastIndexOf("@");
      if (at > 0 && !proposal.from.slice(at + 1).includes("/")) {
        ref = proposal.from.slice(0, at);
        selector = proposal.from.slice(at + 1);
      }
      try {
        skill = await this.#skills.installRegistry({ ref, ...(selector === undefined ? {} : { skill: selector }) });
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
      if (skill.name !== proposal.name) {
        return {
          ok: false,
          error: `the skills.sh source ${proposal.from} installed the skill ${skill.name}, not ${proposal.name}`,
        };
      }
    }
    try {
      this.#skills.addSessionSkill(running.id, skill);
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
    return { ok: true, name: skill.name, description: skill.description };
  }

  /**
   * Record the usage of one finalized model response (ticket 13).
   *
   * The hook is the Agent's `onMessage`: every assistant message the
   * conversation records — including a failed attempt a Provider reported
   * usage for, and the retry that answered — is one model request, and its
   * pi-ai `usage` carries the token counts. A refused request (the pause gate
   * said no) records no message and so contributes nothing; a failed attempt
   * that reported no usage contributes nothing either (its counts are all 0).
   *
   * The row is keyed by the transcript entry's id, so the same request can
   * never be counted twice: a recovered Agent replays its transcript from
   * `history` and does not record those messages again, and an insert that
   * somehow repeated a key would change nothing.
   */
  #recordAssistantUsage(running: RunningSession, agentRow: AgentRow, model: ResolvedModel, entry: TranscriptEntry): void {
    const message = entry.message as { usage?: unknown } | null;
    const tokens = tokenCountsOf(message?.usage);
    if (tokens === null || tokenTotal(tokens) === 0) return;
    const result = this.recordUsage({
      requestKey: `transcript:${entry.id}`,
      sessionId: running.id,
      agentId: agentRow.id,
      slot: agentRow.slot,
      providerId: model.provider,
      modelId: model.modelId,
      tokens,
      at: entry.at,
    });
    if (result?.recorded !== true) return;
    this.#log(
      `session ${running.id}: ${agentRow.slot} used ${tokenTotal(tokens)} tokens ` +
        `(${tokens.input} input, ${tokens.output} output, ${tokens.cacheRead} cache read, ` +
        `${tokens.cacheWrite} cache write) ` +
        (result.row.costMicros === null
          ? "on an unpriced model"
          : `for an estimated ${result.row.costMicros} micro-USD`),
    );
  }

  /**
   * Open one Agent of a Session: its Container (in its own Environment), its
   * transcript (replayed, with interrupted calls answered), its model, its
   * tools — the generic tools its Agent definition allows plus the Workflow's
   * control tools — and its system prompt: the definition's body plus its
   * Environment and its skills (ticket 18). On recovery the transcript already
   * holds the system prompt the Agent was launched with, and that is the one
   * used: editing a definition affects later Sessions only.
   */
  #openAgent(
    running: RunningSession,
    input: {
      agentRow: AgentRow;
      slot: SlotSpec;
      binding: ResolvedSlotBinding;
      modelSpec: string;
      environment: Environment;
      image: EnvironmentImage;
      caches: SessionCaches;
      workflow: RegisteredWorkflow;
      /** The run's Workflow effects (for a state's own `validate` of a control tool call). */
      effects: WorkflowHost;
      /** The run's prompt, for a state's own `validate` of a control tool call. */
      prompt: string;
      data: unknown;
      sandboxHost: string;
      /** The Layers `sandboxHost` shows; null when each phase opens its own view. */
      stack: readonly string[] | null;
      notesHost?: string;
      definitionBody: string | null;
      skillsListing: readonly SkillListing[];
    },
  ): AgentRun {
    const { agentRow, slot: slotSpec, binding, modelSpec, environment, image, caches, workflow, effects, data } =
      input;
    const sessionId = running.id;
    // The Agent's id: its Slot id for the Session's own Workflow, or
    // `<subagentId>.<slot>` for a Subagent's Agent (ticket 20).
    const slot = agentRow.slot;
    const role = slotSpec.role;
    const notesName =
      slotSpec.notes === undefined
        ? undefined
        : agentRow.subagentId === null
          ? slotSpec.notes
          : `${agentRow.subagentId}.${slotSpec.notes}`;
    const agentDir = path.join(this.#home, "sessions", sessionId, "agents", slot);
    fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
    // This Agent's own Cache path views, over the Session's shared caches.
    const agentCaches = caches.openAgent(slot, environment.cachePaths, { image: image.tag, stack: input.stack });
    // The mount point of each cache view has to exist in the Sandbox view: the
    // mount itself is what the Agent writes into, and the store leaves a Cache
    // path out of its changes, Checkpoints and flatten.
    ensureCacheMountPoints(input.sandboxHost, environment.cachePaths);
    const helpers = this.#harnessHelpers();
    // True when this Agent has a Job that is still running (ticket 24): its
    // Container may be one the last daemon kept for it.
    const keptForJob = this.#store.listRunningJobs(sessionId).some((job) => job.slot === slot);
    const container = new ManagedContainer({
      runtime: this.#containers,
      spec: {
        sessionId,
        slot,
        image: image.tag,
        // A persistent Slot's /sandbox is its Overlay view; a scratch or
        // review Slot's is pointed at each phase's fresh view; a Slot with
        // Notes also gets its persistent Notes directory.
        sandbox: { host: input.sandboxHost, readOnly: false },
        scratch: { host: path.join(agentDir, "scratch") },
        ...(input.notesHost === undefined ? {} : { notes: { host: input.notesHost } }),
        ...(agentCaches.mounts.length === 0 ? {} : { caches: agentCaches.mounts }),
        // The Session's skills, mounted read-only at /skills (ticket 10). The
        // host directory is bound in by path, so a skill installed into it at
        // runtime is visible inside a running Container at once.
        skills: { host: sessionSkillsDir(this.#home, sessionId) },
        ...(helpers === null ? {} : { helpers: { host: helpers.dir } }),
        ...(environment.nestedPodman ? { nestedPodman: { config: this.#nestedPodmanConfig() } } : {}),
        limits: resolveLimits(environment.limits),
      },
      // A Container starting or being stopped (the idle grace period, ticket
      // 12) changes the Agent's `container` state: publish the Session.
      onChange: () => {
        // A Container that was **removed** took any Job still running in it
        // with it (ticket 24): the frozen Checkpoint a submission takes, a
        // Review view replacing the Agent's view, the end of the Session. The
        // Job is over — interrupted, with no exit code — and its completion
        // message says so at the Agent's next turn boundary.
        if (!container.hasContainer) {
          this.#interruptAgentJobs(sessionId, slot, "its Container was removed");
        }
        this.#sessionChanged(sessionId);
      },
      // A Container kept across a restart for a running Job (ticket 24) is
      // adopted as it is; starting a new one would kill the Job.
      adoptExisting: keptForJob,
    });
    if (keptForJob) {
      // Adopt it now rather than at the Agent's first tool call: the Session's
      // `container` state has to be right from the start, and the Container
      // must not look like one that never started.
      void container
        .adopt()
        .then((adopted) => {
          if (adopted) this.#log(`session ${sessionId}: the ${slot} Container was kept for a running Job and adopted`);
        })
        .catch((error: unknown) => {
          this.#log(`session ${sessionId}: could not adopt the ${slot} Container: ${errorMessage(error)}`);
        });
    }
    // The Session's granted Secrets as they are right now: their values are
    // read from the owner-only secrets file, never from the Session record.
    const grantedSecrets = (): SecretValue[] => this.#secrets.values(running.grants);
    const transcript = new TranscriptWriter(
      transcriptPath(this.#home, sessionId, slot),
      { sessionId, agentId: agentRow.id, slot },
      // The last line of defence: nothing a granted Secret holds can be stored
      // in a transcript, whether it came from a tool, the Operator's prompt or
      // the Agent itself.
      { redact: (): Redactor => new Redactor(grantedSecrets()) },
    );
    if (transcript.repairedTornTail) {
      this.#log(`session ${sessionId}: the ${slot} transcript ended in a half-written line; it was dropped`);
    }
    // The transcript is the conversation: replay it, and answer the tool calls
    // a crash interrupted so the model hears about them. A transcript that
    // holds a handoff-restart Compaction (ticket 29) replays the **fresh
    // context** the handoff left — the bootstrap, the last handoff's note and
    // Session state, and everything after it — with the pre-handoff history
    // left in the file and out of the model's context (`replayedEntries`).
    const entries: TranscriptEntry[] = [...transcript.existing];
    // A failed or aborted answer is in the transcript for the record, but it is
    // no turn of the conversation: the running Agent dropped it and made the
    // request again, so the replayed history leaves it out as well.
    const history: Message[] = replayedEntries(entries)
      .map((entry) => entry.message as Message)
      .filter((message) => !isFailedTurn(message));
    for (const call of openToolCalls(history)) {
      const message = interruptedToolResult(call);
      const interrupted = transcript.append({ source: "tool", message });
      entries.push(interrupted);
      history.push(message);
      this.#events?.transcriptEntry(interrupted);
      this.#log(
        `session ${sessionId}: the ${slot} tool call ${call.name} was in flight when the Factory stopped; it is reported as interrupted`,
      );
    }
    // A resumed Agent continues the scripted turns it has not answered yet.
    const consumed = entries.filter((entry) => entry.role === "assistant").length;
    const model = resolveModel(modelSpec, {
      slot,
      slotName: slotSpec.id,
      env: this.#env,
      consumed,
      providers: this.#providers,
      agent: this.#agentHooks(running, slot),
    });
    const control = newControlState();
    const conversationRef: { current: AgentConversation | null } = { current: null };
    // A Session's grants are Session-wide: every Agent of it gets them, on
    // every tool exec, and nowhere else (never in the Container's own
    // environment). The values are looked up per exec, so a replaced value
    // applies to the next call and a deleted Secret stops being injected.
    // The environment of one tool exec: the granted Secrets, plus — for a
    // Session with a Git identity (ticket 30) — `GH_TOKEN`, the git credential
    // helper's configuration and the bot's git author. Read per exec, so a
    // rotated token or a deleted Secret applies to the next call.
    const execEnv = (): Record<string, string> => {
      const base = secretEnvOf(grantedSecrets());
      const identityEnv = this.#identityExecEnv(running);
      return identityEnv === null ? base : { ...base, ...identityEnv };
    };
    const agentToolsContainer = containerWithSecretEnv(container, execEnv);
    // The Agent definition's allowed tools filter the generic tools, never the
    // control tools: those are the Workflow's of this Agent's Role that this run
    // can use, and an illegal one is refused with a correction when it is called.
    const allowed = new Set(binding.allowedTools);
    // The Job tools (ticket 24) and `bash`'s `background` option act on this
    // Agent's own Jobs. They are part of every Agent's tool set — an Agent
    // definition's `allowedTools` filters the generic tools, not these — while
    // starting a Job still needs `bash`, which the definition does filter.
    const jobAgent = this.#jobToolAgent(running, slot, agentToolsContainer, slotSpec.overlay);
    const jobTools = makeJobTools({
      agent: jobAgent,
      redact: (): Redactor => new Redactor(grantedSecrets()),
    });
    const genericTools = makeGenericTools({
      container: agentToolsContainer,
      supportsImage: model.model.input.includes("image"),
      log: this.#log,
      redact: (): Redactor => new Redactor(grantedSecrets()),
      background: async (input): Promise<string> => {
        const job = await jobAgent.start(input.command, input.cwd);
        return this.#startedJobText(job);
      },
    }).filter((tool) => allowed.has(tool.name));
    const toolSeat: ControlToolSeat = {
      role,
      has: { epic: effects.epic.graph() !== null, issue: effects.issue !== null, "git-identity": running.identityId !== null },
    };
    const workflowTools = offeredControlTools(workflow.controlTools, toolSeat);
    const watchTools = offeredControlTools([watchControlTool()], toolSeat);
    const tools: AgentTool[] = [
      ...jobTools,
      ...genericTools,
      // The Workflow's own control tools, and `wait` (ticket 25): every Agent
      // of every Role may wait in every state, and a wait never hands anything
      // over. It is bound through the same binder, so the alone-in-turn rule is
      // the control tools' own.
      ...bindControlTools([...workflowTools, waitControlTool(), ...watchTools], {
        slot,
        state: control,
        toolCallsInCurrentTurn: () => conversationRef.current?.toolCallsInCurrentTurn() ?? 0,
        onIllegal: ({ tool, reason }) => this.#log(`session ${sessionId}: ${slot} called ${tool} illegally: ${reason}`),
        // The current state's own check of a control tool's arguments (ticket
        // 10: a skill proposal; ticket 18: per-state validators).
        validateTool: (tool, params) => {
          const state = workflow.states[control.status];
          if (state === undefined || state.kind !== "agent" || state.validate === undefined) return null;
          return state.validate(tool, params, { data, prompt: input.prompt, host: effects });
        },
        // `wait`'s arguments are the Factory's own business: what it waits for
        // is recorded on the control state, which the phase that called the
        // tool reads when the turn ends.
        prepareSleep: (params) => {
          const parsed = parseWaitArgs(params);
          if (!parsed.ok) return { reason: parsed.reason };
          const hopeless = this.#hopelessWait(running, slot, parsed.request);
          if (hopeless !== null) return { reason: hopeless };
          control.wait = planWait(parsed.request);
          return { accepted: waitAcceptedText(parsed.request) };
        },
        // `watch` (ticket 31): the Binding is the Factory's own business too —
        // it reads the resource, stores the Binding and raises "PR ready for
        // review". The tool hands nothing over and does not end the turn.
        prepareSubscribe: (params) => this.#bindWatch(running, slot, params),
      }),
    ];
    // The system prompt: the definition's body, then what the Factory knows of
    // the seat, the Environment and the Slot's skills. A recovered Agent keeps the prompt in its transcript.
    const replayedPrompt = systemPromptOf(entries[0]);
    let systemPrompt: string;
    if (replayedPrompt !== null) {
      systemPrompt = replayedPrompt;
    } else {
      if (input.definitionBody === null) {
        throw new Error(
          `the Agent definition ${JSON.stringify(binding.definition)} of Slot ${slotSpec.id} is missing or unreadable, ` +
            "and the Agent has no system prompt in its transcript yet",
        );
      }
      systemPrompt = systemPromptFor(input.definitionBody, environment, input.skillsListing, {
        seat: { workflow: workflow.name, slot: slotSpec, controlTools: workflowTools, allowedTools: binding.allowedTools },
        watch: watchTools.length > 0,
      });
    }
    const conversation = this.#runtime.open({
      slot,
      systemPrompt,
      model,
      conversationId: agentRow.id,
      reasoning: clampThinkingLevel(model.model, binding.reasoning),
      tools,
      // Compaction (ticket 26): the Slot's strategy and budget, asked before
      // every model request. It changes what is sent, never the transcript.
      compaction: this.#compactionProviderFor({ running, agentRow, slot, binding, model }),
      ...(history.length === 0 ? {} : { history }),
      onMessage: (record) => {
        const entry = transcript.append(record);
        entries.push(entry);
        // One usage record per finalized model response (ticket 13), keyed by
        // the entry's id so a replayed transcript can never double-count it.
        if (entry.role === "assistant") this.#recordAssistantUsage(running, agentRow, model, entry);
        // A human message's entry is in the transcript now: mark the durable
        // message delivered (ticket 12). A crash before this line leaves it
        // pending, and `#pendingHumanMessage` finds the entry in the transcript
        // and marks it delivered without sending it again.
        if (entry.humanMessageId !== undefined) {
          this.#store.markHumanMessageDelivered(entry.humanMessageId);
        }
        // A Job's completion message is in the transcript now: mark the Job's
        // notice delivered (ticket 24). A crash before this line leaves it
        // pending, and `#pendingJobNotice` finds the entry in the transcript
        // and marks it delivered without sending it again.
        if (entry.jobId !== undefined) {
          this.#store.markJobNoticeDelivered(sessionId, slot, entry.jobId);
          const jobRow = this.#store.getJob(sessionId, slot, entry.jobId);
          if (jobRow !== null) this.#publishJob(jobRow);
        }
        // A `wait`'s wake message is in the transcript now: mark the wake
        // delivered (ticket 25). A crash before this line leaves it owed, and
        // `#pendingWaitWake` finds the entry in the transcript and marks it
        // delivered without sending it again.
        if (entry.waitWakeId !== undefined) this.#store.markWaitWakeDelivered(entry.waitWakeId);
        // The finalized entry goes to every client subscribed to this Agent's
        // transcript (ticket 11). Partial tokens are never recorded.
        this.#events?.transcriptEntry(entry);
      },
      // Partial tokens of the assistant message that is streaming right now:
      // a live-only event, never written into the JSONL transcript.
      onDelta: (delta) => {
        this.#events?.transcriptDelta({ sessionId, slot, ...delta });
      },
      // Every model request of the Session passes the pause gate here; the
      // Provider's limits are taken after it, inside the resolved model's
      // stream function, and released when the stream settles.
      beforeRequest: async (_context, signal) => {
        // Parked at the pause gate, the Agent has no request in flight: it is
        // idle, and its Container may be stopped after the grace period. The
        // request goes out (and the Agent is busy again) when the Session is
        // resumed.
        const parked = running.gate.paused;
        if (parked) this.#setAgentIdleSlot(running, slot, true);
        try {
          await running.gate.pass(signal);
        } finally {
          if (parked) this.#setAgentIdleSlot(running, slot, false);
        }
      },
    });
    conversationRef.current = conversation;
    const agent: AgentRun = {
      slot,
      role,
      spec: slotSpec,
      ...(notesName === undefined ? {} : { notesName }),
      environment,
      image,
      agentId: agentRow.id,
      container,
      transcript,
      control,
      conversation,
      entries,
      cacheMounts: agentCaches.mounts,
      idle: false,
    };
    running.agents.push(agent);
    // A fresh Agent is idle: from here until its first turn, and again whenever
    // a turn ends, the idle monitor counts the grace period (ticket 12).
    this.#setAgentIdle(running, agent, true);
    return agent;
  }

  /**
   * The Compaction hook of one Agent (ticket 26): the Slot's strategy, the
   * Agent's budget — from the `contextWindow` and `maxTokens` of the model it
   * runs on, the Operator's metadata overrides winning (ticket 05) — and, when
   * the Slot names one, its compaction model (any configured Provider's model,
   * with that Provider's limits and key). Everything the compaction records and
   * every usage row its model calls make is written here, under deterministic
   * ids and keys, so a replayed request never logs or bills twice.
   */
  #compactionProviderFor(input: {
    running: RunningSession;
    agentRow: AgentRow;
    /** The Agent's key: a Slot id, or `<subagentId>.<slot>`. */
    slot: string;
    binding: ResolvedSlotBinding;
    model: ResolvedModel;
  }): CompactionProvider {
    const { running, agentRow, slot, binding, model } = input;
    const sessionId = running.id;
    // A Session launched with a strategy this Factory does not have (a test's
    // own strategy, or a Session recovered by a build that lost it) truncates
    // rather than failing a request: the launch validated the name, and a
    // compaction must never break a recovered Session.
    const registered = this.#compactionStrategies.get(binding.compaction.strategy);
    const entry = registered ?? truncationEntry();
    // A strategy this Factory does not have truncates; its Slot's options are
    // the recovered binding's, so only the registered strategy is given them.
    const options = registered === null ? {} : binding.compaction.options;
    const budget = contextBudgetFor(model.model);
    if ((this.#providers.modelMetadata(model.provider, model.modelId)?.contextWindow ?? null) === null) {
      this.#log(
        `session ${sessionId}: nothing says how large the context window of ${model.spec} is; assuming ` +
          `${budget.contextWindow} tokens (set it under Providers)`,
      );
    }
    const spec = binding.compaction.model;
    const compactionModel =
      spec === null
        ? undefined
        : compactionModelHandle(
            resolveCompactionModel(spec, { slot, env: this.#env, providers: this.#providers }),
            `${agentRow.id}-compaction`,
          );
    // Ticket 29: a strategy that restarts the Agent in a fresh context writes
    // its handoff note with the Agent's **own** model when the Slot named no
    // compaction model, and is given the Session state to put in the fresh
    // context. The note's calls are compaction-model calls in every other
    // respect: the same handle, the same usage keys, the same cost accounting.
    const handoff = registered?.handoff === true;
    const agentModel =
      handoff && spec === null
        ? compactionModelHandle(
            resolveCompactionModel(model.spec, { slot, env: this.#env, providers: this.#providers }),
            `${agentRow.id}-compaction`,
          )
        : undefined;
    const sessionState = handoff
      ? (): string => this.#handoffState(sessionId, slot, agentRow.role as AgentRole, agentRow.id)
      : undefined;
    return createCompactionProvider({
      host: {
        sessionId,
        agentId: agentRow.id,
        slot,
        countCompactions: () => this.#store.countCompactions(sessionId, slot),
        storeCompaction: (record) => {
          const stored = this.#store.insertCompaction(record);
          this.#publishCompaction(stored);
          return stored;
        },
        // The compaction model's usage is an ordinary usage record under a
        // durable key: it rolls up into the Session's cost and counts towards
        // its token budget (tickets 13 and 22) like any other model request.
        recordUsage: (usage) => {
          const written = this.recordUsage({
            requestKey: usage.requestKey,
            sessionId,
            agentId: agentRow.id,
            slot,
            providerId: usage.providerId,
            modelId: usage.modelId,
            tokens: usage.tokens,
          });
          return written === null ? null : { costMicros: written.row.costMicros };
        },
        log: this.#log,
      },
      entry,
      budget,
      compactionModel,
      ...(agentModel === undefined ? {} : { agentModel }),
      ...(sessionState === undefined ? {} : { sessionState }),
      options,
    });
  }

  /**
   * The Session state a `handoff-restart` Compaction puts into a fresh context
   * (ticket 29): the Session record as the API reports it, rendered by
   * `renderHandoffState`. It is read when the compaction runs, so it says what
   * is true at the handoff — the Workflow, the status, the Plan, the Subagents
   * and the usage so far.
   */
  #handoffState(sessionId: string, slot: string, role: AgentRole, agentId: string | null): string {
    const row = this.#store.getSession(sessionId);
    if (row === null) return "(the Session record is not readable)";
    return renderHandoffState({
      session: this.#sessionOf(row),
      slot,
      role,
      agentId,
      at: new Date().toISOString(),
    });
  }

  /**
   * Point an Agent's `/sandbox` at another host view (a reviewer gets a fresh
   * Review view every round) and make sure the Cache paths' mount points exist
   * in it: the Container is removed first, so a running mount never moves.
   */
  #pointSandboxAt(agent: AgentRun, host: string, environment: Environment, readOnly = false): void {
    agent.container.setSandboxHost(host, readOnly);
    ensureCacheMountPoints(host, environment.cachePaths);
  }

  /** The harness helper directory, prepared once per data directory (null when there is none). */
  #harnessHelpers(): HarnessHelpers | null {
    if (this.#helpers === undefined) this.#helpers = prepareHarnessHelpers(this.#home, this.#env);
    return this.#helpers;
  }

  /** The nested-Podman `containers.conf` drop-in, written once per data directory. */
  #nestedPodmanConfig(): string {
    if (this.#nestedConfig === null) {
      this.#nestedConfig = nestedPodmanConfigFile(this.#home, NESTED_PODMAN_CONFIG);
    }
    return this.#nestedConfig;
  }

  /**
   * What one Agent tells its Provider's limiter: how to report that the Agent
   * is `queued` while its request waits for a slot, a budget window or a
   * backoff, and the pause gate it parks at — so a paused Agent holds no slot
   * and makes no request.
   */
  #agentHooks(running: RunningSession, slot: string): AgentHooks {
    const sessionId = running.id;
    return {
      onWait: (waiting: boolean): void => {
        if (running.closed || running.aborted) return;
        const current = this.#store.getAgent(sessionId, slot);
        if (current === null) return;
        if (current.status !== "working" && current.status !== "queued") return;
        const next = waiting ? "queued" : "working";
        if (current.status !== next) this.#store.setAgentStatus(sessionId, slot, next);
      },
      waitWhilePaused: async (signal: AbortSignal): Promise<void> => {
        // The same park as in `beforeRequest` (a request that was already past
        // that gate when the Session was paused waits here): parked, the Agent
        // is idle (ticket 12).
        const parked = running.gate.paused;
        if (parked) this.#setAgentIdleSlot(running, slot, true);
        try {
          await running.gate.pass(signal);
        } finally {
          if (parked) this.#setAgentIdleSlot(running, slot, false);
        }
      },
      isPaused: (): boolean => running.gate.paused,
    };
  }

  /**
   * Tell the idle monitor whether an Agent is idle (ticket 12). An idle Agent
   * gets a deadline: after the idle grace period its Container is stopped
   * (removed). An Agent that becomes active again is cleared, which cancels the
   * pending stop. Nothing gets a deadline once the run is stopping.
   */
  #setAgentIdle(running: RunningSession, agent: AgentRun, idle: boolean): void {
    if (running.closed || running.aborted) return;
    if (agent.idle === idle) return;
    agent.idle = idle;
    if (idle) {
      this.#armIdle(running, agent);
    } else {
      this.#idle.clear(running.id, agent.slot);
    }
  }

  /** Give an idle Agent's Container a fresh deadline in the idle monitor (ticket 12). */
  #armIdle(running: RunningSession, agent: AgentRun): void {
    this.#idle.markIdle({
      sessionId: running.id,
      slot: agent.slot,
      stop: () => this.#stopIdleContainer(running, agent),
      // Asked again when the grace is over: an Agent with a live Job must
      // never lose its Container (ticket 24).
      isIdle: () => agent.idle && !this.#hasLiveJobs(running.id, agent.slot),
    });
  }

  /**
   * Start an idle Agent's Container grace period again (ticket 24): the last
   * of its Jobs just ended, so the grace runs from now and its Container is
   * stopped when it runs out — unless the Agent has work again by then.
   */
  #rearmIdle(running: RunningSession, agent: AgentRun): void {
    if (running.closed || running.aborted || !agent.idle) return;
    this.#armIdle(running, agent);
  }

  /** `#setAgentIdle` for a Slot, for the hooks that run before the AgentRun is at hand. */
  #setAgentIdleSlot(running: RunningSession, slot: string, idle: boolean): void {
    const agent = running.agents.find((candidate) => candidate.slot === slot);
    if (agent === undefined) return;
    this.#setAgentIdle(running, agent, idle);
  }

  /**
   * True while the Agent has a background Job that is still alive (ticket 24):
   * a Container must never be stopped while any of its Agent's Jobs is
   * running. Asked when an idle grace period runs out and again just before
   * the Container is removed, so a Job that started in between is seen too.
   */
  #hasLiveJobs(sessionId: string, slot: string): boolean {
    return this.#store.listRunningJobs(sessionId).some((job) => job.slot === slot);
  }

  /**
   * Stop an idle Agent's Container: **remove** it (`podman stop` + `rm`), so
   * `podman ps -a` shows no Container for the Agent. The handle keeps its spec
   * and every mount (the Sandbox view, the scratch space, Notes, `/skills`, the
   * Cache path views and their uppers) stays: the next tool call starts a new
   * Container from the same spec, so files survive and processes do not.
   */
  async #stopIdleContainer(running: RunningSession, agent: AgentRun): Promise<void> {
    if (running.closed || running.aborted || !agent.idle || this.#hasLiveJobs(running.id, agent.slot)) return;
    // `hasContainer` is still true while another removal is in flight (the
    // idle grace can run out during a Checkpoint freeze's own `podman rm`):
    // that removal is the same one, so this stop did not remove the Container
    // and must not log that it did.
    const had = agent.container.hasContainer && !agent.container.removing;
    await agent.container.remove();
    if (had) {
      this.#log(
        `session ${running.id}: the ${agent.slot} Container was stopped after ` +
          `${Math.round(this.#settings.idleGraceMs() / 1000)} s of idleness; its files stay in its mounts`,
      );
    }
  }

  /**
   * The oldest human message waiting for a live Agent — of one Slot, or of any
   * Slot of the Session — or null. A message whose entry is already in the
   * Agent's transcript was recorded before a crash: it is marked delivered and
   * never sent a second time.
   */
  #pendingHumanMessage(running: RunningSession, slot?: string): HumanMessageRow | null {
    if (running.closed || running.aborted) return null;
    for (const message of this.#store.pendingHumanMessages(running.id)) {
      if (slot !== undefined && message.slot !== slot) continue;
      const agent = running.agents.find((candidate) => candidate.slot === message.slot);
      if (agent === undefined) continue;
      if (agent.entries.some((entry) => entry.humanMessageId === message.id)) {
        this.#store.markHumanMessageDelivered(message.id);
        continue;
      }
      return message;
    }
    return null;
  }

  /**
   * Wait at `awaiting_final_approval` until the Operator gives Final approval
   * (or the Session is aborted or the Factory stops) — and wake an Agent for
   * every human message the Operator sends while the Session waits (ticket 12).
   * The Session stays in `awaiting_final_approval` before, during and after
   * such a turn. A paused Session delivers nothing until it is resumed.
   */
  async #awaitFinalApproval(running: RunningSession): Promise<void> {
    for (;;) {
      if (running.closed || running.aborted || running.approved) return;
      if (!running.gate.paused) {
        const message = this.#pendingHumanMessage(running);
        if (message !== null) {
          await this.#runHumanTurn(running, message);
          continue;
        }
      }
      await new Promise<void>((resolve) => {
        running.wake = resolve;
      });
      running.wake = null;
    }
  }

  /**
   * Wake one Agent for a human message: run a turn with the message as a
   * Factory message with purpose `human` and source `operator`. The Session's
   * state does not change; no control tool is legal while the turn runs (one
   * called anyway returns a `Correction:` and changes nothing), and the Agent's
   * Container starts lazily on its first tool call, from the spec it last had.
   */
  async #runHumanTurn(running: RunningSession, message: HumanMessageRow): Promise<void> {
    const sessionId = running.id;
    const agent = running.agents.find((candidate) => candidate.slot === message.slot);
    if (agent === undefined) return;
    this.#checkStopped(running);
    if (running.gate.paused) return;
    this.#log(`session ${sessionId}: waking the ${agent.slot} with a human message (${message.text.length} characters)`);
    const view = await this.#humanTurnView(running, agent);
    const state = agent.control;
    state.status = this.#store.getSession(sessionId)?.status ?? "awaiting_final_approval";
    state.activeSlot = null;
    state.legal = [];
    state.handoff = null;
    this.#store.setAgentStatus(sessionId, agent.slot, "working");
    this.#setAgentIdle(running, agent, false);
    running.active = agent.conversation;
    try {
      // A pause may have arrived while the view was prepared: the message
      // stays pending and is delivered when the Session is resumed.
      if (running.gate.paused) return;
      // Jobs that ended while this Agent waited (it is at
      // `awaiting_final_approval`, say) hand their completion messages over at
      // this turn boundary, before the Operator's own message (ticket 24).
      for (;;) {
        const notice = this.#pendingJobNotice(running, agent.slot);
        if (notice === null) break;
        this.#log(`session ${sessionId}: delivering the completion message of ${notice.id} to ${agent.slot}`);
        await this.#converseToTurnEnd(running, agent, () =>
          agent.conversation.send(this.#jobNoticeText(notice), { purpose: "job-completed", jobId: notice.id }),
        );
      }
      await this.#converseToTurnEnd(running, agent, () =>
        agent.conversation.send(humanMessageText(message.text, message.origin), {
          purpose: "human",
          source: "operator",
          humanMessageId: message.id,
        }),
      );
    } finally {
      running.active = null;
      state.handoff = null;
      state.activeSlot = null;
      state.legal = [];
      await view?.release();
      const current = this.#store.getAgent(sessionId, agent.slot);
      if (!running.closed && !running.aborted && current !== null && isBusyStatus(current.status)) {
        this.#store.setAgentStatus(sessionId, agent.slot, "idle");
      }
      this.#setAgentIdle(running, agent, true);
    }
  }

  /** `#converse`, carrying on past the request cap until the Agent ends its turn or is stuck. */
  async #converseToTurnEnd(running: RunningSession, agent: AgentRun, run: () => Promise<RunOutcome>): Promise<void> {
    let outcome = await this.#converse(running, agent, run);
    let requests = outcome.turns;
    while (outcome.reason === "request-cap") {
      if (requests >= this.#maxPhaseRequests) {
        await this.#pauseUntilResumed(running, agent, "agent_stuck", tooManyRequests(agent.slot, requests));
        requests = 0;
      }
      outcome = await this.#converse(running, agent, () => agent.conversation.continue());
      requests += outcome.turns;
    }
  }

  /**
   * The Sandbox view an Agent sees during a human-message turn (ticket 12).
   *
   * A Slot with a persistent Overlay keeps its own Overlay, as it has all
   * Session, so everything it wrote is there. A scratch Slot's last Review
   * view was discarded with its review round: it gets a throw-away Overlay
   * over the current Sandbox stack, discarded with the turn (whatever it
   * writes there vanishes, as in a review round). A Slot with Notes also binds
   * them at `/notes`, and those may have been deleted when the result was
   * accepted: a Container cannot start with a bind mount whose host directory
   * is gone, so the Notes are opened again for the turn — empty — and deleted
   * again with it. Returns what to release when the turn is over.
   */
  async #humanTurnView(
    running: RunningSession,
    agent: AgentRun,
  ): Promise<{ release: () => Promise<void> } | null> {
    const sandbox = running.store;
    if (sandbox === null) return null;
    if (agent.spec.overlay === "persistent") {
      ensureCacheMountPoints(agent.container.spec.sandbox.host, agent.environment.cachePaths);
      return null;
    }
    const notesName = agent.notesName;
    if (notesName !== undefined) {
      sandbox.openNotes(notesName);
      running.notes.add(notesName);
    }
    await agent.container.remove();
    const overlay = sandbox.openOverlay({ label: "operator message" });
    running.caches?.showStack(agent.slot, overlay.stack);
    // A read-only Slot keeps its read-only view for the turn: the Operator's
    // message never turns an orchestrator into a writer.
    this.#pointSandboxAt(agent, overlay.view, agent.environment, agent.spec.overlay === "read-only");
    return {
      release: async (): Promise<void> => {
        try {
          await agent.container.remove();
        } finally {
          sandbox.discardOverlay(overlay);
          if (notesName !== undefined) {
            try {
              sandbox.deleteNotes(notesName);
            } catch (error) {
              this.#log(
                `session ${running.id}: could not delete the ${agent.slot} Notes after a human-message turn: ${errorMessage(error)}`,
              );
            }
            running.notes.delete(notesName);
          }
        }
      },
    };
  }

  /**
   * Run one phase of an Agent: hand it the round's message, run until it calls
   * a legal control tool, and nudge it when a turn ends without one. Returns
   * the accepted handoff — or, when the Factory restarted into the middle of
   * this phase, the handoff its transcript already holds.
   */
  async #phase(running: RunningSession, spec: PhaseSpec): Promise<Handoff> {
    const { agent, status, legal, purpose, round } = spec;
    this.#checkStopped(running);
    const state = agent.control;
    state.status = status;
    state.activeSlot = agent.slot;
    state.legal = [...legal];
    state.handoff = null;

    const inspection = inspectPhase(agent.entries, { slot: agent.slot, legal, purpose, round });
    if (inspection.handoff !== null) {
      state.activeSlot = null;
      state.legal = [];
      const current = this.#store.getAgent(running.id, agent.slot);
      if (current !== null && isBusyStatus(current.status)) {
        this.#store.setAgentStatus(running.id, agent.slot, "idle");
      }
      this.#log(
        `session ${running.id}: ${agent.slot} had already called ${inspection.handoff.tool} in round ${round}; ` +
          "continuing from its transcript",
      );
      return inspection.handoff;
    }

    // What the loop does first: the opening message, a nudge, or continuing
    // the conversation the transcript already holds.
    let step: PhaseStep;
    // Where the count of nudges starts: a resume after a pause for a stuck
    // Agent gives it a fresh set of them.
    let nudgesFrom = 0;
    let requests = 0;
    if (inspection.next === "continue") {
      step = { kind: "continue" };
    } else if (inspection.next === "wait") {
      // The phase ended in a `wait` call before the restart (ticket 25): the
      // Agent is waiting, and this is not a turn that ended without a control
      // tool — it is never nudged for it.
      step = { kind: "resume-wait" };
    } else if (inspection.next === "nudge") {
      // An Agent that had used up its nudges was paused for the Operator. The
      // pause gate still holds it if the Session was not resumed.
      if (inspection.nudges >= MAX_NUDGES) nudgesFrom = agent.entries.length;
      this.#log(`session ${running.id}: nudging ${agent.slot} (its turn ended without a control tool)`);
      step = this.#boundaryStep(running, agent) ?? {
        kind: "send",
        text: nudgeMessage(status, legal),
        purpose: "nudge",
      };
    } else {
      step = { kind: "send", text: spec.opening(), purpose };
    }

    // The state's id is the status the Session (root run) or the Subagent
    // (child run) is in: a child's phase never overwrites the Session's
    // status, which stays its own Workflow's state.
    if (spec.scopeId === null) this.#setStatus(running, status);
    else {
      this.#updateSubagent(running, spec.scopeId, (record) => {
        record.status = status as SessionStatus;
      });
    }
    this.#store.setAgentStatus(running.id, agent.slot, "working");
    // A turn is running: the Agent is not idle, whatever becomes of its Container.
    this.#setAgentIdle(running, agent, false);
    running.active = agent.conversation;

    let recorded: Handoff | null = null;
    try {
      for (;;) {
        if (step.kind === "resume-wait") {
          // A wake the Agent is owed goes out now (the message it was woken
          // by, or the one that arrived while it was not running); with
          // nothing owed it goes back to waiting — no model request is made
          // and no nudge is sent.
          const owed = this.#boundaryStep(running, agent);
          if (owed !== null) {
            step = owed;
            continue;
          }
          const saved = this.#waitOfPhase(running, agent);
          if (saved === null) {
            this.#log(
              `session ${running.id}: the ${agent.slot} was waiting, but nothing says what for; continuing its turn`,
            );
            step = { kind: "continue" };
            continue;
          }
          step = { kind: "wait", wait: saved };
          continue;
        }
        if (step.kind === "wait") {
          step = await this.#putToWait(running, agent, step.wait, spec);
          continue;
        }
        const send: PhaseStep = step;
        const outcome = await this.#converse(running, agent, () =>
          send.kind === "continue"
            ? agent.conversation.continue()
            : agent.conversation.send(send.text, {
                purpose: send.purpose,
                ...(send.humanMessageId === undefined
                  ? {}
                  : { source: "operator" as const, humanMessageId: send.humanMessageId }),
                ...(send.jobId === undefined ? {} : { jobId: send.jobId }),
                ...(send.waitWakeId === undefined ? {} : { waitWakeId: send.waitWakeId }),
              }),
        );
        requests += outcome.turns;
        if (state.handoff !== null) {
          recorded = state.handoff;
          break;
        }
        // A `wait` call was accepted in the turn that just ended (ticket 25):
        // the Agent goes to wait until an event on the bus wakes it. What is
        // already owed to the Agent goes first — a message that arrived while
        // its turn ran is delivered now, and the wait is not entered at all
        // (the Agent may wait again after it). A restart reads it the same
        // way, which is what keeps the live path and the replayed one equal.
        if (state.wait !== null) {
          const wait = state.wait;
          state.wait = null;
          const owed = this.#boundaryStep(running, agent);
          step = owed ?? { kind: "wait", wait };
          continue;
        }
        // A turn ended without a control tool. This is the Agent's turn
        // boundary: a wake the Agent is owed (ticket 25), a background Job
        // that ended since the last turn (ticket 24) or a human message
        // (ticket 12) is delivered here — none of them is a nudge or counts as
        // one. A Job the Agent started in this very turn is not one of them:
        // its completion arrives at a later boundary, or the Job is still
        // running.
        const boundary = this.#boundaryStep(running, agent);
        if (boundary !== null) {
          step = boundary;
          continue;
        }
        const nudges = nudgesSinceProgress(agent.entries.slice(nudgesFrom));
        const stuck =
          requests >= this.#maxPhaseRequests
            ? tooManyRequests(agent.slot, requests)
            : outcome.reason !== "request-cap" && nudges >= MAX_NUDGES
              ? `${agent.slot} ended ${nudges + 1} turns without calling a control tool (legal control tools: ${legal.join(", ")})`
              : null;
        if (stuck !== null) {
          // A Subagent's parent decides what to do about it; the Session's own
          // Agents have nobody above them but the Operator.
          if (spec.scopeId !== null) throw new Error(stuck);
          await this.#pauseUntilResumed(running, agent, "agent_stuck", stuck);
          nudgesFrom = agent.entries.length;
          requests = 0;
          // The Operator may have answered with a message: it goes first.
          const owed = this.#boundaryStep(running, agent);
          if (owed !== null) {
            step = owed;
            continue;
          }
        }
        if (outcome.reason === "request-cap") {
          // Cut off in the middle of its work: nothing is wrong, it carries on.
          step = { kind: "continue" };
          continue;
        }
        this.#log(`session ${running.id}: nudging ${agent.slot} (its turn ended without a control tool)`);
        step = { kind: "send", text: nudgeMessage(status, legal), purpose: "nudge" };
      }
    } finally {
      running.active = null;
      const current = this.#store.getAgent(running.id, agent.slot);
      if (!running.closed && !running.aborted && current !== null && isBusyStatus(current.status)) {
        this.#store.setAgentStatus(running.id, agent.slot, "idle");
      }
      // The turn is over: the Agent is idle again and its Container's grace
      // period starts (ticket 12).
      this.#setAgentIdle(running, agent, true);
    }

    state.handoff = null;
    state.activeSlot = null;
    state.legal = [];
    // The loop leaves only through the `break` that records the handoff, so
    // `recorded` is always a handoff here.
    this.#log(`session ${running.id}: ${agent.slot} called ${(recorded as Handoff).tool}`);
    return recorded as Handoff;
  }

  #setStatus(running: RunningSession, status: string, error: string | null = null): void {
    this.#store.setSessionStatus(running.id, status, error);
    if (isTerminalStatus(status)) this.#store.setSessionPaused(running.id, false);
  }

  #fail(running: RunningSession, message: string): void {
    // The Session's `error` is stored and served by the API: a Secret's value
    // must not reach it, whatever an exception message happened to carry.
    const safe = this.#secrets.redactAll(message);
    this.#setStatus(running, "failed", safe);
    this.#log(`session ${running.id}: failed: ${safe}`);
    this.#notifyForTransition(running.id, "session_failed", { reason: safe });
  }

  /**
   * Raise the notification for a Session's transition (ticket 15): "Final
   * approval needed", "Session finished" or "Session failed", deduplicated by
   * `kind:sessionId` so a restart that replays the transition never sends a
   * second email. The email goes to exactly the Session's recipients, with the
   * summary and the accepted result inline; nothing here can fail the run.
   */
  #notifyForTransition(
    sessionId: string,
    kind: "final_approval_needed" | "session_finished" | "session_failed",
    extra: { result?: AcceptedResult | null; reason?: string | null; lookUpResult?: boolean } = {},
  ): void {
    const input: RaiseNotificationInput = {
      kind,
      sessionId,
      dedupeKey: `${kind}:${sessionId}`,
      ...(extra.result === undefined || extra.result === null ? {} : { result: extra.result }),
      ...(extra.reason === undefined || extra.reason === null ? {} : { reason: extra.reason }),
      ...(extra.lookUpResult === true ? { lookUpResult: true } : {}),
    };
    this.#notify(input);
  }
}
