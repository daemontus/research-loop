/**
 * The Factory's Session manager: launch a Session, run its Workflow, report
 * its state and its Agents' transcripts, take the Operator's Final approval.
 *
 * A Session runs in the background of the daemon: `launch` validates
 * everything it can (the model string, the fare of the Environment image),
 * stores the Session and its Agents, and returns at once. The Workflow then
 * drives the Agents through their `AgentRuntime` conversations, keeping the
 * store and the agents' statuses up to date, and removes the Containers when
 * it is done.
 *
 * The Workflow of this ticket is one-shot (see `one-shot.ts`); the shape here
 * — one phase per Agent turn, a control handoff that moves the state machine
 * on, a nudge when a turn ends without one — is what ticket 18's generic
 * engine will re-express.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { AgentTool } from "@earendil-works/pi-agent-core";

import { PodmanRuntime } from "../container/podman.ts";
import type { Container, ContainerRuntime, EnvironmentImage } from "../container/types.ts";
import type { AgentRow, FactoryStore, SessionRow } from "../daemon/store.ts";
import { conflict, errorMessage, notFound, FactoryError } from "../errors.ts";
import { resolveModel } from "../models/model.ts";
import { PiAgentRuntime } from "../runtime/pi-agent-runtime.ts";
import type { AgentConversation, AgentRuntime, ResolvedModel } from "../runtime/types.ts";
import type {
  AgentRole,
  AgentStatus,
  AgentSummary,
  LaunchSessionRequest,
  Session,
  SessionStatus,
  TranscriptPage,
  TranscriptPurpose,
  WorkflowName,
} from "../schema.ts";
import { TranscriptWriter, readTranscript, transcriptPath } from "../transcripts/transcript.ts";
import { makeGenericTools } from "../tools/generic.ts";
import { bindControlTools, newControlState, type ControlState, type Handoff } from "./control-tools.ts";
import {
  ACCEPT_RESULT,
  ONE_SHOT_CONTROL_TOOLS,
  ONE_SHOT_SLOTS,
  ONE_SHOT_WORKFLOW,
  REQUEST_RESULT_CHANGES,
  REVIEWER_SYSTEM_PROMPT,
  SUBMIT_RESULT,
  WORKER_SYSTEM_PROMPT,
  changesRequestedMessage,
  nudgeMessage,
  reviewerTaskMessage,
  workerTaskMessage,
} from "./one-shot.ts";

/** How many turns in a row may end without a control tool before a phase fails. */
export const MAX_NUDGES = 3;
/** How many times the reviewer may send the result back before the Session fails. */
export const MAX_REVIEW_ROUNDS = 25;
/** Most entries one transcript page returns. */
export const MAX_TRANSCRIPT_PAGE = 1000;
/** Entries one transcript page returns when the request does not say. */
export const DEFAULT_TRANSCRIPT_PAGE = 200;

/** Thrown inside a run when the daemon is shutting down. */
class SessionClosed extends Error {}

/** One Agent of a running Session. */
interface AgentRun {
  slot: string;
  role: AgentRole;
  agentId: string;
  container: Container;
  transcript: TranscriptWriter;
  control: ControlState;
  conversation: AgentConversation;
}

/** A Session the daemon is running now. */
interface RunningSession {
  id: string;
  /** Set when the Factory is shutting down: the run stops without failing the Session. */
  closed: boolean;
  /** Resolved when the Operator gives Final approval. */
  approve: (() => void) | null;
  /** The conversation whose turn is running, for an abort on shutdown. */
  active: AgentConversation | null;
  agents: AgentRun[];
  done: Promise<void>;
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
  log?: (line: string) => void;
}

function newSessionId(): string {
  return `ses_${crypto.randomBytes(6).toString("hex")}`;
}

function newAgentId(): string {
  return `agt_${crypto.randomBytes(4).toString("hex")}`;
}

function toAgentSummary(row: AgentRow): AgentSummary {
  return {
    id: row.id,
    sessionId: row.sessionId,
    slot: row.slot,
    role: row.role as AgentRole,
    model: row.model,
    status: row.status as AgentStatus,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toSession(row: SessionRow, agents: AgentSummary[]): Session {
  return {
    id: row.id,
    workflow: row.workflow as WorkflowName,
    prompt: row.prompt,
    model: row.model,
    autoApproveFinal: row.autoApproveFinal,
    status: row.status as SessionStatus,
    error: row.error,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    agents,
  };
}

function invalid(message: string): FactoryError {
  return new FactoryError(400, "invalid_request", message);
}

/** A promise that settles after `ms`, for bounding waits. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** A cursor or limit query parameter: a non-negative integer, or a 400. */
function integerParam(name: string, raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  if (!/^\d+$/.test(raw.trim())) throw invalid(`${name} must be a non-negative integer (got ${JSON.stringify(raw)})`);
  const value = Number.parseInt(raw.trim(), 10);
  if (value < min || value > max) throw invalid(`${name} must be between ${min} and ${max} (got ${value})`);
  return value;
}

/** The Factory: everything the daemon does with Sessions. */
export class Factory {
  #home: string;
  #store: FactoryStore;
  #env: NodeJS.ProcessEnv;
  #runtime: AgentRuntime;
  #containers: ContainerRuntime;
  #log: (line: string) => void;
  #running = new Map<string, RunningSession>();
  #environment: EnvironmentImage | null = null;
  #closed = false;

  constructor(options: FactoryOptions) {
    this.#home = path.resolve(options.home);
    this.#store = options.store;
    this.#env = options.env ?? process.env;
    this.#log = options.log ?? (() => {});
    this.#runtime = options.runtime ?? new PiAgentRuntime();
    this.#containers = options.containers ?? new PodmanRuntime({ env: this.#env, log: this.#log });
  }

  /** Every Session, newest first. */
  listSessions(): Session[] {
    return this.#store.listSessions().map((row) => toSession(row, this.#store.listAgents(row.id).map(toAgentSummary)));
  }

  /** One Session. Throws a 404 `FactoryError` when there is no such Session. */
  getSession(id: string): Session {
    const row = this.#store.getSession(id);
    if (row === null) throw notFound(`no Session ${id}`);
    return toSession(row, this.#store.listAgents(id).map(toAgentSummary));
  }

  /**
   * One page of an Agent's transcript. `after` is the cursor from the previous
   * page (a `seq`, default 0) and `limit` the page size.
   */
  transcript(sessionId: string, slot: string, query: { after?: string; limit?: string } = {}): TranscriptPage {
    this.#store.getSession(sessionId);
    if (this.#store.getSession(sessionId) === null) throw notFound(`no Session ${sessionId}`);
    const agent = this.#store.getAgent(sessionId, slot);
    if (agent === null) {
      throw notFound(`the Session ${sessionId} has no Agent in Slot ${JSON.stringify(slot)}`);
    }
    const after = integerParam("after", query.after, 0, 0, Number.MAX_SAFE_INTEGER);
    const limit = integerParam("limit", query.limit, DEFAULT_TRANSCRIPT_PAGE, 1, MAX_TRANSCRIPT_PAGE);
    return readTranscript(transcriptPath(this.#home, sessionId, slot), {
      after,
      limit,
      agentId: agent.id,
      slot,
    });
  }

  /**
   * Launch a Session. Validates everything it can up front — the model string
   * of every Slot, and the default Environment image, which is built on first
   * launch — so a launch that cannot run fails the request instead of leaving
   * a broken Session behind.
   */
  async launch(request: LaunchSessionRequest): Promise<Session> {
    if (this.#closed) throw conflict("shutting_down", "the Factory is shutting down and cannot launch a Session");
    const workflow: WorkflowName = request.workflow ?? ONE_SHOT_WORKFLOW;
    if (workflow !== ONE_SHOT_WORKFLOW) {
      throw invalid(`this build runs only the ${ONE_SHOT_WORKFLOW} Workflow (got ${JSON.stringify(workflow)})`);
    }

    const models = new Map<string, ResolvedModel>();
    for (const { slot } of ONE_SHOT_SLOTS) {
      models.set(slot, resolveModel(request.model, { slot, env: this.#env }));
    }
    const image = await this.#ensureEnvironment();

    const sessionId = newSessionId();
    const autoApproveFinal = request.autoApproveFinal === true;
    const status: SessionStatus = "worker_working";
    this.#store.createSession({
      id: sessionId,
      workflow,
      prompt: request.prompt,
      model: request.model,
      autoApproveFinal,
      status,
    });
    for (const { slot, role } of ONE_SHOT_SLOTS) {
      this.#store.createAgent({ id: newAgentId(), sessionId, slot, role, model: request.model, status: "idle" });
    }
    this.#log(
      `session ${sessionId}: launched (${workflow}, model ${request.model}` +
        `${autoApproveFinal ? ", final approval auto-approved" : ""})`,
    );
    this.#startRun(sessionId, models, image);
    return this.getSession(sessionId);
  }

  /**
   * Give Final approval to a Session that is waiting for it. A Session that is
   * not waiting for approval cannot be approved: that is a 409.
   *
   * The run finishes first — it removes the Containers and marks the Session
   * completed — and only then does the response report the final state, so a
   * Session the API calls `completed` has nothing left running.
   */
  async giveFinalApproval(sessionId: string, note?: string): Promise<Session> {
    const row = this.#store.getSession(sessionId);
    if (row === null) throw notFound(`no Session ${sessionId}`);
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
      // No live run to wake (ticket 04 resumes Sessions after a restart).
      this.#store.setSessionStatus(sessionId, "completed", null);
      for (const agent of this.#store.listAgents(sessionId)) {
        this.#store.setAgentStatus(sessionId, agent.slot, "done");
      }
      return this.getSession(sessionId);
    }
    running.approve?.();
    await Promise.race([running.done, delay(15_000)]);
    return this.getSession(sessionId);
  }

  /**
   * Stop every running Session and remove its Containers. Called when the
   * daemon shuts down; the Sessions keep the status they had, so ticket 04 can
   * pick them up again.
   */
  async close(): Promise<void> {
    this.#closed = true;
    const running = [...this.#running.values()];
    for (const session of running) {
      session.closed = true;
      session.approve?.();
      session.active?.abort();
    }
    if (running.length === 0) return;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, 15_000);
    });
    await Promise.race([Promise.all(running.map((session) => session.done)), timeout]);
    if (timer !== undefined) clearTimeout(timer);
  }

  async #ensureEnvironment(): Promise<EnvironmentImage> {
    if (this.#environment !== null) return this.#environment;
    try {
      this.#environment = await this.#containers.ensureEnvironment(this.#home);
    } catch (error) {
      throw new FactoryError(
        500,
        "container_runtime_unavailable",
        `the default Environment image could not be prepared: ${errorMessage(error)}`,
      );
    }
    return this.#environment;
  }

  #startRun(sessionId: string, models: Map<string, ResolvedModel>, image: EnvironmentImage): void {
    const running: RunningSession = {
      id: sessionId,
      closed: false,
      approve: null,
      active: null,
      agents: [],
      done: Promise.resolve(),
    };
    this.#running.set(sessionId, running);
    running.done = this.#run(running, models, image)
      .catch((error: unknown) => {
        // `#run` reports its own failures; this is the last line of defence.
        this.#fail(running, errorMessage(error));
      })
      .finally(() => {
        this.#running.delete(sessionId);
      });
  }

  async #run(running: RunningSession, models: Map<string, ResolvedModel>, image: EnvironmentImage): Promise<void> {
    const sessionId = running.id;
    const row = this.#store.getSession(sessionId);
    if (row === null) throw new Error(`the Session ${sessionId} disappeared from the store`);
    const sandboxDir = path.join(this.#home, "sessions", sessionId, "sandbox");
    fs.mkdirSync(sandboxDir, { recursive: true, mode: 0o700 });

    try {
      const agents = new Map<string, AgentRun>();
      for (const { slot, role } of ONE_SHOT_SLOTS) {
        const agentRow = this.#store.getAgent(sessionId, slot);
        const model = models.get(slot);
        if (agentRow === null || model === undefined) throw new Error(`the Slot ${slot} has no Agent`);
        agents.set(slot, this.#openAgent(running, agentRow, model, image, sandboxDir, role));
      }
      const worker = agents.get("worker");
      const reviewer = agents.get("reviewer");
      if (worker === undefined || reviewer === undefined) throw new Error("the one-shot Workflow needs both Slots");

      // The worker's first round.
      let submission = await this.#phase(
        running,
        worker,
        "worker_working",
        [SUBMIT_RESULT],
        workerTaskMessage(row.prompt),
        "task",
      );
      let round = 1;
      for (;;) {
        const verdict = await this.#phase(
          running,
          reviewer,
          "reviewer_reviewing",
          [ACCEPT_RESULT, REQUEST_RESULT_CHANGES],
          reviewerTaskMessage(row.prompt, submission, round),
          "review",
        );
        if (verdict.tool === ACCEPT_RESULT) break;
        round += 1;
        if (round > MAX_REVIEW_ROUNDS) {
          throw new Error(`the reviewer asked for changes ${MAX_REVIEW_ROUNDS} times; the Session is giving up`);
        }
        submission = await this.#phase(
          running,
          worker,
          "worker_working",
          [SUBMIT_RESULT],
          changesRequestedMessage(verdict),
          "changes-requested",
        );
      }

      // The reviewer accepted. Final approval is either the launch flag's
      // auto-approval or the Operator's, given through the API.
      if (!row.autoApproveFinal) {
        this.#setStatus(running, "awaiting_final_approval");
        this.#log(`session ${sessionId}: awaiting Final approval`);
        await new Promise<void>((resolve) => {
          running.approve = (): void => {
            running.approve = null;
            resolve();
          };
          if (running.closed) running.approve();
        });
        if (running.closed) throw new SessionClosed();
      }
      // A completed Session has nothing left running: the Containers go first,
      // then the status.
      await this.#removeContainers(running);
      for (const agent of agents.values()) this.#store.setAgentStatus(sessionId, agent.slot, "done");
      this.#setStatus(running, "completed");
      this.#log(
        `session ${sessionId}: completed${row.autoApproveFinal ? " (Final approval auto-approved by the launch flag)" : ""}`,
      );
    } catch (error) {
      if (error instanceof SessionClosed || running.closed) {
        this.#log(`session ${sessionId}: stopped because the Factory is shutting down`);
      } else {
        this.#fail(running, errorMessage(error));
      }
    } finally {
      await this.#removeContainers(running);
      for (const agent of running.agents) {
        const current = this.#store.getAgent(sessionId, agent.slot);
        if (current?.status === "working") this.#store.setAgentStatus(sessionId, agent.slot, "idle");
        agent.transcript.close();
      }
    }
  }

  /** Remove every Container of a run. Safe to call twice. */
  async #removeContainers(running: RunningSession): Promise<void> {
    for (const agent of running.agents) {
      try {
        await agent.container.remove();
      } catch (error) {
        this.#log(`session ${running.id}: could not remove the Container of ${agent.slot}: ${errorMessage(error)}`);
      }
    }
  }

  #openAgent(
    running: RunningSession,
    agentRow: AgentRow,
    model: ResolvedModel,
    image: EnvironmentImage,
    sandboxDir: string,
    role: AgentRole,
  ): AgentRun {
    const sessionId = running.id;
    const slot = agentRow.slot;
    const agentDir = path.join(this.#home, "sessions", sessionId, "agents", slot);
    fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
    const container = this.#containers.create({
      sessionId,
      slot,
      image: image.tag,
      // The reviewer inspects the Sandbox read-only, plus its own scratch space.
      sandbox: { host: sandboxDir, readOnly: role === "reviewer" },
      scratch: { host: path.join(agentDir, "scratch") },
    });
    const transcript = new TranscriptWriter(transcriptPath(this.#home, sessionId, slot), {
      sessionId,
      agentId: agentRow.id,
      slot,
    });
    const control = newControlState();
    const conversationRef: { current: AgentConversation | null } = { current: null };
    const tools: AgentTool[] = [
      ...makeGenericTools({ container, log: this.#log }),
      ...bindControlTools(ONE_SHOT_CONTROL_TOOLS, {
        slot,
        state: control,
        toolCallsInCurrentTurn: () => conversationRef.current?.toolCallsInCurrentTurn() ?? 0,
        onIllegal: ({ tool, reason }) => this.#log(`session ${sessionId}: ${slot} called ${tool} illegally: ${reason}`),
      }),
    ];
    const conversation = this.#runtime.open({
      slot,
      systemPrompt: role === "worker" ? WORKER_SYSTEM_PROMPT : REVIEWER_SYSTEM_PROMPT,
      model,
      tools,
      onMessage: (record) => {
        transcript.append(record);
      },
    });
    conversationRef.current = conversation;
    const agent: AgentRun = { slot, role, agentId: agentRow.id, container, transcript, control, conversation };
    running.agents.push(agent);
    return agent;
  }

  /**
   * Run one phase of an Agent: hand it a message, run until it calls a legal
   * control tool, and nudge it when a turn ends without one. Returns the
   * accepted handoff.
   */
  async #phase(
    running: RunningSession,
    agent: AgentRun,
    status: SessionStatus,
    legal: string[],
    message: string,
    purpose: TranscriptPurpose,
  ): Promise<Handoff> {
    const state = agent.control;
    state.status = status;
    state.activeSlot = agent.slot;
    state.legal = [...legal];
    state.handoff = null;
    this.#setStatus(running, status);
    this.#store.setAgentStatus(running.id, agent.slot, "working");
    running.active = agent.conversation;

    let text = message;
    let currentPurpose = purpose;
    let nudges = 0;
    let recorded: Handoff | null = null;
    try {
      for (;;) {
        const outcome = await agent.conversation.send(text, { purpose: currentPurpose });
        if (running.closed) throw new SessionClosed();
        if (outcome.reason === "error") {
          throw new Error(`${agent.slot}: the model request failed: ${outcome.error ?? "unknown error"}`);
        }
        if (outcome.reason === "aborted") {
          throw new Error(`${agent.slot}: the model request was aborted`);
        }
        if (state.handoff !== null) {
          recorded = state.handoff;
          break;
        }
        nudges += 1;
        if (nudges > MAX_NUDGES) {
          throw new Error(
            `${agent.slot} ended ${nudges} turns without calling a control tool (legal control tools: ${legal.join(", ")})`,
          );
        }
        this.#log(`session ${running.id}: nudging ${agent.slot} (its turn ended without a control tool)`);
        text = nudgeMessage(status, legal);
        currentPurpose = "nudge";
      }
    } finally {
      running.active = null;
      const current = this.#store.getAgent(running.id, agent.slot);
      if (!running.closed && current?.status === "working") {
        this.#store.setAgentStatus(running.id, agent.slot, "idle");
      }
    }

    state.handoff = null;
    state.activeSlot = null;
    state.legal = [];
    // The loop leaves only through the `break` that records the handoff, so
    // `recorded` is always a handoff here.
    this.#log(`session ${running.id}: ${agent.slot} called ${(recorded as Handoff).tool}`);
    return recorded as Handoff;
  }

  #setStatus(running: RunningSession, status: SessionStatus): void {
    this.#store.setSessionStatus(running.id, status, null);
  }

  #fail(running: RunningSession, message: string): void {
    this.#store.setSessionStatus(running.id, "failed", message);
    this.#log(`session ${running.id}: failed: ${message}`);
  }
}
