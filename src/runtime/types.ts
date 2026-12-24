/**
 * The `AgentRuntime` seam (ADR-0002).
 *
 * Workflows, tools and the rest of the Factory talk to an Agent's conversation
 * only through this interface. The one implementation wraps pi-agent-core's
 * `Agent` (`pi-agent-runtime.ts`), so the loop can be replaced without
 * touching a Workflow or a tool.
 *
 * The seam is deliberately small: open a conversation with a system prompt, a
 * model and a toolset; send a message and wait until the Agent stops; abort;
 * and hear every message that is sent or received. The hooks that later
 * tickets need — a gate before every model request (pause, resume and
 * Provider limits) and replaying a durable message log — are already on the
 * interface.
 */
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Api, Message, Model } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";

import type { CompactionProvider } from "../compaction/types.ts";
import type { ReasoningLevel, TranscriptPurpose, TranscriptSource } from "../schema.ts";

/** The model an Agent runs on, resolved from a model string. */
export interface ResolvedModel {
  /** The model string as written, e.g. `faux/m1`. */
  spec: string;
  provider: string;
  modelId: string;
  /** The pi-ai model descriptor handed to the loop. */
  model: Model<Api>;
  /** The stream function for this conversation's model. */
  streamSimple: StreamFn;
}

/** One message that was sent to or received from the runtime. */
export interface RecordedMessage {
  /** Who produced it: the system prompt, the Factory, the Operator, the Agent or a tool. */
  source: TranscriptSource;
  /** Why the Factory sent it, for a message the Factory injected. */
  purpose?: TranscriptPurpose;
  /**
   * For a message the Operator sent (ticket 12): the id of the human message it
   * carries, so the durable message row and the transcript entry can be
   * matched up — a crash between the two never delivers the message twice.
   */
  humanMessageId?: string;
  /**
   * For a Job's completion message (ticket 24): the id of the Job it is about,
   * for the same reason — a crash between the transcript append and the Job's
   * `notice_at` never delivers the completion message twice.
   */
  jobId?: string;
  /**
   * For the wake message of a `wait` (ticket 25): the id of the wake it
   * delivers, so a wake interrupted by a crash is delivered exactly once.
   */
  waitWakeId?: string;
  /**
   * For the messages a `handoff-restart` Compaction inserts (ticket 29): the id
   * of the handoff they belong to (the compaction record's id), so a recovered
   * Agent can find the boundary in its transcript and replay the fresh context
   * instead of the history the handoff dropped.
   */
  handoffId?: string;
  /** The pi-ai message object, verbatim; its `role` says what it is. */
  message: Message;
}

/**
 * A partial token event of the assistant message that is streaming right now
 * (ticket 11). Nothing here is ever written to the transcript: only the final
 * message, at `message_end`, becomes a `TranscriptEntry`.
 *
 * - `start`: a new assistant message began streaming; drop any partial text;
 * - `delta`: append `text` to the partial message's `field` (`text` or
 *   `thinking`);
 * - `reset`: the stream ended without a message that is recorded (the pause
 *   gate refused the request).
 */
export interface StreamDelta {
  phase: "start" | "delta" | "reset";
  field?: "text" | "thinking";
  text?: string;
}

/** Why the Factory put a message into a conversation. */
export interface SendOptions {
  purpose: TranscriptPurpose;
  /**
   * Who the message is from: `factory` (the Workflow) by default, or
   * `operator` for a human message the Operator sent to this Agent (ticket 12).
   */
  source?: TranscriptSource;
  /** Sets the transcript entry's `humanMessageId` (ticket 12). */
  humanMessageId?: string;
  /** Sets the transcript entry's `jobId` (ticket 24): a Job's completion message. */
  jobId?: string;
  /** Sets the transcript entry's `waitWakeId` (ticket 25): the wake message of a `wait`. */
  waitWakeId?: string;
  /** Sets the transcript entry's `handoffId` (ticket 29): a message of a handoff's fresh context. */
  handoffId?: string;
}

/** Why a run of the loop ended. */
export type RunStop = "stopped" | "error" | "aborted" | "request-cap" | "interrupted";

/** What one `send` did. */
export interface RunOutcome {
  /**
   * `stopped` when the Agent finished its turn normally, `request-cap` when the
   * run was cut off mid-work after its last allowed model request, `interrupted`
   * when it was cut off mid-work because `interrupt` asked for it (`continue()`
   * carries on from there in both cases).
   */
  reason: RunStop;
  /** Model requests made during this run. */
  turns: number;
  /** The model or transport error, when `reason` is `error` or `aborted`. */
  error?: string;
  /**
   * True when the failure is not the Provider's (the Factory's own code threw
   * during the run): retrying the model request cannot help.
   */
  internal?: boolean;
  /** True when the Provider refused the request because the context did not fit its window. */
  contextOverflow?: boolean;
}

/** What the runtime is asked about immediately before a model request. */
export interface BeforeRequestContext {
  slot: string;
  /** The number of model requests this conversation has made so far. */
  requestIndex: number;
}

/** Options for opening one conversation. */
export interface OpenConversationOptions {
  /** The Slot the Agent fills; passed back to hooks. */
  slot: string;
  systemPrompt: string;
  model: ResolvedModel;
  /**
   * An opaque id that stays the same for the whole life of this conversation,
   * restarts included: Providers route and cache prompts by it.
   */
  conversationId?: string;
  /** How much the model should reason; `off` (the default) asks for none. */
  reasoning?: ReasoningLevel;
  tools: AgentTool[];
  /**
   * Messages replayed from the Agent's durable log, to rehydrate a
   * conversation (ticket 04). The leading system message of a replayed log is
   * used as the system prompt.
   */
  history?: Message[];
  /** Called for every message appended to the conversation, in order. */
  onMessage: (record: RecordedMessage) => void;
  /**
   * Called for every partial token of the assistant message that is streaming
   * (ticket 11). Optional, and never part of the durable transcript.
   */
  onDelta?: (delta: StreamDelta) => void;
  /**
   * Awaited before every model request: the gate for pause/resume (ticket 04)
   * and Provider limits (ticket 05). Throwing ends the run with an error.
   */
  beforeRequest?: (context: BeforeRequestContext, signal: AbortSignal) => Promise<void> | void;
  /**
   * Asked after every model answer whose tool calls are done: true ends the run
   * there (`interrupted`), so that the caller can put a message in before the
   * next model request.
   */
  interrupt?: () => boolean;
  /**
   * How the tool calls of one assistant message run. `parallel` — the default
   * since ticket 23 — starts every call of the turn before awaiting any and
   * delivers the results in call order; `sequential` runs them one at a time.
   */
  toolExecution?: "sequential" | "parallel";
  /**
   * Compaction (ticket 26): asked **after** the before-request gate and before
   * every model request, with the messages the request would carry. It returns
   * the messages to send instead, or `null` to send them as they are. The
   * conversation keeps its own messages: compaction changes what is sent, never
   * what is recorded.
   */
  compaction?: CompactionProvider;
}

/** One Agent's conversation. */
export interface AgentConversation {
  readonly slot: string;
  /**
   * Send a message from the Factory into the conversation and run the loop
   * until the Agent stops (no more tool calls) or the run is aborted.
   */
  send(text: string, options: SendOptions): Promise<RunOutcome>;
  /**
   * Continue the conversation from the transcript it already holds, without
   * adding a message: the run picks up where it stopped — after a Factory
   * restart (ticket 04) or after a tool call that was reported as interrupted.
   * The last message of the conversation must be a Factory message or a tool
   * result (the message the model has not answered yet). An answer whose model
   * request failed or was cut off is dropped first: none of its tool calls ran,
   * so the request is simply made again.
   */
  continue(): Promise<RunOutcome>;
  /** Abort the run in progress, if any. */
  abort(): void;
  /** How many tool calls the assistant message being executed holds. */
  toolCallsInCurrentTurn(): number;
}

/** The Factory's agent-loop seam. */
export interface AgentRuntime {
  /** Name of the implementation, for logs. */
  readonly name: string;
  /** Open one conversation. */
  open(options: OpenConversationOptions): AgentConversation;
}
