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
import type { HumanMessage, HumanMessageOrigin } from "../schema.ts";

/**
 * How a human message is worded to the Agent it wakes. It says who it is from
 * and that it is not a Workflow control message, so the Agent does not mistake
 * it for the task, a review request or a correction.
 *
 * A message the Factory routed from a GitHub `@mention` (ticket 34) is a
 * message from an allowlisted user of the Session's Project, not from the
 * Operator: `origin` says which, and the heading says so.
 */
export function humanMessageText(text: string, origin: HumanMessageOrigin = "operator"): string {
  if (origin === "github") {
    return [
      "## Message from GitHub",
      "",
      text,
      "",
      "This message came from an allowlisted user of the Project, as a GitHub `@mention` on the issue or pull " +
        "request this Session is bound to. Its arrival does not change the Session's state: deal with the message, " +
        "then carry on where you left off. If you had already handed your work over, just end your turn.",
    ].join("\n");
  }
  return [
    "## Message from the Operator",
    "",
    text,
    "",
    "The arrival of this message does not change the Session's state: deal with the message, then carry on where " +
      "you left off. If you had already handed your work over, just end your turn.",
  ].join("\n");
}

/** A stored human message as the API reports it. */
export function toHumanMessage(row: HumanMessageRow): HumanMessage {
  return {
    id: row.id,
    sessionId: row.sessionId,
    slot: row.slot,
    text: row.text,
    origin: row.origin,
    createdAt: row.createdAt,
    deliveredAt: row.deliveredAt,
  };
}
