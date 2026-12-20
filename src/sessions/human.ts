/**
 * Human messages (ticket 12): a message the Operator sends to one Agent of a
 * Session, through `POST /api/sessions/{id}/agents/{slot}/messages`.
 *
 * The text is stored in SQLite as a **pending** human message, so it survives
 * a daemon restart, and is delivered to the Agent as a Factory message with
 * `purpose: "human"` and `source: "operator"`. The transcript entry carries the
 * message's id (`humanMessageId`), which is how a crash between recording the
 * entry and marking the row delivered never delivers the same message twice.
 */
import type { HumanMessageRow } from "../daemon/store.ts";
import type { HumanMessage } from "../schema.ts";

/**
 * How a human message is worded to the Agent it wakes. It says who it is from
 * and that it is not a Workflow control message, so the Agent does not mistake
 * it for the task, a review request or a correction.
 */
export function humanMessageText(text: string): string {
  return [
    "## Message from the Operator",
    "",
    text,
    "",
    "The Operator sent you this message while the Session was waiting. Its arrival does not change the " +
      "Session's state: deal with the message in this turn, then end your turn as you normally would.",
  ].join("\n");
}

/** A stored human message as the API reports it. */
export function toHumanMessage(row: HumanMessageRow): HumanMessage {
  return {
    id: row.id,
    sessionId: row.sessionId,
    slot: row.slot,
    text: row.text,
    createdAt: row.createdAt,
    deliveredAt: row.deliveredAt,
  };
}
