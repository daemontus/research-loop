/**
 * What an Agent's transcript says about the phase it is in: the handoff it already
 * made, the tool calls a crash cut off, the nudges it was given. Pure functions, so
 * that a live run and a recovered one read the same thing.
 */
import type { AssistantMessage, Message, ToolResultMessage } from "@earendil-works/pi-ai";
import { isFailedTurn } from "../runtime/pi-agent-runtime.ts";
import type { TranscriptEntry, TranscriptPurpose } from "../schema.ts";
import type { PhaseInspection } from "./running.ts";
import { ASK_TOOL_NAME } from "./ask.ts";
import { WAIT_TOOL_NAME } from "./wait.ts";

/**
 * What the model is told about a tool call that was in flight when the Factory
 * stopped. It is recorded as an error tool result, once, and then replayed
 * with the rest of the conversation.
 */
export const INTERRUPTED_TOOL_RESULT =
  "Interrupted: the pat-a-mat Factory stopped (a crash or a restart) while this tool call was in flight, " +
  "so its result is unknown. The call never reported back; check whatever state it may have left behind " +
  "before relying on it or running it again.";

/** A tool call of the conversation that has no tool result yet. */
export interface OpenToolCall {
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
export function effectiveTail(entries: readonly TranscriptEntry[]): TranscriptEntry | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index] as TranscriptEntry;
    if (isFailedTurn(entry.message as Message)) continue;
    return entry;
  }
  return undefined;
}

/** The tool call of an earlier assistant turn that a tool result answers. */
export function toolCallOf(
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
  spec: { slot: string; legal: readonly string[]; purpose: TranscriptPurpose; round: number },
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
    // A `wait` or `ask` call ends the turn with its result in the transcript (ticket
    // 25): the Agent is **waiting**, not between turns. Recovery puts it back
    // on the bus (or delivers the wake it is owed); it is never a turn that
    // ended without a control tool, so it is never nudged.
    const result = tail.message as ToolResultMessage;
    if (result.isError !== true && (result.toolName === WAIT_TOOL_NAME || result.toolName === ASK_TOOL_NAME)) {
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
 * Did the Factory stop in the middle of a turn that a message started outside a
 * phase? Its message counts as delivered, so nothing would ask for the answer.
 * `endsTurn` names the tools whose accepted call ends a turn: the transcript of
 * an Agent that made one of those after the message is at rest.
 */
export function turnCutOff(entries: readonly TranscriptEntry[], endsTurn: readonly string[]): boolean {
  const start = entries.findLastIndex((entry) => entry.role === "user");
  const opening = entries[start]?.purpose;
  if (opening !== "human" && opening !== "wait-wake" && opening !== "job-completed") return false;
  const turn = entries.slice(start);
  const ended = turn.some((entry) => {
    if (entry.role !== "toolResult") return false;
    const result = entry.message as ToolResultMessage;
    return result.isError !== true && endsTurn.includes(result.toolName);
  });
  return !ended && effectiveTail(turn)?.role !== "assistant";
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

export function tooManyRequests(slot: string, requests: number): string {
  return `${slot} made ${requests} model requests without handing anything over`;
}

/** The text of a replayed system-prompt entry, or null when there is none. */
export function systemPromptOf(entry: TranscriptEntry | undefined): string | null {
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
