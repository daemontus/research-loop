/**
 * Rebuilding a handoff's fresh context from the transcript alone (ticket 29;
 * ADR-0012).
 *
 * A `handoff-restart` compaction replaces the Agent's conversation, but the
 * transcript is append-only: every message from before the handoff stays in the file. So a
 * recovered Agent cannot simply replay its transcript — it has to replay what
 * the conversation had become. The transcript itself says where the boundary
 * is, and nothing else has to be stored:
 *
 * - the three messages a handoff inserted (the note, the Session state, the
 *   instruction to continue) carry the handoff's id (`handoffId`, the
 *   compaction record's id) and the purposes `handoff-note`, `handoff-state`
 *   and `handoff-continue`;
 * - the **last** such group in the file is the boundary that counts: a second
 *   handoff replaced the first one's fresh context, so only the newest group
 *   is replayed;
 * - the **bootstrap** is every entry before the first assistant entry or the
 *   first handoff entry, whichever comes first — the Agent's system prompt and
 *   the Session's opening, the same two messages the strategy keeps;
 * - the conversation to replay is the bootstrap, then that handoff group, then
 *   every entry after it. Everything between the bootstrap and the group is
 *   history the handoff dropped: it stays in the transcript and is not
 *   replayed.
 *
 * A transcript with no handoff in it replays in full, exactly as before ticket
 * 29. `replayedEntries` is the one function `#openAgent` uses, and the
 * compaction log is untouched by it: a recovered Agent's `consumed` count, its
 * usage dedupe, its Phase inspection and the `wait` and Job lookups still read
 * the whole transcript (`agent.entries`), never this.
 */
import type { TranscriptEntry } from "../schema.ts";

/** Where the last handoff sits in a transcript (`findHandoffBoundary`'s return type). */
interface HandoffBoundary {
  /** The handoff's id: the id of the compaction record that made it. */
  id: string;
  /** Index of the handoff's first entry (the note). */
  start: number;
  /** Index of the handoff's last entry (the instruction to continue). */
  end: number;
  /** How many entries at the start of the transcript the bootstrap is. */
  bootstrapEnd: number;
}

/**
 * The last handoff of a transcript, or null when the transcript holds none.
 * The group is the contiguous run of entries carrying that id.
 */
export function findHandoffBoundary(entries: readonly TranscriptEntry[]): HandoffBoundary | null {
  let end = -1;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entries[index]?.handoffId !== undefined) {
      end = index;
      break;
    }
  }
  if (end === -1) return null;
  const id = entries[end]!.handoffId as string;
  let start = end;
  while (start - 1 >= 0 && entries[start - 1]?.handoffId === id) start -= 1;
  const firstAssistant = entries.findIndex((entry) => entry.role === "assistant");
  const firstHandoff = entries.findIndex((entry) => entry.handoffId !== undefined);
  const stops = [firstAssistant, firstHandoff].filter((index) => index !== -1);
  const bootstrapEnd = stops.length === 0 ? entries.length : Math.min(...stops);
  return { id, start, end, bootstrapEnd };
}

/**
 * The entries a recovered Agent replays into its model context: the whole
 * transcript when it holds no handoff, and the bootstrap plus the last
 * handoff's fresh context when it does.
 */
export function replayedEntries(entries: readonly TranscriptEntry[]): TranscriptEntry[] {
  const boundary = findHandoffBoundary(entries);
  if (boundary === null) return [...entries];
  return [...entries.slice(0, boundary.bootstrapEnd), ...entries.slice(boundary.start)];
}
