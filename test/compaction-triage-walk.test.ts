/**
 * Seam 3: the `triage-walk` Compaction strategy as a pure transform
 * (ticket 28).
 *
 * No daemon, no Podman, no Provider: messages in, messages out, with a faux
 * compaction model (`test/helpers/compaction.ts`) that records every payload
 * the strategy hands it and the shared invariants (`expectCompaction`,
 * `pairingProblems`, `bootstrapOf`).
 *
 * It checks the ticket's acceptance criteria:
 * - **the decisions are applied correctly**: `keep`, `keep-output`,
 *   `summarize` (with replacement text) and `drop` each pinned by an exact
 *   result — one test per decision kind and a mixed history — with the
 *   bootstrap kept first and unchanged, the order preserved, pairing intact
 *   (`pairingProblems` empty) and the input never mutated;
 * - **windows cover the whole history exactly once**: coverage is derived
 *   from the interaction ids named in the recorded window questions (never
 *   from the strategy's own bookkeeping) and asserted to be an ordered
 *   partition with no overlap or gap — a small fixture with `windowSize` 3, a
 *   45-interaction fixture at the default 20, and the documented boundaries
 *   for histories shorter than one window and for a history with no
 *   interaction;
 * - **the cacheable prefix is identical across window calls**: the actual
 *   payloads recorded for each call (the system prompt and `messages[0]`, the
 *   session rendering) are byte-identical across at least three calls while
 *   the trailing window question (`messages[1]`) differs for every window and
 *   names only that window's interactions;
 * - **malformed model output is handled**: non-JSON, fenced and prose-wrapped
 *   JSON, wrong schema, unknown decision, missing id, duplicate id,
 *   summarize without text, empty answer, extra fields, bare-index ids and a
 *   model that throws — each with its own assertion on the resulting messages
 *   and on the malformed count in the notes, and none losing a message
 *   silently;
 * - **the budget fallback works without an extra model call**: keeping
 *   everything leaves the result over `promptBudget`, the truncation
 *   heuristics fit it in-process (call count unchanged), the impossible case
 *   stays over and says so;
 * - the strategy's `windowSize` option, its validation, its registry entry
 *   and the production registry's list.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message } from "@earendil-works/pi-ai";

import {
  COMPACTION_OPTION_NAME,
  CompactionRegistry,
  DEFAULT_WINDOW_SIZE,
  MAX_WINDOW_SIZE,
  MIN_WINDOW_SIZE,
  TRIAGE_NOTE_PREFIX,
  TRIAGE_SESSION_HEADER,
  TRIAGE_WALK_OPTIONS,
  TRIAGE_WALK_PROMPT,
  TRIAGE_WALK_STRATEGY,
  WINDOW_SIZE_OPTION,
  contextBudgetFor,
  defaultCompactionRegistry,
  estimateMessagesTokens,
  historyStartOf,
  interactionId,
  interactionUnits,
  isTriageNote,
  parseTriageWindowAnswer,
  renderTriageMessage,
  renderTriageSession,
  resolveCompactionOptions,
  triageNoteText,
  triageWalkEntry,
  triageWalkStrategy,
  triageWindowQuestion,
  truncationEntry,
  userMessageText,
} from "../src/compaction/index.ts";
import type {
  CompactionModel,
  CompactionModelResponse,
  CompactionOptionSpec,
  CompactionOptions,
  TriageDecision,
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

/** The bootstrap: the Agent's system prompt and the Session's opening. */
function bootstrap(): Message[] {
  return [
    { role: "system", content: `${SYSTEM_SENTINEL} ` + "s".repeat(80), timestamp: 0 } as Message,
    userMessage(`${OPENING_SENTINEL} ` + "o".repeat(40)),
  ];
}

/** One interaction: a two-call assistant turn with its results. */
function toolInteraction(index: number, pad = 80): Message[] {
  return [
    assistantMessage(
      `assistant turn ${index} ` + "a".repeat(pad),
      [
        { id: `c${index}a`, name: "bash", arguments: { command: `ls ${index}` } },
        { id: `c${index}b`, name: "read_file", arguments: { path: `/sandbox/${index}.txt` } },
      ],
      2 + index * 2,
    ),
    toolResultMessage(`c${index}a`, `result ${index}a ` + "r".repeat(pad), 3 + index * 2),
    toolResultMessage(`c${index}b`, `result ${index}b ` + "r".repeat(pad), 3 + index * 2),
  ];
}

/** A one-call assistant interaction. */
function oneCallInteraction(index: number, pad = 80): Message[] {
  return [
    assistantMessage(`assistant turn ${index} ` + "a".repeat(pad), [{ id: `c${index}`, name: "bash" }], 2 + index * 2),
    toolResultMessage(`c${index}`, `result ${index} ` + "r".repeat(pad), 3 + index * 2),
  ];
}

/** A plain assistant interaction (no tool call). */
function plainAssistant(index: number, pad = 80): Message[] {
  return [assistantMessage(`plain assistant ${index} ` + "p".repeat(pad), [], 5 + index * 4)];
}

/** A user-message interaction (a nudge). */
function nudge(index: number, pad = 40): Message[] {
  return [userMessage(`nudge ${index} ` + "n".repeat(pad), 6 + index * 4)];
}

/** A history of `count` interactions: every third is a two-call turn, a nudge or a plain assistant turn. */
function historyOf(count: number, pad = 80): Message[] {
  const messages: Message[] = [];
  for (let index = 0; index < count; index += 1) {
    if (index % 3 === 0) messages.push(...toolInteraction(index, pad));
    else if (index % 3 === 1) messages.push(...nudge(index, pad));
    else messages.push(...plainAssistant(index, pad));
  }
  return messages;
}

/** The fixture conversation: the bootstrap, then `history`. */
function conversation(history: readonly Message[]): Message[] {
  return [...bootstrap(), ...history];
}

/** A generous budget: the strategy's decisions are what these tests probe. */
const GENEROUS = contextBudgetFor({ contextWindow: 200_000, maxTokens: 20_000 });

const json = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

/** One decision entry of a model answer. */
interface AnswerDecision {
  id?: unknown;
  decision?: unknown;
  summary?: unknown;
  [key: string]: unknown;
}

/** The JSON text a model would answer with for a window of these decisions. */
function answerText(decisions: AnswerDecision[]): string {
  return JSON.stringify({ decisions });
}

/** An answer that keeps every interaction named. */
function keepAll(ids: readonly string[]): string {
  return answerText(ids.map((id) => ({ id, decision: "keep" })));
}

/** The ids named in the "It covers interactions:" line of a recorded window question. */
function coveredIds(question: string): string[] {
  const match = /It covers interactions: ([^.]+)\./.exec(question);
  assert.ok(match !== null, `the window question names its interactions: ${question}`);
  return (match[1] ?? "").split(", ");
}

/** The question text of one recorded request (the trailing message). */
function questionOf(request: { messages: readonly Message[] }): string {
  const message = request.messages[request.messages.length - 1];
  return userMessageText(message);
}

/** The prefix text of one recorded request (`messages[0]`). */
function prefixOf(request: { messages: readonly Message[] }): string {
  return userMessageText(request.messages[0]);
}

/** Run the strategy once with a recording model scripted with `answers`. */
async function runOnce(
  messages: readonly Message[],
  answers: string[],
  options?: CompactionOptions,
  budget = GENEROUS,
): Promise<{ model: FauxCompactionModel; result: Awaited<ReturnType<typeof triageWalkStrategy>> }> {
  const model = new FauxCompactionModel(answers);
  const result = await triageWalkStrategy(messages, budget, model, options);
  return { model, result };
}

/** A model whose call always fails. */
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
// Every decision kind, exactly
// ---------------------------------------------------------------------------

test("keep leaves the interaction unchanged, byte for byte", async () => {
  const opening = conversation(oneCallInteraction(0));
  const interaction = opening.slice(bootstrap().length);
  const { model, result } = await runOnce(opening, [keepAll(["i0"])]);
  assert.equal(model.calls, 1);
  assert.deepEqual(json(result.messages), json(opening), "a kept interaction comes back unchanged");
  assert.equal(isTriageNote(result.messages[2]), false, "keep writes no note");
  assert.equal(result.notes, "triaged 1 interaction in 1 window with 1 compaction-model call: kept 1, kept-output 0, summarised 0, dropped 0");
  // Through the shared invariant helper too: no mutation, bootstrap, pairing, fits, deterministic.
  await expectCompaction(triageWalkStrategy, {
    messages: opening,
    budget: GENEROUS,
    model: new FauxCompactionModel([keepAll(["i0"])]),
    options: {},
  });
  assert.deepEqual(pairingProblems(result.messages), []);
  assert.deepEqual(json(result.messages.slice(0, 2)), json(bootstrap()));
  assert.equal(JSON.stringify(result.messages).includes(JSON.stringify(interaction[0]).slice(1, 40)), true);
});

test("keep-output keeps the tool results and a minimal call skeleton, never an orphaned result", async () => {
  // A two-call turn with text and a thinking block: keep-output drops all of
  // them and keeps the call skeleton with emptied arguments and the results.
  const assistant = {
    ...assistantMessage("long assistant prose " + "a".repeat(200), [
      { id: "k1", name: "bash", arguments: { command: "rm -rf build", long: "x".repeat(300) } },
      { id: "k2", name: "read_file", arguments: { path: "/sandbox/a.txt" } },
    ], 7),
    content: [
      { type: "text", text: "long assistant prose " + "a".repeat(200) },
      { type: "thinking", thinking: "private reasoning " + "t".repeat(100) },
      { type: "toolCall", id: "k1", name: "bash", arguments: { command: "rm -rf build", long: "x".repeat(300) } },
      { type: "toolCall", id: "k2", name: "read_file", arguments: { path: "/sandbox/a.txt" } },
    ],
  } as unknown as Message;
  const messages: Message[] = [
    ...bootstrap(),
    assistant,
    toolResultMessage("k1", "bash output " + "1".repeat(80), 8),
    toolResultMessage("k2", "file text " + "2".repeat(80), 9),
  ];
  const { result } = await runOnce(messages, [answerText([{ id: "i0", decision: "keep-output" }])]);
  assert.deepEqual(json(result.messages.slice(0, 2)), json(bootstrap()), "the bootstrap is untouched");
  const keptAssistant = result.messages[2]!;
  assert.equal(keptAssistant.role, "assistant");
  assert.equal((keptAssistant as { timestamp?: number }).timestamp, 7, "the assistant message keeps its place and metadata");
  assert.deepEqual(json(keptAssistant.content), [
    { type: "toolCall", id: "k1", name: "bash", arguments: {} },
    { type: "toolCall", id: "k2", name: "read_file", arguments: {} },
  ]);
  assert.equal(JSON.stringify(keptAssistant).includes("assistant prose"), false, "the prose is dropped");
  assert.equal(JSON.stringify(keptAssistant).includes("private reasoning"), false, "the thinking is dropped");
  assert.equal(JSON.stringify(keptAssistant).includes("rm -rf build"), false, "the call arguments are dropped");
  // Both tool results are kept unchanged, in order, and still pair with their calls.
  assert.deepEqual(json(result.messages.slice(3)), json([toolResultMessage("k1", "bash output " + "1".repeat(80), 8), toolResultMessage("k2", "file text " + "2".repeat(80), 9)]));
  assert.deepEqual(pairingProblems(result.messages), []);
  assert.equal(result.notes, "triaged 1 interaction in 1 window with 1 compaction-model call: kept 0, kept-output 1, summarised 0, dropped 0");
  const viaHelper = await expectCompaction(triageWalkStrategy, {
    messages,
    budget: GENEROUS,
    model: new FauxCompactionModel([answerText([{ id: "i0", decision: "keep-output" }])]),
    options: {},
  });
  assert.deepEqual(pairingProblems(viaHelper.messages), []);
});

test("keep-output on an interaction with no tool output is keep (nothing is lost silently)", async () => {
  // A plain assistant turn: the only interaction.
  const plain = conversation(plainAssistant(0));
  const one = await runOnce(plain, [answerText([{ id: "i0", decision: "keep-output" }])]);
  assert.deepEqual(json(one.result.messages), json(plain), "a plain assistant turn: keep-output keeps it unchanged");
  assert.equal(one.result.notes, "triaged 1 interaction in 1 window with 1 compaction-model call: kept 0, kept-output 1, summarised 0, dropped 0");
  // A user message after an assistant turn (else everything before the first
  // assistant is bootstrap): keep-output keeps both unchanged.
  const withNudge = conversation([...plainAssistant(0), ...nudge(1)]);
  const two = await runOnce(withNudge, [
    answerText([
      { id: "i0", decision: "keep-output" },
      { id: "i1", decision: "keep-output" },
    ]),
  ]);
  assert.deepEqual(json(two.result.messages), json(withNudge), "a user message: keep-output keeps it unchanged");
  assert.equal(two.result.notes, "triaged 2 interactions in 1 window with 1 compaction-model call: kept 0, kept-output 2, summarised 0, dropped 0");
});

test("summarize replaces the whole interaction with one marked user note carrying the replacement text", async () => {
  const interaction = oneCallInteraction(0);
  const messages = conversation(interaction);
  const replacement = "The worker listed the Sandbox and read the file; the next step is to write the report.";
  const { result } = await runOnce(messages, [
    answerText([{ id: "i0", decision: "summarize", summary: replacement }]),
  ]);
  assert.deepEqual(json(result.messages.slice(0, 2)), json(bootstrap()));
  assert.equal(result.messages.length, 3, "one message replaces the two-message interaction");
  const note = result.messages[2]!;
  assert.equal(note.role, "user", "the note is a user message, never a tool call or result");
  assert.deepEqual(json(note.content), [
    { type: "text", text: `[triage note: interaction i0, 2 messages]\n${replacement}` },
  ]);
  assert.equal(triageNoteText({ index: 0, count: 2, summary: replacement }), userMessageText(note));
  assert.equal(isTriageNote(note), true);
  assert.equal(isTriageNote(interaction[0]), false);
  assert.equal(isTriageNote(interaction[1]), false);
  assert.equal((note as { toolCallId?: unknown }).toolCallId, undefined, "the note has no toolCallId");
  assert.equal((note as { timestamp?: number }).timestamp, (interaction[0] as { timestamp?: number }).timestamp, "the note takes the first replaced message's timestamp, never the clock");
  assert.equal(JSON.stringify(note).includes("c0"), false, "the tool call and its result are gone with the interaction");
  assert.deepEqual(pairingProblems(result.messages), []);
  assert.ok(TRIAGE_NOTE_PREFIX.startsWith("[triage note"));
  assert.equal(userMessageText(note).startsWith("[context compaction "), false, "truncation never shrinks the note to its first line");
  assert.equal(result.notes, "triaged 1 interaction in 1 window with 1 compaction-model call: kept 0, kept-output 0, summarised 1, dropped 0");
});

test("drop removes the whole interaction and nothing else", async () => {
  const messages = conversation([...toolInteraction(0), ...nudge(1), ...plainAssistant(2)]);
  const { result } = await runOnce(messages, [
    answerText([
      { id: "i0", decision: "drop" },
      { id: "i1", decision: "keep" },
      { id: "i2", decision: "keep" },
    ]),
  ]);
  const expected = [...bootstrap(), ...nudge(1), ...plainAssistant(2)];
  assert.deepEqual(json(result.messages), json(expected), "only the dropped interaction's messages are gone");
  assert.deepEqual(pairingProblems(result.messages), []);
  assert.equal(result.notes, "triaged 3 interactions in 1 window with 1 compaction-model call: kept 2, kept-output 0, summarised 0, dropped 1");
});

test("a mixed history exercising all four decisions: order, bootstrap, pairing and input are intact", async () => {
  const history: Message[] = [
    ...toolInteraction(0), // i0: keep-output (two calls + results)
    ...nudge(1), // i1: keep
    ...oneCallInteraction(2), // i2: summarize
    ...plainAssistant(3), // i3: drop
    ...toolInteraction(4), // i4: keep
  ];
  const messages = conversation(history);
  const original = JSON.stringify(messages);
  const answer = answerText([
    { id: "i0", decision: "keep-output" },
    { id: "i1", decision: "keep" },
    { id: "i2", decision: "summarize", summary: "REPLACEMENT for the one-call turn" },
    { id: "i3", decision: "drop" },
    { id: "i4", decision: "keep" },
  ]);
  const model = new FauxCompactionModel([answer]);
  const result = await expectCompaction(triageWalkStrategy, { messages, budget: GENEROUS, model, options: {} });
  assert.equal(JSON.stringify(messages), original, "the input is never mutated");
  // Exact result, in order: bootstrap, i0's skeleton + results, i1, i2's note, i4 unchanged.
  const i0 = toolInteraction(0);
  const i4 = toolInteraction(4);
  const expected: Message[] = [
    ...bootstrap(),
    { ...(i0[0] as object), content: [
      { type: "toolCall", id: "c0a", name: "bash", arguments: {} },
      { type: "toolCall", id: "c0b", name: "read_file", arguments: {} },
    ] } as Message,
    ...i0.slice(1),
    ...nudge(1),
    {
      role: "user",
      content: [{ type: "text", text: "[triage note: interaction i2, 2 messages]\nREPLACEMENT for the one-call turn" }],
      timestamp: (oneCallInteraction(2)[0] as { timestamp?: number }).timestamp,
    } as Message,
    ...i4,
  ];
  assert.deepEqual(json(result.messages), json(expected));
  assert.equal(result.messages.filter((message) => isTriageNote(message)).length, 1, "exactly one note");
  assert.equal(JSON.stringify(result.messages).includes("plain assistant 3"), false, "the dropped interaction is gone");
  assert.deepEqual(pairingProblems(result.messages), [], "pairing invariants hold on the mixed result");
  assert.deepEqual(bootstrapOf(result.messages), bootstrapOf(messages), "the bootstrap is still first and unchanged");
  assert.equal(result.notes, "triaged 5 interactions in 1 window with 1 compaction-model call: kept 2, kept-output 1, summarised 1, dropped 1");
  // Determinism: the same answer gives the same result (expectCompaction ran it twice).
  assert.equal(model.calls, 2, "expectCompaction runs the strategy twice, once per determinism check");
});

// ---------------------------------------------------------------------------
// Windows cover the whole history exactly once
// ---------------------------------------------------------------------------

/** Assert that the recorded questions partition interactions i0..i(count-1) in order, once each. */
function assertOrderedPartition(questions: readonly string[], count: number): string[][] {
  const windows = questions.map((question) => coveredIds(question));
  const flat = windows.flat();
  assert.deepEqual(
    flat,
    Array.from({ length: count }, (_unused, index) => interactionId(index)),
    "the windows cover every interaction exactly once, in order, with no overlap and no gap",
  );
  assert.equal(new Set(flat).size, flat.length, "no interaction appears in two windows");
  let next = 0;
  for (const window of windows) {
    assert.ok(window.length > 0, "no empty window question");
    assert.deepEqual(window, window.slice().sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))), "each window lists its ids in history order");
    for (const id of window) {
      assert.equal(id, interactionId(next), `expected ${interactionId(next)} next, got ${id}`);
      next += 1;
    }
  }
  // The question lists the same ids again in its "in this order" line: both
  // mentions must agree, so the coverage reading is unambiguous.
  for (const [index, window] of windows.entries()) {
    const question = questions[index]!;
    const order = /in this order: ([^.]+)\./.exec(question);
    assert.ok(order !== null, `the question repeats its ids: ${question}`);
    assert.deepEqual((order[1] ?? "").split(", "), window);
  }
  return windows;
}

test("windows cover the history exactly once with windowSize 3", async () => {
  const messages = conversation(historyOf(7));
  const answer = (ids: readonly string[]): string => keepAll(ids);
  const { model, result } = await runOnce(messages, [answer(["i0", "i1", "i2"]), answer(["i3", "i4", "i5"]), answer(["i6"])], {
    windowSize: 3,
  });
  assert.equal(model.calls, 3, "seven interactions in windows of three: three model calls");
  const questions = model.requests.map((request) => questionOf(request));
  assert.equal(questions.length, 3);
  const windows = assertOrderedPartition(questions, 7);
  assert.deepEqual(windows, [["i0", "i1", "i2"], ["i3", "i4", "i5"], ["i6"]], "a smaller last window holds the remainder");
  // Every question numbers itself of the windows.
  assert.match(questions[0]!, /^Triage window 1 of 3\./);
  assert.match(questions[1]!, /^Triage window 2 of 3\./);
  assert.match(questions[2]!, /^Triage window 3 of 3\./);
  assert.equal(result.notes, "triaged 7 interactions in 3 windows with 3 compaction-model calls: kept 7, kept-output 0, summarised 0, dropped 0");
});

test("45 interactions at the default window size are three windows: 20, 20 and 5", async () => {
  const messages = conversation(historyOf(45, 16));
  const answers = [
    keepAll(Array.from({ length: 20 }, (_unused, index) => interactionId(index))),
    keepAll(Array.from({ length: 20 }, (_unused, index) => interactionId(20 + index))),
    keepAll(Array.from({ length: 5 }, (_unused, index) => interactionId(40 + index))),
  ];
  // No options: the default window is 20 interactions.
  const { model, result } = await runOnce(messages, answers, {});
  assert.equal(model.calls, 3, "45 interactions at the default 20 is three calls");
  const windows = assertOrderedPartition(model.requests.map((request) => questionOf(request)), 45);
  assert.deepEqual(windows.map((window) => window.length), [20, 20, 5]);
  assert.equal(windows[0]![0], "i0");
  assert.equal(windows[1]![0], "i20");
  assert.equal(windows[2]![0], "i40");
  assert.equal(DEFAULT_WINDOW_SIZE, 20);
  assert.equal(result.notes, "triaged 45 interactions in 3 windows with 3 compaction-model calls: kept 45, kept-output 0, summarised 0, dropped 0");
  // A different windowSize partitions the same history differently: 10 → five windows.
  const small = await runOnce(messages, Array.from({ length: 5 }, (_unused, index) =>
    keepAll(Array.from({ length: 9 }, (_u, i) => interactionId(index * 9 + i))),
  ), { windowSize: 9 });
  assert.equal(small.model.calls, 5);
  assert.deepEqual(
    small.model.requests.map((request) => coveredIds(questionOf(request)).length),
    [9, 9, 9, 9, 9],
  );
  assertOrderedPartition(small.model.requests.map((request) => questionOf(request)), 45);
});

test("a history shorter than one window is one window; exactly one window holds exactly windowSize", async () => {
  // 5 interactions with the default 20: one window covering all five.
  const five = conversation(historyOf(5));
  const one = await runOnce(five, [keepAll(["i0", "i1", "i2", "i3", "i4"])], {});
  assert.equal(one.model.calls, 1);
  assert.deepEqual(assertOrderedPartition(one.model.requests.map((request) => questionOf(request)), 5), [["i0", "i1", "i2", "i3", "i4"]]);
  assert.match(questionOf(one.model.requests[0]!), /^Triage window 1 of 1\./);
  // Exactly windowSize interactions is still one window (no empty trailing one).
  const three = conversation(historyOf(3));
  const exact = await runOnce(three, [keepAll(["i0", "i1", "i2"])], { windowSize: 3 });
  assert.equal(exact.model.calls, 1);
  assert.deepEqual(assertOrderedPartition(exact.model.requests.map((request) => questionOf(request)), 3), [["i0", "i1", "i2"]]);
  // One interaction: one window, one id.
  const single = await runOnce(conversation(oneCallInteraction(0)), [keepAll(["i0"])], { windowSize: 20 });
  assert.equal(single.model.calls, 1);
  assert.deepEqual(assertOrderedPartition(single.model.requests.map((request) => questionOf(request)), 1), [["i0"]]);
});

test("a history with no interaction (bootstrap only) makes no model call and comes back unchanged", async () => {
  const messages: Message[] = [
    { role: "system", content: `${SYSTEM_SENTINEL} only`, timestamp: 0 } as Message,
    userMessage(`${OPENING_SENTINEL} only`),
  ];
  assert.equal(historyStartOf(messages), -1);
  const model = new FauxCompactionModel(["never asked"]);
  const result = await triageWalkStrategy(messages, GENEROUS, model, {});
  assert.equal(model.calls, 0, "nothing to triage: no model call");
  assert.deepEqual(json(result.messages), json(messages));
  assert.equal(result.notes, "only the bootstrap is in the context: nothing to triage");
  // Without a model it is not an error either: nothing needs one.
  const noModel = await triageWalkStrategy(messages, GENEROUS, undefined, {});
  assert.deepEqual(json(noModel.messages), json(messages));
});

// ---------------------------------------------------------------------------
// The request shape: an identical cacheable prefix, a differing question
// ---------------------------------------------------------------------------

test("every window call carries the same cached prefix (system prompt and session rendering) byte for byte, and only the question differs", async () => {
  const messages = conversation(historyOf(5));
  const { model } = await runOnce(
    messages,
    [keepAll(["i0", "i1"]), keepAll(["i2", "i3"]), keepAll(["i4"])],
    { windowSize: 2 },
  );
  assert.equal(model.calls, 3, "three window calls");
  const requests = model.requests;
  assert.equal(requests.length, 3);

  // Each call: the fixed system prompt, then exactly two messages — the
  // session prefix and the window question.
  for (const request of requests) {
    assert.equal(request.systemPrompt, TRIAGE_WALK_PROMPT, "the system prompt is the documented instruction");
    assert.equal(request.messages.length, 2, "one prefix message and one question message");
    assert.equal(request.maxOutputTokens, undefined, "no output cap is imposed by the strategy");
    assert.equal(request.messages[0]?.role, "user");
    assert.equal(request.messages[1]?.role, "user");
  }

  // Byte-for-byte equality of the cacheable prefix across every call.
  const prefixBytes = requests.map((request) =>
    Buffer.from(JSON.stringify([request.systemPrompt, request.messages[0]]), "utf8"),
  );
  for (let index = 1; index < prefixBytes.length; index += 1) {
    assert.equal(
      prefixBytes[index]!.equals(prefixBytes[0]!),
      true,
      `window call ${index + 1}'s system prompt + prefix must be byte-identical to call 1's`,
    );
  }
  assert.equal(
    requests.map((request) => prefixOf(request)).every((text) => text === prefixOf(requests[0]!)),
    true,
    "the session rendering text is identical in every call",
  );

  // Non-vacuous: the questions really differ, one per window.
  const questions = requests.map((request) => questionOf(request));
  assert.equal(new Set(questions).size, 3, "the trailing question is the part that differs, and it differs for every window");
  assert.deepEqual(questions.map((question) => coveredIds(question)), [["i0", "i1"], ["i2", "i3"], ["i4"]]);
  assert.equal(
    questions[1],
    triageWindowQuestion({ window: 2, windows: 3, ids: ["i2", "i3"] }),
    "the trailing message is exactly the documented window question",
  );
  for (const request of requests) {
    // The only differing bytes are inside messages[1]: everything else is equal.
    assert.equal(
      JSON.stringify([request.systemPrompt, request.messages[0]]),
      JSON.stringify([requests[0]!.systemPrompt, requests[0]!.messages[0]]),
    );
  }

  // The prefix contains the whole session, in order, with the stable ids:
  // the bootstrap, and each interaction with its messages.
  const prefix = prefixOf(requests[0]!);
  assert.ok(prefix.startsWith(TRIAGE_SESSION_HEADER), "the prefix opens with the documented header");
  assert.ok(prefix.includes("[bootstrap] system:"), "the system prompt is tagged [bootstrap]");
  assert.ok(prefix.includes(`[bootstrap] ${SYSTEM_SENTINEL}`), "the system prompt's text is in the prefix");
  assert.ok(prefix.includes("[bootstrap] user:"), "the Session's opening is tagged [bootstrap]");
  assert.ok(prefix.includes(`[bootstrap] text: ${OPENING_SENTINEL}`), "the Session's opening text is in the prefix");
  for (let index = 0; index < 5; index += 1) {
    assert.ok(prefix.includes(`[${interactionId(index)}] `), `interaction ${interactionId(index)} is tagged in the prefix`);
  }
  assert.ok(prefix.includes("[i0] assistant:"), "an assistant message is shown with its interaction tag");
  assert.ok(prefix.includes("[i0] toolResult c0a (ok):"), "a tool result is shown with its call id and status");
  assert.ok(prefix.includes("[i0] toolResult c0b (ok):"));
  assert.ok(prefix.includes("assistant turn 0"), "the assistant's text is in the prefix");
  assert.ok(prefix.includes("result 0b"), "a tool result's text is in the prefix");
  assert.ok(prefix.includes("toolCall c0a bash"), "a tool call is rendered with its id and name");
  assert.ok(prefix.includes('{"command":"ls 0"}'), "a tool call's arguments are rendered as JSON");
  assert.ok(prefix.includes("plain assistant 2"), "a plain assistant turn is in the prefix");
  assert.ok(prefix.includes("nudge 1"), "a user message is in the prefix");
  // The prefix is the documented rendering of the input's own bootstrap and units.
  const start = historyStartOf(messages);
  assert.equal(
    prefix,
    renderTriageSession({
      bootstrap: messages.slice(0, start),
      units: interactionUnits(messages.slice(start)),
    }),
  );
  assert.equal(renderTriageMessage(messages[start]!), renderTriageMessage(messages[start]!));

  // The window question names only that window's ids — never the bootstrap.
  for (const [index, question] of questions.entries()) {
    assert.equal(question.includes(SYSTEM_SENTINEL), false, "the bootstrap is never in a question");
    assert.equal(question.includes(OPENING_SENTINEL), false, "the opening is never in a question");
    assert.equal(question.includes("assistant turn"), false, "no message text is in the question");
    const named = new Set(coveredIds(question));
    const idsInQuestion = new Set(question.match(/i\d+/g) ?? []);
    assert.deepEqual([...idsInQuestion].sort(), [...named].sort(), `question ${index + 1} names exactly its window's ids`);
    assert.equal(question.includes('"summarize"'), true, "the question states the four decision kinds");
    assert.equal(question.includes('"keep-output"'), true);
    assert.equal(question.includes('"drop"'), true);
  }
});

test("the cached prefix is the same bytes on a second run and for every window option value", async () => {
  const messages = conversation(historyOf(4));
  const first = await runOnce(messages, [keepAll(["i0", "i1"]), keepAll(["i2", "i3"])], { windowSize: 2 });
  const second = await runOnce(messages, [keepAll(["i0", "i1"]), keepAll(["i2", "i3"])], { windowSize: 2 });
  assert.equal(prefixOf(first.model.requests[0]!), prefixOf(second.model.requests[0]!), "deterministic prefix");
  assert.equal(first.model.requests[0]?.systemPrompt, second.model.requests[0]?.systemPrompt);
  // One window (default 20) vs four windows (windowSize 1): same prefix, different questions.
  const one = await runOnce(messages, [keepAll(["i0", "i1", "i2", "i3"])], {});
  const four = await runOnce(
    messages,
    [keepAll(["i0"]), keepAll(["i1"]), keepAll(["i2"]), keepAll(["i3"])],
    { windowSize: 1 },
  );
  assert.equal(one.model.calls, 1);
  assert.equal(four.model.calls, 4);
  assert.equal(prefixOf(one.model.requests[0]!), prefixOf(four.model.requests[0]!));
  assert.equal(one.model.requests[0]?.systemPrompt, four.model.requests[0]?.systemPrompt);
  assert.equal(new Set(four.model.requests.map((request) => questionOf(request))).size, 4);
});

// ---------------------------------------------------------------------------
// Malformed model output
// ---------------------------------------------------------------------------

/** A three-interaction conversation: i0 a two-call turn, i1 a nudge, i2 a one-call turn. */
function threeInteractions(): { messages: Message[]; i0: Message[]; i1: Message[]; i2: Message[] } {
  const i0 = toolInteraction(0);
  const i1 = nudge(1);
  const i2 = oneCallInteraction(2);
  return { messages: conversation([...i0, ...i1, ...i2]), i0, i1, i2 };
}

const ALL_KEPT_NOTES =
  "triaged 3 interactions in 1 window with 1 compaction-model call: kept 3, kept-output 0, summarised 0, dropped 0";

test("non-JSON model output keeps every interaction of the window and says how many were kept by default", async () => {
  const { messages } = threeInteractions();
  const { model, result } = await runOnce(messages, ["I think you should keep everything."]);
  assert.equal(model.calls, 1);
  assert.deepEqual(json(result.messages), json(messages), "every message of the window survives in place");
  assert.equal(
    result.notes,
    `${ALL_KEPT_NOTES}; malformed: 3 interactions kept by default for malformed model output`,
  );
});

test("empty output (and whitespace) is a malformed answer with the same safe default", async () => {
  const { messages } = threeInteractions();
  for (const text of ["", "   \n\t "]) {
    const { result } = await runOnce(messages, [text]);
    assert.deepEqual(json(result.messages), json(messages));
    assert.equal(
      result.notes,
      `${ALL_KEPT_NOTES}; malformed: 3 interactions kept by default for malformed model output`,
      `empty answer ${JSON.stringify(text)}`,
    );
  }
});

test("prose-wrapped JSON and a fenced JSON block are both read and applied, with no malformed count", async () => {
  const { messages, i0, i1, i2 } = threeInteractions();
  const decisions = JSON.stringify({
    decisions: [
      { id: "i0", decision: "drop" },
      { id: "i1", decision: "keep" },
      { id: "i2", decision: "summarize", summary: "WRAPPED SUMMARY" },
    ],
  });
  for (const [name, text] of [
    ["prose-wrapped JSON", `Sure, here are my decisions:\n${decisions}\nHope that helps!`],
    ["fenced JSON", `\`\`\`json\n${decisions}\n\`\`\``],
    ["a bare fence", `\`\`\`\n${decisions}\n\`\`\``],
  ] as const) {
    const { result } = await runOnce(messages, [text]);
    const expected: Message[] = [
      ...bootstrap(),
      ...i1,
      {
        role: "user",
        content: [{ type: "text", text: "[triage note: interaction i2, 2 messages]\nWRAPPED SUMMARY" }],
        timestamp: (i2[0] as { timestamp?: number }).timestamp,
      } as Message,
    ];
    assert.deepEqual(json(result.messages), json(expected), `${name}: the decisions are applied`);
    assert.equal(result.notes?.includes("malformed"), false, `${name}: no malformed count`);
    assert.equal(
      result.notes,
      "triaged 3 interactions in 1 window with 1 compaction-model call: kept 1, kept-output 0, summarised 1, dropped 1",
      name,
    );
    assert.deepEqual(pairingProblems(result.messages), []);
    assert.equal(JSON.stringify(result.messages).includes(JSON.stringify(i0[0]).slice(1, 30)), false);
  }
});

test("wrong schema (not an object, no decisions array, decisions not an array) is a malformed answer", async () => {
  const { messages } = threeInteractions();
  for (const text of [
    `[${JSON.stringify({ id: "i0", decision: "drop" })}]`,
    JSON.stringify({ choices: [{ id: "i0", decision: "drop" }] }),
    JSON.stringify({ decisions: "keep them all" }),
    JSON.stringify({ decisions: { i0: "drop" } }),
    `"drop everything"`,
    "42",
  ]) {
    const { result } = await runOnce(messages, [text]);
    assert.deepEqual(json(result.messages), json(messages), `wrong schema ${text}: all kept`);
    assert.equal(
      result.notes,
      `${ALL_KEPT_NOTES}; malformed: 3 interactions kept by default for malformed model output`,
      text,
    );
  }
});

test("an unknown decision value keeps that interaction and applies the others", async () => {
  const { messages, i0, i1 } = threeInteractions();
  const { result } = await runOnce(messages, [
    answerText([
      { id: "i0", decision: "keep" },
      { id: "i1", decision: "discard" },
      { id: "i2", decision: "drop" },
    ]),
  ]);
  const expected = [...bootstrap(), ...i0, ...i1];
  assert.deepEqual(json(result.messages), json(expected), "i1 is kept by default, i2 is dropped as asked");
  assert.equal(
    result.notes,
    "triaged 3 interactions in 1 window with 1 compaction-model call: kept 2, kept-output 0, summarised 0, dropped 1; " +
      "malformed: 1 interaction kept by default for malformed model output",
  );
  assert.ok(i0.length === 3);
});

test("an entry with a missing id leaves that interaction kept (counted) and applies the others", async () => {
  const { messages, i0, i2 } = threeInteractions();
  const { result } = await runOnce(messages, [
    answerText([
      { decision: "drop" },
      { id: "i1", decision: "drop" },
      { id: "i2", decision: "keep" },
    ]),
  ]);
  // i0 has no decision → kept; i1 dropped; i2 kept.
  const expected = [...bootstrap(), ...i0, ...i2];
  assert.deepEqual(json(result.messages), json(expected));
  assert.equal(
    result.notes,
    "triaged 3 interactions in 1 window with 1 compaction-model call: kept 2, kept-output 0, summarised 0, dropped 1; " +
      "malformed: 1 interaction kept by default for malformed model output",
  );
});

test("a duplicate id is ambiguous: that interaction is kept and counted once", async () => {
  const { messages, i0, i1, i2 } = threeInteractions();
  const { result } = await runOnce(messages, [
    answerText([
      { id: "i0", decision: "drop" },
      { id: "i0", decision: "keep" },
      { id: "i1", decision: "keep" },
      { id: "i2", decision: "keep" },
    ]),
  ]);
  const expected = [...bootstrap(), ...i0, ...i1, ...i2];
  assert.deepEqual(json(result.messages), json(expected), "the duplicated interaction is kept whatever it first said");
  assert.equal(
    result.notes,
    `${ALL_KEPT_NOTES}; malformed: 1 interaction kept by default for malformed model output`,
  );
  // A third mention does not count again.
  const thrice = await runOnce(messages, [
    answerText([
      { id: "i0", decision: "drop" },
      { id: "i0", decision: "drop" },
      { id: "i0", decision: "keep" },
      { id: "i1", decision: "keep" },
      { id: "i2", decision: "keep" },
    ]),
  ]);
  assert.deepEqual(json(thrice.result.messages), json(expected));
  assert.equal(
    thrice.result.notes,
    `${ALL_KEPT_NOTES}; malformed: 1 interaction kept by default for malformed model output`,
  );
});

test("summarize with no usable replacement text keeps the interaction and counts it", async () => {
  const { messages, i0, i1 } = threeInteractions();
  const { result } = await runOnce(messages, [
    answerText([
      { id: "i0", decision: "summarize" },
      { id: "i1", decision: "summarize", summary: "   \n " },
      { id: "i2", decision: "drop" },
    ]),
  ]);
  const expected = [...bootstrap(), ...i0, ...i1];
  assert.deepEqual(json(result.messages), json(expected), "both textless summaries fall back to keep; the drop still applies");
  assert.equal(
    result.notes,
    "triaged 3 interactions in 1 window with 1 compaction-model call: kept 2, kept-output 0, summarised 0, dropped 1; " +
      "malformed: 2 interactions kept by default for malformed model output",
  );
  // A non-string summary is no summary either.
  const nonString = await runOnce(messages, [
    answerText([
      { id: "i0", decision: "summarize", summary: ["a", "b"] },
      { id: "i1", decision: "keep" },
      { id: "i2", decision: "keep" },
    ]),
  ]);
  assert.deepEqual(json(nonString.result.messages), json(messages));
  assert.equal(
    nonString.result.notes,
    `${ALL_KEPT_NOTES}; malformed: 1 interaction kept by default for malformed model output`,
  );
});

test("extra fields and entries for ids outside the window are tolerated; a bare history index is an accepted id", async () => {
  const { messages, i2 } = threeInteractions();
  // Extra fields on the object and on an entry, plus a stray id i99 for no interaction.
  const extra = await runOnce(messages, [
    JSON.stringify({
      note: "extra top-level field",
      decisions: [
        { id: "i0", decision: "keep", reason: "middle" },
        { id: "i1", decision: "drop", confidence: 0.9 },
        { id: "i2", decision: "summarize", summary: "EXTRA-FIELDS SUMMARY" },
        { id: "i99", decision: "drop" },
      ],
    }),
  ]);
  assert.equal(extra.result.notes?.includes("malformed"), false, "no interaction was defaulted");
  assert.deepEqual(
    json(extra.result.messages),
    json([
      ...bootstrap(),
      ...toolInteraction(0),
      {
        role: "user",
        content: [{ type: "text", text: "[triage note: interaction i2, 2 messages]\nEXTRA-FIELDS SUMMARY" }],
        timestamp: (i2[0] as { timestamp?: number }).timestamp,
      } as Message,
    ]),
  );
  // A bare 0-based history index (number or digit string) names the same interaction as iN.
  for (const [name, decisions] of [
    ["number", [{ id: 0, decision: "drop" }, { id: 1, decision: "keep" }, { id: 2, decision: "keep" }]],
    ["digit string", [{ id: "0", decision: "drop" }, { id: "1", decision: "keep" }, { id: "2", decision: "keep" }]],
  ] as const) {
    const { result } = await runOnce(messages, [answerText(decisions as unknown as AnswerDecision[])]);
    assert.deepEqual(
      json(result.messages),
      json([...bootstrap(), ...nudge(1), ...oneCallInteraction(2)]),
      `${name}: the bare index drops i0`,
    );
    assert.equal(result.notes?.includes("malformed"), false, name);
  }
});

test("one malformed window leaves its interactions kept while the other windows' decisions still apply", async () => {
  // Five interactions, windows of two: window 2 (i2, i3) answers prose; windows 1 and 3 decide.
  const i0 = toolInteraction(0);
  const i1 = nudge(1);
  const i2 = toolInteraction(2);
  const i3 = plainAssistant(3);
  const i4 = toolInteraction(4);
  const messages = conversation([...i0, ...i1, ...i2, ...i3, ...i4]);
  const { result } = await runOnce(
    messages,
    [
      answerText([
        { id: "i0", decision: "drop" },
        { id: "i1", decision: "keep" },
      ]),
      "sorry, I cannot decide right now",
      keepAll(["i4"]),
    ],
    { windowSize: 2 },
  );
  assert.deepEqual(
    json(result.messages),
    json([...bootstrap(), ...i1, ...i2, ...i3, ...i4]),
    "i0 dropped, i1 kept, i2 and i3 kept by default, i4 kept",
  );
  assert.equal(
    result.notes,
    "triaged 5 interactions in 3 windows with 3 compaction-model calls: kept 4, kept-output 0, summarised 0, dropped 1; " +
      "malformed: 2 interactions kept by default for malformed model output",
  );
  assert.deepEqual(pairingProblems(result.messages), []);
});

test("a compaction model that throws propagates so the framework sends the request uncompacted", async () => {
  const { messages } = threeInteractions();
  await assert.rejects(
    async () => await triageWalkStrategy(messages, GENEROUS, failingModel("the triage model went down"), {}),
    /the triage model went down/,
  );
  // The typed seam: a model that answers with an error is the same throw from the Factory's handle.
  await assert.rejects(
    async () => await triageWalkStrategy(messages, GENEROUS, failingModel(), { windowSize: 1 }),
    /boom/,
  );
});

test("the window answer parser is the documented safe rule, callable on its own", () => {
  const kept: TriageDecision = { kind: "keep" };
  assert.deepEqual(
    parseTriageWindowAnswer({ text: "not json", firstIndex: 3, count: 2 }),
    { decisions: [kept, kept], malformed: 2 },
  );
  assert.deepEqual(
    parseTriageWindowAnswer({
      text: answerText([
        { id: "i4", decision: "drop" },
        { id: "i3", decision: "summarize", summary: "note" },
      ]),
      firstIndex: 3,
      count: 2,
    }),
    { decisions: [{ kind: "summarize", summary: "note" }, { kind: "drop" }], malformed: 0 },
  );
  // An id is a global history index: i4 in a window starting at 3 is its second interaction.
  assert.deepEqual(
    parseTriageWindowAnswer({
      text: answerText([{ id: "i3", decision: "keep" }]),
      firstIndex: 3,
      count: 2,
    }),
    { decisions: [kept, kept], malformed: 1 },
  );
});

// ---------------------------------------------------------------------------
// The budget and the truncation fallback (no extra model call)
// ---------------------------------------------------------------------------

test("when the decisions leave the result over the budget, truncation fits it in-process with no extra model call", async () => {
  // Six two-call interactions of ~100-token messages: the conversation is
  // over a tight budget. Keeping them all leaves it over; truncation fits it.
  const messages = conversation(historyOf(6, 700));
  const tight = contextBudgetFor({ contextWindow: 2000, maxTokens: 500 });
  assert.equal(tight.promptBudget, 1500);
  assert.ok(estimateMessagesTokens(messages) > tight.promptBudget, "the fixture is over the budget");

  const { model, result } = await runOnce(messages, [keepAll(["i0", "i1", "i2", "i3", "i4", "i5"])], {}, tight);
  assert.equal(model.calls, 1, "exactly one model call: the fallback makes none");
  assert.equal(
    result.notes?.startsWith(
      "triaged 6 interactions in 1 window with 1 compaction-model call: kept 6, kept-output 0, summarised 0, dropped 0, " +
        "but still over the budget (",
    ),
    true,
    `notes: ${result.notes}`,
  );
  assert.ok(result.notes!.includes(`> 1500): `), "the notes name the budget that was exceeded");
  const tokensAfter = estimateMessagesTokens(result.messages);
  assert.ok(tokensAfter <= tight.promptBudget, `the fallback fits the budget: ${tokensAfter} <= 1500`);
  assert.deepEqual(
    json(result.messages.slice(0, 2)),
    json(messages.slice(0, 2)),
    "the bootstrap is kept first and unchanged",
  );
  assert.deepEqual(pairingProblems(result.messages), [], "pairing holds after the fallback");
  assert.ok(result.messages.length < messages.length, "the fallback dropped or trimmed something");
  assert.equal(JSON.stringify(result.messages.slice(0, 2)).includes(SYSTEM_SENTINEL), true);
  // The unexplained case: a keep-all answer whose result is over the truncation
  // strategy's own output is still a fit; prove the fallback non-vacuous.
  assert.ok(estimateMessagesTokens(result.messages) < estimateMessagesTokens(messages));
});

test("the fallback call count is the number of windows, never one more", async () => {
  const messages = conversation(historyOf(8, 200));
  const tight = contextBudgetFor({ contextWindow: 1200, maxTokens: 300 });
  assert.equal(tight.promptBudget, 900);
  assert.ok(estimateMessagesTokens(messages) > tight.promptBudget);
  // Four windows of two, all kept: the fallback still needs exactly 4 calls.
  const answers = Array.from({ length: 4 }, (_unused, index) =>
    keepAll([interactionId(index * 2), interactionId(index * 2 + 1)]),
  );
  const { model, result } = await runOnce(messages, answers, { windowSize: 2 }, tight);
  assert.equal(model.calls, 4, "one call per window and no call for the fallback");
  assert.equal(assertOrderedPartition(model.requests.map((request) => questionOf(request)), 8).length, 4);
  assert.ok(estimateMessagesTokens(result.messages) <= tight.promptBudget);
  assert.deepEqual(pairingProblems(result.messages), []);
  assert.match(result.notes ?? "", /^triaged 8 interactions in 4 windows with 4 compaction-model calls: .*but still over the budget \(\d+ > 900\): /);
});

test("a decision set that fits the budget skips the fallback and does not mention it", async () => {
  const messages = conversation(historyOf(4, 260));
  const tight = contextBudgetFor({ contextWindow: 2000, maxTokens: 500 });
  const { result } = await runOnce(
    messages,
    [
      answerText([
        { id: "i0", decision: "drop" },
        { id: "i1", decision: "drop" },
        { id: "i2", decision: "keep" },
        { id: "i3", decision: "keep" },
      ]),
    ],
    {},
    tight,
  );
  assert.ok(estimateMessagesTokens(result.messages) <= tight.promptBudget);
  assert.equal(result.notes?.includes("still over the budget"), false);
  assert.equal(result.notes, "triaged 4 interactions in 1 window with 1 compaction-model call: kept 2, kept-output 0, summarised 0, dropped 2");
});

test("the impossible case: bootstrap and the last kept turn over the budget stay over and say so", async () => {
  const messages: Message[] = [
    { role: "system", content: `${SYSTEM_SENTINEL} ` + "s".repeat(2400), timestamp: 0 } as Message,
    userMessage(`${OPENING_SENTINEL} ` + "o".repeat(200)),
    ...oneCallInteraction(0, 200),
    ...oneCallInteraction(1, 200),
  ];
  const tight = contextBudgetFor({ contextWindow: 500, maxTokens: 100 });
  assert.ok(estimateMessagesTokens([messages[0]!]) > tight.promptBudget, "the system prompt alone is over the budget");
  const model = new FauxCompactionModel([keepAll(["i0", "i1"])]);
  const result = await expectCompaction(triageWalkStrategy, {
    messages,
    budget: tight,
    model,
    options: {},
    expectFits: false,
  });
  assert.equal(model.calls, 2, "one call per run (the helper's determinism check), none for the fallback");
  assert.ok(estimateMessagesTokens(result.messages) > tight.promptBudget, "the result stays over the budget");
  assert.deepEqual(
    json(result.messages.slice(0, 2)),
    json(messages.slice(0, 2)),
    "the bootstrap is still kept first (truncation may insert its dropped-messages note right after it)",
  );
  assert.match(result.notes ?? "", /still over the budget \(\d+ > \d+\): /);
});

// ---------------------------------------------------------------------------
// The model handle, the options and the registry entry
// ---------------------------------------------------------------------------

test("with no compaction model the strategy refuses to pretend, and bootstrap-only needs none", async () => {
  const { messages } = threeInteractions();
  await assert.rejects(
    async () => await triageWalkStrategy(messages, GENEROUS, undefined, {}),
    /triages the history with a compaction model, and the Slot named none/,
  );
  const onlyBootstrap = bootstrap();
  const result = await triageWalkStrategy(onlyBootstrap, GENEROUS, undefined, {});
  assert.deepEqual(json(result.messages), json(onlyBootstrap));
  assert.equal(result.notes, "only the bootstrap is in the context: nothing to triage");
});

test("the windowSize option is validated by the strategy too: out-of-range, non-whole and unknown names throw before any call", async () => {
  const { messages } = threeInteractions();
  for (const value of [0, MAX_WINDOW_SIZE + 1, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const model = new FauxCompactionModel([keepAll(["i0", "i1", "i2"])]);
    await assert.rejects(
      async () => await triageWalkStrategy(messages, GENEROUS, model, { [WINDOW_SIZE_OPTION]: value }),
      /option windowSize must be a whole number between 1 and 200/,
      `windowSize ${String(value)} is refused`,
    );
    assert.equal(model.calls, 0, "an invalid option never reaches the model");
  }
  const model = new FauxCompactionModel(["unused"]);
  await assert.rejects(
    async () => await triageWalkStrategy(messages, GENEROUS, model, { windowSize: 2, thresholdPercent: 80 }),
    /has no option "thresholdPercent": it accepts windowSize/,
  );
  assert.equal(model.calls, 0);
  // The boundaries themselves are valid.
  for (const value of [MIN_WINDOW_SIZE, MAX_WINDOW_SIZE]) {
    const ok = new FauxCompactionModel([keepAll(Array.from({ length: 3 }, (_u, i) => interactionId(i)))]);
    const result = await triageWalkStrategy(messages, GENEROUS, ok, { [WINDOW_SIZE_OPTION]: value });
    assert.equal(ok.calls, value === 1 ? 3 : 1, `windowSize ${value} runs`);
    assert.equal(estimateMessagesTokens(result.messages) <= GENEROUS.promptBudget, true);
  }
});

test("the registered triage-walk entry is in the production registry with its windowSize spec and needs a compaction model", () => {
  const registry = defaultCompactionRegistry();
  assert.deepEqual(registry.names(), ["truncation", "threshold-summary", TRIAGE_WALK_STRATEGY, "handoff-restart"]);
  assert.equal(TRIAGE_WALK_STRATEGY, "triage-walk");
  const entry = registry.get(TRIAGE_WALK_STRATEGY);
  assert.ok(entry !== null);
  assert.equal(entry.requiresModel, true, "triage-walk calls its Slot's compaction model");
  assert.equal(entry.run, triageWalkStrategy);
  assert.deepEqual(json(entry.options), json(TRIAGE_WALK_OPTIONS));
  assert.deepEqual(
    entry.options?.map((spec) => `${spec.name}:${spec.default}:${spec.min}-${spec.max}`),
    [`${WINDOW_SIZE_OPTION}:${DEFAULT_WINDOW_SIZE}:${MIN_WINDOW_SIZE}-${MAX_WINDOW_SIZE}`],
    "one option: windowSize, default 20, whole 1–200",
  );
  for (const spec of entry.options ?? []) {
    assert.ok(spec.description.length > 10, "the option is documented for the API and the launch form");
    assert.equal(COMPACTION_OPTION_NAME.test(spec.name), true);
  }
  assert.match(entry.description, /cached prefix/);
  assert.match(entry.description, /20 interactions/);
  assert.equal(triageWalkEntry().name, TRIAGE_WALK_STRATEGY);
  // The production registry's option resolution fills the default and keeps a given value.
  assert.deepEqual(resolveCompactionOptions(entry, undefined), { windowSize: 20 });
  assert.deepEqual(resolveCompactionOptions(entry, {}), { windowSize: 20 });
  assert.deepEqual(resolveCompactionOptions(entry, { windowSize: 7 }), { windowSize: 7 });
  assert.deepEqual(resolveCompactionOptions(entry, { windowSize: 1 }), { windowSize: 1 });
  assert.deepEqual(resolveCompactionOptions(entry, { windowSize: 200 }), { windowSize: 200 });
  for (const value of [0, 201, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY, "20"]) {
    assert.throws(
      () => resolveCompactionOptions(entry, { windowSize: value }),
      /option windowSize must be a whole number between 1 and 200/,
      `windowSize ${String(value)} is refused at launch`,
    );
  }
  assert.throws(
    () => resolveCompactionOptions(entry, { bogus: 1 }),
    /the triage-walk Compaction strategy has no option "bogus": it accepts windowSize/,
  );
  // The other built-ins still declare what they did.
  assert.deepEqual(registry.get("truncation")?.options, []);
  assert.deepEqual(registry.get("threshold-summary")?.options?.map((spec) => spec.name), [
    "thresholdPercent",
    "oldestPercent",
  ]);
  // A strategy that declares an invalid spec is refused at registration (the shared check applies to this strategy too).
  const bad: CompactionOptionSpec = { name: "windowSize", description: "x", default: 0, min: 1, max: 200 };
  assert.throws(() => new CompactionRegistry([{ ...triageWalkEntry(), options: [bad] }]), /default 0 outside 1–200/);
  assert.throws(() => new CompactionRegistry([triageWalkEntry(), triageWalkEntry()]), /registered twice/);
  assert.equal(truncationEntry().requiresModel, false);
});
