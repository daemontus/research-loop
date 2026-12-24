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
 * The parts of the work are in modules beside this one, each given what it needs
 * and nothing else: `launch-plan.ts` (what a request comes to), `agent-opener.ts`
 * (everything one Agent runs with), `phase-runner.ts` (its turns until a
 * handoff), `agent-waits.ts`, `agent-jobs.ts`, `subagents.ts`, `retention.ts`,
 * and the shared shapes in `running.ts`, `phase.ts` and `records.ts`. The
 * Bindings and mentions are in `src/github/`.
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
import { AgentDefinitionService } from "../agents/definitions.ts";
import { CompactionRegistry, DEFAULT_COMPACTION_STRATEGY, defaultCompactionRegistry } from "../compaction/registry.ts";
import type { CompactionStrategyEntry } from "../compaction/types.ts";
import { PodmanRuntime, containerName } from "../container/podman.ts";
import type { ContainerRuntime } from "../container/types.ts";
import type { FactoryEventSink } from "../daemon/events.ts";
import type { BindingRow, CompactionRow, FactoryStore, SessionRow, UsageRow } from "../daemon/store.ts";
import { EnvironmentService } from "../environments/service.ts";
import { buildEpic, epicIssueOf, parseEpicLabel } from "../epic/graph.ts";
import { FactoryError, conflict, errorMessage, notFound } from "../errors.ts";
import {
  GITHUB_API_URL_ENV,
  GitHubApiClient,
  GitHubApiError,
  type GitHubIssue,
  parseGitHubRepo,
  parseIssueReference,
} from "../github/api.ts";
import { BindingService } from "../github/bindings.ts";
import { cloneCredentialsFor } from "../github/credential-helper.ts";
import type { EventSource } from "../github/event-source.ts";
import { eventSourceFromEnv } from "../github/fake-event-source.ts";
import { GitIdentitiesService } from "../github/identity.ts";
import { IssueReporter } from "../github/issue-reporter.ts";
import { composeIssuePrompt } from "../github/issue-prompt.ts";
import { type IssueOrigin, clonedBranch, isCloneOf, sessionIssueOf } from "../github/issue-session.ts";
import { MentionHandler } from "../github/mention-handler.ts";
import { type AccessProblem, PollingEventSource } from "../github/poller.ts";
import { accessProblemText, checkGitIdentity, githubStatus } from "../github/status.ts";
import { isAllowlisted } from "../github/watch.ts";
import { jobFiles, readExitCode } from "../jobs/jobs.ts";
import { JobWatcher } from "../jobs/watcher.ts";
import { parseModelSpec } from "../models/model.ts";
import { type AcceptedResult, sessionTitleOf } from "../notifications/content.ts";
import type { MailTransport } from "../notifications/mail.ts";
import { normalizeEmailRecipients } from "../notifications/recipients.ts";
import { NotificationService, type RaiseNotificationInput } from "../notifications/service.ts";
import { ProjectsService } from "../projects/service.ts";
import { ProviderService } from "../providers/service.ts";
import { PiAgentRuntime } from "../runtime/pi-agent-runtime.ts";
import type { AgentRuntime } from "../runtime/types.ts";
import { removeTree } from "../sandbox/fuse.ts";
import { cleanupOrphanViews } from "../sandbox/orphans.ts";
import {
  type SandboxStore,
  createSandbox,
  createSandboxAsync,
  openSandbox,
  sandboxStoreRoot,
  storeFilePath,
} from "../sandbox/store.ts";
import { type ExportResult, SandboxError } from "../sandbox/types.ts";
import {
  type AgentSummary,
  type Binding,
  type Compaction,
  type CompactionStrategyListResponse,
  DEFAULT_GITHUB_HOST,
  type Epic,
  type GitHazardReport,
  type GitHubStatusResponse,
  type GitIdentityCheck,
  type HumanMessage,
  type HumanMessageOrigin,
  type InboxDismissResponse,
  type InboxResponse,
  type Job,
  type LaunchSessionRequest,
  type Mention,
  type Notification,
  type OwnerNotice,
  type PurgeResponse,
  type ResolvedSlotBinding,
  SMTP_PASSWORD_SECRET,
  type SandboxSourceSpec,
  type Session,
  type SessionIssue,
  type SessionStatus,
  type SessionStorage,
  type SlotBindings,
  type StorageReport,
  type Tombstone,
  type TranscriptPage,
  type UsageReport,
} from "../schema.ts";
import { SecretFile } from "../secrets/secrets-file.ts";
import { SecretsService } from "../secrets/service.ts";
import { SettingsService } from "../settings.ts";
import { SetupService } from "../setup/service.ts";
import { GITHUB_SKILL_NAME, SkillsService, sessionSkillsDir, sweepSessionSkillDirs } from "../skills/service.ts";
import { isValidSkillName } from "../skills/skill-files.ts";
import {
  DEFAULT_DISK_GUARD_INTERVAL_MS,
  DiskGuard,
  type FreeSpaceProbe,
  statfsProbe,
  testDiskGuardCap,
} from "../storage/disk.ts";
import { StorageService } from "../storage/service.ts";
import {
  DEFAULT_TRANSCRIPT_PAGE,
  MAX_TRANSCRIPT_PAGE,
  readTranscript,
  transcriptPath,
} from "../transcripts/transcript.ts";
import { UploadStore } from "../uploads.ts";
import { type TokenCounts, effectiveRates, emptyUsageTotals, estimateCostMicros, tokenTotal } from "../usage/cost.ts";
import {
  MAX_PHASE_REQUESTS,
  type PhaseRequest,
  type ReviewRejectionBlock,
  type WorkflowEngineHost,
  effectiveSlot,
  runWorkflow,
} from "../workflows/engine.ts";
import { parseIssueStarts } from "../workflows/epic-start.ts";
import { MULTI_TASK_WORKFLOW } from "../workflows/multi-task.ts";
import { ONE_SHOT_WORKFLOW } from "../workflows/one-shot.ts";
import { PLANNER_WORKFLOW } from "../workflows/planner.ts";
import { type RegisteredWorkflow, WorkflowRegistry } from "../workflows/registry.ts";
import type { EpicHost, SkillProposal, WorkflowHost } from "../workflows/types.ts";
import { AgentJobs, waitAtMost } from "./agent-jobs.ts";
import { AgentOpener, slotSkillListing, uniqueSkills } from "./agent-opener.ts";
import { AgentWaits } from "./agent-waits.ts";
import type { QuestionText } from "./ask.ts";
import { EventBus } from "./bus.ts";
import { SessionCaches, derivedPathsOf } from "./caches.ts";
import type { SleepPreparation } from "./control-tools.ts";
import { SessionGate } from "./gate.ts";
import { toHumanMessage } from "./human.ts";
import { IdleMonitor } from "./idle.ts";
import { LaunchPlanner, invalid, sourceError } from "./launch-plan.ts";
import { resolveSessionLimits, resolveTokenBudget, reviewRejectionLimitMessage } from "./limits.ts";
import { PhaseRunner } from "./phase-runner.ts";
import {
  isBusyStatus,
  isTerminalStatus,
  limitsSummary,
  toAgentSummary,
  toSession,
  toWorkflowBinding,
} from "./records.ts";
import { SessionRetention } from "./retention.ts";
import {
  type RunScope,
  type RunningSession,
  type RunningSlot,
  SessionAborted,
  SessionClosed,
  agentKeyOf,
  agentKeyProblem,
  newRunScope,
  scopedNameOf,
} from "./running.ts";
import { Subagents } from "./subagents.ts";

/** Most entries one transcript page returns (re-exported from the transcript pager). */
export { MAX_TRANSCRIPT_PAGE, DEFAULT_TRANSCRIPT_PAGE };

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
  /** The delays before a mention that met a passing error is tried again (a test shortens them). */
  mentionRetryDelaysMs?: readonly number[];
  /** How long a change of a Session waits before its issue is updated (a test shortens it). */
  issueReportSettleMs?: number;
  /** How often GitHub is polled (default a minute); a test polls more often. */
  githubPollIntervalMs?: number;
  log?: (line: string) => void;
}

function newSessionId(): string {
  return `ses_${crypto.randomBytes(6).toString("hex")}`;
}

function newAgentId(): string {
  return `agt_${crypto.randomBytes(4).toString("hex")}`;
}

/**
 * A Session's **title** (ticket 14): the first non-blank line of its prompt,
 * its runs of whitespace squashed to one space, at most 120 characters. There
 * is no title field on a Session yet, so this is what a Tombstone reports and
 * what the Dashboard shows for a Session that has no prompt to show. The one
 * implementation lives in `src/notifications/content.ts` (ticket 15).
 */
export { sessionTitleOf };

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

/** Every Cache path any Slot's Environment declares, as the Sandbox store's derived paths. */
function derivedPathsForSlots(slots: Map<string, RunningSlot>): string[] {
  const paths = new Set<string>();
  for (const slot of slots.values()) {
    for (const derived of derivedPathsOf(slot.environment)) paths.add(derived);
  }
  return [...paths];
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
  #bindings: BindingService;
  #mentions: MentionHandler;
  /** Absent only while the Factory is being put together. */
  #reporter: IssueReporter | undefined;
  /** Where GitHub events come from (ticket 31): the polling source, or a test's fake one. */
  #eventSource: EventSource;
  #workflows: WorkflowRegistry;
  /** The Compaction strategies a Slot may name (ticket 26): `truncation`, plus any a test registered. */
  #compactionStrategies: CompactionRegistry;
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
  /** How many model requests one phase may make before the Operator is asked (`MAX_PHASE_REQUESTS`). */
  #maxPhaseRequests: number;

  /** The background Jobs of its Agents. */
  #agentJobs: AgentJobs;
  /** The Agents that wait for an event. */
  #waits: AgentWaits;
  /** What a launch request comes to. */
  #planner: LaunchPlanner;
  /** Disk use, archiving and deletion. */
  #retention: SessionRetention;
  /** The child runs of its Sessions. */
  #subagents: Subagents;
  /** Opens Agents and accounts for their requests. */
  #opener: AgentOpener;
  /** Runs the phases of a Session. */
  #phases: PhaseRunner;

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
    // Every store write that changes a Session or one of its Agents becomes a
    // live event for the Dashboard's WebSocket subscribers (ticket 11), and may
    // change what its issue says.
    this.#store.setChangeListener((sessionId) => {
      this.#sessionChanged(sessionId);
      this.#reporter?.changed(sessionId);
    });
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
      onBelow: () => this.#retention.pauseAllForDiskGuard(),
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
      containerRunning: async (name: string): Promise<boolean> =>
        this.#containers.containerRunning === undefined ? true : await this.#containers.containerRunning(name),
      onExit: (job, exitCode) => {
        this.#agentJobs.jobEnded(job, exitCode);
      },
      onLost: (job) => {
        this.#agentJobs.jobLost(job);
      },
      log: this.#log,
    });
    // The event bus (ticket 25): every wait of every Agent of this Factory
    // listens here, and the timers of the waits are the bus's own (cancellable,
    // and unref'd so a wait pending for days never keeps the daemon alive).
    this.#bus = new EventBus({ log: this.#log });
    this.#bus.subscribe((event) => this.#waits.onWaitEvent(event));
    // GitHub: the Bindings, the mentions, and the events that reach both. In
    // production they are polled; a test hands in the fake source.
    this.#bindings = new BindingService({
      store: this.#store,
      github: this.#github,
      identities: this.#identities,
      projects: this.#projects,
      secrets: this.#secrets,
      publish: (event) => this.#bus.publish(event),
      notify: (input) => {
        this.#notify(input);
      },
      log: this.#log,
    });
    this.#reporter = new IssueReporter(
      {
        store: this.#store,
        github: this.#github,
        identities: this.#identities,
        secrets: this.#secrets,
        reports: (session) => this.#workflows.get(session.workflow)?.talksToPeople === true,
        log: this.#log,
      },
      options.issueReportSettleMs === undefined ? {} : { settleMs: options.issueReportSettleMs },
    );
    this.#mentions = new MentionHandler(
      {
        store: this.#store,
        github: this.#github,
        identities: this.#identities,
        projects: this.#projects,
        workflows: this.#workflows,
        secrets: this.#secrets,
        bindings: this.#bindings,
        launch: (request, origin) => this.launch(request, origin),
        abort: (sessionId) => this.abort(sessionId),
        issueBound: (sessionId) => {
          const running = this.#running.get(sessionId);
          if (running !== undefined) this.#subagents.issueToDeliverer(running);
        },
        sendMessage: (sessionId, agent, text) => this.sendHumanMessage(sessionId, agent, text, { origin: "github" }).id,
        log: this.#log,
      },
      options.mentionRetryDelaysMs === undefined ? {} : { retryDelaysMs: options.mentionRetryDelaysMs },
    );
    this.#bindings.setMentionSink(this.#mentions);
    this.#agentJobs = new AgentJobs(
      {
        home: this.#home,
        store: this.#store,
        log: this.#log,
        running: this.#running,
        secrets: this.#secrets,
        events: this.#events,
        jobs: this.#jobs,
        bus: this.#bus,
      },
      {
        requireAgentKey: (...args) => this.#requireAgentKey(...args),
        requireSession: (...args) => this.#requireSession(...args),
        checkStopped: (...args) => this.#checkStopped(...args),
        rearmIdle: (...args) => this.#opener.rearmIdle(...args),
      },
    );
    this.#waits = new AgentWaits(
      {
        store: this.#store,
        log: this.#log,
        running: this.#running,
        bus: this.#bus,
      },
      {
        pendingJobNotice: (...args) => this.#agentJobs.pendingJobNotice(...args),
        jobNoticeText: (...args) => this.#agentJobs.jobNoticeText(...args),
        boundaryStep: (...args) => this.#phases.boundaryStep(...args),
        checkStopped: (...args) => this.#checkStopped(...args),
        setAgentIdle: (...args) => this.#opener.setAgentIdle(...args),
      },
    );
    this.#planner = new LaunchPlanner(
      {
        store: this.#store,
        env: this.#env,
        containers: this.#containers,
        providers: this.#providers,
        uploads: this.#uploads,
        environments: this.#environments,
        skills: this.#skills,
        definitions: this.#definitions,
        identities: this.#identities,
        github: this.#github,
        compactionStrategies: this.#compactionStrategies,
      },
    );
    this.#retention = new SessionRetention(
      {
        home: this.#home,
        store: this.#store,
        log: this.#log,
        running: this.#running,
        settings: this.#settings,
        events: this.#events,
        freeSpace: this.#freeSpace,
        diskGuard: this.#diskGuard,
        storage: this.#storage,
      },
      {
        getSession: (...args) => this.getSession(...args),
        requireSession: (...args) => this.#requireSession(...args),
        notify: (...args) => this.#notify(...args),
      },
    );
    this.#subagents = new Subagents(
      {
        home: this.#home,
        store: this.#store,
        log: this.#log,
        secrets: this.#secrets,
        skills: this.#skills,
        projects: this.#projects,
        bindings: this.#bindings,
        workflows: this.#workflows,
        bus: this.#bus,
      },
      {
        definitionBody: (...args) => this.#definitionBody(...args),
        openNotes: (...args) => this.#openNotes(...args),
        scopeEffects: (...args) => this.#scopeEffects(...args),
        childBindings: (...args) => this.#planner.childBindings(...args),
        runPhase: (...args) => this.#phases.runPhase(...args),
        checkStopped: (...args) => this.#checkStopped(...args),
        openAgent: (...args) => this.#opener.openAgent(...args),
        setAgentIdle: (...args) => this.#opener.setAgentIdle(...args),
        hasLiveJobs: (...args) => this.#opener.hasLiveJobs(...args),
      },
    );
    this.#opener = new AgentOpener(
      {
        home: this.#home,
        store: this.#store,
        env: this.#env,
        runtime: this.#runtime,
        containers: this.#containers,
        providers: this.#providers,
        log: this.#log,
        settings: this.#settings,
        secrets: this.#secrets,
        compactionStrategies: this.#compactionStrategies,
        events: this.#events,
        idle: this.#idle,
      },
      {
        sessionOf: (...args) => this.#sessionOf(...args),
        recordUsage: (...args) => this.recordUsage(...args),
        publishCompaction: (...args) => this.#publishCompaction(...args),
        publishJob: (...args) => this.#agentJobs.publishJob(...args),
        interruptAgentJobs: (...args) => this.#agentJobs.interruptAgentJobs(...args),
        jobToolAgent: (...args) => this.#agentJobs.jobToolAgent(...args),
        startedJobText: (...args) => this.#agentJobs.startedJobText(...args),
        hopelessWait: (...args) => this.#waits.hopelessWait(...args),
        bindWatch: (...args) => this.#bindWatch(...args),
        sessionChanged: (...args) => this.#sessionChanged(...args),
        messageWaits: (...args) => this.#phases.messageWaits(...args),
        ask: (...args) => this.#ask(...args),
        identityExecEnv: (...args) => this.#identityExecEnv(...args),
      },
    );
    this.#phases = new PhaseRunner(
      {
        store: this.#store,
        log: this.#log,
        secrets: this.#secrets,
        maxPhaseRequests: this.#maxPhaseRequests,
      },
      {
        notify: (...args) => this.#notify(...args),
        pendingJobNotice: (...args) => this.#agentJobs.pendingJobNotice(...args),
        jobNoticeText: (...args) => this.#agentJobs.jobNoticeText(...args),
        pendingWaitWake: (...args) => this.#waits.pendingWaitWake(...args),
        putToWait: (...args) => this.#waits.putToWait(...args),
        waitOfPhase: (...args) => this.#waits.waitOfPhase(...args),
        updateSubagent: (...args) => this.#subagents.updateSubagent(...args),
        checkStopped: (...args) => this.#checkStopped(...args),
        pointSandboxAt: (...args) => this.#opener.pointSandboxAt(...args),
        setAgentIdle: (...args) => this.#opener.setAgentIdle(...args),
        setStatus: (...args) => this.#setStatus(...args),
      },
    );
    this.#eventSource =
      options.eventSource ??
      eventSourceFromEnv(this.#env, this.#log) ??
      new PollingEventSource({
        github: this.#github,
        cursors: this.#store,
        targets: () => this.#bindings.targets(),
        mentions: () => this.#mentions.sources(),
        observe: (target, snapshot) => this.#bindings.observe(target, snapshot),
        reopened: (target) => this.#bindings.reopened(target),
        onProblem: (problem) => this.#raiseGitHubAccessNotice(problem),
        ...(options.githubPollIntervalMs === undefined ? {} : { intervalMs: options.githubPollIntervalMs }),
        log: this.#log,
      });
    try {
      void this.#eventSource.start((event) => {
        if (event.kind === "mention") this.#mentions.receive(event);
        else this.#bindings.receive(event);
      });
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
    const over = row.archived || isTerminalStatus(row.status);
    return toSession(row, agents, subagents, this.#store.usageTotalsForSession(row.id), {
      approach: this.#store.sessionReport(row.id).approach,
      questions: over
        ? []
        : this.#store.openQuestions(row.id).map(({ sessionId: _session, commentId: _comment, ...question }) => question),
    });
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
   * the Session is not already paused, and the usage records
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
    // The first reason stands: a raised budget must not end the Operator's own
    // pause. `resume` looks at the budget whatever the reason is.
    if (row.paused) return;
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
   * - an Agent in a phase gets it **before its next model request**: the answer
   *   in progress and its tool calls are finished first, nothing is cut short;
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
    // Whatever it says, it is the answer to what the Agent asked.
    this.#store.closeQuestion(sessionId, slot);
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

  // -- Waits and the event bus (ticket 25) ---------------------------------

  // -- Watching GitHub and Bindings (ticket 31) -----------------------------

  /** `GET /api/bindings`: every Binding, oldest first; one Session's when it names one. */
  bindings(sessionId?: string): Binding[] {
    return this.#bindings.list(sessionId);
  }

  /** `POST /api/bindings`: bind one Agent of a Session exactly as its `watch` control tool would. */
  async createBinding(
    sessionId: string,
    agent: string,
    params: Record<string, unknown>,
  ): Promise<{ binding: Binding; created: boolean }> {
    return await this.#bindings.create(sessionId, agent, params);
  }

  /** `GET /api/mentions`: the mentions of the bot, newest first. */
  mentionList(options: { sessionId?: string; limit?: number } = {}): Mention[] {
    return this.#mentions.list(options);
  }

  /** `GET /api/github/status`: what is read on GitHub, per Git identity. */
  githubStatus(): GitHubStatusResponse {
    return githubStatus(this.#eventSource, this.#identities.list());
  }

  /** `POST /api/git-identities/{id}/check`: ask GitHub whether an identity works, in a Project when one is named. */
  async checkGitIdentity(id: string, projectId?: string): Promise<GitIdentityCheck> {
    const project = projectId === undefined ? null : this.#projects.get(projectId);
    const { id: identityId } = this.#identities.get(id);
    const resolved = this.#identities.resolve(identityId);
    if (resolved === null) throw notFound(`no Git identity named ${JSON.stringify(id)}`);
    return await checkGitIdentity(this.#github, resolved, project);
  }

  /** GitHub keeps refusing a token or a repository: the Owner is told, once per streak. */
  #raiseGitHubAccessNotice(problem: AccessProblem): void {
    this.#notify({
      kind: "github_access",
      dedupeKey: `github_access:${problem.identity.id}:${problem.repository ?? ""}:${problem.since}`,
      sessionId: null,
      detail: accessProblemText(problem),
    });
  }

  /** `watch`'s handler: a refusal is the same `Correction:` an illegal control tool call gets, and stores nothing. */
  async #bindWatch(running: RunningSession, slot: string, params: Record<string, unknown>): Promise<SleepPreparation> {
    const outcome = await this.#bindings.bind(running.id, slot, params);
    return outcome.ok ? { accepted: outcome.text } : { reason: outcome.message };
  }

  /** An Agent is blocked: its question goes to the inbox, the Session's recipients and its issue. */
  #ask(running: RunningSession, slot: string, text: QuestionText): void {
    const redact = (value: string): string => this.#secrets.redactAll(value);
    const question = this.#store.askQuestion(running.id, slot, {
      problem: redact(text.problem),
      tried: redact(text.tried),
      options: text.options.map(redact),
      question: redact(text.question),
    });
    this.#log(`session ${running.id}: the ${slot} asks a person (${question.id})`);
    const options = question.options.map((option, index) => `\n${String(index + 1)}. ${option}`).join("");
    this.#notify({
      kind: "question_asked",
      dedupeKey: `question_asked:${question.id}`,
      sessionId: running.id,
      detail:
        `The ${slot} asks: ${question.question}\n\nWhat is in the way: ${question.problem}\n\n` +
        `What it tried: ${question.tried}${options === "" ? "" : `\n\nOptions it sees:${options}`}`,
    });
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
   * author asked for, and the issue itself is fetched beside it. The Session and
   * the link of that mention (`origin.mentionKey`) to it are stored in one write.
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
    const resolvedIdentity = identityRef === null ? null : this.#planner.requireIdentity(identityRef);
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
    const { bindings, slots } = await this.#planner.resolveBindings(workflow, effective, options, model);
    // The Tiers defined at launch (ticket 20): their names, binding keys and
    // what the bindings name are checked before anything is created too.
    const tiers = await this.#planner.resolveTiers(request.tiers ?? []);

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
      const text = await this.#planner.fetchIssue(issueReference, resolvedIdentity);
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
          source: this.#planner.sandboxSourceOf(source),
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
        ...(origin?.mentionKey === undefined ? {} : { mentionKey: origin.mentionKey }),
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

  /** Turn the API's source into the store's: an archive names an upload, the store a file. */

  /** The environment a Session's tool exec gets from its Git identity (ticket 30); null without one. */
  #identityExecEnv(running: RunningSession): Record<string, string> | null {
    if (running.identityId === null) return null;
    const resolved = this.#identities.resolve(running.identityId);
    if (resolved === null) return null;
    return this.#identities.execEnv(resolved);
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
    this.#mentions.hold();
    try {
      await this.#recoverSessions();
    } finally {
      this.#mentions.resume();
      this.#reporter?.start();
    }
  }

  async #recoverSessions(): Promise<void> {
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
        this.#agentJobs.jobEnded(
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
            this.#containers.containerRunning === undefined ? false : await this.#containers.containerRunning(container);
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
      const ended = this.#agentJobs.finishJob(job, "interrupted", null);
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
      const bindings = row.bindings.length > 0 ? row.bindings : this.#planner.fallbackBindings(row, workflow);
      let slots: Map<string, RunningSlot>;
      try {
        slots = await this.#planner.resumeSlots(workflow, bindings);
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
    this.#endSession(row.id, "failed", safe);
    this.#skills.removeSessionSkills(row.id);
    // A Container the last daemon kept for a running Job (ticket 24) is not
    // kept for a Session that cannot resume: the Job's process goes with it.
    this.#agentJobs.interruptSessionJobs(row.id, "its Session could not be resumed");
    void this.#containers.removeSessionContainers(row.id).catch((error: unknown) => {
      this.#log(`session ${row.id}: could not remove its Containers: ${errorMessage(error)}`);
    });
    // A Session that cannot be resumed has failed: its recipients are told
    // (ticket 15), once, like any other failure.
    this.#notifyForTransition(row.id, "session_failed", { reason: safe, lookUpResult: true });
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
    // Whatever it was paused for, a Session that has used up its token budget
    // stays paused until the budget is raised: resuming it would make one more
    // model request past the budget (ticket 22).
    if (row.tokenBudget !== null) {
      const used = this.#store.usageTotalsForSession(sessionId).tokens.total;
      if (used >= row.tokenBudget) {
        // The Operator is done with the first reason: only the budget holds the
        // Session now, so raising it lets the work go on.
        if (row.pauseReason !== "token_budget") this.#store.setSessionPaused(sessionId, true, "token_budget");
        throw conflict(
          "invalid_state",
          `the Session ${sessionId} has used up its token budget (${used} of ${row.tokenBudget} tokens used): ` +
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
      this.#subagents.abortStoredSubagents(sessionId);
      this.#endSession(sessionId, "aborted", null);
      return this.getSession(sessionId);
    }
    running.aborted = true;
    running.gate.abort();
    running.wake?.();
    running.active?.abort();
    // A waiting Agent is released by the abort: no wait and no timer of this
    // Session outlives it (ticket 25).
    this.#waits.releaseSleepers(running);
    this.#store.clearSessionWaits(sessionId);
    await waitAtMost(running.done, 15_000);
    const settled = this.#store.getSession(sessionId);
    if (settled !== null && settled.status !== "aborted") {
      // The run did not settle in time; the Session is over all the same.
      this.#log(`session ${sessionId}: its run did not stop in time; ending it anyway`);
      this.#subagents.abortStoredSubagents(sessionId);
      this.#endSession(sessionId, "aborted", null);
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
      this.#endSession(sessionId, "completed", null);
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
    await this.#mentions.close();
    await this.#reporter?.close();
    const running = [...this.#running.values()];
    for (const session of running) {
      session.closed = true;
      session.gate.close();
      session.wake?.();
      session.active?.abort();
      this.#waits.releaseSleepers(session);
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
          this.#subagents.abortSubagents(running);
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
          this.#opener.openAgent(running, {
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
        this.#waits.releaseSleepers(running);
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
        this.#subagents.abortSubagents(running);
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
        this.#agentJobs.interruptSessionJobs(sessionId, "its Session ended");
      }
      if (!completed) {
        if (running.closed && !running.aborted) {
          // Factory shutdown: keep the Overlay upper directories for the
          // resumed Session; only unmount every view — except the views of a
          // Container that was kept for a running Job.
          const keepViews = new Set<string>();
          if (keepForJobs) {
            for (const agent of running.agents) {
              if (this.#opener.hasLiveJobs(sessionId, agent.slot)) keepViews.add(agent.container.view.sandbox);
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
      limits: this.#subagents.limitsOf(running),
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
          this.#subagents.updateSubagent(running, scope.id, (record) => {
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
        await this.#subagents.integrateOverlay(running, scope, slotId);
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
        else this.#subagents.updateSubagent(running, scope.id, (record) => { record.plan = plan; });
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
      validateSubagentProposal: (params, context) => this.#subagents.validateSubagentProposal(running, scope, params, context),
      runSubagent: async (request) => await this.#subagents.runSubagent(running, scope, request),
      runSubagents: async (requests) => await this.#subagents.runSubagents(running, scope, requests),
      startSubagents: (requests) => this.#subagents.startSubagents(running, scope, requests),
      subagentOutcomes: () => this.#subagents.subagentOutcomes(running, scope),
      runningSubagents: () => this.#subagents.runningSubagents(running, scope),
    };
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
        const handoff = await this.#phases.runPhase(running, scope, agent, request);
        if (scope.id === null) {
          // Work that is handed over needs no answer any more.
          this.#store.closeQuestion(sessionId, agent.slot, handoff.at);
          const tool = workflow.controlTools.find((spec) => spec.name === handoff.tool);
          if (tool?.roles.includes("reviewer") === true) {
            this.#store.setChangesRequested(sessionId, tool.reviewRejection === true);
          }
        }
        return handoff;
      },
      setStatus: (state) => this.#setStatus(running, state),
      awaitFinalApproval: async (_state, result) => {
        // The Operator (and the Session's recipients) are told once per
        // Session: "Final approval needed", with the accepted result inline.
        this.#notifyForTransition(sessionId, "final_approval_needed", { result });
        await this.#phases.awaitFinalApproval(running);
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
      if (options.keepForJobs === true && this.#opener.hasLiveJobs(running.id, agent.slot)) {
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
    this.#agentJobs.interruptSessionJobs(sessionId, "its Session was aborted");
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

  #setStatus(running: RunningSession, status: string, error: string | null = null): void {
    if (!isTerminalStatus(status)) return this.#store.setSessionStatus(running.id, status, error);
    this.#endSession(running.id, status, error);
    this.#store.setSessionPaused(running.id, false);
  }

  /** Record that a Session is over, and take up the mentions that waited for that. */
  #endSession(sessionId: string, status: string, error: string | null): void {
    this.#store.setSessionStatus(sessionId, status, error);
    this.#mentions.reconsider();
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

  /**
   * Every background Job of one Agent of a Session, oldest first (ticket 24).
   * The Dashboard's agent page reads this, and so does the test of a Job that
   * outlived a restart.
   */
  jobs(sessionId: string, slot: string): Job[] {
    return this.#agentJobs.jobs(sessionId, slot);
  }

  /** `GET /api/sessions/{id}/storage`: what one Session uses on disk. */
  sessionStorage(sessionId: string): Promise<SessionStorage> {
    return this.#retention.sessionStorage(sessionId);
  }

  /** `GET /api/storage`: free space, the guard, the data directory and every Session with its Layers. */
  storageReport(): Promise<StorageReport> {
    return this.#retention.storageReport();
  }

  /** `GET /api/tombstones`: every Tombstone, most recently deleted first. */
  tombstones(): Tombstone[] {
    return this.#retention.tombstones();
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
    return this.#retention.sessionHazards(sessionId);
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
    return this.#retention.archiveSession(sessionId);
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
    return this.#retention.deleteSession(sessionId);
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
    return this.#retention.purgeSession(sessionId);
  }
}
