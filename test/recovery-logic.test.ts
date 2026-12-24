/**
 * The rules a recovered Session is read with, as pure functions of a
 * transcript: which phase a Session is in, whether it already handed over, and
 * which tool calls were in flight when the Factory stopped.
 *
 * These are the transcript-side half of the crash tests in
 * `test/recovery.test.ts`, pinned down on small hand-built transcripts so the
 * edge cases (a nudge already delivered, a second round, a half-run batch of
 * tool calls) are all checked.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage, Message, ToolResultMessage } from "@earendil-works/pi-ai";

import type { TranscriptPurpose, TranscriptSource } from "../src/schema.ts";
import { inspectPhase, interruptedToolResult, openToolCalls, turnCutOff } from "../src/sessions/phase.ts";
import type { TranscriptEntry } from "../src/schema.ts";

let seq = 0;

function entry(
  message: Message,
  source: TranscriptSource,
  purpose?: TranscriptPurpose,
): TranscriptEntry {
  seq += 1;
  return {
    seq,
    id: `entry-${seq}`,
    at: new Date(1_700_000_000_000 + seq * 1000).toISOString(),
    sessionId: "ses_1",
    agentId: "agt_1",
    slot: "worker",
    role: message.role as TranscriptEntry["role"],
    source,
    ...(purpose === undefined ? {} : { purpose }),
    message,
  };
}

const system: TranscriptEntry = entry({ role: "system", content: "You are the worker.", timestamp: 0 }, "system-prompt");

function factoryMessage(text: string, purpose: TranscriptPurpose): TranscriptEntry {
  return entry({ role: "user", content: [{ type: "text", text }], timestamp: 0 }, "factory", purpose);
}

function assistantText(text: string): TranscriptEntry {
  return entry(
    {
      role: "assistant",
      content: [{ type: "text", text }],
      api: "faux",
      provider: "faux",
      model: "m1",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop",
      timestamp: 0,
    } as AssistantMessage,
    "agent",
  );
}

function assistantCall(id: string, name: string, args: Record<string, unknown>): TranscriptEntry {
  return entry(
    {
      role: "assistant",
      content: [{ type: "toolCall", id, name, arguments: args }],
      api: "faux",
      provider: "faux",
      model: "m1",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "toolUse",
      timestamp: 0,
    } as AssistantMessage,
    "agent",
  );
}

function toolResult(id: string, name: string, text: string, isError = false): TranscriptEntry {
  return entry(
    {
      role: "toolResult",
      toolCallId: id,
      toolName: name,
      content: [{ type: "text", text }],
      isError,
      timestamp: 0,
    } as ToolResultMessage,
    "tool",
  );
}

const WORKER_TASK = { slot: "worker", legal: ["submit_result"], purpose: "task" as TranscriptPurpose, round: 1 };
const WORKER_CHANGES = {
  slot: "worker",
  legal: ["submit_result"],
  purpose: "changes-requested" as TranscriptPurpose,
  round: 2,
};

test("a phase that has not been opened yet sends its opening message", () => {
  assert.deepEqual(inspectPhase([system], WORKER_TASK), { handoff: null, next: "send", nudges: 0 });
});

test("a phase whose opening message was delivered but not answered continues the conversation", () => {
  const entries = [system, factoryMessage("## Task do it", "task")];
  assert.deepEqual(inspectPhase(entries, WORKER_TASK), { handoff: null, next: "continue", nudges: 0 });
});

test("a phase whose last turn ended without a control tool is nudged, and how many nudges it had is kept", () => {
  const entries = [system, factoryMessage("## Task do it", "task"), assistantText("thinking")];
  assert.deepEqual(inspectPhase(entries, WORKER_TASK), { handoff: null, next: "nudge", nudges: 0 });
  const nudged = [
    ...entries,
    factoryMessage("nudge", "nudge"),
    assistantText("still thinking"),
  ];
  assert.deepEqual(inspectPhase(nudged, WORKER_TASK), { handoff: null, next: "nudge", nudges: 1 });
  const twice = [...nudged, factoryMessage("nudge", "nudge"), factoryMessage("nudge", "nudge"), assistantText("hmm")];
  assert.deepEqual(inspectPhase(twice, WORKER_TASK), { handoff: null, next: "nudge", nudges: 3 });
});

test("work between two nudges starts the count again; a refused tool call is not work", () => {
  const opened = [system, factoryMessage("## Task do it", "task"), assistantText("thinking")];
  const nudgedTwice = [...opened, factoryMessage("nudge", "nudge"), factoryMessage("nudge", "nudge")];
  const worked = [
    ...nudgedTwice,
    assistantCall("call_1", "read_file", { path: "a.txt" }),
    toolResult("call_1", "read_file", "1:hello"),
    assistantText("done reading"),
  ];
  assert.equal(inspectPhase(worked, WORKER_TASK).nudges, 0);
  const refused = [
    ...nudgedTwice,
    assistantCall("call_1", "submit_result", {}),
    toolResult("call_1", "submit_result", "Correction: no", true),
    assistantText("hm"),
  ];
  assert.equal(inspectPhase(refused, WORKER_TASK).nudges, 2);
});

test("a turn that ended in a tool result continues the conversation", () => {
  const entries = [
    system,
    factoryMessage("## Task do it", "task"),
    assistantCall("call_1", "read_file", { path: "a.txt" }),
    toolResult("call_1", "read_file", "1:hello"),
  ];
  assert.deepEqual(inspectPhase(entries, WORKER_TASK), { handoff: null, next: "continue", nudges: 0 });
});

test("an illegal control tool leaves the phase open, and a legal one completes it", () => {
  const rejected = [
    system,
    factoryMessage("## Task do it", "task"),
    assistantCall("call_1", "submit_result", { summary: "x", report: "y" }),
    toolResult("call_1", "submit_result", "Correction: a control tool must be the only tool call", true),
  ];
  assert.deepEqual(inspectPhase(rejected, WORKER_TASK), { handoff: null, next: "continue", nudges: 0 });

  const accepted = [
    ...rejected,
    assistantCall("call_2", "submit_result", { summary: "wrote notes.txt", report: "Done." }),
    toolResult("call_2", "submit_result", "Your result was submitted to the reviewer."),
  ];
  const inspected = inspectPhase(accepted, WORKER_TASK);
  assert.deepEqual(inspected.handoff?.tool, "submit_result");
  assert.deepEqual(inspected.handoff?.params, { summary: "wrote notes.txt", report: "Done." });
});

test("a second round reads the handoff of its own round, and waits for its opening message", () => {
  const roundOne = [
    system,
    factoryMessage("## Task do it", "task"),
    assistantCall("call_1", "submit_result", { summary: "first", report: "First." }),
    toolResult("call_1", "submit_result", "submitted"),
  ];
  // Round one is done; round two has not been opened yet.
  assert.deepEqual(inspectPhase(roundOne, WORKER_TASK).handoff?.params, { summary: "first", report: "First." });
  assert.deepEqual(inspectPhase(roundOne, WORKER_CHANGES), { handoff: null, next: "send", nudges: 0 });

  const roundTwoOpened = [...roundOne, factoryMessage("changes requested", "changes-requested")];
  assert.deepEqual(inspectPhase(roundTwoOpened, WORKER_CHANGES), { handoff: null, next: "continue", nudges: 0 });
  assert.deepEqual(inspectPhase(roundTwoOpened, WORKER_TASK).handoff?.params, { summary: "first", report: "First." });

  const roundTwoDone = [
    ...roundTwoOpened,
    assistantCall("call_2", "submit_result", { summary: "second", report: "Second." }),
    toolResult("call_2", "submit_result", "submitted"),
  ];
  assert.deepEqual(inspectPhase(roundTwoDone, WORKER_CHANGES).handoff?.params, { summary: "second", report: "Second." });
  assert.deepEqual(inspectPhase(roundTwoDone, WORKER_TASK).handoff?.params, { summary: "first", report: "First." });
});

test("a failed request is not a turn: the phase still continues from the message before it", () => {
  const failed = entry(
    {
      role: "assistant",
      content: [],
      api: "faux",
      provider: "faux",
      model: "m1",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "error",
      errorMessage: "the Session was aborted",
      timestamp: 0,
    } as AssistantMessage,
    "agent",
  );
  const entries = [system, factoryMessage("## Task do it", "task"), assistantText("thinking"), failed];
  assert.deepEqual(inspectPhase(entries, WORKER_TASK), { handoff: null, next: "nudge", nudges: 0 });
});

test("a handoff result whose tool call is missing from the transcript is an error, not a silent restart", () => {
  const entries = [system, factoryMessage("## Task do it", "task"), toolResult("call_9", "submit_result", "submitted")];
  assert.throws(() => inspectPhase(entries, WORKER_TASK), /without its tool call/);
});

test("the tool calls a crash interrupted are found in order, once, and answered once", () => {
  const messages: Message[] = [
    { role: "system", content: "prompt", timestamp: 0 },
    { role: "user", content: [{ type: "text", text: "go" }], timestamp: 0 },
    assistantCall("call_1", "write_file", {}).message as Message,
    toolResult("call_1", "write_file", "wrote a").message as Message,
    // A batch of two calls: the first finished, the second was in flight.
    entry(
      {
        role: "assistant",
        content: [
          { type: "toolCall", id: "call_2", name: "bash", arguments: {} },
          { type: "toolCall", id: "call_3", name: "bash", arguments: {} },
        ],
        api: "faux",
        provider: "faux",
        model: "m1",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "toolUse",
        timestamp: 0,
      } as AssistantMessage,
      "agent",
    ).message as Message,
    toolResult("call_2", "bash", "started").message as Message,
  ];

  const open = openToolCalls(messages);
  assert.deepEqual(open, [{ id: "call_3", name: "bash" }]);

  const repaired = [...messages, interruptedToolResult(open[0] as { id: string; name: string })];
  assert.deepEqual(openToolCalls(repaired), [], "the interrupted result answers the call, so a second restart finds none");
  const result = repaired[repaired.length - 1] as ToolResultMessage;
  assert.equal(result.isError, true);
  assert.match((result.content[0] as { text?: string }).text ?? "", /^Interrupted:/);
  assert.match((result.content[0] as { text?: string }).text ?? "", /pat-a-mat Factory stopped/);
});

test("a message turn outside a phase was cut off when neither an answer nor a handoff followed the message", () => {
  const ends = ["submit_result", "wait"];
  const human = factoryMessage("why?", "human");
  const done = [system, factoryMessage("go", "task"), assistantCall("c1", "submit_result", {}), toolResult("c1", "submit_result", "ok")];
  assert.equal(turnCutOff(done, ends), false);
  assert.equal(turnCutOff([...done, human], ends), true);
  assert.equal(turnCutOff([...done, human, assistantCall("c2", "bash", {}), toolResult("c2", "bash", "x")], ends), true);
  assert.equal(turnCutOff([...done, human, assistantText("because")], ends), false);
  assert.equal(turnCutOff([...done, human, assistantCall("c2", "wait", {}), toolResult("c2", "wait", "ok")], ends), false);
  // The message came inside the phase, and the handoff after it.
  assert.equal(turnCutOff([system, human, ...done.slice(2)], ends), false);
  assert.equal(turnCutOff([system, factoryMessage("go", "task")], ends), false);
});
