/**
 * What the AgentRuntime does when a model request fails: which failures it
 * repairs itself, which it hands back, and that a conversation can always be
 * continued after one.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentTool, StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { AssistantMessage, Message, Model } from "@earendil-works/pi-ai";
import { Type } from "typebox";

import type { CompactionProvider, CompactionRequestContext } from "../src/compaction/types.ts";
import { contextBudgetFor } from "../src/compaction/tokens.ts";
import { MAX_BROKEN_ANSWER_RETRIES, PiAgentRuntime } from "../src/runtime/pi-agent-runtime.ts";
import type { AgentConversation, RecordedMessage } from "../src/runtime/types.ts";

const MODEL = {
  id: "m1",
  name: "m1",
  api: "faux",
  provider: "faux",
  baseUrl: "",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1000,
  maxTokens: 100,
} as unknown as Model<never>;

const failed = (errorMessage: string, text = ""): AssistantMessage =>
  fauxAssistantMessage(text, { stopReason: "error", errorMessage });
const echoCall = (): AssistantMessage => fauxAssistantMessage(fauxToolCall("echo", {}), { stopReason: "toolUse" });

interface Opened {
  conversation: AgentConversation;
  records: RecordedMessage[];
  /** The messages every model request carried. */
  requests: Message[][];
  compactions: CompactionRequestContext[];
}

/** A conversation whose model answers with `script`, one entry per request. */
function open(
  script: AssistantMessage[],
  options: { maxRequestsPerRun?: number; compaction?: boolean; interrupt?: () => boolean } = {},
): Opened {
  const records: RecordedMessage[] = [];
  const requests: Message[][] = [];
  const compactions: CompactionRequestContext[] = [];
  const streamSimple: StreamFn = (_model, context) => {
    const message = script[requests.length] ?? failed("the script ran out");
    requests.push([...context.messages] as Message[]);
    const out = createAssistantMessageEventStream();
    out.push({ type: "start", partial: { ...message, content: [], stopReason: "pending" } });
    if (message.stopReason === "error") out.push({ type: "error", reason: "error", error: message });
    else out.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message });
    out.end(message);
    return out;
  };
  const echo: AgentTool = {
    name: "echo",
    label: "Echo",
    description: "Echo.",
    parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: "text", text: "echo" }], details: {} }),
  };
  const compaction: CompactionProvider = {
    strategy: "test",
    budget: contextBudgetFor({ contextWindow: 1000, maxTokens: 100 }),
    compact: async (_messages, context) => {
      compactions.push(context);
      return null;
    },
  };
  const conversation = new PiAgentRuntime(options).open({
    slot: "worker",
    systemPrompt: "You are the worker.",
    model: { spec: "faux/m1", provider: "faux", modelId: "m1", model: MODEL, streamSimple },
    tools: [echo],
    ...(options.interrupt === undefined ? {} : { interrupt: options.interrupt }),
    onMessage: (record) => records.push(record),
    ...(options.compaction === true ? { compaction } : {}),
  });
  return { conversation, records, requests, compactions };
}

test("a refused request is handed back, and continuing makes the same request again", async () => {
  const { conversation, requests, records } = open([failed("401 invalid key"), fauxAssistantMessage("done")]);
  const first = await conversation.send("go", { purpose: "task" });
  assert.deepEqual(first, { reason: "error", turns: 1, error: "401 invalid key" });
  assert.deepEqual(await conversation.continue(), { reason: "stopped", turns: 1 });
  assert.deepEqual(requests[1], requests[0], "the retried request carries nothing of the failed one");
  assert.equal(records.filter((entry) => entry.message.role === "assistant").length, 2, "the transcript keeps both");
});

test("an answer that broke off half-way is asked for again, a few times", async () => {
  const broken = failed("terminated", "I was about to");
  const recovered = open([broken, fauxAssistantMessage("done")]);
  assert.equal((await recovered.conversation.send("go", { purpose: "task" })).reason, "stopped");
  assert.deepEqual(recovered.requests[1], recovered.requests[0]);

  const hopeless = open(Array.from({ length: 20 }, () => broken));
  const outcome = await hopeless.conversation.send("go", { purpose: "task" });
  assert.equal(outcome.reason, "error");
  assert.equal(hopeless.requests.length, 1 + MAX_BROKEN_ANSWER_RETRIES);
});

test("a context the window cannot hold is compacted harder, once", async () => {
  const overflow = failed("prompt is too long: 1200 tokens > 1000 maximum");
  const { conversation, compactions, requests } = open([overflow, fauxAssistantMessage("done")], { compaction: true });
  assert.equal((await conversation.send("go", { purpose: "task" })).reason, "stopped");
  assert.deepEqual(compactions.map((entry) => entry.overflowed ?? false), [false, true]);
  assert.equal(requests.length, 2);

  const still = open([overflow, overflow, overflow], { compaction: true });
  const outcome = await still.conversation.send("go", { purpose: "task" });
  assert.equal(outcome.reason, "error");
  assert.equal(outcome.contextOverflow, true);
  assert.equal(still.requests.length, 2, "it is not tried for ever");
});

test("the request cap says so when there is more to do, and only then", async () => {
  const { conversation } = open([echoCall(), echoCall(), echoCall(), fauxAssistantMessage("done")], {
    maxRequestsPerRun: 2,
  });
  assert.deepEqual(await conversation.send("go", { purpose: "task" }), { reason: "request-cap", turns: 2 });
  assert.deepEqual(await conversation.continue(), { reason: "stopped", turns: 2 }, "the last turn ended by itself");
});

test("an interrupt ends the run after the tool calls of the current answer, and the message goes in before the next request", async () => {
  let waiting = true;
  const { conversation, requests, records } = open([echoCall(), echoCall(), fauxAssistantMessage("done")], {
    interrupt: () => waiting,
  });
  assert.deepEqual(await conversation.send("go", { purpose: "task" }), { reason: "interrupted", turns: 1 });
  assert.equal(records.at(-1)?.message.role, "toolResult", "the tool call was not cut off");
  waiting = false;
  assert.deepEqual(await conversation.send("the other way", { purpose: "human" }), { reason: "stopped", turns: 2 });
  assert.match(JSON.stringify(requests[1]), /the other way/);

  const last = open([fauxAssistantMessage("done")], { interrupt: () => true });
  assert.equal((await last.conversation.send("go", { purpose: "task" })).reason, "stopped", "there is nothing to interrupt");
});
