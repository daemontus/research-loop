/**
 * The `triage-walk` Compaction strategy (ticket 28).
 *
 * SPEC feature 87: "the compaction model gets the whole session as a cached
 * prefix and returns a structured keep / keep-output / summarize (with
 * replacement text) / drop decision per interaction, for windows of about 20
 * interactions per call".
 *
 * The strategy is a pure transform (`docs/v2/compaction.md`): messages and a
 * budget in, messages out. Its one way out is the Slot's compaction model.
 *
 * ## What one compaction does
 *
 * 1. **Interactions.** The history (every message after the bootstrap: the
 *    system prompt and the Session's opening) is split into **interaction
 *    units** (`units.ts`): an assistant message with the tool results that
 *    follow it is one interaction; any other message is an interaction of its
 *    own. The bootstrap is never an interaction: it is kept first, unchanged,
 *    and never named in a question. Interaction ids are `i0`, `i1`, … in
 *    history order.
 * 2. **Windows.** The interactions are cut into consecutive windows of at most
 *    `windowSize` interactions (option, default 20, 1–200) in order. Every
 *    interaction is in **exactly one** window question: `[0, windowSize)`,
 *    `[windowSize, 2 * windowSize)`, … A history with fewer interactions than
 *    one window is one window covering all of them; a history with no
 *    interaction makes **no** call and is returned unchanged with a note.
 * 3. **The cached prefix.** Every compaction-model call has the same
 *    **cacheable prefix**, byte for byte:
 *
 *    - `systemPrompt`: `TRIAGE_WALK_PROMPT`, one fixed instruction;
 *    - `messages[0]`: one `user` message carrying `renderTriageSession(...)`,
 *      a deterministic rendering of the **whole session** — the bootstrap
 *      (tagged `[bootstrap]`) and every interaction (tagged `[iN]`) in order,
 *      from the input messages as they are.
 *
 *    The only part that differs between calls is `messages[1]`, the window
 *    question (`triageWindowQuestion`), which names the interaction ids of
 *    that window and asks for the JSON answer. No clock, no counter and no
 *    per-call field goes into the prefix, so a compaction model's provider
 *    cache (prompt caching) can reuse it for every window of the compaction
 *    and for the next compaction of the same session.
 * 4. **The structured answer.** The question asks for JSON only:
 *    `{"decisions":[{"id":"i12","decision":"keep","summary":"…"}]}` where
 *    `decision` is `keep`, `keep-output`, `summarize` (with a non-empty
 *    `summary`: the replacement text) or `drop`. An `id` is an interaction id
 *    (`i12`) or the 0-based history index (`12`); every interaction of the
 *    window needs exactly one decision. Malformed output never throws and
 *    never loses a message: an interaction whose decision is missing, invalid
 *    or duplicated defaults to `keep` and is counted (`malformed`), and an
 *    answer that is not usable JSON (or not the documented object) defaults
 *    **every** interaction of its window to `keep`; the count is in the notes.
 *    Only a compaction model that **throws** propagates, so the framework logs
 *    the failure and sends the request uncompacted (ticket 26's rule).
 * 5. **The decisions are applied**, in history order, one interaction at a
 *    time:
 *
 *    - `keep`: the interaction's messages, unchanged;
 *    - `keep-output`: its tool results are kept and the assistant message is
 *      kept as a **call skeleton** — its text and thinking blocks are dropped
 *      and every `toolCall` becomes `{ type, id, name, arguments: {} }` — so
 *      the calls still pair with their results; an interaction with no tool
 *      result (a plain user or assistant message) is kept unchanged;
 *    - `summarize`: the whole interaction (a call and its results together) is
 *      replaced by one `user` message, a single text block
 *      `[triage note: interaction i3, 2 messages]\n<the replacement text>`
 *      (`TRIAGE_NOTE_PREFIX`), timestamped with the interaction's first
 *      message so the transform is deterministic. It never has a tool call or
 *      a tool result block and never a `toolCallId`;
 *    - `drop`: the interaction is removed (a call and its results together).
 *
 *    Because every decision is taken on a **whole** interaction unit, tool
 *    calls and results stay paired whatever the model decided.
 * 6. **The budget.** The result is estimated with the one counting rule. If it
 *    is at or under `budget.promptBudget` it is the result. If it is still
 *    over, the `truncation` heuristics run **on that result in-process, with no
 *    further compaction-model call** (`truncateMessages`), and the notes say
 *    so. A budget too small for the bootstrap and the last kept turn cannot be
 *    met: the result stays over and the framework records `overBudget: true`.
 *
 * The strategy mutates nothing it is given and is deterministic for the same
 * model answers.
 */
import type { Message } from "@earendil-works/pi-ai";

import type {
  CompactionModel,
  CompactionOptionSpec,
  CompactionOptions,
  CompactionResult,
  CompactionStrategy,
  CompactionStrategyEntry,
} from "./types.ts";
import { estimateMessagesTokens } from "./tokens.ts";
import { truncateMessages, truncationNotes, userMessageText } from "./truncate.ts";
import { historyStartOf, interactionUnits } from "./units.ts";

/** The strategy's name, as a Slot binding and `GET /api/compaction-strategies` spell it. */
export const TRIAGE_WALK_STRATEGY = "triage-walk";

/** The option name: how many consecutive interactions one call is asked about. */
export const WINDOW_SIZE_OPTION = "windowSize";

/** How many interactions one window question covers by default. */
export const DEFAULT_WINDOW_SIZE = 20;

/** The window option is a whole number in this range. */
export const MIN_WINDOW_SIZE = 1;
export const MAX_WINDOW_SIZE = 200;

/** The strategy's option specs: what `GET /api/compaction-strategies` reports and launch validates. */
export const TRIAGE_WALK_OPTIONS: readonly CompactionOptionSpec[] = [
  {
    name: WINDOW_SIZE_OPTION,
    description:
      "how many consecutive interactions each compaction-model call is asked about, in history order; the last window may be smaller",
    default: DEFAULT_WINDOW_SIZE,
    min: MIN_WINDOW_SIZE,
    max: MAX_WINDOW_SIZE,
  },
];

/** The fixed instruction every compaction-model call of this strategy carries (part of the cached prefix). */
export const TRIAGE_WALK_PROMPT =
  "You are compacting the context of an AI agent by walking through its session interaction by interaction. " +
  "The whole session is given to you as a cached prefix: each message is tagged with the interaction it belongs " +
  "to ([i0], [i1], … in history order), and the lines tagged [bootstrap] are the system prompt and the Session's " +
  "opening, which are always kept unchanged and are never part of a decision. Each question names a window of " +
  "consecutive interactions and asks for exactly one decision for each of them: keep (leave the interaction as " +
  "it is), keep-output (keep only its tool results and drop the assistant's text, thinking and tool-call " +
  "arguments), summarize (replace the whole interaction with one short note whose text you supply) or drop " +
  "(remove the interaction). Keep what the agent still needs to finish its task; drop or summarize what it no " +
  "longer needs. Answer each question with JSON only, exactly as the question asks.";

/** The header of the session rendering in `messages[0]` (part of the cached prefix). */
export const TRIAGE_SESSION_HEADER =
  "The whole session follows, in history order. Every message is tagged with the interaction it belongs to: " +
  "[i0], [i1], … Each interaction is decided exactly once, when a window question names it. Messages tagged " +
  "[bootstrap] come before the first interaction: they are always kept unchanged and are never decided or named " +
  "in a window.";

/** The prefix of a summary note this strategy writes (the rest of its text is the compaction model's replacement text). */
export const TRIAGE_NOTE_PREFIX = "[triage note: ";

/** The name a decision has in the model's JSON answer. */
export type TriageDecisionKind = "keep" | "keep-output" | "summarize" | "drop";

/** One applied decision: what happens to one interaction. */
export type TriageDecision =
  | { kind: "keep" }
  | { kind: "keep-output" }
  | { kind: "drop" }
  | { kind: "summarize"; summary: string };

const DECISION_KINDS: readonly string[] = ["keep", "keep-output", "summarize", "drop"];

/** The interaction id of the interaction at a 0-based history index: `i0`, `i1`, … */
export function interactionId(index: number): string {
  return `i${index}`;
}

/** The text of a summary note: the documented header and then the model's replacement text verbatim. */
export function triageNoteText(input: { index: number; count: number; summary: string }): string {
  const header =
    `${TRIAGE_NOTE_PREFIX}interaction ${interactionId(input.index)}, ${input.count} ` +
    `message${input.count === 1 ? "" : "s"}]`;
  return `${header}\n${input.summary}`;
}

/** Build the one summary-note message of a summarised interaction: a `user` message with one text block. */
export function triageNote(input: {
  index: number;
  count: number;
  summary: string;
  timestamp: number;
}): Message {
  return {
    role: "user",
    content: [{ type: "text", text: triageNoteText(input) }],
    timestamp: input.timestamp,
  } as Message;
}

/** True for a message this strategy wrote: a `user` message carrying the triage-note header. */
export function isTriageNote(message: unknown): boolean {
  const record = message as { role?: unknown } | null | undefined;
  if (record?.role !== "user") return false;
  return userMessageText(record).startsWith(TRIAGE_NOTE_PREFIX);
}

/**
 * One message rendered as deterministic text for the cached prefix: its role,
 * then its text, thinking and tool-call blocks in their order (`toolCall id
 * name arguments`), a tool result with its call id and status. No clock, no
 * index of its own — the caller adds the interaction tag — so the same message
 * always renders to the same bytes.
 */
export function renderTriageMessage(message: Message): string {
  const role = typeof message?.role === "string" ? message.role : "unknown";
  const content = (message as { content?: unknown }).content;
  const parts: string[] = [];
  if (typeof content === "string") {
    parts.push(content);
  } else if (Array.isArray(content)) {
    for (const raw of content) {
      const block = (raw ?? {}) as { type?: unknown; [key: string]: unknown };
      if (block.type === "text") parts.push(`text: ${typeof block.text === "string" ? block.text : ""}`);
      else if (block.type === "thinking") {
        parts.push(`thinking: ${typeof block.thinking === "string" ? block.thinking : ""}`);
      } else if (block.type === "toolCall") {
        parts.push(
          `toolCall ${String(block.id ?? "")} ${String(block.name ?? "")} ${JSON.stringify(block.arguments ?? {})}`,
        );
      } else if (block.type === "image") {
        parts.push(`image (${String(block.mimeType ?? block.mediaType ?? "unknown")})`);
      } else {
        parts.push(JSON.stringify(block));
      }
    }
  } else if (content !== undefined) {
    parts.push(JSON.stringify(content));
  }
  const header =
    message.role === "toolResult"
      ? `toolResult ${String((message as { toolCallId?: unknown }).toolCallId ?? "")} ` +
        `${(message as { isError?: unknown }).isError === true ? "(error)" : "(ok)"}`
      : role;
  return parts.length === 0 ? header : `${header}:\n${parts.join("\n")}`;
}

/**
 * Render the whole session for `messages[0]` — the cached prefix every window
 * call carries. The bootstrap is tagged `[bootstrap]`; every interaction's
 * messages are tagged with its id `[iN]`. Deterministic: the same messages
 * always give the same bytes.
 */
export function renderTriageSession(input: {
  bootstrap: readonly Message[];
  units: readonly (readonly Message[])[];
}): string {
  const lines: string[] = [TRIAGE_SESSION_HEADER];
  const push = (tag: string, message: Message): void => {
    const rendered = renderTriageMessage(message);
    for (const line of rendered.split("\n")) lines.push(`${tag} ${line}`);
  };
  for (const message of input.bootstrap) push("[bootstrap]", message);
  input.units.forEach((unit, index) => {
    const tag = `[${interactionId(index)}]`;
    for (const message of unit) push(tag, message);
  });
  return lines.join("\n");
}

/** The per-window question — the one message of a call that differs from every other window call. */
export function triageWindowQuestion(input: {
  window: number;
  windows: number;
  ids: readonly string[];
}): string {
  const ids = input.ids.join(", ");
  return [
    `Triage window ${input.window} of ${input.windows}. It covers interactions: ${ids}.`,
    `Answer with JSON only: no prose and no code fence. ` +
      `{"decisions":[{"id":"<interaction id>","decision":"keep"|"keep-output"|"summarize"|"drop","summary":"<replacement text, summarize only>"}]}`,
    `Give exactly one decision for each interaction of this window, in this order: ${ids}.`,
    '"keep" leaves the interaction as it is; "keep-output" keeps only its tool results and drops the assistant ' +
      'text, thinking and tool-call arguments; "summarize" replaces the whole interaction with one note carrying ' +
      '"summary"; "drop" removes the interaction.',
  ].join("\n");
}

/** One window's parsed answer: one decision per interaction of the window, and how many were kept by default. */
export interface TriageWindowAnswer {
  decisions: TriageDecision[];
  /** Interactions kept by default because the answer or their decision was malformed. */
  malformed: number;
}

/** Pull a JSON value out of a model answer: plain JSON, a code fence, or JSON wrapped in prose. */
function extractTriageJson(text: string): unknown {
  const candidates: string[] = [];
  const trimmed = text.trim();
  if (trimmed !== "") candidates.push(trimmed);
  const fence = /```(?:json)?[ \t]*\r?\n?([\s\S]*?)```/i.exec(text);
  if (fence?.[1] !== undefined && fence[1].trim() !== "") candidates.push(fence[1].trim());
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first !== -1 && last > first) candidates.push(text.slice(first, last + 1));
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate) as unknown;
    } catch {
      // try the next shape
    }
  }
  return undefined;
}

/** Resolve one `id` of the answer to a position inside the window, or null when it names none. */
function windowPosition(id: unknown, firstIndex: number, count: number): number | null {
  let index: number | null = null;
  if (typeof id === "number" && Number.isInteger(id)) index = id;
  else if (typeof id === "string") {
    const trimmed = id.trim();
    const match = /^i(\d+)$/.exec(trimmed) ?? /^(\d+)$/.exec(trimmed);
    if (match?.[1] !== undefined) index = Number.parseInt(match[1], 10);
  }
  if (index === null) return null;
  const position = index - firstIndex;
  return position < 0 || position >= count ? null : position;
}

/**
 * Parse one window's answer into a decision per interaction of that window.
 *
 * Tolerant but safe:
 * - plain JSON, a fenced block or JSON wrapped in prose is found
 *   (`extractTriageJson`);
 * - an answer that is not a JSON object with a `decisions` array, or an empty
 *   answer, is **one unusable answer**: every interaction of the window is
 *   kept and counted malformed;
 * - an entry with no usable `id` or an `id` outside the window is ignored (and
 *   the interactions it left without a decision are counted);
 * - an interaction named twice is ambiguous: it is kept and counted once;
 * - an unknown `decision`, or `summarize` without non-empty `summary` text, is
 *   malformed: that interaction is kept and counted;
 * - extra fields on the object or an entry are ignored;
 * - an interaction of the window with no decision is kept and counted.
 *
 * `malformed` is the number of interactions kept by default because the output
 * was not usable for them; it never counts an interaction whose decision was
 * applied.
 */
export function parseTriageWindowAnswer(input: {
  text: string;
  firstIndex: number;
  count: number;
}): TriageWindowAnswer {
  const { firstIndex, count } = input;
  const keep = (): TriageDecision => ({ kind: "keep" });
  const allKept = (): TriageWindowAnswer => ({
    decisions: Array.from({ length: count }, keep),
    malformed: count,
  });
  const parsed = extractTriageJson(input.text);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return allKept();
  const list = (parsed as { decisions?: unknown }).decisions;
  if (!Array.isArray(list)) return allKept();

  const decided: Array<TriageDecision | null> = Array.from({ length: count }, () => null);
  const seen = new Set<number>();
  const ambiguous = new Set<number>();
  const defaulted = new Set<number>();
  for (const raw of list as unknown[]) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
    const entry = raw as { id?: unknown; decision?: unknown; summary?: unknown };
    const position = windowPosition(entry.id, firstIndex, count);
    if (position === null) continue;
    if (seen.has(position)) {
      // The same interaction named again: ambiguous, so it stays and counts once.
      if (!ambiguous.has(position)) {
        ambiguous.add(position);
        decided[position] = null;
      }
      continue;
    }
    seen.add(position);
    const kind = entry.decision;
    if (typeof kind !== "string" || !DECISION_KINDS.includes(kind)) {
      decided[position] = { kind: "keep" };
      // Marked malformed below through `defaulted`.
      defaulted.add(position);
      continue;
    }
    if (kind === "summarize") {
      const summary = typeof entry.summary === "string" ? entry.summary : "";
      if (summary.trim() === "") {
        decided[position] = { kind: "keep" };
        defaulted.add(position);
        continue;
      }
      decided[position] = { kind: "summarize", summary };
      continue;
    }
    decided[position] = { kind: kind as "keep" | "keep-output" | "drop" };
  }

  const decisions: TriageDecision[] = [];
  let malformed = 0;
  for (let position = 0; position < count; position += 1) {
    if (ambiguous.has(position)) {
      decisions.push(keep());
      malformed += 1;
      continue;
    }
    const decision = decided[position];
    if (decision === null || decision === undefined) {
      // No valid decision for this interaction: it stays, and is counted.
      decisions.push(keep());
      malformed += 1;
      continue;
    }
    decisions.push(decision);
    if (defaulted.has(position)) malformed += 1;
  }
  return { decisions, malformed };
}

/** The timestamp of an interaction's first message (never the clock). */
function firstTimestamp(unit: readonly Message[]): number {
  const value = (unit[0] as { timestamp?: unknown } | undefined)?.timestamp;
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * `keep-output` on one interaction: keep its tool results and the assistant
 * message as a minimal call skeleton (text, thinking and the call arguments
 * dropped), so the calls still pair with their results. An interaction with no
 * tool result (or no tool call) is kept unchanged: nothing is lost silently.
 */
function keepOutputOf(unit: readonly Message[]): Message[] {
  const assistant = unit.find((message) => message?.role === "assistant");
  const results = unit.filter((message) => message?.role === "toolResult");
  if (assistant === undefined || results.length === 0) return [...unit];
  const content = Array.isArray(assistant.content) ? assistant.content : [];
  const calls = content.filter((block) => (block as { type?: unknown } | null)?.type === "toolCall");
  if (calls.length === 0) return [...unit];
  const skeleton = calls.map((block) => ({ ...(block as unknown as Record<string, unknown>), arguments: {} }));
  return [{ ...(assistant as object), content: skeleton } as unknown as Message, ...results];
}

/** Apply one interaction's decision to its messages, keeping their order. */
function applyDecision(unit: readonly Message[], decision: TriageDecision, index: number): Message[] {
  switch (decision.kind) {
    case "keep":
      return [...unit];
    case "keep-output":
      return keepOutputOf(unit);
    case "drop":
      return [];
    case "summarize":
      return [
        triageNote({
          index,
          count: unit.length,
          summary: decision.summary,
          timestamp: firstTimestamp(unit),
        }),
      ];
  }
}

/** Read and check the window option of the strategy. */
function windowSizeOption(options: CompactionOptions | undefined): number {
  const value = options?.[WINDOW_SIZE_OPTION] ?? DEFAULT_WINDOW_SIZE;
  if (!Number.isInteger(value) || value < MIN_WINDOW_SIZE || value > MAX_WINDOW_SIZE) {
    throw new Error(
      `the ${TRIAGE_WALK_STRATEGY} Compaction strategy's option ${WINDOW_SIZE_OPTION} must be a whole number ` +
        `between ${MIN_WINDOW_SIZE} and ${MAX_WINDOW_SIZE}, got ${JSON.stringify(value)}`,
    );
  }
  return value;
}

/**
 * The `triage-walk` Compaction strategy: the compaction model reads the whole
 * session as a cached prefix and triages windows of `windowSize` consecutive
 * interactions into keep / keep-output / summarize / drop decisions, which are
 * applied to the interactions; the result is fitted to the prompt budget with
 * the truncation heuristics if it is still over it (in-process, no further
 * model call). Pure and deterministic for the same model answers.
 */
export const triageWalkStrategy: CompactionStrategy = async (
  messages: readonly Message[],
  budget,
  compactionModel?: CompactionModel,
  options?: CompactionOptions,
): Promise<CompactionResult> => {
  for (const key of Object.keys(options ?? {})) {
    if (key !== WINDOW_SIZE_OPTION) {
      throw new Error(
        `the ${TRIAGE_WALK_STRATEGY} Compaction strategy has no option ${JSON.stringify(key)}: it accepts ` +
          WINDOW_SIZE_OPTION,
      );
    }
  }
  const windowSize = windowSizeOption(options);
  const historyStart = historyStartOf(messages);
  if (historyStart === -1) {
    return { messages: [...messages], notes: "only the bootstrap is in the context: nothing to triage" };
  }
  const bootstrap = messages.slice(0, historyStart);
  const units = interactionUnits(messages.slice(historyStart));
  if (units.length === 0) {
    return { messages: [...messages], notes: "the history has no interaction to triage: the context was left unchanged" };
  }
  if (compactionModel === undefined) {
    throw new Error(
      `the ${TRIAGE_WALK_STRATEGY} Compaction strategy triages the history with a compaction model, and the Slot ` +
        "named none: bind one (for example `faux/m1`) to the Slot's compaction binding",
    );
  }

  // The cached prefix: the same system prompt and the same session rendering
  // for every window call of this compaction.
  const prefix = renderTriageSession({ bootstrap, units });
  const ids = units.map((_unit, index) => interactionId(index));
  const windows: Array<{ first: number; ids: string[] }> = [];
  for (let first = 0; first < ids.length; first += windowSize) {
    windows.push({ first, ids: ids.slice(first, first + windowSize) });
  }

  const decisions: TriageDecision[] = [];
  let malformed = 0;
  let calls = 0;
  for (let index = 0; index < windows.length; index += 1) {
    const window = windows[index]!;
    const question = triageWindowQuestion({ window: index + 1, windows: windows.length, ids: window.ids });
    const answer = await compactionModel.complete({
      systemPrompt: TRIAGE_WALK_PROMPT,
      messages: [
        { role: "user", content: [{ type: "text", text: prefix }], timestamp: 0 } as Message,
        { role: "user", content: [{ type: "text", text: question }], timestamp: 0 } as Message,
      ],
    });
    calls += 1;
    const parsed = parseTriageWindowAnswer({ text: answer.text, firstIndex: window.first, count: window.ids.length });
    malformed += parsed.malformed;
    for (const decision of parsed.decisions) decisions.push(decision);
  }

  const applied: Message[] = [...bootstrap];
  const counts: Record<TriageDecisionKind, number> = { keep: 0, "keep-output": 0, summarize: 0, drop: 0 };
  for (let index = 0; index < units.length; index += 1) {
    const decision = decisions[index] ?? { kind: "keep" };
    counts[decision.kind] += 1;
    applied.push(...applyDecision(units[index]!, decision, index));
  }

  const tokensAfter = estimateMessagesTokens(applied);
  const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;
  const notes =
    `triaged ${plural(units.length, "interaction")} in ${plural(windows.length, "window")} with ` +
    `${plural(calls, "compaction-model call")}: kept ${counts.keep}, kept-output ${counts["keep-output"]}, ` +
    `summarised ${counts.summarize}, dropped ${counts.drop}` +
    (malformed === 0
      ? ""
      : `; malformed: ${plural(malformed, "interaction")} kept by default for malformed model output`);
  if (tokensAfter <= budget.promptBudget) return { messages: applied, notes };
  // Still over the budget after the decisions: fit what can be fitted with the
  // truncation heuristics (in-process, no further compaction-model call).
  const outcome = truncateMessages(applied, budget.promptBudget);
  return {
    messages: outcome.messages,
    notes: `${notes}, but still over the budget (${tokensAfter} > ${budget.promptBudget}): ${truncationNotes(outcome)}`,
  };
};

/** The registered entry of the `triage-walk` strategy. */
export function triageWalkEntry(): CompactionStrategyEntry {
  return {
    name: TRIAGE_WALK_STRATEGY,
    description:
      "the compaction model reads the whole session as a cached prefix and triages windows of about 20 " +
      "interactions: keep, keep-output, summarize (with replacement text) or drop each; truncates the result if " +
      "it is still over budget",
    requiresModel: true,
    options: TRIAGE_WALK_OPTIONS,
    run: triageWalkStrategy,
  };
}
