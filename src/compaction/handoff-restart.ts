/**
 * The `handoff-restart` Compaction strategy (ticket 29; ADR-0012).
 *
 * SPEC feature 85 and "Compaction": "handoff restart: the agent writes its own
 * handoff note and continues in a fresh context. The new context contains the
 * bootstrap, the note and the Session state."
 *
 * Every other strategy replaces what **one request** carries. This one
 * restarts the **conversation**: when the context is over the Agent's budget,
 * the Agent's own model is asked to write a handoff note for itself, and the
 * fresh context — the bootstrap, that note, the Session state and the
 * instruction to continue — becomes the Agent's context for this request and
 * for every later one. The transcript keeps every earlier message.
 *
 * ## What one compaction does
 *
 * 1. **Nothing to hand off.** A context with no assistant message yet (only
 *    the bootstrap) is returned unchanged, with a note and **no** model call:
 *    there is nothing to write a note about.
 * 2. **The note.** The Slot's compaction model when it named one, else the
 *    Agent's own model, is asked once:
 *    `complete({ systemPrompt: HANDOFF_NOTE_PROMPT, messages: <the conversation> })`
 *    — the whole context except the Agent's leading system prompt, which the
 *    fixed handoff prompt replaces (the writer's request has one system prompt
 *    and reads the whole conversation, the pending tail included). Its answer
 *    is the note, with surrounding whitespace trimmed.
 * 3. **The fresh context**, in this order and nothing else:
 *    - the **bootstrap**: every message before the first assistant message —
 *      the system prompt and the Session's opening — minus the messages the handoff inserted,
 *      so a second handoff keeps the Agent's own two opening messages and not
 *      the previous note;
 *    - the **note**: a `user` message `[handoff note: …]\n<the note>`, recorded
 *      with purpose `handoff-note`;
 *    - the **Session state**: a `user` message `[session state: …]\n<the state
 *      the Factory rendered>`, recorded with purpose `handoff-state`;
 *    - the **instruction to continue**: a `user` message saying
 *      `Continue the task from the handoff note and the session state above.`,
 *      recorded with purpose `handoff-continue`.
 *    The three new messages carry one timestamp — the last message's — never
 *    the clock, so the transform is deterministic.
 * 4. **The budget.** If the fresh context is over `promptBudget`, the note
 *    text is clipped to the longest prefix (plus a marker) that fits, never
 *    below `HANDOFF_MIN_NOTE_CHARS`, and then the Session state the same way
 *    (floor `HANDOFF_MIN_STATE_CHARS`). The bootstrap and the instruction are
 *    never cut; a budget too small for them stays over and the framework
 *    records `overBudget: true`.
 *
 * The strategy returns the fresh context as `messages` **and** as
 * `handoff.entries` (the three new messages, with their purposes). The
 * framework (ADR-0012) replaces the Agent's conversation with `messages`,
 * appends `entries` to the transcript under the compaction record's id, and
 * keeps the old history in the transcript.
 *
 * Failure paths: a note writer that throws propagates, so the framework logs
 * "the compaction failed" and sends the request uncompacted with no record and
 * no usage row; an empty or blank answer becomes a placeholder note
 * (`HANDOFF_EMPTY_NOTE_TEXT`) rather than a silent gap; no model handle at all
 * throws (a Slot that binds `handoff-restart` always has one — the Agent's own
 * model at the latest).
 *
 * The strategy is pure: it mutates neither its input nor its options, reads no
 * clock, file or network, and the model handle is the only way out.
 */
import type { Message } from "@earendil-works/pi-ai";

import type {
  CompactionHandoffEntry,
  CompactionResult,
  CompactionRunContext,
  CompactionStrategy,
  CompactionStrategyEntry,
} from "./types.ts";
import { estimateMessagesTokens } from "./tokens.ts";
import { historyStartOf } from "./units.ts";
import { userMessageText } from "./truncate.ts";

/** The strategy's name, as a Slot's binding names it. */
export const HANDOFF_RESTART_STRATEGY = "handoff-restart";

/**
 * The fixed instruction the note writer is given as its system prompt. The
 * note is written **by the Agent, for itself**: it is what the Agent will read
 * first in the fresh context.
 */
export const HANDOFF_NOTE_PROMPT = [
  "You are an Agent that is about to continue your task in a fresh context.",
  "Your whole conversation so far is about to be replaced by a handoff note you write now, the Session state the Factory reports, and the instruction to continue.",
  "The note is the first thing you will read in the fresh context, and it is all that is left of this conversation: write it for yourself.",
  "",
  "Read the conversation below and write the note. It must say:",
  "- the task and what the Session is trying to achieve;",
  "- what you have done and where the work stands — the files you wrote, the commands you ran, the facts you observed, with the paths and outputs worth relying on;",
  "- what you established, decided or ruled out, and why;",
  "- what is left to do, in order, and the pitfalls you already hit;",
  "- anything you must not forget: protocol rules, formats, paths, constraints, the control tools you must call next.",
  "",
  "Write plain prose or short lists. Do not call tools. Answer with the note only — no preamble and no sign-off.",
].join("\n");

/** The header of the note message; the note itself follows after a newline. */
export const HANDOFF_NOTE_HEADER = "[handoff note: written by the Agent before the restart]";
/** The note message's marker: what `isHandoffNote` matches. */
export const HANDOFF_NOTE_PREFIX = "[handoff note: ";
/** The header of the Session state message. */
export const HANDOFF_STATE_HEADER = "[session state: reported by the Factory at the handoff]";
/** The Session state message's marker: what `isHandoffState` matches. */
export const HANDOFF_STATE_PREFIX = "[session state: ";
/** The last message of the fresh context: the instruction to continue (its exact text, `isHandoffContinue`). */
export const HANDOFF_CONTINUE_TEXT = "Continue the task from the handoff note and the session state above.";
/** What the note becomes when the Agent's answer was empty or blank. */
export const HANDOFF_EMPTY_NOTE_TEXT = "(the Agent wrote no handoff note: nothing of the old context was carried over)";
/** What the state message says when the Factory reported no Session state (a seam-3 test that passed none). */
export const HANDOFF_NO_STATE_TEXT = "(the Factory reported no session state for this handoff)";
/** Appended to a note the budget forced below its full length. */
export const HANDOFF_NOTE_CLIPPED = " [handoff note clipped to fit the context budget]";
/** Appended to a Session state the budget forced below its full length. */
export const HANDOFF_STATE_CLIPPED = " [session state clipped to fit the context budget]";
/** The note is never clipped below this many characters to fit the budget. */
export const HANDOFF_MIN_NOTE_CHARS = 200;
/** The Session state is never clipped below this many characters to fit the budget. */
export const HANDOFF_MIN_STATE_CHARS = 100;

/** The text of a message (its string content, or its text blocks joined by a newline). */
function textOf(message: unknown): string {
  return userMessageText(message);
}

/** True for the handoff note message of a fresh context. */
export function isHandoffNote(message: unknown): boolean {
  return (message as { role?: unknown } | null | undefined)?.role === "user" && textOf(message).startsWith(HANDOFF_NOTE_PREFIX);
}

/** True for the Session state message of a fresh context. */
export function isHandoffState(message: unknown): boolean {
  return (message as { role?: unknown } | null | undefined)?.role === "user" && textOf(message).startsWith(HANDOFF_STATE_PREFIX);
}

/** True for the instruction-to-continue message of a fresh context. */
export function isHandoffContinue(message: unknown): boolean {
  return (
    (message as { role?: unknown } | null | undefined)?.role === "user" && textOf(message).trim() === HANDOFF_CONTINUE_TEXT
  );
}

/** True for any of the three messages a handoff inserts. */
export function isHandoffMessage(message: unknown): boolean {
  return isHandoffNote(message) || isHandoffState(message) || isHandoffContinue(message);
}

/**
 * The bootstrap of a handoff: every message before the first assistant message
 * minus the three messages a handoff inserts. A second handoff therefore keeps the
 * Agent's system prompt and the Session's opening, and not the previous
 * handoff's note and state.
 */
export function handoffBootstrap(messages: readonly Message[]): Message[] {
  const end = historyStartOf(messages);
  if (end === -1) return [];
  return messages.slice(0, end).filter((message) => !isHandoffMessage(message));
}

/** The note message: the Agent's own note, in a marked `user` message. */
export function handoffNoteMessage(noteText: string, timestamp: number): Message {
  return userTextMessage(`${HANDOFF_NOTE_HEADER}\n${noteText}`, timestamp);
}

/** The Session state message: what the Factory reported, in a marked `user` message. */
export function handoffStateMessage(stateText: string, timestamp: number): Message {
  return userTextMessage(`${HANDOFF_STATE_HEADER}\n${stateText}`, timestamp);
}

/** The instruction-to-continue message that ends the fresh context. */
export function handoffContinueMessage(timestamp: number): Message {
  return userTextMessage(HANDOFF_CONTINUE_TEXT, timestamp);
}

function userTextMessage(text: string, timestamp: number): Message {
  return { role: "user", content: [{ type: "text", text }], timestamp } as Message;
}

/** One fresh context: the messages the request carries and the entries the transcript records. */
interface HandoffFreshContext {
  messages: Message[];
  /** The three new messages, in order, each with the purpose it is recorded under. */
  entries: CompactionHandoffEntry[];
}

/** Build the fresh context from a bootstrap, a note and a Session state. */
export function handoffFreshContext(input: {
  bootstrap: readonly Message[];
  noteText: string;
  stateText: string;
  timestamp: number;
}): HandoffFreshContext {
  const note = handoffNoteMessage(input.noteText, input.timestamp);
  const state = handoffStateMessage(input.stateText, input.timestamp);
  const continueMessage = handoffContinueMessage(input.timestamp);
  const entries: CompactionHandoffEntry[] = [
    { purpose: "handoff-note", message: note },
    { purpose: "handoff-state", message: state },
    { purpose: "handoff-continue", message: continueMessage },
  ];
  return { messages: [...input.bootstrap, note, state, continueMessage], entries };
}

/** The note text: the Agent's answer with surrounding whitespace trimmed, or the placeholder when it said nothing. */
export function normaliseHandoffNote(text: string): { noteText: string; empty: boolean } {
  const trimmed = typeof text === "string" ? text.trim() : "";
  if (trimmed === "") return { noteText: HANDOFF_EMPTY_NOTE_TEXT, empty: true };
  return { noteText: trimmed, empty: false };
}

/**
 * Clip `text` to the longest prefix (plus `marker`) whose fresh context fits
 * `promptBudget`, never below `min` characters; a text already at or below
 * `min`, or one that fits as it is, comes back untouched. The floor is used
 * when even that does not fit — the caller then reports the result as over
 * budget, exactly as the other strategies do.
 */
function clipToFit(
  make: (text: string) => HandoffFreshContext,
  text: string,
  min: number,
  marker: string,
  fits: (fresh: HandoffFreshContext) => boolean,
): { text: string; clipped: boolean } {
  if (fits(make(text))) return { text, clipped: false };
  if (text.length <= min) return { text, clipped: false };
  const clipped = (length: number): string => `${text.slice(0, length)}${marker}`;
  if (!fits(make(clipped(min)))) return { text: clipped(min), clipped: true };
  let low = min;
  let high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(make(clipped(middle)))) low = middle;
    else high = middle - 1;
  }
  return { text: clipped(low), clipped: true };
}

/**
 * The `handoff-restart` Compaction strategy: the Agent writes its own handoff
 * note and continues in a fresh context — the bootstrap, the note, the Session
 * state and the instruction to continue.
 */
export const handoffRestartStrategy: CompactionStrategy = async (
  messages: readonly Message[],
  budget,
  compactionModel,
  _options,
  context?: CompactionRunContext,
): Promise<CompactionResult> => {
  const start = historyStartOf(messages);
  if (start === -1) {
    return {
      messages: [...messages],
      notes: "only the bootstrap is in the context: nothing to hand off yet",
    };
  }
  if (compactionModel === undefined) {
    throw new Error(
      "the handoff-restart Compaction strategy writes the handoff note with a model, and the Slot named none " +
        "(it writes with the Agent's own model when the Slot names no compaction model)",
    );
  }
  const bootstrap = handoffBootstrap(messages);
  // The writer reads the whole conversation: everything but the Agent's
  // leading system prompt, which the fixed handoff prompt replaces.
  const writerMessages = messages[0]?.role === "system" ? messages.slice(1) : [...messages];
  const answer = await compactionModel.complete({ systemPrompt: HANDOFF_NOTE_PROMPT, messages: writerMessages });
  const { noteText, empty } = normaliseHandoffNote(answer.text);
  const stateText = typeof context?.sessionState === "string" && context.sessionState.trim() !== ""
    ? context.sessionState
    : HANDOFF_NO_STATE_TEXT;
  const last = messages[messages.length - 1] as { timestamp?: unknown } | undefined;
  const timestamp = typeof last?.timestamp === "number" ? last.timestamp : 0;

  const fits = (fresh: HandoffFreshContext): boolean =>
    estimateMessagesTokens(fresh.messages) <= budget.promptBudget;
  // 1. the note, 2. the Session state: each clipped only as far as the budget
  // requires, never below its floor, and never cut at all when it fits.
  const note = clipToFit(
    (text) => handoffFreshContext({ bootstrap, noteText: text, stateText, timestamp }),
    noteText,
    HANDOFF_MIN_NOTE_CHARS,
    HANDOFF_NOTE_CLIPPED,
    fits,
  );
  const state = clipToFit(
    (text) => handoffFreshContext({ bootstrap, noteText: note.text, stateText: text, timestamp }),
    stateText,
    HANDOFF_MIN_STATE_CHARS,
    HANDOFF_STATE_CLIPPED,
    fits,
  );
  const fresh = handoffFreshContext({ bootstrap, noteText: note.text, stateText: state.text, timestamp });
  const tokensAfter = estimateMessagesTokens(fresh.messages);
  const parts: string[] = [
    `wrote a handoff note (${note.text.length} characters) with ${compactionModel.spec} and restarted in a fresh ` +
      `context: bootstrap + note + session state, ${tokensAfter} tokens`,
  ];
  if (empty) parts.push("the Agent's answer was empty, so a placeholder note was written");
  if (note.clipped) parts.push(`the note was clipped to ${note.text.length} characters to fit the budget`);
  if (state.clipped) parts.push(`the session state was clipped to ${state.text.length} characters to fit the budget`);
  if (tokensAfter > budget.promptBudget) {
    parts.push(`still over the budget (${tokensAfter} > ${budget.promptBudget})`);
  }
  return {
    messages: fresh.messages,
    notes: parts.join("; "),
    handoff: { entries: fresh.entries },
  };
};

/** The registry entry of the built-in `handoff-restart` strategy. */
export function handoffRestartEntry(): CompactionStrategyEntry {
  return {
    name: HANDOFF_RESTART_STRATEGY,
    description:
      "the Agent writes its own handoff note (with its own model, or the Slot's compaction model) and continues in a " +
      "fresh context of bootstrap + note + Session state; the transcript keeps the whole history",
    requiresModel: false,
    handoff: true,
    run: handoffRestartStrategy,
  };
}
