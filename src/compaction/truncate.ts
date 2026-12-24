/**
 * The `truncation` Compaction strategy, the default of every Slot. It calls no
 * model: it forgets the oldest detail first, and only as much as it has to.
 *
 * A context over the Agent's budget is reduced to `TRUNCATION_TARGET_SHARE` of
 * it, in this order, stopping as soon as that is reached:
 *
 * 1. the oldest interactions are **outlined**: tool output becomes a one-line
 *    note, long tool-call arguments are cut, reasoning is dropped. The Agent
 *    still sees what it did, and can run a tool again for the data;
 * 2. if that is not enough to fit, the newest turn's output is **clipped**;
 * 3. if that is not enough either, the oldest turns of the Agent are **dropped**,
 *    and a short note says how many messages went. What it was told stays: its
 *    task, a reviewer's changes, the Operator's messages.
 *
 * The **bootstrap** (everything before the first assistant message) and the
 * newest turn always stay, and a tool call always keeps its result.
 *
 * Why it reduces to a share of the budget rather than to the budget: a request
 * that only just fits makes the next one compact again, and every compaction
 * changes the prefix the Provider has cached. Why the transform **replays** the
 * conversation's requests instead of looking at the last one alone: a
 * compaction is computed from the whole conversation before every request and
 * never stored, so what an earlier request forgot must stay forgotten, and
 * nothing more, until the budget is reached again. The same messages therefore
 * always give the same result, also after a Factory restart.
 */
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";

import type { CompactionResult, CompactionStrategy } from "./types.ts";
import { estimateMessageTokens, estimateMessagesTokens } from "./tokens.ts";
import { historyStartOf, interactionUnits } from "./units.ts";

export const TOOL_OUTPUT_OMITTED =
  "[tool output omitted during context compaction; re-run the tool if you still need the data]";

export const TOOL_ARGS_OMITTED = "[older tool-call arguments truncated during context compaction]";

export const TOOL_OUTPUT_CLIPPED = "[tool output clipped during context compaction; re-run the tool for the rest]";

export const MESSAGES_DROPPED_PREFIX = "[context compaction removed ";

/** Longest text kept for one recent tool result that survives compaction. */
export const RECENT_TOOL_RESULT_MAX_CHARS = 8000;

/** Maximum length kept for any single string inside older tool-call arguments. */
export const MAX_TOOL_ARG_STRING = 500;

/** What a context over the budget is reduced to, as a share of the budget. */
export const TRUNCATION_TARGET_SHARE = 0.6;

/** The text of a user message: its string content, or its text blocks joined by a newline. */
export function userMessageText(message: unknown): string {
  const content = (message as { content?: unknown } | null | undefined)?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is { type: "text"; text?: string } => (block as { type?: unknown })?.type === "text")
    .map((block) => block.text ?? "")
    .join("\n");
}

/** Replace a tool result's body with the omitted note, keeping toolName / toolCallId / isError. */
export function stripToolResultContent(message: Message): Message {
  if (message.role !== "toolResult") return message;
  return { ...message, content: [{ type: "text", text: TOOL_OUTPUT_OMITTED }] };
}

/** Remove the thinking blocks of an assistant message. */
export function stripAssistantReasoning(message: Message): Message {
  if (message.role !== "assistant") return message;
  const content = Array.isArray(message.content) ? message.content : [];
  const filtered = content.filter((block) => block?.type !== "thinking");
  if (filtered.length === content.length) return message;
  return { ...message, content: filtered };
}

/** Keep a tool result's text (clipped), dropping images; the body stays readable to the model. */
export function clipToolResultContent(message: Message, maxChars = RECENT_TOOL_RESULT_MAX_CHARS): Message {
  if (message.role !== "toolResult") return message;
  const content = Array.isArray(message.content) ? message.content : [];
  const text = content
    .filter((block) => block?.type === "text")
    .map((block) => (block as { text?: string }).text ?? "")
    .join("\n");
  const hadOther = content.some((block) => (block as { type?: unknown })?.type !== "text");
  if (!hadOther && text.length <= maxChars) return message;
  let clipped = text.length > maxChars ? `${text.slice(0, maxChars)}\n${TOOL_OUTPUT_CLIPPED}` : text;
  if (hadOther) clipped = `${clipped}${clipped === "" ? "" : "\n"}[non-text tool output omitted during context compaction]`;
  return { ...message, content: [{ type: "text", text: clipped }] };
}

function truncateArgValue(value: unknown, maxLen: number): unknown {
  if (typeof value === "string") {
    return value.length > maxLen ? `${value.slice(0, maxLen)}…${TOOL_ARGS_OMITTED}` : value;
  }
  if (Array.isArray(value)) return value.map((entry) => truncateArgValue(entry, maxLen));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = truncateArgValue(entry, maxLen);
    }
    return out;
  }
  return value;
}

/** Truncate long strings inside an assistant message's tool-call arguments. */
export function stripAssistantToolArgs(message: Message, maxLen = MAX_TOOL_ARG_STRING): Message {
  if (message?.role !== "assistant") return message;
  const content = Array.isArray(message.content) ? message.content : [];
  let changed = false;
  const mapped = content.map((block) => {
    if (block?.type !== "toolCall") return block;
    const args = (block as { arguments?: unknown }).arguments;
    if (args === null || typeof args !== "object") return block;
    const truncated = truncateArgValue(args, maxLen);
    if (JSON.stringify(truncated) !== JSON.stringify(args)) {
      changed = true;
      return { ...block, arguments: truncated } as typeof block;
    }
    return block;
  });
  return changed ? ({ ...message, content: mapped } as AssistantMessage) : message;
}

/** The note that tells the model how many older messages were removed. */
export function messagesDroppedNote(dropped: number, timestamp: number): Message {
  return {
    role: "user",
    content: [
      {
        type: "text",
        text:
          `${MESSAGES_DROPPED_PREFIX}${dropped} older message${dropped === 1 ? "" : "s"} to fit the context window; ` +
          "the Sandbox and the transcripts hold the durable state]",
      },
    ],
    timestamp,
  } as Message;
}

/**
 * Make tool calls and their results pair up again: a result whose call is gone
 * is dropped, and a call whose result is gone is removed from its assistant
 * message (with a placeholder when that leaves the message with no content).
 * Returns the same array when everything already pairs.
 */
export function repairPairing(messages: readonly Message[]): Message[] {
  const callIds = new Set<string>();
  const resultIds = new Set<string>();
  for (const message of messages) {
    if (message?.role === "assistant") {
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (block?.type === "toolCall" && typeof block.id === "string") callIds.add(block.id);
      }
    } else if (message?.role === "toolResult" && typeof message.toolCallId === "string") {
      resultIds.add(message.toolCallId);
    }
  }
  const orphanResults = new Set([...resultIds].filter((id) => !callIds.has(id)));
  const orphanCalls = new Set([...callIds].filter((id) => !resultIds.has(id)));
  if (orphanResults.size === 0 && orphanCalls.size === 0) return [...messages];
  const out: Message[] = [];
  for (const message of messages) {
    if (message?.role === "toolResult") {
      if (!orphanResults.has(message.toolCallId)) out.push(message);
      continue;
    }
    if (message?.role !== "assistant") {
      out.push(message);
      continue;
    }
    const content = (Array.isArray(message.content) ? message.content : []).filter(
      (block) => !(block?.type === "toolCall" && orphanCalls.has(block.id)),
    );
    if (content.length === (Array.isArray(message.content) ? message.content : []).length) {
      out.push(message);
      continue;
    }
    const hasVisible = content.some(
      (block) => block?.type === "toolCall" || (block?.type === "text" && block.text !== ""),
    );
    out.push(
      {
        ...message,
        content: hasVisible ? content : [...content, { type: "text", text: "[tool call removed during context compaction]" }],
      } as AssistantMessage,
    );
  }
  return out;
}

/** What one truncation did, for the compaction log. */
export interface TruncationOutcome {
  messages: Message[];
  /** How many messages the budget forced out. */
  dropped: number;
  /** True when any older interaction was reduced to its outline. */
  stripped: boolean;
  /** True when a turn's own output was too long even as the newest one. */
  clipped: boolean;
}

/**
 * OpenAI's Responses API remembers which reasoning a text or a tool call
 * followed, by the item's id, and refuses the item without it. An outlined turn
 * has lost its reasoning, so its items lose their ids: `call_1|fc_1` is `call_1`.
 */
function forgetItemIds(message: Message): Message {
  if (message.role === "toolResult") {
    const [callId = message.toolCallId, itemId] = message.toolCallId.split("|");
    return itemId === undefined ? message : { ...message, toolCallId: callId };
  }
  // `api` is missing in a transcript that something other than the Factory wrote.
  if (message.role !== "assistant" || message.api?.includes("responses") !== true) return message;
  const content = message.content.map((block) => {
    if (block.type === "toolCall") return { ...block, id: block.id.split("|")[0] ?? block.id };
    if (block.type !== "text") return block;
    const { textSignature: _forgotten, ...text } = block;
    return text;
  });
  return { ...message, content };
}

/** An old interaction without its bulk: what was done, not what came back. */
function outline(message: Message): Message {
  return forgetItemIds(stripAssistantReasoning(stripAssistantToolArgs(stripToolResultContent(message))));
}

/** One interaction unit of the history while a truncation decides about it. */
interface TruncationUnit {
  messages: Message[];
  tokens: number;
  gone?: boolean;
}

/**
 * Fit `messages` into `maxTokens` (see the module comment). Pure: the input
 * list and its messages are never mutated. A budget too small for the bootstrap
 * and the newest turn returns those, over the budget.
 */
export function truncateMessages(messages: readonly Message[], maxTokens: number): TruncationOutcome {
  const historyStart = historyStartOf(messages);
  if (historyStart === -1) return { messages: [...messages], dropped: 0, stripped: false, clipped: false };
  const bootstrap = messages.slice(0, historyStart);
  const units: TruncationUnit[] = interactionUnits(messages.slice(historyStart)).map((unit) => ({
    messages: unit,
    tokens: estimateMessagesTokens(unit),
  }));
  const target = Math.floor(maxTokens * TRUNCATION_TARGET_SHARE);

  // How far the outlining and the dropping have come, in units, and the size of
  // the context as it stands: the bootstrap, the note and the units so far.
  let outlined = 0;
  let dropped = 0;
  let gone = 0;
  let stripped = false;
  let clipped = false;
  let note: Message | null = null;
  let size = estimateMessagesTokens(bootstrap);

  const change = (unit: TruncationUnit, transform: (message: Message) => Message): boolean => {
    const next = unit.messages.map(transform);
    if (next.every((message, index) => message === unit.messages[index])) return false;
    const tokens = estimateMessagesTokens(next);
    // An outline that is no shorter than the original has nothing to offer.
    if (tokens >= unit.tokens) return false;
    size += tokens - unit.tokens;
    unit.messages = next;
    unit.tokens = tokens;
    return true;
  };

  /** Make the request fit that is sent when the context ends just before unit `end`. */
  const fit = (end: number): void => {
    if (size <= maxTokens) return;
    let newest = end - 1;
    while (newest > 0 && units[newest]?.messages[0]?.role !== "assistant") newest -= 1;
    while (size > target && outlined < newest) {
      if (change(units[outlined] as TruncationUnit, outline)) stripped = true;
      outlined += 1;
    }
    if (size <= maxTokens) return;
    if (change(units[newest] as TruncationUnit, (message) => clipToolResultContent(message))) clipped = true;
    if (size <= maxTokens) return;
    while (size > target && dropped < newest) {
      const unit = units[dropped] as TruncationUnit;
      dropped += 1;
      // What the Agent was told (its task, a review, the Operator) outlives what it did.
      if (unit.messages[0]?.role !== "assistant") continue;
      size -= unit.tokens;
      unit.gone = true;
      gone += unit.messages.length;
      size -= note === null ? 0 : estimateMessageTokens(note);
      note = messagesDroppedNote(gone, units[dropped]?.messages[0]?.timestamp ?? 0);
      size += estimateMessageTokens(note);
    }
  };

  for (let index = 0; index < units.length; index += 1) {
    const unit = units[index] as TruncationUnit;
    // The Agent made a request before each of its turns; the first one carried
    // the bootstrap alone, which is never compacted.
    if (index > 0 && unit.messages[0]?.role === "assistant") fit(index);
    size += unit.tokens;
  }
  fit(units.length);

  const kept = units.filter((unit) => unit.gone !== true);
  const result = [...bootstrap, ...(note === null ? [] : [note]), ...kept.flatMap((unit) => unit.messages)];
  return {
    messages: repairPairing(result),
    dropped: gone,
    stripped,
    clipped,
  };
}

/** The `truncation` Compaction strategy. */
export const truncationStrategy: CompactionStrategy = (messages: readonly Message[], budget): CompactionResult => {
  const outcome = truncateMessages(messages, budget.promptBudget);
  return { messages: outcome.messages, notes: truncationNotes(outcome) };
};

/** One line for the compaction log saying what the truncation did. */
export function truncationNotes(outcome: TruncationOutcome): string {
  const parts: string[] = [];
  if (outcome.dropped > 0) parts.push(`dropped ${outcome.dropped} older message${outcome.dropped === 1 ? "" : "s"}`);
  if (outcome.stripped) parts.push("older tool output omitted");
  if (outcome.clipped) parts.push("the newest tool output clipped");
  return parts.length === 0
    ? "kept the bootstrap and the last turn: nothing else could be dropped"
    : parts.join("; ");
}
