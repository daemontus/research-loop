/**
 * The `truncation` Compaction strategy: v1's heuristics, ported (ticket 26).
 *
 * v1 compacted when a Provider stopped the answer with `stopReason: "length"`.
 * v2 compacts **before** a request, when the estimated context is over the
 * Agent's budget (`needsCompaction`), and the transform is the same one v1
 * applied, ported rule for rule from `v1/agent/lib/context-compaction.mjs`:
 *
 * 1. **Strip tool-result bodies** — every result becomes the one-line
 *    `TOOL_OUTPUT_OMITTED` note — except the results of the **most recent
 *    assistant turn** (the model has usually not read those yet), which are
 *    kept but **clipped** to `RECENT_TOOL_RESULT_MAX_CHARS`.
 * 2. **Truncate long tool-call arguments** in every assistant message
 *    (`MAX_TOOL_ARG_STRING` per string; `write_file`/`edit_file` bodies are the
 *    dominant source of growth and are recoverable from the Sandbox).
 * 3. **Shrink earlier compaction notes** to their marker line.
 * 4. **Drop thinking** from every session older than the previous one (the
 *    messages after the last compaction marker).
 * 5. **Drop the oldest messages** until the estimate fits the budget, keeping
 *    the **bootstrap** (every message before the first assistant message) and
 *    the last assistant turn, and never letting the kept tail start with an
 *    orphaned tool result. A short note says how many messages went.
 *
 * What changed against v1, and why (recorded in `docs/v2/PROGRESS.md` under
 * "Decisions for human review"):
 *
 * - the budget is in **tokens** (`estimateMessagesTokens`, the one counting rule
 *   of `tokens.ts`) rather than in characters, so the trigger, the strategy and
 *   the tests speak the same unit; the char-based constants (8000, 500, 200)
 *   are kept as they were and only the message-size accounting moved;
 * - v1 injected a compaction note **into the conversation**. In v2 the
 *   transcript is append-only and a compaction only changes what is **sent**,
 *   so the note (and the marker) exist in the transformed request only and
 *   never in the Agent's transcript. A consequence: the input of a compaction
 *   is the full transcript, so there is never a marker in it, and
 *   `previousSessionStartIndex` is always 0 — nothing is older than "the
 *   previous session", so rule 4 drops no thinking. The rules are ported and
 *   tested as they were, and a strategy of tickets 27–29 that replays its own
 *   compacted context may rely on them;
 * - v1 ran the transform on a stop, v2 runs it before a request; the guard
 *   against an endless loop is v1's too (see `docs/v2/compaction.md`: one
 *   compaction per request, then the request goes out even if it is still over
 *   budget);
 * - pairing is repaired as a last step (`repairPairing`): a tool result whose
 *   call is gone, or a call whose result is gone, is dropped with its partner,
 *   so a strategy can never hand the model half a tool interaction.
 */
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";

import type { CompactionResult, CompactionStrategy } from "./types.ts";
import { CHARS_PER_TOKEN, estimateMessageTokens } from "./tokens.ts";

export const COMPACTION_MARKER_PREFIX = "[context compaction ";

export const TOOL_OUTPUT_OMITTED =
  "[tool output omitted during context compaction; re-run the tool if you still need the data]";

export const TOOL_ARGS_OMITTED = "[older tool-call arguments truncated during context compaction]";

export const TOOL_OUTPUT_CLIPPED = "[tool output clipped during context compaction; re-run the tool for the rest]";

export const COMPACTION_NOTE_SHRUNK = "[earlier compaction note shortened]";

export const MESSAGES_DROPPED_PREFIX = "[context compaction removed ";

/** Longest text kept for one recent tool result that survives compaction (v1's constant). */
export const RECENT_TOOL_RESULT_MAX_CHARS = 8000;

/** Maximum length kept for any single string inside older tool-call arguments (v1's constant). */
export const MAX_TOOL_ARG_STRING = 500;

/** Room kept for the "removed N messages" note itself: v1's 200 characters, in tokens. */
export const COMPACTION_NOTE_RESERVE_TOKENS = Math.ceil(200 / CHARS_PER_TOKEN);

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

/** True for the v1 compaction marker message (`[context compaction N]…`). */
export function isCompactionMarker(message: unknown): boolean {
  const record = message as { role?: unknown } | null | undefined;
  if (record?.role !== "user") return false;
  return userMessageText(record).startsWith(COMPACTION_MARKER_PREFIX);
}

/**
 * Index of the first message of the previous session (after the last compaction
 * marker); 0 when there is no marker, so the whole history is "the previous
 * session".
 */
export function previousSessionStartIndex(messages: readonly unknown[]): number {
  let lastMarker = -1;
  for (let index = 0; index < messages.length; index += 1) {
    if (isCompactionMarker(messages[index])) lastMarker = index;
  }
  return lastMarker === -1 ? 0 : lastMarker + 1;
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

/** The ids of the tool calls of the last assistant message (whose results the model has not read yet). */
export function lastTurnToolCallIds(messages: readonly Message[]): Set<string> {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "assistant") continue;
    const ids = new Set<string>();
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (block?.type === "toolCall" && typeof block.id === "string") ids.add(block.id);
    }
    return ids;
  }
  return new Set<string>();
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

/** Reduce an earlier compaction note to its marker line. */
export function shrinkCompactionNote(message: Message): Message {
  if (!isCompactionMarker(message)) return message;
  const text = userMessageText(message);
  const firstLine = text.split("\n", 1)[0] ?? "";
  if (text === firstLine || text === `${firstLine}\n${COMPACTION_NOTE_SHRUNK}`) return message;
  return { ...message, content: [{ type: "text", text: `${firstLine}\n${COMPACTION_NOTE_SHRUNK}` }] };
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
 * Drop the oldest messages until the estimate fits `maxTokens`. The head (every
 * message before the first assistant reply — the bootstrap: the system prompt
 * and the Session's opening) and the last assistant turn always stay; the kept
 * tail never starts with an orphaned tool result. A short note says how many
 * messages were removed.
 *
 * A budget too small for the head and the last turn returns those, over budget:
 * the transform never drops the bootstrap, and never cuts the turn the model is
 * about to answer.
 */
export function trimToTokenBudget(messages: readonly Message[], maxTokens: number): Message[] {
  return trimToTokenBudgetWithCount(messages, maxTokens).messages;
}

/** `trimToTokenBudget`, also saying how many messages the budget forced out. */
export function trimToTokenBudgetWithCount(
  messages: readonly Message[],
  maxTokens: number,
): { messages: Message[]; dropped: number } {
  const list = Array.isArray(messages) ? messages : [];
  if (!(maxTokens > 0) || list.length < 3) return { messages: [...list], dropped: 0 };
  const sizes = list.map((message) => estimateMessageTokens(message));
  const total = sizes.reduce((sum, size) => sum + size, 0);
  if (total <= maxTokens) return { messages: [...list], dropped: 0 };

  const headEnd = list.findIndex((message) => message?.role === "assistant");
  if (headEnd <= 0) return { messages: [...list], dropped: 0 };
  const headSize = sizes.slice(0, headEnd).reduce((sum, size) => sum + size, 0);

  // Latest point the kept tail may start at: the last assistant message.
  let latestStart = list.length - 1;
  for (let index = list.length - 1; index >= headEnd; index -= 1) {
    if (list[index]?.role === "assistant") {
      latestStart = index;
      break;
    }
  }
  let budget = maxTokens - headSize - COMPACTION_NOTE_RESERVE_TOKENS;
  let start = list.length;
  while (start - 1 >= headEnd && (start > latestStart || budget - (sizes[start - 1] ?? 0) >= 0)) {
    start -= 1;
    budget -= sizes[start] ?? 0;
  }
  // Never begin with a tool result whose call was dropped.
  while (start < list.length && list[start]?.role === "toolResult") start += 1;
  if (start <= headEnd) return { messages: [...list], dropped: 0 };
  const dropped = start - headEnd;
  const note = messagesDroppedNote(dropped, list[start]?.timestamp ?? Date.now());
  return { messages: [...list.slice(0, headEnd), note, ...list.slice(start)], dropped };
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
  /** True when any tool result's body was replaced by the omitted note. */
  stripped: boolean;
}

/**
 * v1's transform, in one function: apply the heuristics, then fit the budget.
 * Pure: the input list and its messages are never mutated.
 */
export function truncateMessages(messages: readonly Message[], maxTokens: number): TruncationOutcome {
  const list = Array.isArray(messages) ? messages : [];
  const keepReasoningFrom = previousSessionStartIndex(list);
  const recentIds = lastTurnToolCallIds(list);
  let stripped = false;
  const heuristics = list.map((message, index) => {
    let next: Message =
      message?.role === "toolResult" && recentIds.has(message.toolCallId)
        ? clipToolResultContent(message)
        : stripToolResultContent(message);
    if (message?.role === "toolResult" && next !== message) stripped = true;
    next = stripAssistantToolArgs(next);
    next = shrinkCompactionNote(next);
    if (index < keepReasoningFrom) next = stripAssistantReasoning(next);
    return next;
  });
  const trimmed = trimToTokenBudgetWithCount(heuristics, maxTokens);
  return { messages: repairPairing(trimmed.messages), dropped: trimmed.dropped, stripped };
}

/**
 * The `truncation` Compaction strategy: v1's heuristics, the default of every
 * Slot. It never calls a compaction model.
 */
export const truncationStrategy: CompactionStrategy = (
  messages: readonly Message[],
  budget,
): CompactionResult => {
  const outcome = truncateMessages(messages, budget.promptBudget);
  return {
    messages: outcome.messages,
    notes: truncationNotes(outcome),
  };
};

/** One line for the compaction log saying what the truncation did. */
export function truncationNotes(outcome: TruncationOutcome): string {
  const parts: string[] = [];
  if (outcome.dropped > 0) parts.push(`dropped ${outcome.dropped} older message${outcome.dropped === 1 ? "" : "s"}`);
  if (outcome.stripped) parts.push("older tool output omitted");
  return parts.length === 0
    ? "kept the bootstrap and the last turn: nothing else could be dropped"
    : parts.join("; ");
}
