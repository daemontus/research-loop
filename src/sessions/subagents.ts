/**
 * Subagents: validating a proposal, running the child Workflows, and integrating what they made.
 */
import fs from "node:fs";
import path from "node:path";
import type { AgentRow, BindingRow, FactoryStore, SessionRow } from "../daemon/store.ts";
import { FactoryError, errorMessage } from "../errors.ts";
import { parseWatchReference } from "../github/api.ts";
import { BindingService, sameResource } from "../github/bindings.ts";
import { ProjectsService } from "../projects/service.ts";
import { conflictEntries, renderConflictReport } from "../sandbox/conflicts.ts";
import { sandboxStoreRoot } from "../sandbox/store.ts";
import {
  type AgentStatus,
  DEFAULT_GITHUB_HOST,
  type ResolvedSlotBinding,
  type SessionLimits,
  type SessionStatus,
  type Subagent,
} from "../schema.ts";
import { SecretsService } from "../secrets/service.ts";
import { SkillsService } from "../skills/service.ts";
import { type PhaseRequest, type WorkflowEngineHost, effectiveSlot, runWorkflow } from "../workflows/engine.ts";
import { type RegisteredWorkflow, WorkflowRegistry } from "../workflows/registry.ts";
import type { SlotSpec, SubagentOutcome, SubagentRequest, WorkflowHost } from "../workflows/types.ts";
import { type OpenAgentInput, slotSkillListing } from "./agent-opener.ts";
import { EventBus, newWakeId } from "./bus.ts";
import type { Handoff } from "./control-tools.ts";
import { defaultSessionLimits, subagentLimitRefusal } from "./limits.ts";
import { isBusyStatus, isTerminalStatus, toWorkflowBinding } from "./records.ts";
import {
  type AgentRun,
  type RunScope,
  type RunningSession,
  type RunningSlot,
  SessionAborted,
  SessionClosed,
  agentKeyOf,
  agentKeyProblem,
  nestedAgentId,
  newRunScope,
} from "./running.ts";
import { childFinishedWakeText } from "./wait.ts";

/**
 * The outcome a finished Subagent record hands back to its parent orchestrator
 * (ticket 20). `conflictReport` is the both-versions text of a Conflict
 * (ticket 21), read from the Session's data directory by the caller.
 */
export function outcomeOfSubagent(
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
export function conflictReportFile(home: string, sessionId: string, subagentId: string, checkpointId: string): string {
  return path.join(home, "sessions", sessionId, "subagents", subagentId, `conflict-${checkpointId}.md`);
}

/** The Conflict reports of one Subagent, in Checkpoint order, or null when it had no Conflict. */
export function readConflictReport(home: string, sessionId: string, subagentId: string): string | null {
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

/** What Subagents asks of the Factory. */
export interface SubagentsHost {
  definitionBody(id: string): string | null;
  openNotes(running: RunningSession, scopeId: string | null, name: string): string | undefined;
  scopeEffects(running: RunningSession, scope: RunScope): WorkflowHost;
  childBindings(
    row: SessionRow,
    workflow: RegisteredWorkflow,
    tierName: string | null,
  ): { bindings: ResolvedSlotBinding[]; slots: Map<string, RunningSlot> };
  runPhase(running: RunningSession, scope: RunScope, agent: AgentRun, request: PhaseRequest): Promise<Handoff>;
  checkStopped(running: RunningSession): void;
  openAgent(
    running: RunningSession,
    input: OpenAgentInput,
  ): AgentRun;
  setAgentIdle(running: RunningSession, agent: AgentRun, idle: boolean): void;
  hasLiveJobs(sessionId: string, slot: string): boolean;
}

/** What Subagents works with: the Factory's own parts. */
export interface SubagentsDeps {
  home: string;
  store: FactoryStore;
  log: (line: string) => void;
  secrets: SecretsService;
  skills: SkillsService;
  projects: ProjectsService;
  bindings: BindingService;
  workflows: WorkflowRegistry;
  bus: EventBus;
}

/** Runs the Subagents of a Session (tickets 20-23). */
export class Subagents {
  readonly #home: string;
  readonly #store: FactoryStore;
  readonly #log: (line: string) => void;
  readonly #secrets: SecretsService;
  readonly #skills: SkillsService;
  readonly #projects: ProjectsService;
  readonly #bindings: BindingService;
  readonly #workflows: WorkflowRegistry;
  readonly #bus: EventBus;
  readonly #host: SubagentsHost;

  constructor(deps: SubagentsDeps, host: SubagentsHost) {
    this.#home = deps.home;
    this.#store = deps.store;
    this.#log = deps.log;
    this.#secrets = deps.secrets;
    this.#skills = deps.skills;
    this.#projects = deps.projects;
    this.#bindings = deps.bindings;
    this.#workflows = deps.workflows;
    this.#bus = deps.bus;
    this.#host = host;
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
  abortSubagents(running: RunningSession): void {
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
  abortStoredSubagents(sessionId: string): void {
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
  updateSubagent(running: RunningSession, id: string, mutate: (record: Subagent) => void): void {
    const record = running.subagents.find((entry) => entry.id === id);
    if (record === undefined) return;
    mutate(record);
    record.updatedAt = new Date().toISOString();
    this.#saveSubagents(running);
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
  async integrateOverlay(running: RunningSession, scope: RunScope, slotId: string): Promise<void> {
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
        this.updateSubagent(running, scope.id, (record) => {
          record.integration = "conflict";
          record.conflictPaths = [...new Set([...record.conflictPaths, ...paths])].sort();
        });
        break;
      }
      if (scope.id !== null) {
        this.updateSubagent(running, scope.id, (record) => {
          if (record.integration === "none") record.integration = "applied";
        });
      }
    }
    const agent = scope.agents.get(slotId);
    if (!asIs || agent === undefined || caches === null || caches.empty) return;
    // The accepted Agent's Cache paths serve the Agents after it. A Job still
    // writing there keeps them its own.
    if (this.#host.hasLiveJobs(sessionId, agent.slot)) return;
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
        this.#host.checkStopped(running);
        await this.integrateOverlay(running, scope, slotId);
      }
    }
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
  validateSubagentProposal(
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
      this.#host.childBindings(row, workflow, tierName);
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
  limitsOf(running: RunningSession): SessionLimits {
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
  async runSubagent(
    running: RunningSession,
    parentScope: RunScope,
    request: SubagentRequest,
  ): Promise<SubagentOutcome> {
    const [outcome] = await this.runSubagents(running, parentScope, [request]);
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
  async runSubagents(
    running: RunningSession,
    parentScope: RunScope,
    requests: readonly SubagentRequest[],
  ): Promise<SubagentOutcome[]> {
    this.#host.checkStopped(running);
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
  startSubagents(running: RunningSession, parentScope: RunScope, requests: readonly SubagentRequest[]): string[] {
    this.#host.checkStopped(running);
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
    const task: Promise<unknown> = this.runSubagents(running, parentScope, requests)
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
  subagentOutcomes(running: RunningSession, scope: RunScope): SubagentOutcome[] {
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
  runningSubagents(running: RunningSession, scope: RunScope): string[] {
    return [...running.background.values()].filter((batch) => batch.parent === scope.id).flatMap((batch) => batch.ids);
  }

  /**
   * Make an Agent the one that answers for the issue a run stands for: while a
   * Subagent delivers it, the orchestrator has no phase, and nothing written on
   * the issue would be read.
   */
  #giveIssueTo(running: RunningSession, scope: RunScope, agentKey: string): void {
    const issue = scope.issue;
    if (issue === null) return;
    const binding = this.#store.getBindingByResource(DEFAULT_GITHUB_HOST, issue.owner, issue.repo, "issue", issue.number);
    if (binding === null || binding.sessionId !== running.id || binding.agent === agentKey) return;
    if (this.#store.getBindingForAgent(running.id, agentKey, "issue") !== null) return;
    this.#store.handOverBinding(binding.id, agentKey);
    this.#log(`session ${running.id}: the Binding ${binding.id} to ${binding.url} is now the ${agentKey}'s`);
  }

  /** Give the Session's issue to the Subagent that delivers it now, if one does: its Binding may be younger. */
  issueToDeliverer(running: RunningSession): void {
    for (const scope of running.scopes.values()) {
      const record = running.subagents.find((entry) => entry.id === scope.id);
      if (!scope.delivers || record === undefined || isTerminalStatus(record.status)) continue;
      const worker = scope.workflow.slots.find((slot) => slot.role === "worker");
      if (worker !== undefined) this.#giveIssueTo(running, scope, agentKeyOf(scope.id, worker.id));
    }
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
    this.#host.checkStopped(running);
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
    const delivers =
      parentScope.issue !== null && request.issue !== undefined && request.issue.url === parentScope.issue.url;
    // The issue goes back to the Agent a Session started for it is bound as.
    const parentSlot = parentScope.workflow.slots[0]?.id;
    const giveIssueBack = (): void => {
      if (delivers && parentSlot !== undefined) {
        this.#giveIssueTo(running, parentScope, agentKeyOf(parentScope.id, parentSlot));
      }
    };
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
      if (terminal && !integrationLost) return giveIssueBack();
    }
    const brief = request.brief;
    const tierName = request.tier === undefined || request.tier === "" ? null : request.tier;
    const { bindings, slots } = this.#host.childBindings(row, childWorkflow, tierName);
    // A child that stands for a GitHub issue (ticket 33: an epic's issue
    // worker): its worker Agent is **bound to the issue** before its run
    // starts, through the one `BindingService.bind` path `watch` uses, so the store's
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
          const same = held !== null && sameResource(held, reference);
          if (!same) {
            const outcome = await this.#bindings.bind(sessionId, agentKey, {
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
      this.updateSubagent(running, id, (record) => {
        record.status = "failed";
        record.error = this.#secrets.redactAll(bindingFailure);
      });
      this.#log(`session ${sessionId}: Subagent ${id} failed: ${bindingFailure}`);
      return;
    }
    const scope = newRunScope(id, childWorkflow, slots, childWorkflow.initialData(), brief, request.issue ?? null);
    scope.delivers = delivers;
    running.scopes.set(id, scope);
    const effects = this.#host.scopeEffects(running, scope);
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
      const notesHost = slot.notes === undefined ? undefined : this.#host.openNotes(running, id, slot.notes);
      scope.agents.set(
        slot.id,
        this.#host.openAgent(running, {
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
          definitionBody: this.#host.definitionBody(slotRun.binding.definition),
          skillsListing: slotSkillListing(slotRun.binding, bindings, sessionSkills),
        }),
      );
    }
    this.issueToDeliverer(running);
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
        return await this.#host.runPhase(running, scope, agent, req);
      },
      setStatus: (state) => {
        this.updateSubagent(running, id, (record) => {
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
      this.#host.checkStopped(running);
      if (result.outcome === "completed") {
        const report = childWorkflow.result?.(result.data) ?? null;
        const verdict = childWorkflow.verdict?.(result.data) ?? null;
        this.updateSubagent(running, id, (record) => {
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
        this.updateSubagent(running, id, (record) => {
          record.status = "failed";
          record.error = message;
        });
        this.#log(`session ${sessionId}: Subagent ${id} failed: ${message}`);
      } else {
        this.updateSubagent(running, id, (record) => {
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
      this.updateSubagent(running, id, (record) => {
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
      this.#host.setAgentIdle(running, agent, true);
    }
    giveIssueBack();
  }
}
