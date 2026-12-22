/**
 * The one `AgentRuntime` of this build: pi-agent-core's `Agent` behind our
 * interface (ADR-0002).
 *
 * It owns one conversation: the pi `Agent` with the system prompt, model and
 * tools, the subscription that reports every message to the transcript, the
 * `streamFn` that hosts the before-request gate, and a cap on how many model
 * requests a single run may make.
 *
 * A conversation can be reopened from its transcript (`history`) and continued
 * (`continue()`), which is how a Session survives a Factory restart.
 *
 * It also hosts the one Compaction effect that is not a one-request
 * replacement (ticket 29; ADR-0012): a **handoff**. When the compaction
 * outcome carries a handoff, the Agent's conversation **is replaced** — the
 * fresh context becomes the Agent's messages, so the request that triggered
 * the handoff and every later request of this conversation carry the fresh
 * context and never the history the handoff dropped. The transcript keeps
 * everything: the runtime appends the handoff's new messages to it (marked
 * with the handoff's id) through the ordinary `onMessage` path.
 */
import { Agent } from "@earendil-works/pi-agent-core";
import type { AgentEvent } from "@earendil-works/pi-agent-core";
import { normalizeContext } from "@earendil-works/pi-ai";
import type { AssistantMessage, Message, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";

import type { CompactionOutcome } from "../compaction/types.ts";
import type {
  AgentConversation,
  AgentRuntime,
  OpenConversationOptions,
  RecordedMessage,
  RunOutcome,
  SendOptions,
  StreamDelta,
} from "./types.ts";

/** How many model requests one `send` may make before the loop is stopped. */
export const DEFAULT_MAX_REQUESTS_PER_RUN = 50;

/** The last assistant message in a conversation. */
function lastAssistant(messages: readonly Message[]): AssistantMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === "assistant") return message;
  }
  return undefined;
}

function errorText(message: Message | undefined): string {
  if (message === undefined) return "the Agent stopped without a message";
  if (message.role === "assistant" && message.errorMessage !== undefined) return message.errorMessage;
  return `the Agent's model request ended as ${message.role === "assistant" ? message.stopReason : message.role}`;
}

class PiAgentConversation implements AgentConversation {
  readonly slot: string;
  #agent: Agent;
  #onMessage: (record: RecordedMessage) => void;
  #onDelta: ((delta: StreamDelta) => void) | undefined;
  #maxRequestsPerRun: number;
  #requests = 0;
  /** Model requests this conversation has made, across every run of it (ticket 26: the compaction record's `request`). */
  #conversationRequests = 0;
  #toolCallsInCurrentTurn = 0;
  /** The label of the factory message sent next, until its `message_end` arrives. */
  #pendingPurpose: SendOptions["purpose"] | null = null;
  /** Who the message being sent is from, and the human message it carries (ticket 12). */
  #pendingSource: SendOptions["source"] | null = null;
  #pendingHumanMessageId: string | null = null;
  /** The Job a completion message is about (ticket 24). */
  #pendingJobId: string | null = null;
  /** The wake a wake message delivers (ticket 25). */
  #pendingWaitWakeId: string | null = null;
  /**
   * True when the before-request gate refused a request (the Session was
   * paused and then aborted or closed). pi ends such a run with an assistant
   * message that carries nothing; it is no turn and is not recorded.
   */
  #refused = false;
  /**
   * A handoff that replaced the conversation (ticket 29): the fresh messages,
   * and how long the conversation was when they replaced it. The loop keeps
   * its own copy of the messages (`currentContext`), which `prepareRequest`
   * swaps for the fresh context plus whatever the loop appended after the
   * handoff point.
   */
  #handoff: { messages: Message[]; priorLength: number } | null = null;

  constructor(options: OpenConversationOptions, maxRequestsPerRun: number) {
    this.slot = options.slot;
    this.#onMessage = options.onMessage;
    this.#onDelta = options.onDelta;
    this.#maxRequestsPerRun = maxRequestsPerRun;

    const agent = new Agent({
      initialState: {
        systemPrompt: options.systemPrompt,
        model: options.model.model,
        thinkingLevel: "off",
        tools: options.tools,
        ...(options.history === undefined || options.history.length === 0 ? {} : { messages: options.history }),
      },
      // The tool calls of one assistant message run in parallel (ticket 23):
      // pi-agent-core 1.10.0's own mechanism (`Agent` option `toolExecution`).
      // Its parallel path prepares every call of the message in call order,
      // starts them all before awaiting any, and delivers their results in
      // call order once all have settled; a failed call never cancels the
      // others. "sequential" is kept for tests only.
      toolExecution: options.toolExecution ?? "parallel",
      streamFn: async (model, context, streamOptions) => {
        // The gate: a pause waits here, a Provider slot is taken here.
        this.#requests += 1;
        this.#conversationRequests += 1;
        const requestIndex = this.#requests;
        const signal = streamOptions?.signal ?? new AbortController().signal;
        try {
          await options.beforeRequest?.({ slot: options.slot, requestIndex }, signal);
        } catch (error) {
          // No request was made: the stream function is not called, so no
          // response is consumed and no turn is recorded.
          this.#refused = true;
          throw error;
        }
        // Compaction (ticket 26): after the gate (a paused Agent compacts
        // nothing and spends nothing) and before the request. It changes what
        // is sent, never the conversation: the Agent's messages, and so its
        // transcript, keep every turn. One compaction per request — whatever
        // the strategy returned is what goes out, even when it is still over
        // the budget.
        let messages = context.messages;
        if (options.compaction !== undefined) {
          try {
            const outcome = await options.compaction.compact(context.messages, {
              requestIndex: this.#conversationRequests,
            });
            if (outcome !== null && outcome !== undefined) {
              messages = outcome.messages;
              if (outcome.handoff !== undefined) this.#applyHandoff(outcome);
            }
          } catch {
            // A compaction must never fail a Session: send the context as it is.
          }
        }
        const outgoing =
          messages === context.messages ? context : normalizeContext({ messages: [...messages] });
        return options.model.streamSimple(model, outgoing, streamOptions);
      },
      // The loop keeps the conversation in its own array (`currentContext`),
      // which `streamAssistantResponse` pushes every answer and tool result
      // onto. When the previous request handed the conversation off (ticket
      // 29), the next request must carry the fresh context: swap the loop's
      // array for the fresh messages plus whatever was appended after the
      // handoff point, so the answer and tool results of that request survive.
      prepareRequest: (request) => {
        const pending = this.#handoff;
        if (pending === null) return undefined;
        this.#handoff = null;
        const current = request.context.messages;
        const appended = current.length >= pending.priorLength ? current.slice(pending.priorLength) : [];
        return { context: { ...request.context, messages: [...pending.messages, ...appended] } };
      },
      finishTurn: () => {
        // A runaway loop must not spin forever; the Factory decides what a
        // stopped run means (in one-shot it nudges, and fails after a few).
        if (this.#requests >= this.#maxRequestsPerRun) return { action: "end" };
        return undefined;
      },
    });
    this.#agent = agent;

    agent.subscribe((event) => {
      this.#handleEvent(event);
    });

    // pi keeps the system prompt as the leading message of the transcript.
    // A replayed log (ticket 04) already holds it, so only a new conversation
    // records it.
    const replayed = options.history !== undefined && options.history.length > 0;
    const first = agent.state.messages[0];
    if (!replayed && first !== undefined && first.role === "system") {
      this.#record({ source: "system-prompt", message: first });
    }
  }

  #record(entry: RecordedMessage): void {
    this.#onMessage(entry);
  }

  /**
   * Replace the Agent's conversation with a handoff's fresh context
   * (ticket 29): the messages become the Agent's state at once, so the request
   * in flight and every later one carry them, and the handoff's new messages
   * are recorded in the transcript under the handoff's id. The old history
   * stays in the transcript: nothing here removes an entry.
   */
  #applyHandoff(outcome: CompactionOutcome): void {
    const handoff = outcome.handoff;
    if (handoff === undefined) return;
    for (const entry of handoff.entries) {
      this.#record({
        source: "factory",
        purpose: entry.purpose,
        handoffId: handoff.id,
        message: entry.message,
      });
    }
    const fresh = [...outcome.messages];
    this.#handoff = { messages: fresh, priorLength: this.#agent.state.messages.length };
    this.#agent.state.messages = [...fresh];
  }

  #delta(delta: StreamDelta): void {
    this.#onDelta?.(delta);
  }

  #handleEvent(event: AgentEvent): void {
    // Partial tokens (ticket 11): the assistant message that is streaming right
    // now. They are forwarded to whoever subscribed to the transcript and are
    // never recorded — only a `message_end` message becomes a transcript entry.
    if (event.type === "message_start") {
      if ((event.message as Message).role === "assistant") this.#delta({ phase: "start" });
      return;
    }
    if (event.type === "message_update") {
      const update = event.assistantMessageEvent;
      if (update.type === "text_delta") {
        this.#delta({ phase: "delta", field: "text", text: update.delta });
      } else if (update.type === "thinking_delta") {
        this.#delta({ phase: "delta", field: "thinking", text: update.delta });
      }
      return;
    }
    if (event.type !== "message_end") return;
    const message = event.message as Message;
    if (message.role === "user") {
      const purpose = this.#pendingPurpose ?? "task";
      const source = this.#pendingSource ?? "factory";
      const humanMessageId = this.#pendingHumanMessageId;
      const jobId = this.#pendingJobId;
      const waitWakeId = this.#pendingWaitWakeId;
      this.#pendingPurpose = null;
      this.#pendingSource = null;
      this.#pendingHumanMessageId = null;
      this.#pendingJobId = null;
      this.#pendingWaitWakeId = null;
      this.#record({
        source,
        purpose,
        ...(humanMessageId === null ? {} : { humanMessageId }),
        ...(jobId === null ? {} : { jobId }),
        ...(waitWakeId === null ? {} : { waitWakeId }),
        message,
      });
      return;
    }
    if (message.role === "system") {
      this.#record({ source: "system-prompt", message });
      return;
    }
    if (message.role === "assistant") {
      if (this.#refused && (message.stopReason === "error" || message.stopReason === "aborted")) {
        // The gate refused the request, so the model never answered: pi's
        // failure message is not a turn of the conversation and is not
        // recorded (nor replayed after a restart).
        this.#refused = false;
        this.#pendingPurpose = null;
        this.#pendingSource = null;
        this.#pendingHumanMessageId = null;
        this.#pendingJobId = null;
        this.#pendingWaitWakeId = null;
        // No entry follows a refused request: tell subscribers to drop the
        // partial text of any stream that started before the refusal.
        this.#delta({ phase: "reset" });
        return;
      }
      this.#toolCallsInCurrentTurn = message.content.filter((block) => block.type === "toolCall").length;
      this.#record({ source: "agent", message });
      return;
    }
    const result: ToolResultMessage = message;
    this.#record({ source: "tool", message: result });
  }

  async send(text: string, options: SendOptions): Promise<RunOutcome> {
    const message: UserMessage = {
      role: "user",
      content: [{ type: "text", text }],
      timestamp: Date.now(),
    };
    this.#requests = 0;
    this.#refused = false;
    this.#handoff = null;
    this.#pendingPurpose = options.purpose;
    this.#pendingSource = options.source ?? null;
    this.#pendingHumanMessageId = options.humanMessageId ?? null;
    this.#pendingJobId = options.jobId ?? null;
    this.#pendingWaitWakeId = options.waitWakeId ?? null;
    try {
      await this.#agent.prompt(message);
    } catch (error) {
      this.#pendingPurpose = null;
      this.#pendingSource = null;
      this.#pendingHumanMessageId = null;
      this.#pendingJobId = null;
      this.#pendingWaitWakeId = null;
      return {
        reason: "error",
        turns: this.#requests,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    this.#pendingPurpose = null;
    this.#pendingSource = null;
    this.#pendingHumanMessageId = null;
    this.#pendingJobId = null;
    this.#pendingWaitWakeId = null;
    return this.#outcome();
  }

  async continue(): Promise<RunOutcome> {
    this.#requests = 0;
    this.#refused = false;
    this.#handoff = null;
    this.#pendingPurpose = null;
    this.#pendingSource = null;
    this.#pendingHumanMessageId = null;
    this.#pendingJobId = null;
    this.#pendingWaitWakeId = null;
    try {
      await this.#agent.continue();
    } catch (error) {
      return {
        reason: "error",
        turns: this.#requests,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    return this.#outcome();
  }

  /** How the run that just ended left the last assistant message. */
  #outcome(): RunOutcome {
    const last = lastAssistant(this.#agent.state.messages);
    if (last?.stopReason === "error") {
      return { reason: "error", turns: this.#requests, error: errorText(last) };
    }
    if (last?.stopReason === "aborted") {
      return { reason: "aborted", turns: this.#requests, error: errorText(last) };
    }
    return { reason: "stopped", turns: this.#requests };
  }

  abort(): void {
    this.#agent.abort();
  }

  toolCallsInCurrentTurn(): number {
    return this.#toolCallsInCurrentTurn;
  }
}

/** The `AgentRuntime` that wraps pi-agent-core's `Agent`. */
export class PiAgentRuntime implements AgentRuntime {
  readonly name = "pi-agent-core";
  #maxRequestsPerRun: number;

  constructor(options: { maxRequestsPerRun?: number } = {}) {
    this.#maxRequestsPerRun = options.maxRequestsPerRun ?? DEFAULT_MAX_REQUESTS_PER_RUN;
  }

  open(options: OpenConversationOptions): AgentConversation {
    return new PiAgentConversation(options, this.#maxRequestsPerRun);
  }
}
