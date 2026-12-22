/**
 * Interaction units of a history (tickets 27–28).
 *
 * Several Compaction strategies cut or decide a history in whole **interaction
 * units**, so the split is one function here rather than one copy per
 * strategy:
 *
 * - an **assistant** message together with every `toolResult` message that
 *   follows it is **one** unit — however many tool calls one turn made (ticket
 *   23 runs them in parallel) and whether or not the results are in the same
 *   order as the calls;
 * - any other message (a user opening or nudge, an operator message, a wake, an
 *   existing compaction note) is a unit of its own.
 *
 * A cut between units therefore never splits a tool call from its results, and
 * replacing or dropping a whole unit never orphans a call or a result. The
 * **bootstrap** (the messages before the first assistant message — the Agent's
 * system prompt and the Session's opening) is never part of a unit: strategies
 * keep it first and unchanged.
 */
import type { Message } from "@earendil-works/pi-ai";

/**
 * Split a history into interaction units: an assistant message with the
 * tool-result messages that follow it, or any other single message.
 */
export function interactionUnits(history: readonly Message[]): Message[][] {
  const units: Message[][] = [];
  for (let index = 0; index < history.length; index += 1) {
    const message = history[index];
    if (message?.role === "assistant") {
      const unit: Message[] = [message];
      while (index + 1 < history.length && history[index + 1]?.role === "toolResult") {
        index += 1;
        unit.push(history[index]!);
      }
      units.push(unit);
    } else if (message !== undefined) {
      units.push([message]);
    }
  }
  return units;
}

/**
 * Where the history starts: the index of the first assistant message, or -1
 * when the conversation is bootstrap only (the system prompt and the Session's
 * opening, nothing to compact yet).
 */
export function historyStartOf(messages: readonly Message[]): number {
  return messages.findIndex((message) => message?.role === "assistant");
}
