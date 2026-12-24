/**
 * Running one phase of a Workflow: the Agent's turns until it calls a control tool,
 * and what goes between them (human messages, Job notices, waits, nudges, pauses).
 */
import type { FactoryStore, HumanMessageRow, JobRow, WaitWakeRow } from "../daemon/store.ts";
import { errorMessage } from "../errors.ts";
import { jobStatusText } from "../jobs/jobs.ts";
import type { RaiseNotificationInput } from "../notifications/service.ts";
import type { RunOutcome } from "../runtime/types.ts";
import type { Environment, Notification, SessionStatus, Subagent } from "../schema.ts";
import { SecretsService } from "../secrets/service.ts";
import { MAX_NUDGES, type PhaseRequest, nudgeMessage } from "../workflows/engine.ts";
import type { ViewRequest } from "../workflows/types.ts";
import { ensureCacheMountPoints } from "./caches.ts";
import type { Handoff } from "./control-tools.ts";
import { humanMessageText } from "./human.ts";
import { inspectPhase, nudgesSinceProgress, tooManyRequests, turnCutOff } from "./phase.ts";
import { isBusyStatus } from "./records.ts";
import {
  type AgentRun,
  type ConversationStep,
  type PhaseSpec,
  type PhaseStep,
  type RunScope,
  type RunningSession,
  scopedNameOf,
} from "./running.ts";
import { ASK_TOOL_NAME, STILL_OPEN_NOTE } from "./ask.ts";
import { WAIT_TOOL_NAME, type WaitPlan } from "./wait.ts";

/** What PhaseRunner asks of the Factory. */
export interface PhaseRunnerHost {
  notify(input: RaiseNotificationInput): Notification | null;
  pendingJobNotice(running: RunningSession, slot: string): JobRow | null;
  jobNoticeText(row: JobRow): string;
  pendingWaitWake(running: RunningSession, slot: string): WaitWakeRow | null;
  putToWait(running: RunningSession, agent: AgentRun, wait: WaitPlan, spec: PhaseSpec): Promise<PhaseStep>;
  waitOfPhase(running: RunningSession, agent: AgentRun): WaitPlan | null;
  updateSubagent(running: RunningSession, id: string, mutate: (record: Subagent) => void): void;
  checkStopped(running: RunningSession): void;
  pointSandboxAt(agent: AgentRun, host: string, environment: Environment, readOnly?: boolean): void;
  setAgentIdle(running: RunningSession, agent: AgentRun, idle: boolean): void;
  setStatus(running: RunningSession, status: string, error?: string | null): void;
}

/** What PhaseRunner works with: the Factory's own parts. */
export interface PhaseRunnerDeps {
  store: FactoryStore;
  log: (line: string) => void;
  secrets: SecretsService;
  maxPhaseRequests: number;
}

/** The run ended in the middle of the Agent's work: it carries on, nothing is wrong. */
function isCutOff(outcome: RunOutcome): boolean {
  return outcome.reason === "request-cap" || outcome.reason === "interrupted";
}

/** Drives an Agent from the opening of a phase to its handoff. */
export class PhaseRunner {
  readonly #store: FactoryStore;
  readonly #log: (line: string) => void;
  readonly #secrets: SecretsService;
  readonly #maxPhaseRequests: number;
  readonly #host: PhaseRunnerHost;

  constructor(deps: PhaseRunnerDeps, host: PhaseRunnerHost) {
    this.#store = deps.store;
    this.#log = deps.log;
    this.#secrets = deps.secrets;
    this.#maxPhaseRequests = deps.maxPhaseRequests;
    this.#host = host;
  }

  /**
   * What an Agent is owed at a turn boundary, in this order (ticket 25): a wake
   * (a Job's completion message, a timer, a Subagent's outcome), then a Job's
   * completion message of its own (ticket 24), then a human message (ticket
   * 12). Null when there is nothing owed: the phase goes on, or the Agent is
   * nudged. None of these is a nudge or counts as one. An Agent whose question
   * nobody has answered is reminded of it.
   */
  boundaryStep(running: RunningSession, agent: AgentRun): ConversationStep | null {
    const step = this.#owedStep(running, agent);
    if (step === null || step.kind !== "send") return step;
    const open = this.#store.openQuestions(running.id).some((question) => question.slot === agent.slot);
    return open ? { ...step, text: `${step.text}\n\n${STILL_OPEN_NOTE}` } : step;
  }

  #owedStep(running: RunningSession, agent: AgentRun): ConversationStep | null {
    const wake = this.#host.pendingWaitWake(running, agent.slot);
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
    const notice = this.#host.pendingJobNotice(running, agent.slot);
    if (notice !== null) {
      this.#log(
        `session ${running.id}: delivering the completion message of ${notice.id} to ${agent.slot} ` +
          `(${jobStatusText(notice)}, exit code ${notice.exitCode === null ? "none" : String(notice.exitCode)})`,
      );
      return { kind: "send", text: this.#host.jobNoticeText(notice), purpose: "job-completed", jobId: notice.id };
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
   * Run one Agent's conversation until its turn ends or the request cap cuts it
   * off. A model request the Provider refused or failed does not end anything:
   * the Session is paused with the Provider's own words, and once the Operator
   * resumes it the same request is made again.
   */
  async #converse(running: RunningSession, agent: AgentRun, run: () => Promise<RunOutcome>): Promise<RunOutcome> {
    let next = run;
    for (;;) {
      const outcome = await next();
      this.#host.checkStopped(running);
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
      this.#host.notify({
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
    this.#host.setAgentIdle(running, agent, true);
    try {
      await running.gate.pass(new AbortController().signal);
    } catch (error) {
      this.#host.checkStopped(running);
      throw error;
    }
    this.#host.checkStopped(running);
    this.#host.setAgentIdle(running, agent, false);
  }

  /**
   * Run one Agent phase of a Workflow state: open the state's view (unless
   * the transcript already holds the phase's handoff), run the phase, and
   * release the view afterwards.
   */
  async runPhase(
    running: RunningSession,
    scope: RunScope,
    agent: AgentRun,
    request: PhaseRequest,
  ): Promise<Handoff> {
    const spec: PhaseSpec = {
      agent,
      scopeId: scope.id,
      delivers: scope.delivers,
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
    this.#host.pointSandboxAt(agent, review.view, agent.environment);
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
    this.#host.pointSandboxAt(agent, overlay.view, agent.environment, readOnly);
    return {
      release: async (): Promise<void> => {
        await agent.container.remove();
        sandbox.discardOverlay(overlay);
      },
    };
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
   * (or the Session is aborted or the Factory stops), and wake an Agent for
   * every message that arrives meanwhile: a human message (ticket 12) or an event
   * on what the Agent watches. The Session stays in `awaiting_final_approval`
   * before, during and after such a turn. A paused Session delivers nothing until
   * it is resumed.
   */
  async awaitFinalApproval(running: RunningSession): Promise<void> {
    // Only a restart leaves a turn half-way: it is looked for once.
    let cutOff: AgentRun[] | null = null;
    for (;;) {
      if (running.closed || running.aborted || running.approved) return;
      if (!running.gate.paused) {
        cutOff ??= this.#agentsCutOff(running);
        const agent = cutOff.shift();
        if (agent !== undefined) {
          await this.#runMessageTurn(running, agent, { kind: "continue" });
          continue;
        }
        const addressee = this.#agentWithMessage(running);
        if (addressee !== null) {
          await this.#runMessageTurn(running, addressee, null);
          continue;
        }
      }
      await new Promise<void>((resolve) => {
        running.wake = resolve;
      });
      running.wake = null;
    }
  }

  /** The Agents whose turn on a message the last run of the Factory did not finish. */
  #agentsCutOff(running: RunningSession): AgentRun[] {
    return [...running.scopes.values()].flatMap((scope) => {
      const endsTurn = [...scope.workflow.controlTools.map((tool) => tool.name), WAIT_TOOL_NAME, ASK_TOOL_NAME];
      return [...scope.agents.values()].filter(
        (agent) =>
          this.#store.getAgent(running.id, agent.slot)?.status !== "failed" && turnCutOff(agent.entries, endsTurn),
      );
    });
  }

  /**
   * An Agent to wake at Final approval, or null. What an Agent started itself (a
   * Job, a Subagent) wakes nobody here: the result it was for is accepted. Nor
   * does the end of what it watched, which asks nothing of it any more.
   */
  #agentWithMessage(running: RunningSession): AgentRun | null {
    const human = this.#pendingHumanMessage(running)?.slot;
    const watching = new Set(
      this.#store
        .listBindings({ sessionId: running.id })
        .filter((binding) => binding.state === "open")
        .map((binding) => binding.agent),
    );
    return (
      running.agents.find(
        (agent) =>
          agent.slot === human ||
          (watching.has(agent.slot) &&
            this.#host.pendingWaitWake(running, agent.slot)?.kind.startsWith("github_") === true),
      ) ?? null
    );
  }

  /**
   * Run a turn of one Agent outside any phase, on what it is owed (`first` is
   * what goes before that), up to and including one human message. The Session's
   * state does not change; no control tool is legal while the turn runs (one
   * called anyway returns a `Correction:` and changes nothing), and the Agent's
   * Container starts lazily on its first tool call, from the spec it last had.
   */
  async #runMessageTurn(running: RunningSession, agent: AgentRun, first: ConversationStep | null): Promise<void> {
    const sessionId = running.id;
    this.#host.checkStopped(running);
    if (running.gate.paused) return;
    this.#log(
      `session ${sessionId}: waking the ${agent.slot} with ${first === null ? "a message" : "the turn a restart cut off"}`,
    );
    const view = await this.#messageTurnView(running, agent);
    const state = agent.control;
    state.status = this.#store.getSession(sessionId)?.status ?? "awaiting_final_approval";
    state.activeSlot = null;
    state.legal = [];
    state.handoff = null;
    this.#store.setAgentStatus(sessionId, agent.slot, "working");
    this.#host.setAgentIdle(running, agent, false);
    running.active = agent.conversation;
    try {
      let step = first;
      for (;;) {
        // A pause may have arrived while the view was prepared, or in the last
        // turn: the message stays pending until the Session is resumed.
        if (running.gate.paused || running.approved) return;
        step ??= this.boundaryStep(running, agent);
        if (step === null) return;
        const send = step;
        await this.#converseToTurnEnd(running, agent, () => this.#take(agent, send));
        if (send.kind === "send" && send.humanMessageId !== undefined) return;
        step = null;
      }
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
      this.#host.setAgentIdle(running, agent, true);
    }
  }

  /** Take one step of a conversation: go on with it as it stands, or send the message. */
  #take(agent: AgentRun, step: ConversationStep): Promise<RunOutcome> {
    if (step.kind === "continue") return agent.conversation.continue();
    return agent.conversation.send(step.text, {
      purpose: step.purpose,
      ...(step.humanMessageId === undefined
        ? {}
        : { source: "operator" as const, humanMessageId: step.humanMessageId }),
      ...(step.jobId === undefined ? {} : { jobId: step.jobId }),
      ...(step.waitWakeId === undefined ? {} : { waitWakeId: step.waitWakeId }),
    });
  }

  /**
   * Whether a message from a person or an event on GitHub waits for an Agent. It
   * goes in between two steps of the Agent's work: the Agent may be going the wrong
   * way, and its turn can last for hours. What the Agent started itself (a Job, a
   * Subagent) waits for the end of the turn. A paused Session delivers nothing.
   */
  messageWaits(running: RunningSession, slot: string): boolean {
    if (running.gate.paused) return false;
    return (
      this.#store.pendingHumanMessages(running.id).some((message) => message.slot === slot) ||
      this.#store.pendingWaitWakes(running.id, slot).some((wake) => wake.kind.startsWith("github_"))
    );
  }

  /**
   * `#converse`, carrying on past the request cap, and with every message that
   * arrives on the way, until the Agent ends its turn or is stuck.
   */
  async #converseToTurnEnd(running: RunningSession, agent: AgentRun, run: () => Promise<RunOutcome>): Promise<void> {
    let outcome = await this.#converse(running, agent, run);
    let requests = outcome.turns;
    while (isCutOff(outcome)) {
      if (requests >= this.#maxPhaseRequests) {
        await this.#pauseUntilResumed(running, agent, "agent_stuck", tooManyRequests(agent.slot, requests));
        requests = 0;
      }
      const step = (outcome.reason === "interrupted" ? this.boundaryStep(running, agent) : null) ?? { kind: "continue" as const };
      outcome = await this.#converse(running, agent, () => this.#take(agent, step));
      requests += outcome.turns;
    }
  }

  /**
   * The Sandbox view an Agent sees during a turn at Final approval (ticket 12).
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
  async #messageTurnView(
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
    const overlay = sandbox.openOverlay({ label: "message at Final approval" });
    running.caches?.showStack(agent.slot, overlay.stack);
    // A read-only Slot keeps its read-only view for the turn: the Operator's
    // message never turns an orchestrator into a writer.
    this.#host.pointSandboxAt(agent, overlay.view, agent.environment, agent.spec.overlay === "read-only");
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
                `session ${running.id}: could not delete the ${agent.slot} Notes after a message turn: ${errorMessage(error)}`,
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
    this.#host.checkStopped(running);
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
      step = this.boundaryStep(running, agent) ?? {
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
    if (spec.scopeId === null) this.#host.setStatus(running, status);
    else {
      this.#host.updateSubagent(running, spec.scopeId, (record) => {
        record.status = status as SessionStatus;
      });
    }
    this.#store.setAgentStatus(running.id, agent.slot, "working");
    // A turn is running: the Agent is not idle, whatever becomes of its Container.
    this.#host.setAgentIdle(running, agent, false);
    running.active = agent.conversation;

    let recorded: Handoff | null = null;
    try {
      for (;;) {
        if (step.kind === "resume-wait") {
          // A wake the Agent is owed goes out now (the message it was woken
          // by, or the one that arrived while it was not running); with
          // nothing owed it goes back to waiting — no model request is made
          // and no nudge is sent.
          const owed = this.boundaryStep(running, agent);
          if (owed !== null) {
            step = owed;
            continue;
          }
          const saved = this.#host.waitOfPhase(running, agent);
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
          step = await this.#host.putToWait(running, agent, step.wait, spec);
          continue;
        }
        const send = step;
        const outcome = await this.#converse(running, agent, () => this.#take(agent, send));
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
          const owed = this.boundaryStep(running, agent);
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
        const boundary = this.boundaryStep(running, agent);
        if (boundary !== null) {
          step = boundary;
          continue;
        }
        const nudges = nudgesSinceProgress(agent.entries.slice(nudgesFrom));
        const stuck =
          requests >= this.#maxPhaseRequests
            ? tooManyRequests(agent.slot, requests)
            : !isCutOff(outcome) && nudges >= MAX_NUDGES
              ? `${agent.slot} ended ${nudges + 1} turns without calling a control tool (legal control tools: ${legal.join(", ")})`
              : null;
        if (stuck !== null) {
          // A Subagent's parent decides what to do about it; the Session's own
          // Agents, and those that deliver its issue, have nobody above them
          // but the Operator.
          if (spec.scopeId !== null && !spec.delivers) throw new Error(stuck);
          await this.#pauseUntilResumed(running, agent, "agent_stuck", stuck);
          nudgesFrom = agent.entries.length;
          requests = 0;
          // The Operator may have answered with a message: it goes first.
          const owed = this.boundaryStep(running, agent);
          if (owed !== null) {
            step = owed;
            continue;
          }
        }
        if (isCutOff(outcome)) {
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
      this.#host.setAgentIdle(running, agent, true);
    }

    state.handoff = null;
    state.activeSlot = null;
    state.legal = [];
    // The loop leaves only through the `break` that records the handoff, so
    // `recorded` is always a handoff here.
    this.#log(`session ${running.id}: ${agent.slot} called ${(recorded as Handoff).tool}`);
    return recorded as Handoff;
  }
}
