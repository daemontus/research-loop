/**
 * The `threshold-summary` Compaction strategy (ticket 27).
 *
 * SPEC feature 85: "when the context reaches X% of the window, the oldest N% of
 * the history is summarised by the compaction model into one note". X and N
 * are options of the Slot's compaction binding (`thresholdPercent` and
 * `oldestPercent`; defaults 80 and 50; each a whole number 1–99), declared by
 * this strategy's `CompactionOptionSpec`s and validated at launch.
 *
 * What X and N mean, precisely:
 *
 * - **X** is a share of the model's `contextWindow` (not of `promptBudget`):
 *   the strategy summarises when `estimateMessagesTokens(messages) * 100 >=
 *   contextWindow * X`, by the build's one counting rule (`tokens.ts`).
 *   Below it the strategy returns the messages **unchanged** and spends **no**
 *   compaction-model call (`notes` says so). The framework's own trigger is
 *   still `promptBudget` (ticket 26): a strategy is only called when the
 *   estimate is over `promptBudget`, and a context that is over the budget but
 *   under X% is left unchanged and goes out with `overBudget: true`. The
 *   default X = 80 sits below the usual `promptBudget` share of the window
 *   (a quarter of the window is reserved for the answer, so the budget is at
 *   most 75 % of it when `maxTokens` is a quarter of the window, and 87.2 % for
 *   pi-ai's 128 000 / 16 384 defaults).
 * - **N** is a share of the **history**, counted in tokens from the oldest
 *   message: the history is every message after the **bootstrap** (the
 *   messages before the first assistant message — the Agent's system prompt
 *   and the Session's opening; `bootstrapOf` in `test/helpers/compaction.ts`).
 *   The oldest whole **interaction units** covering at least N% of the
 *   history's token estimate are summarised; the rest is kept. An interaction
 *   unit is an assistant message with the tool results that follow it (so a
 *   cut never splits a tool call from its result, however many calls one turn
 *   made), or any other single message (a nudge, a human message, a wake, a
 *   note). The cut is rounded **up** to a whole unit, so at least N% of the
 *   history's tokens are summarised — except that the newest unit is always
 *   kept when the history has more than one, so a request never loses the turn
 *   the model is about to answer. The bootstrap is never summarised and never
 *   cut.
 *
 * What happens at or above X%:
 *
 * 1. the selected oldest units are handed to the Slot's **compaction model**
 *    exactly as they are (`CompactionModel.complete({ systemPrompt, messages })`
 *    — one call per compaction; the instruction is
 *    `THRESHOLD_SUMMARY_PROMPT`, no `maxOutputTokens` cap is passed, so the
 *    compaction model's own output cap applies);
 * 2. its answer becomes **one summary note**: a `user` message (text block
 *    only — it can never be mistaken for a tool call or a result) carrying the
 *    header `[compaction summary: the oldest N% of the history (M messages)]`,
 *    inserted where the summarised segment was (right after the bootstrap);
 *    its `timestamp` is that of the first summarised message, so the transform
 *    is deterministic;
 * 3. the result (`bootstrap + note + newest units`) is measured by the one
 *    counting rule. If it fits `budget.promptBudget`, that is the result. If
 *    it is still over, the `truncation` heuristics run **on that result**
 *    (in-process, no second compaction-model call) so the request fits
 *    whenever it can; the framework logs the outcome, and a context too small
 *    to hold the bootstrap, the note and the last turn goes out with
 *    `overBudget: true`, like the truncation strategy's (documented in
 *    `docs/v2/compaction.md`).
 *
 * A compaction model that throws (or a Slot with none, called directly) makes
 * the strategy throw: the framework logs the failure and sends the request
 * uncompacted — a compaction never fails a Session. Nothing is mutated and
 * nothing outside the arguments is read.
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
import { repairPairing, truncateMessages, truncationNotes, userMessageText } from "./truncate.ts";

/** The strategy's name, as a Slot binding and `GET /api/compaction-strategies` spell it. */
export const THRESHOLD_SUMMARY_STRATEGY = "threshold-summary";

/** The option name of X: the threshold share of the model's context window. */
export const THRESHOLD_PERCENT_OPTION = "thresholdPercent";

/** The option name of N: the share of the history, from the oldest message, that is summarised. */
export const OLDEST_PERCENT_OPTION = "oldestPercent";

/** X's default: 80% of the context window. */
export const DEFAULT_THRESHOLD_PERCENT = 80;

/** N's default: the oldest 50% of the history. */
export const DEFAULT_OLDEST_PERCENT = 50;

/** Both options are whole percentages in this range. */
export const MIN_PERCENT = 1;
export const MAX_PERCENT = 99;

/** The strategy's option specs: what `GET /api/compaction-strategies` reports and launch validates. */
export const THRESHOLD_SUMMARY_OPTIONS: readonly CompactionOptionSpec[] = [
  {
    name: THRESHOLD_PERCENT_OPTION,
    description:
      "X: the share of the model's context window at which summarising starts, in percent; below it the context is left unchanged",
    default: DEFAULT_THRESHOLD_PERCENT,
    min: MIN_PERCENT,
    max: MAX_PERCENT,
  },
  {
    name: OLDEST_PERCENT_OPTION,
    description:
      "N: the share of the history, counted in tokens from the oldest message, that is summarised into one note; the newest interaction always stays",
    default: DEFAULT_OLDEST_PERCENT,
    min: MIN_PERCENT,
    max: MAX_PERCENT,
  },
];

/** The instruction the compaction model is given with the oldest segment. */
export const THRESHOLD_SUMMARY_PROMPT =
  "You are compacting the context of an AI agent. Summarise the conversation excerpt you are given into one " +
  "concise note that preserves the facts, decisions, file paths, commands, results and unfinished work the agent " +
  "needs to continue its task. Write plain text only: no tool calls and no markup.";

/** The header every summary note starts with (the rest of its text is the compaction model's answer). */
export const THRESHOLD_SUMMARY_NOTE_PREFIX = "[compaction summary: ";

/** True for a message this strategy wrote: a user message carrying the summary-note header. */
export function isThresholdSummaryNote(message: unknown): boolean {
  const record = message as { role?: unknown } | null | undefined;
  if (record?.role !== "user") return false;
  return userMessageText(record).startsWith(THRESHOLD_SUMMARY_NOTE_PREFIX);
}

/**
 * The text of one summary note: the documented header and then the compaction
 * model's answer verbatim. One message, a text block only.
 */
export function thresholdSummaryNoteText(input: {
  oldestPercent: number;
  count: number;
  summary: string;
}): string {
  const header =
    `${THRESHOLD_SUMMARY_NOTE_PREFIX}the oldest ${input.oldestPercent}% of the history ` +
    `(${input.count} message${input.count === 1 ? "" : "s"})]`;
  return `${header}\n${input.summary}`;
}

/** Build the one summary note message (a `user` message with one text block). */
export function thresholdSummaryNote(input: {
  oldestPercent: number;
  count: number;
  summary: string;
  timestamp: number;
}): Message {
  return {
    role: "user",
    content: [{ type: "text", text: thresholdSummaryNoteText(input) }],
    timestamp: input.timestamp,
  } as Message;
}

/**
 * Split the history into interaction units: an assistant message with the
 * tool-result messages that follow it, or any other single message. A cut
 * between units never splits a tool call from its results.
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
 * How many of the oldest interaction units N% of the history covers: the
 * smallest prefix whose token estimate reaches `ceil(N% of the history)`,
 * leaving at least the newest unit when the history has more than one.
 */
export function oldestUnitCount(units: readonly Message[][], oldestPercent: number): number {
  if (units.length === 0) return 0;
  const sizes = units.map((unit) => estimateMessagesTokens(unit));
  const total = sizes.reduce((sum, size) => sum + size, 0);
  const target = Math.ceil((total * oldestPercent) / 100);
  let count = 0;
  let covered = 0;
  while (count < units.length && covered < target) {
    covered += sizes[count] ?? 0;
    count += 1;
  }
  if (count >= units.length && units.length > 1) count = units.length - 1;
  return count;
}

/** Read and check one percent option of the strategy. */
function percentOption(options: CompactionOptions | undefined, name: string, fallback: number): number {
  const value = options?.[name] ?? fallback;
  if (!Number.isInteger(value) || value < MIN_PERCENT || value > MAX_PERCENT) {
    throw new Error(
      `the ${THRESHOLD_SUMMARY_STRATEGY} Compaction strategy's option ${name} must be a whole number between ` +
        `${MIN_PERCENT} and ${MAX_PERCENT}, got ${JSON.stringify(value)}`,
    );
  }
  return value;
}

/**
 * The `threshold-summary` Compaction strategy: at X% of the model's context
 * window, summarise the oldest N% of the history into one note with the
 * compaction model; fit the budget with the truncation heuristics if the
 * summary alone leaves it over. Pure, deterministic, at most one model call.
 */
export const thresholdSummaryStrategy: CompactionStrategy = async (
  messages: readonly Message[],
  budget,
  compactionModel?: CompactionModel,
  options?: CompactionOptions,
): Promise<CompactionResult> => {
  for (const key of Object.keys(options ?? {})) {
    if (key !== THRESHOLD_PERCENT_OPTION && key !== OLDEST_PERCENT_OPTION) {
      throw new Error(
        `the ${THRESHOLD_SUMMARY_STRATEGY} Compaction strategy has no option ${JSON.stringify(key)}: it accepts ` +
          `${THRESHOLD_PERCENT_OPTION}, ${OLDEST_PERCENT_OPTION}`,
      );
    }
  }
  const thresholdPercent = percentOption(options, THRESHOLD_PERCENT_OPTION, DEFAULT_THRESHOLD_PERCENT);
  const oldestPercent = percentOption(options, OLDEST_PERCENT_OPTION, DEFAULT_OLDEST_PERCENT);
  const tokens = estimateMessagesTokens(messages);
  // X% of the context window: integer arithmetic, so the boundary is exact and
  // never depends on floating-point rounding.
  if (tokens * 100 < budget.contextWindow * thresholdPercent) {
    return {
      messages: [...messages],
      notes:
        `below the ${thresholdPercent}% threshold (${tokens} of ${budget.contextWindow} tokens): ` +
        "the context was left unchanged",
    };
  }
  const historyStart = messages.findIndex((message) => message?.role === "assistant");
  if (historyStart === -1) {
    return { messages: [...messages], notes: "only the bootstrap is in the context: nothing to summarise yet" };
  }
  const history = messages.slice(historyStart);
  const units = interactionUnits(history);
  const count = oldestUnitCount(units, oldestPercent);
  const summarised = units.slice(0, count).flat();
  const kept = units.slice(count).flat();
  if (summarised.length === 0) {
    return { messages: [...messages], notes: "the history has no interaction to summarise: the context was left unchanged" };
  }
  if (compactionModel === undefined) {
    throw new Error(
      `the ${THRESHOLD_SUMMARY_STRATEGY} Compaction strategy summarises with a compaction model, and the Slot ` +
        "named none: bind one (for example `faux/m1`) to the Slot's compaction binding",
    );
  }
  const answer = await compactionModel.complete({
    systemPrompt: THRESHOLD_SUMMARY_PROMPT,
    messages: summarised,
  });
  const timestamp = (summarised[0] as { timestamp?: number } | undefined)?.timestamp ?? 0;
  const note = thresholdSummaryNote({ oldestPercent, count: summarised.length, summary: answer.text, timestamp });
  const summarisedNote =
    `summarised the oldest ${oldestPercent}% of the history (${summarised.length} ` +
    `message${summarised.length === 1 ? "" : "s"}) into one note`;
  const result = repairPairing([...messages.slice(0, historyStart), note, ...kept]);
  const tokensAfter = estimateMessagesTokens(result);
  if (tokensAfter <= budget.promptBudget) return { messages: result, notes: summarisedNote };
  // Still over the budget after the summary: fit what can be fitted with the
  // truncation heuristics on the result (in-process, no second model call).
  const outcome = truncateMessages(result, budget.promptBudget);
  return {
    messages: outcome.messages,
    notes: `${summarisedNote}, but still over the budget (${tokensAfter} > ${budget.promptBudget}): ${truncationNotes(outcome)}`,
  };
};

/** The registered entry of the `threshold-summary` strategy. */
export function thresholdSummaryEntry(): CompactionStrategyEntry {
  return {
    name: THRESHOLD_SUMMARY_STRATEGY,
    description:
      "at X% of the context window, summarises the oldest N% of the history into one note with the compaction model " +
      "(X = thresholdPercent, default 80; N = oldestPercent, default 50)",
    requiresModel: true,
    options: THRESHOLD_SUMMARY_OPTIONS,
    run: thresholdSummaryStrategy,
  };
}
