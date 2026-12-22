/**
 * Seam 3: the `truncation` Compaction strategy as a pure transform (ticket 26).
 *
 * No daemon, no Podman, no Provider: messages in, messages out, checked against
 * the shared invariants (`test/helpers/compaction.ts`), the budget and v1's
 * rules (ported from `v1/test/context-compaction.test.mjs`).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message } from "@earendil-works/pi-ai";

import {
  COMPACTION_MARKER_PREFIX,
  COMPACTION_NOTE_RESERVE_TOKENS,
  COMPACTION_NOTE_SHRUNK,
  COMPACTION_STRATEGY_NAME,
  CompactionRegistry,
  DEFAULT_COMPACTION_STRATEGY,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_OUTPUT_TOKENS,
  MAX_TOOL_ARG_STRING,
  MESSAGES_DROPPED_PREFIX,
  PLANNED_COMPACTION_STRATEGIES,
  RECENT_TOOL_RESULT_MAX_CHARS,
  TOOL_ARGS_OMITTED,
  TOOL_OUTPUT_CLIPPED,
  TOOL_OUTPUT_OMITTED,
  clipToolResultContent,
  contextBudgetFor,
  defaultCompactionRegistry,
  estimateMessageTokens,
  estimateMessagesTokens,
  isCompactionMarker,
  lastTurnToolCallIds,
  messagesDroppedNote,
  needsCompaction,
  previousSessionStartIndex,
  repairPairing,
  shrinkCompactionNote,
  stripAssistantReasoning,
  stripAssistantToolArgs,
  stripToolResultContent,
  truncateMessages,
  truncationStrategy,
  trimToTokenBudget,
  trimToTokenBudgetWithCount,
  userMessageText,
} from "../src/compaction/index.ts";
import type { CompactionStrategyEntry } from "../src/compaction/index.ts";
import {
  assistantMessage,
  bootstrapOf,
  expectCompaction,
  FauxCompactionModel,
  pairingProblems,
  toolResultMessage,
  userMessage,
} from "./helpers/compaction.ts";

/** v1's character budget, in tokens: a char budget of N is `ceil(N / 4)` tokens. */
const tokensFor = (chars: number): number => Math.ceil(chars / 4);

/** A conversation with a system prompt, an opening, and `rounds` tool turns. */
function conversation(rounds: number, payload = 400): Message[] {
  const messages: Message[] = [
    { role: "system", content: "You are the worker of a pat-a-mat Session.", timestamp: 0 } as Message,
    userMessage("Do the task."),
  ];
  for (let index = 0; index < rounds; index += 1) {
    messages.push(
      assistantMessage(`turn ${index} ` + "x".repeat(payload), [{ id: `c${index}` }]),
      toolResultMessage(`c${index}`, `result ${index} ` + "y".repeat(payload)),
    );
  }
  return messages;
}

// ---------------------------------------------------------------------------
// The counting rule and the budget
// ---------------------------------------------------------------------------

test("the token estimate is the message's JSON length over four, rounded up", () => {
  const message = userMessage("hello");
  const chars = JSON.stringify(message).length;
  assert.equal(estimateMessageTokens(message), Math.ceil(chars / 4));
  assert.equal(estimateMessagesTokens([message, message]), 2 * estimateMessageTokens(message));
  assert.equal(estimateMessagesTokens([]), 0);
  assert.equal(estimateMessageTokens(undefined), 0, "a message that cannot be serialized counts 0");
  // A big tool result is what the estimate is for: it is linear in its text.
  const big = toolResultMessage("c1", "z".repeat(40_000));
  assert.ok(estimateMessageTokens(big) >= 10_000);
});

test("the budget reserves room for the answer: min(maxTokens, a quarter of the window)", () => {
  // A small pinned window: the output cap is the reserve.
  assert.deepEqual(contextBudgetFor({ contextWindow: 2000, maxTokens: 500 }), {
    contextWindow: 2000,
    maxOutputTokens: 500,
    outputReserve: 500,
    promptBudget: 1500,
  });
  // A large window with a large output cap: the output cap is still the smaller, so it is the reserve.
  assert.deepEqual(contextBudgetFor({ contextWindow: 128_000, maxTokens: 16_384 }), {
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    outputReserve: 16_384,
    promptBudget: 111_616,
  });
  // A window whose quarter is smaller than the output cap: the quarter is the reserve.
  assert.deepEqual(contextBudgetFor({ contextWindow: 20_000, maxTokens: 16_384 }), {
    contextWindow: 20_000,
    maxOutputTokens: 16_384,
    outputReserve: 5000,
    promptBudget: 15_000,
  });
  // Missing metadata falls back to pi-ai's faux defaults, never to nothing.
  assert.deepEqual(contextBudgetFor({}), contextBudgetFor({ contextWindow: 128_000, maxTokens: 16_384 }));
  assert.deepEqual(
    { contextWindow: DEFAULT_CONTEXT_WINDOW, maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS },
    { contextWindow: 128_000, maxOutputTokens: 16_384 },
  );
  assert.equal(contextBudgetFor({}).contextWindow, DEFAULT_CONTEXT_WINDOW);
  assert.equal(contextBudgetFor({}).maxOutputTokens, DEFAULT_MAX_OUTPUT_TOKENS);
  // A model whose output cap is its whole window still keeps a quarter of it.
  assert.equal(contextBudgetFor({ contextWindow: 100, maxTokens: 100 }).promptBudget, 75);
  // The budget is never negative, even for a window of a single token.
  assert.equal(contextBudgetFor({ contextWindow: 1, maxTokens: 1 }).promptBudget, 1);
  assert.ok(contextBudgetFor({ contextWindow: 2, maxTokens: 5 }).promptBudget >= 0);
});

test("a request is compacted when its estimate is over the prompt budget, and not when it is at it", () => {
  const budget = contextBudgetFor({ contextWindow: 1200, maxTokens: 200 });
  assert.equal(budget.promptBudget, 1000);
  assert.equal(needsCompaction(999, budget), false);
  assert.equal(needsCompaction(1000, budget), false, "exactly at the budget is not over it");
  assert.equal(needsCompaction(1001, budget), true, "one token over compacts");
  assert.equal(needsCompaction(0, budget), false, "an empty history never compacts");
});

// ---------------------------------------------------------------------------
// Truncation: the invariants of the seam
// ---------------------------------------------------------------------------

test("truncation fits the budget, keeps the bootstrap and pairs every tool call with its result", async () => {
  const messages = conversation(10);
  const budget = contextBudgetFor({ contextWindow: 2000, maxTokens: 500 });
  const before = estimateMessagesTokens(messages);
  assert.ok(before > budget.promptBudget, "the fixture must be over the budget");
  // The shared helper: no mutation, bootstrap kept, pairing intact, fits the
  // budget, deterministic on a second run.
  const result = await expectCompaction(truncationStrategy, { messages, budget });
  const after = estimateMessagesTokens(result.messages);
  assert.ok(after <= budget.promptBudget, `${after} tokens must fit ${budget.promptBudget}`);
  assert.ok(after < before, "a compaction must actually shrink the context");
  // The bootstrap is the system prompt and the opening, unchanged.
  assert.equal(bootstrapOf(messages).length, 2);
  assert.deepEqual(
    result.messages.slice(0, 2).map((message) => message.role),
    ["system", "user"],
  );
  assert.equal(userMessageText(result.messages[1]), "Do the task.");
  // The note says how many messages went.
  assert.match(result.notes ?? "", /dropped \d+ older messages/);
  assert.ok(
    result.messages.some((message) => userMessageText(message).startsWith(MESSAGES_DROPPED_PREFIX)),
    "the model is told what was removed",
  );
});

test("truncation keeps tool calls and their results paired across the drop boundary, with several calls in one turn", async () => {
  const messages: Message[] = [
    { role: "system", content: "system prompt", timestamp: 0 } as Message,
    userMessage("Do the task."),
    // A turn with three calls, then a turn with two, then a turn with one.
    assistantMessage("first", [{ id: "a1" }, { id: "a2" }, { id: "a3" }]),
    toolResultMessage("a1", "A".repeat(3000)),
    toolResultMessage("a2", "B".repeat(3000)),
    toolResultMessage("a3", "C".repeat(3000)),
    assistantMessage("second", [{ id: "b1" }, { id: "b2" }]),
    toolResultMessage("b1", "D".repeat(3000)),
    toolResultMessage("b2", "E".repeat(3000)),
    assistantMessage("third", [{ id: "d1" }]),
    toolResultMessage("d1", "F".repeat(3000)),
    userMessage("and now finish"),
  ];
  // A budget that forces most of the conversation out: whichever messages
  // survive, no call may be left without its result and no result without its
  // call (the shared helper checks exactly that, for every roll).
  for (const promptBudget of [400, 900, 1500, 2500, 4000]) {
    const budget = {
      contextWindow: promptBudget * 4,
      maxOutputTokens: promptBudget,
      outputReserve: promptBudget,
      promptBudget,
    };
    const result = await expectCompaction(truncationStrategy, { messages, budget, expectFits: false });
    assert.deepEqual(pairingProblems(result.messages), [], `paired at a budget of ${promptBudget}`);
    assert.equal(result.messages[0]?.role, "system", "the system prompt always stays");
  }
  // The last turn's results are kept (clipped) even when older ones are gone.
  const tight = await truncationStrategy(messages, {
    contextWindow: 1200,
    maxOutputTokens: 200,
    outputReserve: 200,
    promptBudget: 1000,
  });
  assert.ok(
    tight.messages.some((message) => message.role === "toolResult" && message.toolCallId === "d1"),
    "the last turn's result survives",
  );
});

test("truncation never leaves a result in front of its call, and repairPairing fixes a broken list", () => {
  // A trimmed tail must not begin with an orphaned tool result: the drop point
  // walks past the results of a removed call.
  const call = (id: string): Message => assistantMessage("t".repeat(1000), [{ id }]);
  const result = (id: string): Message => toolResultMessage(id, "r".repeat(100));
  const messages: Message[] = [userMessage("bootstrap")];
  for (let index = 0; index < 20; index += 1) messages.push(call(`c${index}`), result(`c${index}`));
  for (const limit of [1200, 2000, 3000, 12000]) {
    const out = trimToTokenBudget(messages, limit);
    assert.deepEqual(pairingProblems(out), [], `paired at ${limit} tokens`);
    if (out.length > 1) assert.notEqual(out[1]?.role, "toolResult", "the kept tail never starts with a result");
  }
  // A list that is already inconsistent is repaired: the result without a call
  // goes, and so does the call without a result (with a placeholder so the
  // assistant message stays well formed).
  const broken: Message[] = [
    userMessage("hello"),
    assistantMessage("working", [{ id: "k1" }, { id: "k2" }]),
    toolResultMessage("k1", "kept"),
  ];
  const repaired = repairPairing(broken);
  assert.deepEqual(pairingProblems(repaired), []);
  assert.equal(repaired.length, 3, "no message is dropped for an orphan call");
  const assistant = repaired[1];
  assert.equal(assistant?.role, "assistant");
  assert.deepEqual(
    (assistant as { content: Array<{ type: string; id?: string }> })
      .content.filter((block) => block.type === "toolCall")
      .map((block) => block.id),
    ["k1"],
    "the call whose result is gone is removed, the pair that is whole stays",
  );
  // Nothing to repair: the same content comes back.
  const sound: Message[] = [userMessage("a"), assistantMessage("b", [{ id: "x" }]), toolResultMessage("x", "ok")];
  assert.deepEqual(JSON.parse(JSON.stringify(repairPairing(sound))), JSON.parse(JSON.stringify(sound)));
});

test("a budget too small for the bootstrap and the last turn keeps them and reports the result as it is", async () => {
  // A long system prompt (a Session's system prompt is several kilobytes): the
  // bootstrap alone is over this budget.
  const messages: Message[] = [
    { role: "system", content: "You are the worker. ".repeat(200), timestamp: 0 } as Message,
    userMessage("Do the task."),
    ...conversation(6).slice(2),
  ];
  const budget = { contextWindow: 200, maxOutputTokens: 50, outputReserve: 50, promptBudget: 150 };
  assert.ok(estimateMessagesTokens(bootstrapOf(messages)) > budget.promptBudget);
  const result = await expectCompaction(truncationStrategy, { messages, budget, expectFits: false });
  // The documented behaviour: the bootstrap and the last assistant turn stay,
  // the result is still over the budget, and the request goes out with it.
  assert.deepEqual(
    result.messages.slice(0, 2).map((message) => message.role),
    ["system", "user"],
  );
  assert.ok(estimateMessagesTokens(result.messages) > budget.promptBudget);
  assert.ok(
    result.messages.some((message) => message.role === "assistant"),
    "the last turn the model is about to answer is never cut",
  );
  assert.match(result.notes ?? "", /dropped \d+ older message/);
  // The same through the trigger: one compaction runs, and the caller proceeds.
  assert.equal(needsCompaction(estimateMessagesTokens(result.messages), budget), true);
});

test("an empty, a one-message and a huge history are all handled", async () => {
  const budget = contextBudgetFor({ contextWindow: 4000, maxTokens: 500 });
  const empty = await expectCompaction(truncationStrategy, { messages: [], budget, expectFits: false });
  assert.deepEqual(empty.messages, []);
  // Only a system prompt and an opening: there is no turn to drop, so the
  // context goes out as it is (under budget here).
  const openingOnly: Message[] = [{ role: "system", content: "S", timestamp: 0 } as Message, userMessage("go")];
  const kept = await expectCompaction(truncationStrategy, { messages: openingOnly, budget });
  assert.deepEqual(JSON.parse(JSON.stringify(kept.messages)), JSON.parse(JSON.stringify(openingOnly)));
  assert.equal(kept.notes, "kept the bootstrap and the last turn: nothing else could be dropped");
  // A huge history (200 turns of long results) still fits the budget.
  const huge = conversation(200, 2000);
  const result = await expectCompaction(truncationStrategy, { messages: huge, budget, twice: false });
  assert.ok(estimateMessagesTokens(result.messages) <= budget.promptBudget);
  assert.ok(estimateMessagesTokens(huge) > 20 * budget.promptBudget);
});

// ---------------------------------------------------------------------------
// v1's heuristics, ported: the parity tests
// ---------------------------------------------------------------------------

test("v1 parity: tool output bodies are stripped and the last turn's results are kept (clipped)", () => {
  const call = (id: string): Message => assistantMessage("", [{ id, name: "list_goals", arguments: {} }]);
  const messages: Message[] = [
    userMessage("bootstrap"),
    call("a"),
    toolResultMessage("a", "OLD"),
    call("b"),
    toolResultMessage("b", "G1 G2 G3"),
  ];
  const out = truncateMessages(messages, 0);
  assert.equal(userMessageText(out.messages[2]), TOOL_OUTPUT_OMITTED, "an older result's body is omitted");
  assert.equal(userMessageText(out.messages[4]), "G1 G2 G3", "the last turn's result is kept");

  // The last turn's result is clipped at v1's limit, with v1's note.
  const big = truncateMessages([userMessage("b"), call("c"), toolResultMessage("c", "z".repeat(20_000))], 0);
  const text = userMessageText(big.messages[2]);
  assert.ok(text.length < RECENT_TOOL_RESULT_MAX_CHARS + 200);
  assert.ok(text.includes(TOOL_OUTPUT_CLIPPED));
  // A result with an image keeps its text and says the rest was dropped.
  const withImage = clipToolResultContent({
    role: "toolResult",
    toolCallId: "i",
    toolName: "read_image",
    isError: false,
    content: [
      { type: "text", text: "a picture" },
      { type: "image", data: "AAAA", mimeType: "image/png" },
    ],
    timestamp: 1,
  } as Message);
  assert.match(userMessageText(withImage), /non-text tool output omitted/);
});

test("v1 parity: long tool-call arguments are truncated in every message", () => {
  const big = "x".repeat(5000);
  const messages: Message[] = [
    userMessage("bootstrap"),
    assistantMessage("writing", [{ id: "c1", name: "write_file", arguments: { path: "src/a.rs", content: big } }]),
    toolResultMessage("c1", "done"),
  ];
  const out = truncateMessages(messages, 0);
  const assistant = out.messages[1] as { content: Array<{ type: string; arguments?: { path: string; content: string } }> };
  const call = assistant.content.find((block) => block.type === "toolCall");
  assert.equal(call?.arguments?.path, "src/a.rs", "short arguments are untouched");
  assert.ok((call?.arguments?.content.length ?? 0) < big.length, "the long argument is cut");
  assert.ok(call?.arguments?.content.includes("truncated"));
  // …and the nested values of an argument object too.
  const nested = stripAssistantToolArgs(
    assistantMessage("x", [{ id: "c2", name: "edit_file", arguments: { edits: [{ text: "y".repeat(900) }] } }]),
  ) as { content: Array<{ type: string; arguments?: { edits?: Array<{ text: string }> } }> };
  const edits = nested.content.find((block) => block.type === "toolCall")?.arguments?.edits;
  assert.ok((edits?.[0]?.text.length ?? 0) < 900);
  assert.match(edits?.[0]?.text ?? "", new RegExp(TOOL_ARGS_OMITTED.slice(0, 20).replace(/[[\]]/g, "\\$&")));
  assert.ok(MAX_TOOL_ARG_STRING < 1000);
});

test("v1 parity: thinking is dropped from sessions older than the previous one, and kept after the marker", () => {
  const withThinking = (thinking: string): Message =>
    ({
      role: "assistant",
      content: [
        { type: "thinking", thinking },
        { type: "text", text: "ok" },
        { type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } },
      ],
      api: "faux",
      provider: "faux",
      model: "m1",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "toolUse",
      timestamp: 2,
    }) as unknown as Message;
  const messages: Message[] = [
    userMessage("bootstrap"),
    withThinking("old-session-reason"),
    toolResultMessage("c1", "A"),
    userMessage(`${COMPACTION_MARKER_PREFIX}1]`),
    withThinking("prev-session-reason"),
    toolResultMessage("c1", "B"),
  ];
  const out = truncateMessages(messages, 0);
  const blockTypes = (message: Message | undefined): string[] =>
    ((message as { content?: Array<{ type: string }> })?.content ?? []).map((block) => block.type);
  assert.deepEqual(blockTypes(out.messages[1]), ["text", "toolCall"], "the older session lost its thinking");
  assert.ok(
    ((out.messages[4] as { content: Array<{ type: string; thinking?: string }> }).content).some(
      (block) => block.type === "thinking" && block.thinking === "prev-session-reason",
    ),
    "the previous session keeps its thinking",
  );
  // With no marker in the conversation the whole history is "the previous
  // session", which is what a v2 compaction always sees: no thinking is lost.
  const noMarker = truncateMessages([userMessage("bootstrap"), withThinking("r"), toolResultMessage("c1", "A")], 0);
  assert.deepEqual(blockTypes(noMarker.messages[1]), ["thinking", "text", "toolCall"]);
});

test("v1 parity: earlier compaction notes shrink to their marker line, and the marker is recognised", () => {
  const out = truncateMessages(
    [
      userMessage("bootstrap"),
      userMessage(`${COMPACTION_MARKER_PREFIX}1]\n\nlots of stale snapshot and reasoning`),
      assistantMessage("r"),
    ],
    0,
  );
  assert.equal(userMessageText(out.messages[1]), `${COMPACTION_MARKER_PREFIX}1]\n${COMPACTION_NOTE_SHRUNK}`);
  assert.equal(isCompactionMarker(out.messages[1]), true);
  assert.equal(isCompactionMarker(userMessage("hello")), false);
  // A note that is already its marker line is left alone.
  const short = userMessage(`${COMPACTION_MARKER_PREFIX}2]`);
  assert.equal(shrinkCompactionNote(short), short);
  // The last marker decides where the previous session starts.
  assert.equal(
    previousSessionStartIndex([
      userMessage("a"),
      userMessage(`${COMPACTION_MARKER_PREFIX}1]`),
      userMessage("b"),
      userMessage(`${COMPACTION_MARKER_PREFIX}2]`),
      userMessage("c"),
    ]),
    4,
  );
  assert.equal(previousSessionStartIndex([userMessage("only")]), 0);
});

test("v1 parity: the oldest messages are dropped to fit, the head and the last turn stay", () => {
  const call = (id: string): Message =>
    assistantMessage("t".repeat(1000), [{ id, name: "bash", arguments: {} }]);
  const messages: Message[] = [userMessage("bootstrap")];
  for (let index = 0; index < 20; index += 1) messages.push(call(`c${index}`), toolResultMessage(`c${index}`, "r"));
  const limit = tokensFor(5000);
  const out = trimToTokenBudget(messages, limit);
  assert.equal(userMessageText(out[0]), "bootstrap");
  assert.ok(userMessageText(out[1]).startsWith(MESSAGES_DROPPED_PREFIX));
  assert.notEqual(out[2]?.role, "toolResult", "the kept tail must not start with an orphaned result");
  assert.equal((out[out.length - 1] as { toolCallId?: string })?.toolCallId, "c19");
  assert.ok(estimateMessagesTokens(out) <= limit, "the result fits the char budget v1 asked for");
  // The drop count is reported, and the note says how many messages went.
  const counted = trimToTokenBudgetWithCount(messages, limit);
  assert.ok(counted.dropped > 0, "the fixture had to drop messages");
  assert.equal(counted.messages.length, out.length);
  assert.equal(
    userMessageText(counted.messages[1]),
    userMessageText(messagesDroppedNote(counted.dropped, 0)),
    "the note says how many messages went",
  );
  // Injected context before the bootstrap stays too.
  const withSystem = trimToTokenBudget([{ role: "system", content: "ctx", timestamp: 0 } as Message, ...messages], limit);
  assert.equal(withSystem[0]?.role, "system");
  assert.equal(userMessageText(withSystem[1]), "bootstrap");
  assert.ok(userMessageText(withSystem[2]).startsWith(MESSAGES_DROPPED_PREFIX));
  // Under budget: untouched.
  const untouched = trimToTokenBudget(messages, 10_000_000);
  assert.deepEqual(JSON.parse(JSON.stringify(untouched)), JSON.parse(JSON.stringify(messages)));
  // A tiny budget: the last turn still stays.
  const tiny = trimToTokenBudget(messages, tokensFor(10));
  const lastAssistant = tiny.filter((message) => message.role === "assistant").at(-1);
  assert.ok(lastAssistant !== undefined, "the last assistant turn always stays");
  // The note reserves its own room (v1's 200 characters).
  assert.equal(COMPACTION_NOTE_RESERVE_TOKENS, 50);
});

test("v1 parity: the helper functions behave as they did", () => {
  // stripAssistantReasoning removes thinking only.
  const stripped = stripAssistantReasoning(
    assistantMessage("y", [{ id: "1" }]) as unknown as Message,
  );
  assert.equal(stripped.role, "assistant");
  // stripToolResultContent replaces the body and keeps the metadata.
  const result = stripToolResultContent(toolResultMessage("x", "big"));
  assert.equal(result.role, "toolResult");
  assert.equal(userMessageText(result), TOOL_OUTPUT_OMITTED);
  assert.equal((result as { toolName?: string }).toolName, "bash");
  assert.equal((result as { toolCallId?: string }).toolCallId, "x");
  // The ids of the last assistant message's calls.
  const ids = lastTurnToolCallIds([
    userMessage("a"),
    assistantMessage("b", [{ id: "one" }, { id: "two" }]),
    toolResultMessage("one", "1"),
  ]);
  assert.deepEqual([...ids].sort(), ["one", "two"]);
  assert.deepEqual([...lastTurnToolCallIds([userMessage("a")])], []);
  // The text of a user message: a string, or its text blocks joined.
  assert.equal(userMessageText({ role: "user", content: "plain" }), "plain");
  assert.equal(userMessageText({ role: "user", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] }), "a\nb");
});

// ---------------------------------------------------------------------------
// The registry
// ---------------------------------------------------------------------------

test("the registry holds the truncation strategy by default and refuses what it does not know", () => {
  // The SPEC's four strategies: all four are registered since ticket 29.
  assert.deepEqual([...PLANNED_COMPACTION_STRATEGIES], ["truncation", "threshold-summary", "triage-walk", "handoff-restart"]);
  assert.equal(COMPACTION_STRATEGY_NAME.test("threshold-summary"), true);
  assert.equal(COMPACTION_STRATEGY_NAME.test("Bad_Name"), false);
  const registry = defaultCompactionRegistry();
  assert.deepEqual(registry.names(), ["truncation", "threshold-summary", "triage-walk", "handoff-restart"]);
  assert.equal(DEFAULT_COMPACTION_STRATEGY, "truncation");
  const entry = registry.get("truncation");
  assert.equal(entry?.requiresModel, false, "truncation never needs a compaction model");
  assert.equal(registry.has("handoff-restart"), true, "ticket 29 registers handoff-restart");
  assert.equal(registry.get("handoff-restart")?.handoff, true, "and it is the one strategy that restarts the conversation");
  assert.equal(registry.get("truncation")?.handoff, undefined, "the others only replace one request's messages");
  // A name that is no strategy of the SPEC at all is still unknown.
  assert.equal(registry.has("no-such-strategy"), false);
  assert.equal(registry.get("no-such-strategy"), null);

  // A strategy of its own (tickets 28–29, or a test) registers through the same seam.
  const custom: CompactionStrategyEntry = {
    name: "test-noop",
    description: "leaves the context alone",
    requiresModel: true,
    run: (messages) => ({ messages: [...messages] }),
  };
  const withCustom = new CompactionRegistry([entry!, custom]);
  assert.deepEqual(withCustom.names(), ["truncation", "test-noop"]);
  assert.equal(withCustom.get("test-noop")?.requiresModel, true);

  // A name must be usable, and a duplicate is refused rather than replaced.
  assert.throws(() => withCustom.register({ ...custom }), /registered twice/);
  assert.throws(() => withCustom.register({ ...custom, name: "Bad Name" }), /invalid Compaction strategy name/);
  assert.throws(() => withCustom.register({ ...custom, name: "" }), /invalid Compaction strategy name/);
  assert.throws(
    () => withCustom.register({ ...custom, name: "x", run: undefined as unknown as CompactionStrategyEntry["run"] }),
    /no run function/,
  );
});

test("a strategy that needs the compaction model gets it, and truncation ignores it", async () => {
  const model = new FauxCompactionModel(["a summary"]);
  const messages = conversation(4);
  const budget = contextBudgetFor({ contextWindow: 1200, maxTokens: 200 });
  // truncation stays pure whatever it is handed: no call, no change of the result.
  const withModel = await truncationStrategy(messages, budget, model);
  const withoutModel = await truncationStrategy(messages, budget);
  assert.deepEqual(JSON.parse(JSON.stringify(withModel.messages)), JSON.parse(JSON.stringify(withoutModel.messages)));
  assert.equal(model.calls, 0, "truncation never calls a compaction model");

  // A strategy that does call it sees one handle, its text and its usage.
  const seen: string[] = [];
  const entry: CompactionStrategyEntry = {
    name: "test-note",
    description: "one note, no model call needed",
    requiresModel: true,
    run: async (input, window, compactionModel) => {
      assert.equal(compactionModel?.spec, "faux/compact");
      const answer = await compactionModel!.complete({ systemPrompt: "summarize", messages: input.slice(0, 1) });
      seen.push(answer.text);
      assert.equal(answer.usage.input, 120);
      const kept = [input[0]!, input[1]!];
      return { messages: kept, notes: `note: ${answer.text} (window ${window.promptBudget})` };
    },
  };
  const registry = defaultCompactionRegistry([entry]);
  const result = await expectCompaction(registry.get("test-note")!.run, {
    messages,
    budget,
    model: new FauxCompactionModel(["a summary"]),
    twice: false,
  });
  assert.deepEqual(seen, ["a summary"]);
  assert.match(result.notes ?? "", /note: a summary \(window 1000\)/);
  assert.equal(result.messages.length, 2, "the strategy chose what to keep");
});

test("the estimate of a bootstrap-only context is what the trigger sees first", () => {
  // A Session's first request: the system prompt and the opening, no assistant
  // message yet. It is never compacted away (there is no turn to drop).
  const opening: Message[] = [{ role: "system", content: "S".repeat(4000), timestamp: 0 } as Message, userMessage("go")];
  assert.equal(truncateMessages(opening, 10).messages.length, 2, "nothing can be dropped before the first turn");
  assert.ok(estimateMessagesTokens(opening) > 1000);
});
