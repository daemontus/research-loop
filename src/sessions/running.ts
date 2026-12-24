/**
 * The shapes of a Session that runs now: its Agents, its Workflow runs, and the
 * phases of a run. Shared by the modules that drive one.
 */
import crypto from "node:crypto";
import { ManagedContainer } from "../container/managed.ts";
import type { CacheMount, EnvironmentImage } from "../container/types.ts";
import type { AgentConversation } from "../runtime/types.ts";
import type { SandboxStore } from "../sandbox/store.ts";
import type { Overlay } from "../sandbox/types.ts";
import type {
  AgentRole,
  Environment,
  ResolvedSlotBinding,
  SessionIssue,
  Subagent,
  TranscriptEntry,
  TranscriptPurpose,
} from "../schema.ts";
import { TranscriptWriter } from "../transcripts/transcript.ts";
import type { RegisteredWorkflow } from "../workflows/registry.ts";
import type { SlotSpec } from "../workflows/types.ts";
import { SessionCaches } from "./caches.ts";
import type { ControlState, Handoff } from "./control-tools.ts";
import { SessionGate } from "./gate.ts";
import type { WaitPlan } from "./wait.ts";

/** Thrown inside a run when the daemon is shutting down. */
export class SessionClosed extends Error {}

/** Thrown inside a run when the Operator aborted the Session. */
export class SessionAborted extends Error {}

/** One Agent of a running Session. */
export interface AgentRun {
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
export interface RunningSlot {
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
export interface RunScope {
  /** null for the Session's own Workflow run; the Subagent's id for a child. */
  id: string | null;
  workflow: RegisteredWorkflow;
  /** The GitHub issue this run delivers as one pull request; null for every other run. */
  issue: SessionIssue | null;
  /**
   * True for a Subagent that delivers its parent run's own issue. The parent
   * cannot do better than the Operator about it, so an Agent of it that is stuck
   * pauses the Session: failing would open a second pull request.
   */
  delivers: boolean;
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
export interface RunningSession {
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
export interface PhaseSpec {
  /** The Agent whose turn it is. */
  agent: AgentRun;
  /** The Subagent the phase belongs to, or null for the Session's own Workflow run (ticket 20). */
  scopeId: string | null;
  /** `RunScope.delivers` of the phase's run. */
  delivers: boolean;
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

/** One step of a conversation: continue it as it stands, or send a Factory message. */
export type ConversationStep =
  | { kind: "continue" }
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

/** One step of a phase: one of its conversation, or a wait. */
export type PhaseStep =
  | ConversationStep
  /** Put the Agent to wait on the event bus (ticket 25): its `wait` call was accepted. */
  | { kind: "wait"; wait: WaitPlan }
  /** A restart found the phase asleep on a `wait` call: wake it, or wait again. */
  | { kind: "resume-wait" };

/** What an Agent's transcript shows about a phase. */
export interface PhaseInspection {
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

/** Why an Agent id is not usable as a transcript key or URL segment, or null when it is. */
export function agentKeyProblem(value: string): string | null {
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
 * An Agent id as it addresses a transcript, a human message or a live-event
 * view (ticket 20): a Slot id at the root (`worker`), `<subagentId>.<slot>`
 * in a Subagent (`sa-1.worker`). It is a host directory name under
 * `sessions/<id>/agents/`, so it may not hold a path separator or `..`, and
 * it stays inside one URL segment.
 */
export const AGENT_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}(?:\.[A-Za-z0-9][A-Za-z0-9_-]{0,63})?$/;

/**
 * The deterministic id of a Subagent's own Agent row (ticket 20): the same
 * Agent id of the same Session always gets the same row id, so a replay after
 * a crash keeps one identity for its usage rows and never creates a second
 * Agent for the same transcript.
 */
export function nestedAgentId(sessionId: string, agentKey: string): string {
  const digest = crypto.createHash("sha256").update(`${sessionId}:${agentKey}`).digest("hex").slice(0, 8);
  return `agt_${digest}`;
}

/** A fresh Workflow run scope (the root run, or a Subagent's child run). */
export function newRunScope(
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
    delivers: false,
    replayedHandoff: false,
    lastAgent: null,
  };
}

/** The Agent id of a Slot of a run (ticket 20): `<subagentId>.<slot>` in a Subagent, the Slot id at the root. */
export function agentKeyOf(scopeId: string | null, slotId: string): string {
  return scopeId === null ? slotId : `${scopeId}.${slotId}`;
}

/** The Notes name a Slot of a run uses: `<subagentId>.<name>` in a Subagent, the name at the root. */
export function scopedNameOf(scopeId: string | null, name: string): string {
  return scopeId === null ? name : `${scopeId}.${name}`;
}
