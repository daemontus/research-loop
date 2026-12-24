/**
 * Opening an Agent: its Container, tools, system prompt, model and compaction, and recording what its requests cost.
 */
import fs from "node:fs";
import path from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { type Message, clampThinkingLevel, normalizeContext } from "@earendil-works/pi-ai";
import { createCompactionProvider } from "../compaction/provider.ts";
import { CompactionRegistry, truncationEntry } from "../compaction/registry.ts";
import { contextBudgetFor } from "../compaction/tokens.ts";
import type { CompactionModelRequest, CompactionModelResponse, CompactionProvider } from "../compaction/types.ts";
import { resolveLimits } from "../container/limits.ts";
import { ManagedContainer } from "../container/managed.ts";
import { NESTED_PODMAN_CONFIG } from "../container/podman.ts";
import type { Container, ContainerRuntime, EnvironmentImage } from "../container/types.ts";
import type { FactoryEventSink } from "../daemon/events.ts";
import type { AgentRow, CompactionRow, FactoryStore, JobRow, SessionRow, UsageRow } from "../daemon/store.ts";
import { type HarnessHelpers, nestedPodmanConfigFile, prepareHarnessHelpers } from "../environments/harness-helpers.ts";
import { errorMessage } from "../errors.ts";
import { resolveModel } from "../models/model.ts";
import type { AgentHooks } from "../providers/limits.ts";
import { ProviderService } from "../providers/service.ts";
import { isFailedTurn } from "../runtime/pi-agent-runtime.ts";
import type { AgentConversation, AgentRuntime, ResolvedModel } from "../runtime/types.ts";
import type { AgentRole, Environment, Job, ResolvedSlotBinding, Session, TranscriptEntry } from "../schema.ts";
import { containerWithSecretEnv, secretEnvOf } from "../secrets/exec-env.ts";
import { Redactor, type SecretValue } from "../secrets/redact.ts";
import { SecretsService } from "../secrets/service.ts";
import { SettingsService } from "../settings.ts";
import { sessionSkillsDir } from "../skills/service.ts";
import type { SkillListing } from "../skills/skill-files.ts";
import { makeGenericTools } from "../tools/generic.ts";
import { type JobToolAgent, makeJobTools } from "../tools/jobs.ts";
import { TranscriptWriter, transcriptPath } from "../transcripts/transcript.ts";
import { type TokenCounts, tokenCountsOf, tokenTotal } from "../usage/cost.ts";
import type { RegisteredWorkflow } from "../workflows/registry.ts";
import type { SlotSpec, WorkflowHost } from "../workflows/types.ts";
import { SessionCaches, ensureCacheMountPoints } from "./caches.ts";
import {
  type ControlToolSeat,
  type SleepPreparation,
  bindControlTools,
  newControlState,
  offeredControlTools,
} from "./control-tools.ts";
import { systemPromptFor } from "./environment-prompt.ts";
import { replayedEntries } from "./handoff-replay.ts";
import { renderHandoffState } from "./handoff-state.ts";
import { IdleMonitor } from "./idle.ts";
import { resolveCompactionModel } from "./launch-plan.ts";
import { interruptedToolResult, openToolCalls, systemPromptOf } from "./phase.ts";
import type { AgentRun, RunningSession } from "./running.ts";
import {
  ANSWER_WAIT,
  ASK_TOOL_NAME,
  type QuestionText,
  SHARE_APPROACH_TOOL_NAME,
  askControlTool,
  askedText,
  parseApproach,
  parseQuestion,
  shareApproachControlTool,
} from "./ask.ts";
import { type WaitRequest, parseWaitArgs, planWait, waitAcceptedText, waitControlTool } from "./wait.ts";
import { watchControlTool } from "./watch.ts";

/**
 * The `CompactionModel` handle of a resolved model (ticket 26): one
 * `complete()` call is one model request of the compaction model, answered with
 * its text and the token counts it reported. A request that fails or is aborted
 * throws, which the compaction provider treats as a failed compaction (the
 * request then goes out uncompacted).
 */
export function compactionModelHandle(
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

/** A list of skill names without duplicates, in order. */
export function uniqueSkills(names: readonly string[]): string[] {
  const out: string[] = [];
  for (const name of names) if (!out.includes(name)) out.push(name);
  return out;
}

/**
 * The skills one Slot's Agent is told about: the ones its binding gives it,
 * plus any the Session gained at runtime (a skill no Slot's binding names).
 * Another Slot's default skills are not this Slot's.
 */
export function slotSkillListing(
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

/** What one Agent is opened with. */
export interface OpenAgentInput {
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
}

/** What AgentOpener asks of the Factory. */
export interface AgentOpenerHost {
  sessionOf(row: SessionRow): Session;
  recordUsage(
    input: { requestKey: string; sessionId?: string | null; agentId?: string | null; slot?: string | null; providerId: string; modelId: string; tokens: TokenCounts;  at?: string; },
  ): { recorded: boolean; row: UsageRow } | null;
  publishCompaction(row: CompactionRow): void;
  publishJob(row: JobRow): void;
  interruptAgentJobs(sessionId: string, slot: string, why: string): void;
  jobToolAgent(running: RunningSession, slot: string, container: Container, slotOverlay: string): JobToolAgent;
  startedJobText(job: Job): string;
  hopelessWait(running: RunningSession, slot: string, request: WaitRequest): string | null;
  bindWatch(running: RunningSession, slot: string, params: Record<string, unknown>): Promise<SleepPreparation>;
  sessionChanged(sessionId: string): void;
  messageWaits(running: RunningSession, slot: string): boolean;
  /** An Agent is blocked and asks a person. */
  ask(running: RunningSession, slot: string, question: QuestionText): void;
  identityExecEnv(running: RunningSession): Record<string, string> | null;
}

/** What AgentOpener works with: the Factory's own parts. */
export interface AgentOpenerDeps {
  home: string;
  store: FactoryStore;
  env: NodeJS.ProcessEnv;
  runtime: AgentRuntime;
  containers: ContainerRuntime;
  providers: ProviderService;
  log: (line: string) => void;
  settings: SettingsService;
  secrets: SecretsService;
  compactionStrategies: CompactionRegistry;
  events: FactoryEventSink | undefined;
  idle: IdleMonitor;
}

/** Opens the Agents of a Session: everything one needs to run, put together once. */
export class AgentOpener {
  #helpers: HarnessHelpers | null | undefined;
  #nestedConfig: string | null = null;
  readonly #home: string;
  readonly #store: FactoryStore;
  readonly #env: NodeJS.ProcessEnv;
  readonly #runtime: AgentRuntime;
  readonly #containers: ContainerRuntime;
  readonly #providers: ProviderService;
  readonly #log: (line: string) => void;
  readonly #settings: SettingsService;
  readonly #secrets: SecretsService;
  readonly #compactionStrategies: CompactionRegistry;
  readonly #events: FactoryEventSink | undefined;
  readonly #idle: IdleMonitor;
  readonly #host: AgentOpenerHost;

  constructor(deps: AgentOpenerDeps, host: AgentOpenerHost) {
    this.#home = deps.home;
    this.#store = deps.store;
    this.#env = deps.env;
    this.#runtime = deps.runtime;
    this.#containers = deps.containers;
    this.#providers = deps.providers;
    this.#log = deps.log;
    this.#settings = deps.settings;
    this.#secrets = deps.secrets;
    this.#compactionStrategies = deps.compactionStrategies;
    this.#events = deps.events;
    this.#idle = deps.idle;
    this.#host = host;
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
    const result = this.#host.recordUsage({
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
  openAgent(
    running: RunningSession,
    input: OpenAgentInput,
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
          this.#host.interruptAgentJobs(sessionId, slot, "its Container was removed");
        }
        this.#host.sessionChanged(sessionId);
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
      const identityEnv = this.#host.identityExecEnv(running);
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
    const jobAgent = this.#host.jobToolAgent(running, slot, agentToolsContainer, slotSpec.overlay);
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
        return this.#host.startedJobText(job);
      },
    }).filter((tool) => allowed.has(tool.name));
    const toolSeat: ControlToolSeat = {
      role,
      has: { epic: effects.epic.graph() !== null, issue: effects.issue !== null, "git-identity": running.identityId !== null },
    };
    const workflowTools = offeredControlTools(workflow.controlTools, toolSeat);
    const watchTools = offeredControlTools([watchControlTool()], toolSeat);
    // The Session's own Agents may ask a person. A Subagent has its parent.
    const talks = workflow.talksToPeople === true && agentRow.subagentId === null;
    const onIssue = effects.issue !== null && running.identityId !== null;
    const talkTools = talks
      ? offeredControlTools([askControlTool(), ...(onIssue ? [shareApproachControlTool()] : [])], toolSeat)
      : [];
    const tools: AgentTool[] = [
      ...jobTools,
      ...genericTools,
      // The Workflow's own control tools, and `wait` (ticket 25): every Agent
      // of every Role may wait in every state, and a wait never hands anything
      // over. It is bound through the same binder, so the alone-in-turn rule is
      // the control tools' own.
      ...bindControlTools([...workflowTools, waitControlTool(), ...watchTools, ...talkTools], {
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
        prepareSleep: (tool, params) => {
          if (tool === ASK_TOOL_NAME) {
            const asked = parseQuestion(params);
            if (!asked.ok) return { reason: asked.reason };
            this.#host.ask(running, slot, asked.value);
            control.wait = planWait(ANSWER_WAIT);
            return { accepted: askedText(onIssue) };
          }
          const parsed = parseWaitArgs(params);
          if (!parsed.ok) return { reason: parsed.reason };
          const hopeless = this.#host.hopelessWait(running, slot, parsed.request);
          if (hopeless !== null) return { reason: hopeless };
          control.wait = planWait(parsed.request);
          return { accepted: waitAcceptedText(parsed.request) };
        },
        // `watch` (ticket 31): the Binding is the Factory's own business too —
        // it reads the resource, stores the Binding and raises "PR ready for
        // review". The tool hands nothing over and does not end the turn.
        prepareSubscribe: (tool, params) => {
          if (tool !== SHARE_APPROACH_TOOL_NAME) return this.#host.bindWatch(running, slot, params);
          const shared = parseApproach(params);
          if (!shared.ok) return { reason: shared.reason };
          const { understanding, approach, verification } = shared.value;
          this.#store.setSessionApproach(sessionId, {
            understanding: this.#secrets.redactAll(understanding),
            approach: this.#secrets.redactAll(approach),
            verification: this.#secrets.redactAll(verification),
          });
          return { accepted: "Your approach is shown on the issue. Go on with the work." };
        },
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
        ...(talkTools.length === 0
          ? {}
          : {
              ask: {
                reviewer: role === "reviewer",
                approach: talkTools.some((tool) => tool.name === SHARE_APPROACH_TOOL_NAME),
              },
            }),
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
          if (jobRow !== null) this.#host.publishJob(jobRow);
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
      // A person's message, or an event on what the Agent watches, goes in
      // before its next model request.
      interrupt: () => this.#host.messageWaits(running, slot),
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
    this.setAgentIdle(running, agent, true);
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
          this.#host.publishCompaction(stored);
          return stored;
        },
        // The compaction model's usage is an ordinary usage record under a
        // durable key: it rolls up into the Session's cost and counts towards
        // its token budget (tickets 13 and 22) like any other model request.
        recordUsage: (usage) => {
          const written = this.#host.recordUsage({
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
      session: this.#host.sessionOf(row),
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
  pointSandboxAt(agent: AgentRun, host: string, environment: Environment, readOnly = false): void {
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
  setAgentIdle(running: RunningSession, agent: AgentRun, idle: boolean): void {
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
      isIdle: () => agent.idle && !this.hasLiveJobs(running.id, agent.slot),
    });
  }

  /**
   * Start an idle Agent's Container grace period again (ticket 24): the last
   * of its Jobs just ended, so the grace runs from now and its Container is
   * stopped when it runs out — unless the Agent has work again by then.
   */
  rearmIdle(running: RunningSession, agent: AgentRun): void {
    if (running.closed || running.aborted || !agent.idle) return;
    this.#armIdle(running, agent);
  }

  /** `#setAgentIdle` for a Slot, for the hooks that run before the AgentRun is at hand. */
  #setAgentIdleSlot(running: RunningSession, slot: string, idle: boolean): void {
    const agent = running.agents.find((candidate) => candidate.slot === slot);
    if (agent === undefined) return;
    this.setAgentIdle(running, agent, idle);
  }

  /**
   * True while the Agent has a background Job that is still alive (ticket 24):
   * a Container must never be stopped while any of its Agent's Jobs is
   * running. Asked when an idle grace period runs out and again just before
   * the Container is removed, so a Job that started in between is seen too.
   */
  hasLiveJobs(sessionId: string, slot: string): boolean {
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
    if (running.closed || running.aborted || !agent.idle || this.hasLiveJobs(running.id, agent.slot)) return;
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
}
