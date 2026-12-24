/**
 * Waiting Agents: putting one to sleep on the event bus, and recording the wake that ends its wait.
 */
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type { AgentWaitRow, FactoryStore, JobRow, WaitWakeRow } from "../daemon/store.ts";
import type { TranscriptEntry } from "../schema.ts";
import { ANSWER_WAIT, ASK_TOOL_NAME } from "./ask.ts";
import { EventBus, WAIT_EVENT_KINDS, type WaitEvent, type WaitEventKind, newWakeId } from "./bus.ts";
import { toolCallOf } from "./phase.ts";
import type { AgentRun, PhaseSpec, PhaseStep, RunningSession } from "./running.ts";
import {
  WAIT_TOOL_NAME,
  type WaitPlan,
  type WaitRequest,
  parseWaitArgs,
  planWait,
  timerWakeText,
  waitDescription,
} from "./wait.ts";

/** The key a waiting Agent's wake resolver is filed under (ticket 25). */
export function sleeperKey(sessionId: string, slot: string): string {
  return `${sessionId}\u0000${slot}`;
}

/** What AgentWaits asks of the Factory. */
export interface AgentWaitsHost {
  pendingJobNotice(running: RunningSession, slot: string): JobRow | null;
  jobNoticeText(row: JobRow): string;
  boundaryStep(running: RunningSession, agent: AgentRun): PhaseStep | null;
  checkStopped(running: RunningSession): void;
  setAgentIdle(running: RunningSession, agent: AgentRun, idle: boolean): void;
}

/** What AgentWaits works with: the Factory's own parts. */
export interface AgentWaitsDeps {
  store: FactoryStore;
  log: (line: string) => void;
  running: Map<string, RunningSession>;
  bus: EventBus;
}

/** The waits of a Factory's Agents (ticket 25, ADR-0010). */
export class AgentWaits {
  /**
   * The resolvers of the Agents that are waiting right now (ticket 25), keyed
   * by Session and Agent: an event that matches an Agent's wait, an abort, a
   * Factory shutdown, or the end of the Session calls its resolver.
   */
  #sleepers = new Map<string, () => void>();
  readonly #store: FactoryStore;
  readonly #log: (line: string) => void;
  readonly #running: Map<string, RunningSession>;
  readonly #bus: EventBus;
  readonly #host: AgentWaitsHost;

  constructor(deps: AgentWaitsDeps, host: AgentWaitsHost) {
    this.#store = deps.store;
    this.#log = deps.log;
    this.#running = deps.running;
    this.#bus = deps.bus;
    this.#host = host;
  }

  /**
   * One event on the bus (ticket 25): is the Agent it names waiting? Then the
   * wait is over, whichever kinds it named: every event carries something the
   * Agent is owed (a message, a review, a finished Job), and an Agent that
   * slept through it could sleep for ever. Everything else about an event is
   * delivered by the ordinary paths: a Job's completion message by `#pendingJobNotice`, a human
   * message by `#pendingHumanMessage`, a Subagent's outcome at the next turn
   * boundary.
   */
  onWaitEvent(event: WaitEvent): void {
    const running = this.#running.get(event.sessionId);
    if (running === undefined || running.closed || running.aborted || running.stopping) return;
    const wait = this.#store.getAgentWait(event.sessionId, event.agent);
    if (wait === null) {
      // No Agent waits at Final approval, but one is woken for what it watches.
      if (event.kind.startsWith("github_")) running.wake?.();
      return;
    }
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
        text: this.#host.jobNoticeText(job),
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
  hopelessWait(running: RunningSession, slot: string, request: WaitRequest): string | null {
    // What already happened ends the wait at once, also when its source (a
    // Binding, a Subagent) is over by now.
    if (this.pendingWaitWake(running, slot) !== null) return null;
    const possible = (kind: WaitEventKind): boolean => {
      switch (kind) {
        case "timer":
        case "human_message":
          return true;
        case "job_completed":
          return (
            this.#store.listRunningJobs(running.id).some((job) => job.slot === slot) ||
            this.#host.pendingJobNotice(running, slot) !== null
          );
        case "child_finished":
          return running.background.size > 0;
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
  releaseSleepers(running: RunningSession): void {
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
  pendingWaitWake(running: RunningSession, slot: string): WaitWakeRow | null {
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
  async putToWait(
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
    this.#host.setAgentIdle(running, agent, true);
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
    this.#host.checkStopped(running);
    this.#log(`session ${sessionId}: the ${agent.slot} woke from its wait`);
    // The Sandbox may have moved while the Agent waited (a background Subagent
    // integrated its Checkpoint): a throw-away view is opened again.
    if (spec.refreshView !== undefined) await spec.refreshView();
    this.#host.checkStopped(running);
    this.#store.setAgentStatus(sessionId, agent.slot, "working");
    this.#host.setAgentIdle(running, agent, false);
    return this.#host.boundaryStep(running, agent) ?? { kind: "continue" };
  }

  /**
   * What a phase that ended in a `wait` call was waiting for (ticket 25): the
   * durable row while the Factory is still the one that recorded it, and
   * otherwise the transcript — the wait row is written just after the tool
   * result, so a crash in between leaves the call's arguments and the result's
   * date as the record, which is what the deadline is recomputed from.
   */
  waitOfPhase(running: RunningSession, agent: AgentRun): WaitPlan | null {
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
      if (message.isError === true) continue;
      if (message.toolName === ASK_TOOL_NAME) return planWait(ANSWER_WAIT, Date.parse(entry.at));
      if (message.toolName !== WAIT_TOOL_NAME) continue;
      const call = toolCallOf(agent.entries, index, message.toolCallId);
      if (call === null) return null;
      const parsed = parseWaitArgs(call.args);
      if (!parsed.ok) return null;
      return planWait(parsed.request, Date.parse(entry.at));
    }
    return null;
  }
}
