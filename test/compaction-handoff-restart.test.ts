/**
 * Seam 3: the `handoff-restart` Compaction strategy as a pure transform
 * (ticket 29; ADR-0012).
 *
 * No daemon, no Podman, no Provider: messages in, messages out, with a faux
 * compaction model (`test/helpers/compaction.ts`) and the shared invariants
 * (`expectCompaction`, `pairingProblems`, `bootstrapOf`).
 *
 * It checks the ticket's acceptance criteria at the seam:
 * - the Agent writes its own **handoff note** and the result is a **fresh
 *   context**: the bootstrap, the note, the Session state and the instruction
 *   to continue — and nothing else of the old history;
 * - exactly **one** note-writing call, with the documented handoff prompt as
 *   its system prompt and the whole conversation (the pending tail included)
 *   as its messages;
 * - the note text arrives verbatim in a marked `user` message, the Session
 *   state verbatim in its own marked message, and `handoff.entries` are
 *   exactly those three new messages with the purposes the transcript records
 *   them under;
 * - a bootstrap-only context hands nothing off (no call, unchanged); a second
 *   handoff keeps the Agent's own bootstrap and replaces the first fresh
 *   context, and the note writer reads the previous note;
 * - the edge cases: an empty or blank answer becomes a placeholder note, a
 *   note writer that throws propagates, no model handle at all throws, and a
 *   fresh context too big for the budget is clipped (the note first, then the
 *   Session state) or, when the bootstrap alone is over, reported as over
 *   budget with no second model call;
 * - the invariants hold: the input is deep-frozen and untouched, the bootstrap
 *   is kept first and unchanged, pairing is intact (there are no tool calls at
 *   all in a fresh context), the result fits, and the same input gives the
 *   same output;
 * - the registered entry: its name, that it needs no compaction model of its
 *   own, that it is the only strategy that declares `handoff`, and that it
 *   declares no options.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message } from "@earendil-works/pi-ai";

import {
  HANDOFF_CONTINUE_TEXT,
  HANDOFF_EMPTY_NOTE_TEXT,
  HANDOFF_MIN_NOTE_CHARS,
  HANDOFF_MIN_STATE_CHARS,
  HANDOFF_NO_STATE_TEXT,
  HANDOFF_NOTE_CLIPPED,
  HANDOFF_NOTE_HEADER,
  HANDOFF_NOTE_PREFIX,
  HANDOFF_NOTE_PROMPT,
  HANDOFF_RESTART_STRATEGY,
  HANDOFF_STATE_CLIPPED,
  HANDOFF_STATE_HEADER,
  HANDOFF_STATE_PREFIX,
  PLANNED_COMPACTION_STRATEGIES,
  contextBudgetFor,
  defaultCompactionRegistry,
  estimateMessagesTokens,
  handoffBootstrap,
  handoffContinueMessage,
  handoffFreshContext,
  handoffNoteMessage,
  handoffRestartEntry,
  handoffRestartStrategy,
  handoffStateMessage,
  isCompactionMarker,
  isHandoffContinue,
  isHandoffMessage,
  isHandoffNote,
  isHandoffState,
  normaliseHandoffNote,
  resolveCompactionOptions,
  truncationStrategy,
  userMessageText,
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
const OPENING_SENTINEL = "OPENING-SENTINEL read the numbers and report";
const OLD_HISTORY_SENTINEL = "OLD-HISTORY-SENTINEL a tool result of the dropped history";
const NOTE = "HANDOFF-NOTE the first bash call listed the numbers; submit_result is next";
const STATE =
  'workflow: one-shot\nsession: ses_abc123\nstatus: worker_working (paused: no)\nagent: worker, role worker, agent agt_1\nplan: none\nsubagents: none\nusage: 1234 tokens, 700 micro-USD\ntoken budget: none\nat: 2026-05-01T00:00:00.000Z';

/** A system prompt message (pi keeps it as the leading message of a transcript). */
function systemMessage(text: string): Message {
  return { role: "system", content: [{ type: "text", text }], timestamp: 0 } as Message;
}

/** A conversation with a sentinel bootstrap and `rounds` single-call tool turns. */
function conversation(rounds: number, payload = 240, result = 240): Message[] {
  const messages: Message[] = [
    systemMessage(`${SYSTEM_SENTINEL} ` + "s".repeat(80)),
    userMessage(`${OPENING_SENTINEL} ` + "o".repeat(40), 1),
  ];
  for (let index = 0; index < rounds; index += 1) {
    messages.push(
      assistantMessage(`turn ${index} ` + "a".repeat(payload), [{ id: `c${index}`, name: "bash" }], 2 + index * 2),
      toolResultMessage(`c${index}`, `${index === 0 ? OLD_HISTORY_SENTINEL : `result ${index}`} ` + "r".repeat(result), 3 + index * 2),
    );
  }
  return messages;
}

/** The text of a user message in a fresh context. */
function text(message: Message): string {
  return userMessageText(message);
}

const json = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

/** The generous budget every non-budget test uses: 12 000 tokens of prompt. */
const GENEROUS = contextBudgetFor({ contextWindow: 16_000, maxTokens: 4000 });

test("a handoff produces a fresh context of bootstrap + note + Session state + continue, with one note-writing call", async () => {
  const messages = conversation(4);
  // The helper runs the strategy twice (the same input must give the same
  // output), so the script holds the same answer twice: two runs, one call each.
  const model = new FauxCompactionModel([
    { text: NOTE, usage: { input: 4000, output: 200 } },
    { text: NOTE, usage: { input: 4000, output: 200 } },
  ]);
  const result = await expectCompaction(handoffRestartStrategy, {
    messages,
    budget: GENEROUS,
    model,
    context: { sessionState: STATE },
  });

  // One note-writing call per compaction — exactly one, and the second run of
  // the helper makes the same request byte for byte.
  assert.equal(model.calls, 2, "one note-writing call per compaction (the helper runs it twice)");
  assert.deepEqual(
    json(model.requests[1]),
    json(model.requests[0]),
    "the same input makes the same note-writing request",
  );
  const request = model.requests[0]!;
  assert.equal(request.systemPrompt, HANDOFF_NOTE_PROMPT);
  assert.match(HANDOFF_NOTE_PROMPT, /handoff note/);
  assert.match(HANDOFF_NOTE_PROMPT, /fresh context/);
  assert.deepEqual(
    json(request.messages),
    json(messages.slice(1)),
    "the note writer reads the whole conversation but the Agent's own system prompt, which the handoff prompt replaces",
  );
  assert.equal(
    (request.messages[request.messages.length - 1] as unknown as { role: string }).role,
    "toolResult",
    "the pending tail — the tool result the model has not answered yet — is part of what the writer reads",
  );
  assert.equal(request.maxOutputTokens, undefined, "no output cap is imposed on the note writer");

  // The fresh context: the bootstrap, the note, the Session state, the
  // instruction to continue — and nothing of the old history.
  const bootstrap = bootstrapOf(messages);
  assert.equal(result.messages.length, bootstrap.length + 3, "the bootstrap and three new messages, nothing else");
  assert.deepEqual(json(result.messages.slice(0, bootstrap.length)), json(bootstrap), "the bootstrap comes first, unchanged");
  const [note, state, cont] = result.messages.slice(bootstrap.length) as [Message, Message, Message];
  assert.equal(note.role, "user");
  assert.equal(text(note), `${HANDOFF_NOTE_HEADER}\n${NOTE}`, "the note text arrives verbatim in the marked message");
  assert.equal(text(state), `${HANDOFF_STATE_HEADER}\n${STATE}`, "the Session state arrives verbatim in its own message");
  assert.equal(text(cont), HANDOFF_CONTINUE_TEXT);
  assert.equal(isHandoffNote(note), true);
  assert.equal(isHandoffNote(state), false);
  assert.equal(isHandoffState(state), true);
  assert.equal(isHandoffContinue(cont), true);
  assert.equal(isHandoffMessage(note), true);
  assert.equal(isHandoffMessage(state), true);
  assert.equal(isHandoffMessage(cont), true);
  assert.equal(isHandoffMessage(bootstrap[1]!), false, "the Session's opening is not one of the messages a handoff inserts");
  // No message of the old history survives, and the fresh context is small.
  const carried = JSON.stringify(result.messages);
  assert.equal(carried.includes(OLD_HISTORY_SENTINEL), false, "the old history is not carried");
  assert.equal(carried.includes("turn 3"), false);
  assert.ok(
    estimateMessagesTokens(result.messages) < estimateMessagesTokens(messages),
    "the fresh context is much smaller than what the request would have carried",
  );
  // The three new messages carry one timestamp: the last message's, never the clock.
  const lastTimestamp = (messages[messages.length - 1] as { timestamp?: number }).timestamp;
  for (const fresh of [note, state, cont]) {
    assert.equal((fresh as { timestamp?: number }).timestamp, lastTimestamp);
  }
  // A fresh context has no tool call and no tool result: pairing is trivially intact.
  assert.equal(result.messages.some((message) => message.role === "assistant" || message.role === "toolResult"), false);
  assert.deepEqual(pairingProblems(result.messages), []);

  // The handoff flag: the framework replaces the conversation with `messages`
  // and records `entries`, which are exactly the three new messages.
  assert.ok(result.handoff !== undefined, "the result carries a handoff");
  assert.deepEqual(json(result.handoff?.entries.map((entry) => entry.purpose)), [
    "handoff-note",
    "handoff-state",
    "handoff-continue",
  ]);
  assert.deepEqual(
    json(result.handoff?.entries.map((entry) => entry.message)),
    json([note, state, cont]),
    "the transcript records exactly the three messages the fresh context adds",
  );
  assert.equal(result.handoff?.entries[0]?.message, note, "the entry is the very message the request carries");

  // The notes line the compaction log shows.
  assert.equal(
    result.notes,
    `wrote a handoff note (${NOTE.length} characters) with faux/compact and restarted in a fresh context: ` +
      `bootstrap + note + session state, ${estimateMessagesTokens(result.messages)} tokens`,
  );
  assert.match(result.notes ?? "", /bootstrap \+ note \+ session state/);
  assert.doesNotMatch(result.notes ?? "", /clipped|still over the budget|placeholder/);
});

test("the note writer's handle is the model the framework gave the strategy, and its spec is in the notes", async () => {
  // A Slot that named a compaction model of its own: the handle is that one.
  const model = new FauxCompactionModel(["a note"]);
  const result = await handoffRestartStrategy(conversation(1), GENEROUS, model, {}, { sessionState: STATE });
  assert.equal(model.calls, 1);
  assert.match(result.notes ?? "", /wrote a handoff note \(6 characters\) with faux\/compact and restarted in a fresh context/);
  // The handle is the one the framework passed: the slot's compaction model
  // when it named one, the Agent's own model otherwise — in both cases only
  // the spec shows in the notes and on the compaction record's cost.
  assert.equal(model.spec, "faux/compact");
  const other = {
    providerId: model.providerId,
    modelId: model.modelId,
    spec: "faux/own",
    complete: (request: Parameters<typeof model.complete>[0]) => model.complete(request),
  };
  const second = await handoffRestartStrategy(conversation(1), GENEROUS, other, {}, { sessionState: STATE });
  assert.match(second.notes ?? "", /with faux\/own and restarted in a fresh context/);
});

test("no assistant turn yet: nothing to hand off, no model call, the context is unchanged", async () => {
  const messages: Message[] = [systemMessage(`${SYSTEM_SENTINEL} ` + "s".repeat(80)), userMessage(OPENING_SENTINEL, 1)];
  const model = new FauxCompactionModel([{ text: NOTE }]);
  const result = await expectCompaction(handoffRestartStrategy, {
    messages,
    budget: GENEROUS,
    model,
    context: { sessionState: STATE },
  });
  assert.equal(model.calls, 0, "a bootstrap-only context has nothing to write a note about");
  assert.deepEqual(json(result.messages), json(messages));
  assert.equal(result.handoff, undefined, "no handoff: the conversation is not replaced");
  assert.equal(result.notes, "only the bootstrap is in the context: nothing to hand off yet");
});

test("a second handoff keeps the Agent's own bootstrap and replaces the first fresh context, and the writer reads the previous note", async () => {
  // A conversation that already carries a handoff: bootstrap, the first fresh
  // context's three messages, then more turns.
  const bootstrap: Message[] = [systemMessage(`${SYSTEM_SENTINEL} ` + "s".repeat(80)), userMessage(OPENING_SENTINEL, 1)];
  const first = handoffFreshContext({ bootstrap, noteText: "FIRST-NOTE", stateText: "FIRST-STATE", timestamp: 5 });
  const messages: Message[] = [
    ...first.messages,
    assistantMessage("after the first handoff " + "a".repeat(400), [{ id: "c9", name: "bash" }], 6),
    toolResultMessage("c9", OLD_HISTORY_SENTINEL + " " + "r".repeat(400), 7),
  ];
  const model = new FauxCompactionModel([{ text: "SECOND-NOTE" }]);
  const result = await expectCompaction(handoffRestartStrategy, {
    messages,
    budget: GENEROUS,
    model,
    context: { sessionState: "SECOND-STATE" },
  });
  // The bootstrap is the Agent's own two messages: the first handoff's note,
  // state and continue message are not part of it.
  assert.deepEqual(json(handoffBootstrap(messages)), json(bootstrap));
  assert.equal(result.messages.length, bootstrap.length + 3);
  assert.deepEqual(json(result.messages.slice(0, bootstrap.length)), json(bootstrap));
  const freshText = result.messages.slice(bootstrap.length).map(text).join("\n");
  assert.match(freshText, /SECOND-NOTE/);
  assert.match(freshText, /SECOND-STATE/);
  assert.doesNotMatch(freshText, /FIRST-NOTE|FIRST-STATE/, "the first fresh context is gone, not accumulated");
  assert.equal(freshText.split(HANDOFF_NOTE_PREFIX).length - 1, 1, "exactly one note message");
  // The writer read the whole current context, the previous note included.
  const writer = json(model.requests[0]!.messages) as Array<{ role: string }>;
  assert.equal(JSON.stringify(writer).includes("FIRST-NOTE"), true, "the note writer reads the previous note");
  assert.equal(JSON.stringify(writer).includes(OLD_HISTORY_SENTINEL), true, "and the turns after it");
});

test("an empty or blank note becomes a placeholder note, never a silent gap", async () => {
  for (const answer of ["", "   \n\t "]) {
    const model = new FauxCompactionModel([{ text: answer }]);
    const result = await handoffRestartStrategy(conversation(2), GENEROUS, model, {}, { sessionState: STATE });
    const note = result.messages[bootstrapOf(conversation(2)).length]!;
    assert.equal(note.role, "user", `answer ${JSON.stringify(answer)}`);
    assert.equal(text(note), `${HANDOFF_NOTE_HEADER}\n${HANDOFF_EMPTY_NOTE_TEXT}`);
    assert.match(result.notes ?? "", /the Agent's answer was empty, so a placeholder note was written/);
    assert.ok(result.handoff !== undefined, "the handoff still happens");
  }
  // The normaliser is the one rule, callable on its own.
  assert.deepEqual(normaliseHandoffNote("  a note \n"), { noteText: "a note", empty: false });
  assert.deepEqual(normaliseHandoffNote(" \n"), { noteText: HANDOFF_EMPTY_NOTE_TEXT, empty: true });
});

test("a note writer that throws propagates, so the framework sends the request uncompacted", async () => {
  const failing = {
    providerId: "faux",
    modelId: "compact",
    spec: "faux/compact",
    complete: async () => {
      throw new Error("the model answered error: HTTP 429 Too Many Requests");
    },
  };
  await assert.rejects(
    async () => await handoffRestartStrategy(conversation(2), GENEROUS, failing, {}, { sessionState: STATE }),
    /HTTP 429 Too Many Requests/,
  );
});

test("with no model handle the strategy refuses to pretend; a bootstrap-only context needs none", async () => {
  await assert.rejects(
    async () => await handoffRestartStrategy(conversation(2), GENEROUS, undefined, {}, { sessionState: STATE }),
    /writes the handoff note with a model, and the Slot named none/,
  );
  const bootstrapOnly = [systemMessage(SYSTEM_SENTINEL), userMessage(OPENING_SENTINEL, 1)];
  const result = await handoffRestartStrategy(bootstrapOnly, GENEROUS, undefined, {});
  assert.deepEqual(json(result.messages), json(bootstrapOnly));
  assert.equal(result.handoff, undefined);
});

test("a Session state the Factory did not report, and a handoff with no context at all, still produce the documented shape", async () => {
  const messages = conversation(1);
  for (const context of [undefined, {}, { sessionState: "  \n" }]) {
    const model = new FauxCompactionModel([{ text: NOTE }]);
    const result = await handoffRestartStrategy(messages, GENEROUS, model, {}, context);
    const state = result.messages[bootstrapOf(messages).length + 1]!;
    assert.equal(text(state), `${HANDOFF_STATE_HEADER}\n${HANDOFF_NO_STATE_TEXT}`);
    assert.equal(isHandoffState(state), true);
    assert.equal(result.messages.length, bootstrapOf(messages).length + 3);
  }
});

test("a note too big for the budget is clipped to the longest prefix that fits, down to its floor, and fits", async () => {
  // A small window: 2 400 tokens of prompt budget, and the bootstrap is small.
  const budget = contextBudgetFor({ contextWindow: 4000, maxTokens: 1600 });
  const messages = conversation(1);
  const bootstrapTokens = estimateMessagesTokens(bootstrapOf(messages));
  const huge = "x".repeat(30_000);
  const model = new FauxCompactionModel([{ text: huge }, { text: huge }]);
  const result = await expectCompaction(handoffRestartStrategy, {
    messages,
    budget,
    model,
    context: { sessionState: STATE },
  });
  const note = result.messages[bootstrapOf(messages).length]!;
  const noteText = text(note);
  assert.equal(noteText.startsWith(HANDOFF_NOTE_HEADER), true);
  assert.equal(noteText.endsWith(HANDOFF_NOTE_CLIPPED), true, "the clipped note says so");
  assert.ok(noteText.length < huge.length);
  assert.ok(noteText.length >= HANDOFF_MIN_NOTE_CHARS, "never below the floor");
  assert.ok(
    estimateMessagesTokens(result.messages) <= budget.promptBudget,
    "clipping the note is what makes the fresh context fit",
  );
  assert.ok(bootstrapTokens < budget.promptBudget, "the fixture is not the impossible case");
  assert.match(result.notes ?? "", /the note was clipped to \d+ characters to fit the budget/);
  // Exactly one model call per compaction, and the fresh context keeps all four parts.
  assert.equal(model.calls, 2, "one call per compaction: clipping never calls the model again");
  assert.equal(text(result.messages[bootstrapOf(messages).length + 1]!), `${HANDOFF_STATE_HEADER}\n${STATE}`);
  assert.equal(text(result.messages[bootstrapOf(messages).length + 2]!), HANDOFF_CONTINUE_TEXT);
  // The clip is the longest prefix that fits: one more character would not fit.
  const length = noteText.length - HANDOFF_NOTE_HEADER.length - 1 - HANDOFF_NOTE_CLIPPED.length;
  const oneLonger = handoffFreshContext({
    bootstrap: bootstrapOf(messages),
    noteText: `${huge.slice(0, length + 1)}${HANDOFF_NOTE_CLIPPED}`,
    stateText: STATE,
    timestamp: 0,
  });
  assert.ok(
    estimateMessagesTokens(oneLonger.messages) > budget.promptBudget,
    "the clip is the longest prefix that fits, not an arbitrary cut",
  );
});

test("a Session state too big for the budget is clipped after the note, and the note is left alone when it fits", async () => {
  const budget = contextBudgetFor({ contextWindow: 4000, maxTokens: 1600 });
  const messages = conversation(1);
  const hugeState = "s".repeat(20_000);
  const model = new FauxCompactionModel([{ text: NOTE }]);
  const result = await expectCompaction(handoffRestartStrategy, {
    messages,
    budget,
    model,
    context: { sessionState: hugeState },
  });
  const index = bootstrapOf(messages).length;
  assert.equal(text(result.messages[index]!), `${HANDOFF_NOTE_HEADER}\n${NOTE}`, "the note fits, so it is untouched");
  const stateText = text(result.messages[index + 1]!);
  assert.equal(stateText.endsWith(HANDOFF_STATE_CLIPPED), true);
  assert.ok(stateText.length >= HANDOFF_MIN_STATE_CHARS);
  assert.match(result.notes ?? "", /the session state was clipped to \d+ characters to fit the budget/);
  assert.doesNotMatch(result.notes ?? "", /the note was clipped/);
  assert.ok(estimateMessagesTokens(result.messages) <= budget.promptBudget);
});

test("the impossible case: a budget too small for the bootstrap stays over it, once, with no second call", async () => {
  // A bootstrap (system prompt + opening) far bigger than this budget.
  const messages: Message[] = [
    systemMessage(`${SYSTEM_SENTINEL} ` + "s".repeat(8000)),
    userMessage(`${OPENING_SENTINEL} ` + "o".repeat(400), 1),
    assistantMessage("a turn", [{ id: "c0", name: "bash" }], 2),
    toolResultMessage("c0", "output", 3),
  ];
  const bootstrapTokens = estimateMessagesTokens(bootstrapOf(messages));
  const budget = contextBudgetFor({ contextWindow: 2000, maxTokens: 500 });
  assert.ok(bootstrapTokens > budget.promptBudget, `the fixture's bootstrap (${bootstrapTokens}) is over the budget`);
  const model = new FauxCompactionModel([{ text: NOTE }, { text: NOTE }]);
  const result = await expectCompaction(handoffRestartStrategy, {
    messages,
    budget,
    model,
    context: { sessionState: STATE },
    expectFits: false,
  });
  assert.equal(model.calls, 2, "one call per compaction: no second model call is ever made");
  assert.ok(estimateMessagesTokens(result.messages) > budget.promptBudget);
  assert.match(result.notes ?? "", /still over the budget \(\d+ > \d+\)/);
  // The bootstrap, the note, the state and the instruction are all still there,
  // the note at its floor: nothing of the bootstrap is ever dropped.
  assert.deepEqual(json(result.messages.slice(0, bootstrapOf(messages).length)), json(bootstrapOf(messages)));
  assert.equal(result.messages.length, bootstrapOf(messages).length + 3);
  assert.equal(
    text(result.messages[bootstrapOf(messages).length]!),
    `${HANDOFF_NOTE_HEADER}\n${NOTE.slice(0, HANDOFF_MIN_NOTE_CHARS)}`,
    "the note is clipped to its floor, never cut away",
  );
  assert.equal(text(result.messages[bootstrapOf(messages).length + 2]!), HANDOFF_CONTINUE_TEXT);
});

test("the marked messages are not compaction markers, so truncation never shrinks a handoff note to its header", async () => {
  const fresh = handoffFreshContext({
    bootstrap: bootstrapOf(conversation(1)),
    noteText: NOTE,
    stateText: STATE,
    timestamp: 0,
  });
  for (const message of fresh.messages.slice(2)) {
    assert.equal(isCompactionMarker(message), false, `${text(message).split("\n")[0]} is not the truncation marker`);
  }
  assert.equal(HANDOFF_NOTE_PREFIX.startsWith("[context compaction "), false);
  assert.equal(HANDOFF_STATE_PREFIX.startsWith("[context compaction "), false);
  // A later truncation compaction over a fresh context (no assistant turn yet)
  // leaves the fresh context as it is.
  const truncated = await truncationStrategy(fresh.messages, contextBudgetFor({ contextWindow: 1200, maxTokens: 200 }));
  assert.deepEqual(json(truncated.messages), json(fresh.messages));
});

test("the fresh-context builders are the one place the markers are written", () => {
  const note = handoffNoteMessage("a note", 7);
  const state = handoffStateMessage("a state", 7);
  const cont = handoffContinueMessage(7);
  assert.equal(text(note), `${HANDOFF_NOTE_HEADER}\na note`);
  assert.equal(text(state), `${HANDOFF_STATE_HEADER}\na state`);
  assert.equal(text(cont), HANDOFF_CONTINUE_TEXT);
  for (const message of [note, state, cont]) {
    assert.equal(message.role, "user");
    assert.equal((message as { timestamp?: number }).timestamp, 7);
    const content = (message as { content?: unknown }).content;
    assert.equal(Array.isArray(content) ? content.length : 0, 1, "one text block, so it can pair with nothing");
    assert.equal(((content as Array<{ type?: string }>)[0] ?? {}).type, "text");
  }
  const fresh = handoffFreshContext({ bootstrap: [userMessage("opening", 1)], noteText: "n", stateText: "s", timestamp: 7 });
  assert.deepEqual(json(fresh.messages.map((message) => message.role)), ["user", "user", "user", "user"]);
  assert.deepEqual(json(fresh.entries.map((entry) => entry.purpose)), ["handoff-note", "handoff-state", "handoff-continue"]);
  assert.equal(fresh.entries[0]?.message, fresh.messages[1]);
  assert.equal(fresh.entries[2]?.message, fresh.messages[3]);
  // None of the three handoff entries is ever mistaken for the Session's opening.
  assert.equal(isHandoffMessage(userMessage(OPENING_SENTINEL, 1)), false);
  assert.equal(isHandoffMessage(assistantMessage("a turn")), false);
  assert.equal(isHandoffMessage(toolResultMessage("c1", "output")), false);
  assert.equal(isHandoffMessage(systemMessage(SYSTEM_SENTINEL)), false);
});

test("the registered entry: the fourth SPEC strategy, no compaction model of its own, no options, and the only handoff", () => {
  assert.deepEqual([...PLANNED_COMPACTION_STRATEGIES], ["truncation", "threshold-summary", "triage-walk", "handoff-restart"]);
  assert.equal(HANDOFF_RESTART_STRATEGY, "handoff-restart");
  const registry = defaultCompactionRegistry();
  assert.deepEqual(registry.names(), ["truncation", "threshold-summary", "triage-walk", "handoff-restart"]);
  const entry = registry.get(HANDOFF_RESTART_STRATEGY);
  assert.ok(entry !== null);
  assert.equal(entry.requiresModel, false, "the Agent's own model writes the note when the Slot names no compaction model");
  assert.equal(entry.handoff, true, "the one strategy whose result restarts the Agent in a fresh context");
  assert.equal(entry.run, handoffRestartStrategy);
  assert.deepEqual(entry.options, [], "no options");
  assert.match(entry.description, /handoff note/);
  assert.match(entry.description, /fresh context/);
  for (const name of ["truncation", "threshold-summary", "triage-walk"]) {
    assert.equal(registry.get(name)?.handoff, undefined, `${name} only replaces one request's messages`);
  }
  // The entry the module exports is the one the registry registers (the
  // registry adds the empty option list it fills in for every strategy).
  const exported = handoffRestartEntry();
  assert.equal(exported.name, entry.name);
  assert.equal(exported.description, entry.description);
  assert.equal(exported.requiresModel, entry.requiresModel);
  assert.equal(exported.handoff, entry.handoff);
  assert.equal(exported.options, undefined, "the module's entry declares no options at all");
  assert.equal(exported.run, entry.run);
  // A strategy that declares no options takes none: any option is refused.
  assert.deepEqual(resolveCompactionOptions(entry, undefined), {});
  assert.deepEqual(resolveCompactionOptions(entry, {}), {});
  assert.throws(() => resolveCompactionOptions(entry, { windowSize: 2 }), /has no option "windowSize": it takes no options/);
});
