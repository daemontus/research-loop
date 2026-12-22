/**
 * Seam 3: the `threshold-summary` Compaction strategy as a pure transform
 * (ticket 27).
 *
 * No daemon, no Podman, no Provider: messages in, messages out, with a faux
 * compaction model (`test/helpers/compaction.ts`) and the shared invariants
 * (`expectCompaction`, `pairingProblems`, `bootstrapOf`).
 *
 * It checks the ticket's acceptance criteria:
 * - **X is a real threshold**: below X% of the model's context window the
 *   strategy returns the input unchanged and the faux compaction model is
 *   called **zero** times; at X% (and above) it is called **exactly once**,
 *   with both sides of the boundary built to the exact token estimate of the
 *   one counting rule (`estimateMessagesTokens`);
 * - **N chooses the oldest part**: two N values on the same history hand the
 *   model different segments, the segment is the oldest whole interaction
 *   units covering N% of the history, the newest part is kept, and the
 *   bootstrap is never in what is summarised;
 * - **the result fits the budget**: the summary result is checked against
 *   `promptBudget`; when the summary alone would leave it over, the truncation
 *   heuristics trim it (non-vacuous: the naive result's estimate is asserted
 *   over the budget), with at most one model call; the impossible case
 *   (bootstrap + note + last turn over the budget) is asserted too;
 * - **the pairing invariants hold** across awkward cuts: a multi-call turn,
 *   result groups and a previously trimmed history — `pairingProblems` stays
 *   empty, no call or result is orphaned, and the summary note is a `user`
 *   message that never looks like a tool call or a result;
 * - the model receives the documented instruction and exactly the oldest
 *   segment, its answer becomes one note in the documented shape, the transform
 *   is deterministic and mutates nothing, and a failing model (or a Slot with
 *   no model) throws so the framework sends the request uncompacted;
 * - the registry's option specs and validation (defaults, bounds, unknown
 *   names).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message } from "@earendil-works/pi-ai";

import {
  COMPACTION_OPTION_NAME,
  CompactionRegistry,
  DEFAULT_OLDEST_PERCENT,
  DEFAULT_THRESHOLD_PERCENT,
  MAX_PERCENT,
  MIN_PERCENT,
  OLDEST_PERCENT_OPTION,
  THRESHOLD_PERCENT_OPTION,
  THRESHOLD_SUMMARY_NOTE_PREFIX,
  THRESHOLD_SUMMARY_OPTIONS,
  THRESHOLD_SUMMARY_PROMPT,
  THRESHOLD_SUMMARY_STRATEGY,
  checkOptionSpecs,
  contextBudgetFor,
  defaultCompactionRegistry,
  estimateMessageTokens,
  estimateMessagesTokens,
  interactionUnits,
  isThresholdSummaryNote,
  needsCompaction,
  oldestUnitCount,
  resolveCompactionOptions,
  thresholdSummaryEntry,
  thresholdSummaryNote,
  thresholdSummaryNoteText,
  thresholdSummaryStrategy,
  truncationEntry,
  userMessageText,
  MESSAGES_DROPPED_PREFIX,
  messagesDroppedNote,
  TOOL_OUTPUT_OMITTED,
} from "../src/compaction/index.ts";
import type {
  CompactionModel,
  CompactionModelResponse,
  CompactionOptionSpec,
  CompactionOptions,
} from "../src/compaction/index.ts";
import {
  assistantMessage,
  bootstrapOf,
  expectCompaction,
  FauxCompactionModel,
  pairingProblems,
  toolResultMessage,
  userMessage,
} from "./helpers/compaction.ts";

const SYSTEM_SENTINEL = "SYSTEM-SENTINEL the worker's system prompt";
const OPENING_SENTINEL = "OPENING-SENTINEL do the task";

/** A conversation with a sentinel bootstrap and `rounds` single-call tool turns. */
function conversation(rounds: number, payload = 240, result = 240): Message[] {
  const messages: Message[] = [
    { role: "system", content: `${SYSTEM_SENTINEL} ` + "s".repeat(80), timestamp: 0 } as Message,
    userMessage(`${OPENING_SENTINEL} ` + "o".repeat(40)),
  ];
  for (let index = 0; index < rounds; index += 1) {
    messages.push(
      assistantMessage(`turn ${index} ` + "a".repeat(payload), [{ id: `c${index}`, name: "bash" }], 2 + index * 2),
      toolResultMessage(`c${index}`, `result ${index} ` + "r".repeat(result), 3 + index * 2),
    );
  }
  return messages;
}

/** The first text block of a message, or null. */
function messageText(message: Message): string | null {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const block = (content as Array<{ type?: unknown; text?: unknown }>).find((entry) => entry?.type === "text");
  return typeof block?.text === "string" ? block.text : null;
}

/** Replace the first text block of a message (a tool result, in these fixtures). */
function withText(message: Message, text: string): Message {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return { ...message, content: text } as Message;
  const blocks = Array.isArray(content) ? [...(content as Array<{ type?: unknown; text?: unknown }>)] : [];
  const index = blocks.findIndex((entry) => entry?.type === "text");
  if (index === -1) blocks.push({ type: "text" });
  blocks[index] = { ...blocks[index], type: "text", text };
  return { ...message, content: blocks } as Message;
}

/**
 * A copy of the fixture whose estimate is **exactly** `target` tokens by the
 * one counting rule: the last message's text is padded or trimmed with plain
 * 'x' characters (which JSON-serialize as one character each).
 */
function tunedToTokens(messages: readonly Message[], target: number): Message[] {
  const list = JSON.parse(JSON.stringify(messages)) as Message[];
  const last = list[list.length - 1]!;
  const text = messageText(last);
  assert.ok(text !== null, "the fixture's last message must carry a text block to tune");
  const others = estimateMessagesTokens(list.slice(0, -1));
  // The estimate is the SUM of each message's own ceil(JSON length / 4): only
  // the last message's length is tuned, to the `want` tokens the sum needs.
  const want = target - others;
  assert.ok(want >= 1, `the other messages already estimate to ${others}, at most ${target - 1} of ${target}`);
  const length = JSON.stringify(last).length;
  if (estimateMessageTokens(last) < want) {
    // The shortest JSON length that still rounds up to `want` tokens.
    const grow = 4 * (want - 1) + 1 - length;
    assert.ok(grow > 0);
    list[list.length - 1] = withText(last, text + "x".repeat(grow));
  } else if (estimateMessageTokens(last) > want) {
    // The longest JSON length that still rounds up to `want` tokens.
    const cut = length - 4 * want;
    assert.ok(cut > 0 && cut <= text.length, `cannot shrink the last message by ${cut} characters`);
    list[list.length - 1] = withText(last, text.slice(0, text.length - cut));
  }
  assert.equal(estimateMessagesTokens(list), target, "the fixture estimates to the exact target");
  return list;
}

/** The documented N rule, written out independently: oldest whole interaction units covering N% of the history. */
function documentedCut(history: readonly Message[], oldestPercent: number): { summarised: Message[]; kept: Message[] } {
  const units: Message[][] = [];
  for (let index = 0; index < history.length; index += 1) {
    const message = history[index]!;
    if (message.role === "assistant") {
      const unit: Message[] = [message];
      while (index + 1 < history.length && history[index + 1]!.role === "toolResult") {
        index += 1;
        unit.push(history[index]!);
      }
      units.push(unit);
    } else {
      units.push([message]);
    }
  }
  const sizes = units.map((unit) => estimateMessagesTokens(unit));
  const total = sizes.reduce((sum, size) => sum + size, 0);
  const target = Math.ceil((total * oldestPercent) / 100);
  let count = 0;
  let covered = 0;
  while (count < units.length && covered < target) {
    covered += sizes[count]!;
    count += 1;
  }
  // The newest interaction always stays when there is more than one unit.
  if (count >= units.length && units.length > 1) count = units.length - 1;
  return { summarised: units.slice(0, count).flat(), kept: units.slice(count).flat() };
}

const json = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
const options = (thresholdPercent: number, oldestPercent: number): CompactionOptions => ({
  thresholdPercent,
  oldestPercent,
});

/** A model whose call always fails, counting its calls. */
function failingModel(message = "the compaction model faux/compact answered error: boom"): CompactionModel {
  return {
    providerId: "faux",
    modelId: "compact",
    spec: "faux/compact",
    complete: async (): Promise<CompactionModelResponse> => {
      throw new Error(message);
    },
  };
}

// ---------------------------------------------------------------------------
// X: the threshold
// ---------------------------------------------------------------------------

test("X is a real threshold: below X% the input is returned unchanged with zero model calls, at X% one call summarises", async () => {
  // 60% of a 2000-token window is 1200 tokens; the prompt budget is 1500.
  const budget = contextBudgetFor({ contextWindow: 2000, maxTokens: 500 });
  assert.equal(budget.promptBudget, 1500);
  const threshold = 1200;
  assert.equal((budget.contextWindow * 60) / 100, threshold);

  const base = conversation(3);
  const below = tunedToTokens(base, threshold - 1);
  const original = JSON.stringify(below);
  const belowModel = new FauxCompactionModel(["should never be asked"]);
  const unchanged = await thresholdSummaryStrategy(below, budget, belowModel, options(60, 50));
  assert.equal(belowModel.calls, 0, "below X% the compaction model is called zero times");
  assert.deepEqual(json(unchanged.messages), json(below), "below X% the messages come back unchanged");
  assert.equal(JSON.stringify(below), original, "the input is not mutated");
  assert.match(
    unchanged.notes ?? "",
    /below the 60% threshold \(1199 of 2000 tokens\): the context was left unchanged/,
    "the note says the context was below the threshold",
  );

  const at = tunedToTokens(base, threshold);
  assert.equal(estimateMessagesTokens(at), threshold);
  const atModel = new FauxCompactionModel(["the summary at the threshold"]);
  const summarised = await thresholdSummaryStrategy(at, budget, atModel, options(60, 50));
  assert.equal(atModel.calls, 1, "at exactly X% the compaction model is called exactly once");
  assert.notDeepEqual(json(summarised.messages), json(at), "at X% the context is summarised");
  assert.match(summarised.notes ?? "", /^summarised the oldest 50% of the history \(\d+ messages?\) into one note$/);
  const notes = summarised.messages.filter((message) => isThresholdSummaryNote(message));
  assert.equal(notes.length, 1, "one summary note");
  assert.match(userMessageText(notes[0]), /the summary at the threshold/);

  // Just above the threshold also summarises, once.
  const above = tunedToTokens(base, threshold + 7);
  const aboveModel = new FauxCompactionModel(["the summary just above"]);
  const over = await thresholdSummaryStrategy(above, budget, aboveModel, options(60, 50));
  assert.equal(aboveModel.calls, 1);
  assert.equal(over.messages.filter((message) => isThresholdSummaryNote(message)).length, 1);
});

test("the default threshold is 80% of the window, and its boundary is exact", async () => {
  // 80% of 1000 is 800; the output reserve is 200, so promptBudget is 800 too.
  const budget = contextBudgetFor({ contextWindow: 1000, maxTokens: 200 });
  assert.equal(budget.promptBudget, 800);
  const base = conversation(3);
  const below = tunedToTokens(base, 799);
  const noModel = new FauxCompactionModel(["unused"]);
  const unchanged = await thresholdSummaryStrategy(below, budget, noModel);
  assert.equal(noModel.calls, 0, "no options means the 80% default");
  assert.deepEqual(json(unchanged.messages), json(below));
  assert.match(unchanged.notes ?? "", /below the 80% threshold \(799 of 1000 tokens\)/);

  const at = tunedToTokens(base, 800);
  const model = new FauxCompactionModel(["at eighty percent"]);
  const result = await thresholdSummaryStrategy(at, budget, model);
  assert.equal(model.calls, 1);
  assert.match(result.notes ?? "", /^summarised the oldest 50% of the history/);
});

test("below X% the strategy leaves a context the framework would send over budget unchanged and spends nothing", async () => {
  // window 10 000, maxTokens 4 000: the reserve is a quarter of the window
  // (2 500), so promptBudget is 7 500 — 75% of the window. X = 80% is 8 000.
  const budget = contextBudgetFor({ contextWindow: 10_000, maxTokens: 4000 });
  assert.equal(budget.promptBudget, 7500);
  const between = tunedToTokens(conversation(3), 7600);
  assert.ok(estimateMessagesTokens(between) > budget.promptBudget, "the framework would compact this");
  assert.equal(needsCompaction(estimateMessagesTokens(between), budget), true);
  const model = new FauxCompactionModel(["never asked"]);
  const result = await thresholdSummaryStrategy(between, budget, model, options(80, 50));
  assert.equal(model.calls, 0);
  assert.deepEqual(json(result.messages), json(between), "the strategy's own threshold is respected");
  assert.match(result.notes ?? "", /below the 80% threshold \(7600 of 10000 tokens\)/);
  // At X = 75% the same context is at the threshold and summarises.
  const atSeventyFive = contextBudgetFor({ contextWindow: 10_000, maxTokens: 4000 });
  const model75 = new FauxCompactionModel(["summarised at 75%"]);
  const summarised = await thresholdSummaryStrategy(between, atSeventyFive, model75, options(75, 50));
  assert.equal(model75.calls, 1);
  assert.equal(summarised.messages.filter((message) => isThresholdSummaryNote(message)).length, 1);
});

// ---------------------------------------------------------------------------
// N: how much of the history is summarised
// ---------------------------------------------------------------------------

test("N chooses the summarised portion: different N on the same history hands the model a different oldest segment and keeps the newest", async () => {
  const base = conversation(8);
  const bootstrap = bootstrapOf(base);
  const history = base.slice(bootstrap.length);
  // A generous budget: the transform must fit, and this test is about the cut.
  const budget = contextBudgetFor({ contextWindow: 20_000, maxTokens: 4000 });

  const run = async (oldestPercent: number): Promise<{ model: FauxCompactionModel; result: Awaited<ReturnType<typeof expectCompaction>> }> => {
    const model = new FauxCompactionModel([`summary for N=${oldestPercent}`]);
    const result = await expectCompaction(thresholdSummaryStrategy, {
      messages: base,
      budget,
      model,
      options: options(1, oldestPercent),
    });
    return { model, result };
  };

  const small = await run(20);
  const large = await run(60);

  for (const [oldestPercent, run_] of [
    [20, small],
    [60, large],
  ] as const) {
    const expected = documentedCut(history, oldestPercent);
    assert.equal(run_.model.calls, 2, "one model call per run (expectCompaction runs it twice for determinism)");
    for (const request of run_.model.requests) {
      assert.deepEqual(
        json(request.messages),
        json(expected.summarised),
        `the model is handed exactly the oldest units covering ${oldestPercent}% of the history`,
      );
    }
    assert.ok(expected.summarised.length > 0, "something is summarised");
    assert.ok(expected.kept.length > 0, "the newest part is kept");
    // The bootstrap is never part of what the model reads.
    assert.equal(JSON.stringify(run_.model.requests[0]?.messages).includes("SYSTEM-SENTINEL"), false);
    assert.equal(JSON.stringify(run_.model.requests[0]?.messages).includes("OPENING-SENTINEL"), false);
    // The note sits right after the bootstrap, and the kept newest messages
    // follow it unchanged, with no other message added or removed.
    const got = run_.result.messages;
    assert.deepEqual(
      json(got.slice(0, bootstrap.length)),
      json(bootstrap),
      "the bootstrap is kept first and unchanged",
    );
    const note = got[bootstrap.length];
    assert.ok(note !== undefined && isThresholdSummaryNote(note), "one summary note replaces the oldest segment");
    assert.equal(note.role, "user");
    assert.equal(got.filter((message) => isThresholdSummaryNote(message)).length, 1);
    assert.deepEqual(
      json(got.slice(bootstrap.length + 1)),
      json(expected.kept),
      `the newest ${100 - oldestPercent}% is kept unchanged`,
    );
    assert.equal(
      userMessageText(note),
      `[compaction summary: the oldest ${oldestPercent}% of the history (${expected.summarised.length} messages)]\nsummary for N=${oldestPercent}`,
      "the note carries the documented header and the model's answer verbatim",
    );
  }

  // N = 20 summarises strictly less than N = 60 on the same history.
  assert.ok(
    (small.model.requests[0]?.messages.length ?? 0) < (large.model.requests[0]?.messages.length ?? 0),
    "a larger N hands the model more of the oldest history",
  );
  assert.ok(
    small.result.messages.length > large.result.messages.length,
    "and keeps more of the newest history",
  );
  // The very newest message is kept in both.
  const newest = history[history.length - 1]!;
  assert.deepEqual(json(small.result.messages[small.result.messages.length - 1]), json(newest));
  assert.deepEqual(json(large.result.messages[large.result.messages.length - 1]), json(newest));
});

test("N at its extremes: a small N summarises one interaction, a large N keeps the newest interaction", async () => {
  const base = conversation(8);
  const bootstrap = bootstrapOf(base);
  const history = base.slice(bootstrap.length);
  const budget = contextBudgetFor({ contextWindow: 20_000, maxTokens: 4000 });

  // N = 1: the oldest interaction alone.
  const modelOne = new FauxCompactionModel(["tiny"]);
  const one = await thresholdSummaryStrategy(base, budget, modelOne, options(1, MIN_PERCENT));
  assert.equal(modelOne.calls, 1);
  assert.equal(modelOne.requests[0]?.messages.length, 2, "one unit: the assistant message and its tool result");
  assert.deepEqual(json(modelOne.requests[0]?.messages), json(history.slice(0, 2)));
  assert.deepEqual(json(one.messages.slice(bootstrap.length + 1)), json(history.slice(2)));

  // N = 99: the newest unit is always kept when the history has more than one.
  const modelMax = new FauxCompactionModel(["almost all"]);
  const max = await thresholdSummaryStrategy(base, budget, modelMax, options(1, MAX_PERCENT));
  assert.equal(modelMax.calls, 1);
  assert.equal(modelMax.requests[0]?.messages.length, history.length - 2, "all but the newest unit is summarised");
  assert.deepEqual(json(max.messages.slice(bootstrap.length + 1)), json(history.slice(history.length - 2)));
  assert.match(userMessageText(max.messages[bootstrap.length]), /the oldest 99% of the history \(14 messages\)/);
});

test("a history with one interaction summarises that interaction: there is no newest unit to keep", async () => {
  // The "the newest unit always stays" rule spares a newest unit only when
  // there is another unit before it. With exactly one interaction in the
  // history, that interaction is the one summarised, whatever N is.
  const base = conversation(1);
  const bootstrap = bootstrapOf(base);
  const history = base.slice(bootstrap.length);
  assert.equal(history.length, 2, "one assistant turn and its tool result");
  const budget = contextBudgetFor({ contextWindow: 20_000, maxTokens: 4000 });
  const model = new FauxCompactionModel(["the only interaction"]);
  const result = await expectCompaction(thresholdSummaryStrategy, {
    messages: base,
    budget,
    model,
    options: options(1, MAX_PERCENT),
  });
  assert.equal(model.calls, 2, "one call per run (expectCompaction runs the determinism check)");
  for (const request of model.requests) {
    assert.deepEqual(json(request.messages), json(history), "the model is handed the whole history and never the bootstrap");
  }
  assert.deepEqual(json(result.messages.slice(0, bootstrap.length)), json(bootstrap), "the bootstrap is kept");
  assert.equal(result.messages.length, bootstrap.length + 1, "the interaction is replaced by one note");
  const note = result.messages[bootstrap.length]!;
  assert.equal(isThresholdSummaryNote(note), true);
  assert.equal(
    userMessageText(note),
    "[compaction summary: the oldest 99% of the history (2 messages)]\nthe only interaction",
  );
  assert.match(result.notes ?? "", /^summarised the oldest 99% of the history \(2 messages\) into one note$/);
});

test("interaction units: an assistant turn and all its tool results are one unit; any other message is its own", () => {
  const multiCall: Message = assistantMessage("two calls", [
    { id: "m1", name: "bash" },
    { id: "m2", name: "bash" },
  ]);
  const history: Message[] = [
    multiCall,
    toolResultMessage("m1", "one"),
    toolResultMessage("m2", "two"),
    userMessage("a nudge"),
    assistantMessage("done", []),
  ];
  const units = interactionUnits(history);
  assert.equal(units.length, 3);
  assert.deepEqual(
    units.map((unit) => unit.length),
    [3, 1, 1],
    "the multi-call turn and both results are one unit",
  );
  assert.equal(units[1]?.[0]?.role, "user");
  // The unit count is the N cut: one unit for a small N, all but the last for a large one.
  assert.equal(oldestUnitCount(units, 1), 1);
  assert.equal(oldestUnitCount(units, 99), 2, "the newest interaction always stays");
  assert.equal(oldestUnitCount([], 50), 0);
});

// ---------------------------------------------------------------------------
// The invariants, the model request and the note
// ---------------------------------------------------------------------------

test("the model receives the documented instruction and the oldest segment; the answer becomes one user note after the bootstrap", async () => {
  const base = conversation(4);
  const bootstrap = bootstrapOf(base);
  const history = base.slice(bootstrap.length);
  const budget = contextBudgetFor({ contextWindow: 20_000, maxTokens: 4000 });
  const model = new FauxCompactionModel(["the worker read the numbers and reported them"]);
  const opts = options(1, 50);
  const result = await expectCompaction(thresholdSummaryStrategy, {
    messages: base,
    budget,
    model,
    options: opts,
  });
  const expected = documentedCut(history, 50);
  assert.equal(model.calls, 2, "expectCompaction runs the strategy twice (the determinism check); one call each");
  for (const request of model.requests) {
    assert.equal(request.systemPrompt, THRESHOLD_SUMMARY_PROMPT);
    assert.match(request.systemPrompt ?? "", /Summarise the conversation excerpt/);
    assert.deepEqual(json(request.messages), json(expected.summarised));
    assert.equal(request.maxOutputTokens, undefined, "no output cap is sent: the compaction model's own applies");
  }
  // One note, a user message with one text block and nothing tool-shaped.
  const notes = result.messages.filter((message) => isThresholdSummaryNote(message));
  assert.equal(notes.length, 1);
  const note = notes[0]!;
  assert.equal(note.role, "user");
  assert.equal(Array.isArray(note.content), true);
  assert.deepEqual(
    (note.content as Array<{ type?: string }>).map((block) => block.type),
    ["text"],
    "the note is a text block only: it can never be mistaken for a tool call or a result",
  );
  assert.equal((note as { toolCallId?: unknown }).toolCallId, undefined);
  assert.equal(
    userMessageText(note),
    `[compaction summary: the oldest 50% of the history (4 messages)]\nthe worker read the numbers and reported them`,
  );
  assert.equal(
    (note as { timestamp?: number }).timestamp,
    (expected.summarised[0] as { timestamp?: number }).timestamp,
    "the note's timestamp is the first summarised message's: deterministic, never the clock",
  );
  assert.equal(
    result.messages.indexOf(note),
    bootstrap.length,
    "the note sits where the oldest segment was, right after the bootstrap",
  );
  // The note does not carry the truncation marker: truncation never shrinks it.
  assert.equal(userMessageText(note).startsWith("[context compaction "), false);
  assert.ok(THRESHOLD_SUMMARY_NOTE_PREFIX.startsWith("[compaction summary"));
});

test("the shared invariants hold: no mutation, bootstrap kept, pairing intact, fits the budget, deterministic", async () => {
  const base = conversation(6);
  const budget = contextBudgetFor({ contextWindow: 20_000, maxTokens: 4000 });
  const model = new FauxCompactionModel(["a summary"]);
  const result = await expectCompaction(thresholdSummaryStrategy, {
    messages: base,
    budget,
    model,
    options: options(1, 50),
  });
  assert.deepEqual(bootstrapOf(base), [base[0], base[1]]);
  assert.deepEqual(pairingProblems(result.messages), []);
  assert.ok(estimateMessagesTokens(result.messages) <= budget.promptBudget);
});

// ---------------------------------------------------------------------------
// Pairing across awkward cuts
// ---------------------------------------------------------------------------

test("pairing holds across the cut on a multi-call turn and result groups, for every N", async () => {
  // Three turns: a two-call turn, a single-call turn, and a three-call turn.
  const messages: Message[] = [
    { role: "system", content: `${SYSTEM_SENTINEL} ` + "s".repeat(60), timestamp: 0 } as Message,
    userMessage(OPENING_SENTINEL),
    assistantMessage("first, two calls", [
      { id: "p1", name: "bash" },
      { id: "p2", name: "read_file" },
    ]),
    toolResultMessage("p1", "one " + "1".repeat(120)),
    toolResultMessage("p2", "two " + "2".repeat(120)),
    userMessage("a nudge between interactions"),
    assistantMessage("then one call", [{ id: "p3", name: "bash" }]),
    toolResultMessage("p3", "three " + "3".repeat(120)),
    assistantMessage("then three calls at once", [
      { id: "p4", name: "bash" },
      { id: "p5", name: "list_dir" },
      { id: "p6", name: "grep" },
    ]),
    toolResultMessage("p4", "four " + "4".repeat(120)),
    toolResultMessage("p5", "five " + "5".repeat(120)),
    toolResultMessage("p6", "six " + "6".repeat(120)),
  ];
  assert.deepEqual(pairingProblems(messages), [], "the fixture pairs up");
  const budget = contextBudgetFor({ contextWindow: 40_000, maxTokens: 8000 });
  for (const oldestPercent of [1, 10, 25, 40, 50, 60, 75, 90, 99]) {
    const model = new FauxCompactionModel([`summary for ${oldestPercent}`]);
    const result = await expectCompaction(thresholdSummaryStrategy, {
      messages,
      budget,
      model,
      options: options(1, oldestPercent),
      twice: false,
    });
    assert.deepEqual(pairingProblems(result.messages), [], `N=${oldestPercent}: every call pairs`);
    const ids = new Set(
      result.messages.flatMap((message) =>
        message.role === "assistant"
          ? (message.content as Array<{ type?: string; id?: string }>)
              .filter((block) => block.type === "toolCall")
              .map((block) => block.id ?? "")
          : [],
      ),
    );
    for (const message of result.messages) {
      if (message.role === "toolResult") {
        assert.ok(ids.has(message.toolCallId), `N=${oldestPercent}: the result ${message.toolCallId} answers a kept call`);
      }
    }
    // No kept part begins with an orphaned tool result.
    const afterBootstrap = result.messages.slice(2).filter((message) => !isThresholdSummaryNote(message));
    assert.notEqual(afterBootstrap[0]?.role, "toolResult", `N=${oldestPercent}: the kept tail does not start with a tool result`);
    // The newest three-call turn always stays together.
    assert.ok(
      result.messages.some((message) => message.role === "toolResult" && message.toolCallId === "p6"),
      `N=${oldestPercent}: the newest turn's results are kept`,
    );
  }

  // The summary note itself never pairs with anything and is never paired with.
  const model = new FauxCompactionModel(["a summary"]);
  const result = await thresholdSummaryStrategy(messages, budget, model, options(1, 50));
  const note = result.messages.find((message) => isThresholdSummaryNote(message));
  assert.ok(note !== undefined);
  assert.deepEqual(pairingProblems([note]), []);
});

test("pairing holds on a previously trimmed history: a dropped-messages note and stripped tool results survive the cut", async () => {
  // What the truncation strategy leaves behind: a `[context compaction removed …]`
  // note after the bootstrap and tool results whose bodies were replaced.
  const messages: Message[] = [
    { role: "system", content: `${SYSTEM_SENTINEL} ` + "s".repeat(60), timestamp: 0 } as Message,
    userMessage(OPENING_SENTINEL),
    messagesDroppedNote(4, 10),
    assistantMessage("older turn", [{ id: "t1", name: "bash" }]),
    { ...toolResultMessage("t1", TOOL_OUTPUT_OMITTED), content: [{ type: "text", text: TOOL_OUTPUT_OMITTED }] } as Message,
    assistantMessage("middle turn", [{ id: "t2", name: "bash" }, { id: "t3", name: "bash" }]),
    toolResultMessage("t2", "two " + "2".repeat(80)),
    toolResultMessage("t3", "three " + "3".repeat(80)),
    assistantMessage("last turn", [{ id: "t4", name: "bash" }]),
    toolResultMessage("t4", "four " + "4".repeat(80)),
  ];
  assert.deepEqual(pairingProblems(messages), []);
  assert.equal(userMessageText(messages[2]).startsWith(MESSAGES_DROPPED_PREFIX), true);
  const budget = contextBudgetFor({ contextWindow: 20_000, maxTokens: 4000 });
  for (const oldestPercent of [10, 50, 90]) {
    const model = new FauxCompactionModel([`summary ${oldestPercent}`]);
    const result = await expectCompaction(thresholdSummaryStrategy, {
      messages,
      budget,
      model,
      options: options(1, oldestPercent),
    });
    assert.deepEqual(pairingProblems(result.messages), []);
    assert.deepEqual(json(result.messages.slice(0, 2)), json(messages.slice(0, 2)), "the bootstrap is untouched");
    assert.equal(result.messages.filter((message) => isThresholdSummaryNote(message)).length, 1);
    assert.ok(
      result.messages.some((message) => message.role === "toolResult" && message.toolCallId === "t4"),
      "the newest turn is kept",
    );
  }
});

// ---------------------------------------------------------------------------
// Fitting the budget: the truncation fallback and the impossible case
// ---------------------------------------------------------------------------

test("when the summary result would still be over the budget, the truncation heuristics fit it with no second model call", async () => {
  // Six tool turns of ~300 tokens each; N = 20 summarises the oldest two units.
  const base = conversation(6, 300, 300);
  const bootstrap = bootstrapOf(base);
  const history = base.slice(bootstrap.length);

  // Generous budget: the summary result fits, and the summary result's size is
  // measured to prove the tighter budget below really forces the fallback.
  const generous = contextBudgetFor({ contextWindow: 40_000, maxTokens: 8000 });
  const generousModel = new FauxCompactionModel(["a long enough summary"]);
  const naive = await expectCompaction(thresholdSummaryStrategy, {
    messages: base,
    budget: generous,
    model: generousModel,
    options: options(1, 20),
    twice: false,
  });
  assert.equal(generousModel.calls, 1);
  assert.match(naive.notes ?? "", /^summarised the oldest 20% of the history \(\d+ messages\) into one note$/);
  const naiveEstimate = estimateMessagesTokens(naive.messages);
  assert.ok(naiveEstimate > 750, `the naive summary result is ${naiveEstimate} tokens, over the tight budget`);
  // Two units (an assistant turn + its result) were summarised; the rest kept.
  const expected = documentedCut(history, 20);
  assert.equal(expected.summarised.length, 4, "four messages (two turns) are summarised");

  // The tight budget: window 1000, maxTokens 250 -> promptBudget 750.
  const tight = contextBudgetFor({ contextWindow: 1000, maxTokens: 250 });
  assert.equal(tight.promptBudget, 750);
  const tightModel = new FauxCompactionModel(["a long enough summary"]);
  const fitted = await thresholdSummaryStrategy(base, tight, tightModel, options(1, 20));
  assert.equal(tightModel.calls, 1, "at most one compaction-model call: the fallback is in-process");
  const fittedEstimate = estimateMessagesTokens(fitted.messages);
  assert.ok(fittedEstimate <= tight.promptBudget, `the result fits: ${fittedEstimate} <= 750`);
  assert.deepEqual(pairingProblems(fitted.messages), []);
  assert.deepEqual(json(fitted.messages.slice(0, bootstrap.length)), json(bootstrap));
  assert.match(
    fitted.notes ?? "",
    /^summarised the oldest 20% of the history \(\d+ messages\) into one note, but still over the budget \(\d+ > 750\): /,
  );
  assert.match(fitted.notes ?? "", /dropped|older tool output omitted/);
  assert.equal(fitted.messages.filter((message) => isThresholdSummaryNote(message)).length, 1, "the note survives the trim");
  // The same through the shared invariant helper (two runs -> two calls, one each).
  const checkedModel = new FauxCompactionModel(["a long enough summary"]);
  await expectCompaction(thresholdSummaryStrategy, {
    messages: base,
    budget: tight,
    model: checkedModel,
    options: options(1, 20),
  });
  assert.equal(checkedModel.calls, 2, "one call per run, no retries");
});

test("the impossible case: bootstrap + note + last turn over the budget stays over it and says so", async () => {
  const messages: Message[] = [
    { role: "system", content: `${SYSTEM_SENTINEL} ` + "s".repeat(6000), timestamp: 0 } as Message,
    userMessage(`${OPENING_SENTINEL} ` + "o".repeat(200)),
    assistantMessage("first turn", [{ id: "i1", name: "bash" }]),
    toolResultMessage("i1", "one " + "1".repeat(200)),
    assistantMessage("second turn", [{ id: "i2", name: "bash" }]),
    toolResultMessage("i2", "two " + "2".repeat(200)),
  ];
  const budget = contextBudgetFor({ contextWindow: 1000, maxTokens: 250 });
  assert.equal(budget.promptBudget, 750);
  assert.ok(estimateMessagesTokens([messages[0]!]) > budget.promptBudget, "the system prompt alone is over the budget");
  const model = new FauxCompactionModel(["too big to fit"]);
  const result = await expectCompaction(thresholdSummaryStrategy, {
    messages,
    budget,
    model,
    options: options(1, 50),
    expectFits: false,
  });
  assert.equal(model.calls, 2, "one call per run");
  assert.ok(estimateMessagesTokens(result.messages) > budget.promptBudget, "the result stays over the budget");
  assert.deepEqual(json(result.messages.slice(0, 2)), json(messages.slice(0, 2)), "the bootstrap is kept");
  assert.equal(result.messages.filter((message) => isThresholdSummaryNote(message)).length, 1);
  assert.match(result.notes ?? "", /still over the budget \(\d+ > 750\)/);
});

// ---------------------------------------------------------------------------
// Failure paths
// ---------------------------------------------------------------------------

test("a compaction model that throws propagates so the framework can send the request uncompacted", async () => {
  const messages = conversation(3);
  const budget = contextBudgetFor({ contextWindow: 1200, maxTokens: 200 });
  await assert.rejects(
    async () => await thresholdSummaryStrategy(messages, budget, failingModel("the compaction model went down"), options(1, 50)),
    /the compaction model went down/,
  );
});

test("with no compaction model the strategy leaves a below-threshold context alone and throws when it would summarise", async () => {
  const messages = conversation(3);
  const budget = contextBudgetFor({ contextWindow: 1200, maxTokens: 200 });
  // Above the threshold and no model: refuse to pretend it summarised.
  await assert.rejects(
    async () => await thresholdSummaryStrategy(messages, budget, undefined, options(1, 50)),
    /summarises with a compaction model, and the Slot named none/,
  );
  // Below X% nothing needs a model: the input comes back unchanged, no throw.
  const high = contextBudgetFor({ contextWindow: 100_000, maxTokens: 20_000 });
  const unchanged = await thresholdSummaryStrategy(messages, high, undefined, options(80, 50));
  assert.deepEqual(json(unchanged.messages), json(messages));
  assert.match(unchanged.notes ?? "", /below the 80% threshold/);
  // Only the bootstrap: nothing to summarise, no model call and no throw.
  const onlyBootstrap: Message[] = [
    { role: "system", content: SYSTEM_SENTINEL, timestamp: 0 } as Message,
    userMessage(OPENING_SENTINEL),
  ];
  const boot = await thresholdSummaryStrategy(onlyBootstrap, budget, undefined, options(1, 50));
  assert.deepEqual(json(boot.messages), json(onlyBootstrap));
  assert.match(boot.notes ?? "", /only the bootstrap/);
});

test("options are checked in the strategy too: out-of-range or non-whole values, and unknown names, throw", async () => {
  const messages = conversation(3);
  const budget = contextBudgetFor({ contextWindow: 1200, maxTokens: 200 });
  const model = new FauxCompactionModel(["unused"]);
  await assert.rejects(
    async () => await thresholdSummaryStrategy(messages, budget, model, options(0, 50)),
    /option thresholdPercent must be a whole number between 1 and 99, got 0/,
  );
  await assert.rejects(
    async () => await thresholdSummaryStrategy(messages, budget, model, options(50, 100)),
    /option oldestPercent must be a whole number between 1 and 99, got 100/,
  );
  await assert.rejects(
    async () => await thresholdSummaryStrategy(messages, budget, model, options(80.5, 50)),
    /option thresholdPercent must be a whole number between 1 and 99, got 80.5/,
  );
  await assert.rejects(
    async () =>
      await thresholdSummaryStrategy(messages, budget, model, { thresholdPercent: 50, oldestPercent: 50, bogus: 1 }),
    /has no option "bogus": it accepts thresholdPercent, oldestPercent/,
  );
  assert.equal(model.calls, 0, "an invalid option never reaches the model");
});

// ---------------------------------------------------------------------------
// The registered entry and its option specs
// ---------------------------------------------------------------------------

test("the registered threshold-summary entry declares its two option specs and needs a compaction model", () => {
  const registry = defaultCompactionRegistry();
  assert.deepEqual(registry.names(), ["truncation", THRESHOLD_SUMMARY_STRATEGY, "triage-walk", "handoff-restart"]);
  assert.equal(THRESHOLD_SUMMARY_STRATEGY, "threshold-summary");
  const entry = registry.get(THRESHOLD_SUMMARY_STRATEGY);
  assert.ok(entry !== null);
  assert.equal(entry.requiresModel, true, "threshold-summary compacts with a model of its own");
  assert.equal(entry.run, thresholdSummaryStrategy);
  assert.deepEqual(json(entry.options), json(THRESHOLD_SUMMARY_OPTIONS));
  assert.deepEqual(
    entry.options?.map((spec) => `${spec.name}:${spec.default}:${spec.min}-${spec.max}`),
    [
      `${THRESHOLD_PERCENT_OPTION}:${DEFAULT_THRESHOLD_PERCENT}:${MIN_PERCENT}-${MAX_PERCENT}`,
      `${OLDEST_PERCENT_OPTION}:${DEFAULT_OLDEST_PERCENT}:${MIN_PERCENT}-${MAX_PERCENT}`,
    ],
  );
  for (const spec of entry.options ?? []) {
    assert.ok(spec.description.length > 10, `the ${spec.name} option is documented for the API and the launch form`);
    assert.equal(COMPACTION_OPTION_NAME.test(spec.name), true);
  }
  // The registered transform is the same pure strategy the seam tests ran.
  assert.equal(thresholdSummaryEntry().name, THRESHOLD_SUMMARY_STRATEGY);
  assert.equal(registry.get("truncation")?.options?.length, 0, "truncation declares no options");
});

test("resolveCompactionOptions fills the defaults, keeps the given values and refuses unknown names and out-of-range values", () => {
  const entry = thresholdSummaryEntry();
  assert.deepEqual(resolveCompactionOptions(entry, undefined), {
    [THRESHOLD_PERCENT_OPTION]: DEFAULT_THRESHOLD_PERCENT,
    [OLDEST_PERCENT_OPTION]: DEFAULT_OLDEST_PERCENT,
  });
  assert.deepEqual(resolveCompactionOptions(entry, {}), {
    thresholdPercent: 80,
    oldestPercent: 50,
  });
  assert.deepEqual(resolveCompactionOptions(entry, { oldestPercent: 25 }), {
    thresholdPercent: 80,
    oldestPercent: 25,
  });
  assert.deepEqual(resolveCompactionOptions(entry, { thresholdPercent: 70, oldestPercent: 40 }), {
    thresholdPercent: 70,
    oldestPercent: 40,
  });
  assert.deepEqual(
    Object.keys(resolveCompactionOptions(entry, {})),
    [THRESHOLD_PERCENT_OPTION, OLDEST_PERCENT_OPTION],
    "the effective options are in the declared order",
  );

  assert.deepEqual(resolveCompactionOptions(truncationEntry(), undefined), {});
  assert.throws(() => resolveCompactionOptions(truncationEntry(), { thresholdPercent: 80 }), /has no option "thresholdPercent": it takes no options/);
  assert.throws(
    () => resolveCompactionOptions(entry, { bogus: 1 }),
    /the threshold-summary Compaction strategy has no option "bogus": it accepts thresholdPercent, oldestPercent/,
  );
  for (const value of [0, 100, -5, 80.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () => resolveCompactionOptions(entry, { thresholdPercent: value }),
      /option thresholdPercent must be a whole number between 1 and 99/,
      `thresholdPercent ${value} is refused`,
    );
    assert.throws(
      () => resolveCompactionOptions(entry, { oldestPercent: value }),
      /option oldestPercent must be a whole number between 1 and 99/,
      `oldestPercent ${value} is refused`,
    );
  }
  assert.throws(
    () => resolveCompactionOptions(entry, { thresholdPercent: "80" }),
    /option thresholdPercent must be a whole number between 1 and 99, got "80"/,
  );
  // The boundaries themselves are valid.
  assert.deepEqual(resolveCompactionOptions(entry, { thresholdPercent: 1, oldestPercent: 99 }), {
    thresholdPercent: 1,
    oldestPercent: 99,
  });
});

test("a strategy's declared option specs are checked when it registers", () => {
  const base = thresholdSummaryEntry();
  const bad = (options: CompactionOptionSpec[], pattern: RegExp): void => {
    assert.throws(() => new CompactionRegistry([{ ...base, options }]), pattern);
  };
  bad([{ name: "Bad", description: "x", default: 1, min: 1, max: 2 }], /invalid option name "Bad"/);
  bad([{ name: "a", description: " ", default: 1, min: 1, max: 2 }], /option a has no description/);
  bad([{ name: "a", description: "x", default: 1.5, min: 1, max: 2 }], /non-whole default/);
  bad([{ name: "a", description: "x", default: 1, min: 2, max: 1 }], /min 2 above max 1/);
  bad([{ name: "a", description: "x", default: 3, min: 1, max: 2 }], /default 3 outside 1–2/);
  bad(
    [
      { name: "a", description: "x", default: 1, min: 1, max: 2 },
      { name: "a", description: "y", default: 1, min: 1, max: 2 },
    ],
    /declares the option a twice/,
  );
  assert.deepEqual(checkOptionSpecs("s", []), []);
  const registry = defaultCompactionRegistry();
  assert.equal(registry.get(THRESHOLD_SUMMARY_STRATEGY)?.options?.length, 2, "the built-in's specs are kept");
});

// ---------------------------------------------------------------------------
// The note helpers
// ---------------------------------------------------------------------------

test("the summary note is one user message with the documented header, and only its own strategy writes one", () => {
  const note = thresholdSummaryNote({ oldestPercent: 25, count: 1, summary: "one fact", timestamp: 0 });
  assert.equal(note.role, "user");
  assert.equal(
    userMessageText(note),
    "[compaction summary: the oldest 25% of the history (1 message)]\none fact",
  );
  assert.equal(isThresholdSummaryNote(note), true);
  assert.equal(thresholdSummaryNoteText({ oldestPercent: 25, count: 2, summary: "two facts" }), "[compaction summary: the oldest 25% of the history (2 messages)]\ntwo facts");
  // A plain user message, a truncation note and a tool result are not summary notes.
  assert.equal(isThresholdSummaryNote(userMessage("hello")), false);
  assert.equal(isThresholdSummaryNote(messagesDroppedNote(2, 1)), false);
  assert.equal(isThresholdSummaryNote(toolResultMessage("c", "[compaction summary: x]")), false);
  assert.equal(isThresholdSummaryNote({ role: "assistant", content: "[compaction summary: x]" }), false);
  // The strategy's preview of a request counts the note as an ordinary user message.
  assert.ok(estimateMessageTokens(note) > 0);
});
