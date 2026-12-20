/**
 * The AgentRuntime seam and the faux model resolution, exercised without
 * Podman: scripted faux turns in, recorded messages out.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";

import { FactoryError } from "../src/errors.ts";
import { FAUX_PROVIDER, FAUX_SCRIPT_ENV, FAUX_TRACE_ENV, loadFauxScript, parseFauxScript } from "../src/models/faux.ts";
import { parseModelSpec, resolveModel } from "../src/models/model.ts";
import { PiAgentRuntime } from "../src/runtime/pi-agent-runtime.ts";
import type { RecordedMessage } from "../src/runtime/types.ts";
import { readTrace } from "./helpers/session.ts";

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-runtime-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeScript(dir: string, script: unknown): string {
  const file = path.join(dir, "faux-script.json");
  fs.writeFileSync(file, JSON.stringify(script));
  return file;
}

function envWith(file: string): NodeJS.ProcessEnv {
  return { [FAUX_SCRIPT_ENV]: file };
}

/** A tool with no side effects, to see tool calls and their results recorded. */
function echoTool(): AgentTool {
  return {
    name: "echo",
    label: "Echo",
    description: "Echo the text back.",
    parameters: Type.Object({ text: Type.String() }),
    execute: async (_id, params) => ({
      content: [{ type: "text", text: `echo: ${String((params as { text: string }).text)}` }],
      details: {},
    }),
  };
}

/** A tool that ends the run the way a control tool does. */
function finishTool(onCall: (params: unknown) => void): AgentTool {
  return {
    name: "finish",
    label: "Finish",
    description: "End the turn.",
    parameters: Type.Object({ summary: Type.String() }),
    execute: async (_id, params) => {
      onCall(params);
      return { content: [{ type: "text", text: "recorded" }], details: {}, terminate: true };
    },
  };
}

test("a conversation records the system prompt, the factory message, turns and tool results in order", async (t) => {
  const dir = tempDir(t);
  const file = writeScript(dir, {
    agents: {
      worker: [
        { text: "reading", toolCalls: [{ name: "echo", arguments: { text: "hi" } }] },
        "all done",
      ],
    },
  });
  const model = resolveModel("faux/m1", { slot: "worker", env: envWith(file) });
  assert.equal(model.provider, FAUX_PROVIDER);

  const records: RecordedMessage[] = [];
  const runtime = new PiAgentRuntime();
  const conversation = runtime.open({
    slot: "worker",
    systemPrompt: "You are the worker.",
    model,
    tools: [echoTool()],
    onMessage: (record) => records.push(record),
  });

  const outcome = await conversation.send("do the thing", { purpose: "task" });
  assert.deepEqual(outcome, { reason: "stopped", turns: 2 });

  assert.deepEqual(
    records.map((record) => [record.message.role, record.source, record.purpose ?? null]),
    [
      ["system", "system-prompt", null],
      ["user", "factory", "task"],
      ["assistant", "agent", null],
      ["toolResult", "tool", null],
      ["assistant", "agent", null],
    ],
  );
  const system = records[0]?.message;
  assert.equal(system?.role, "system");
  assert.match(String(system?.content ?? ""), /You are the worker\./);
  const userMessage = records[1]?.message;
  assert.equal(userMessage?.role, "user");
  assert.deepEqual(userMessage?.content, [{ type: "text", text: "do the thing" }]);
  const toolResult = records[3]?.message;
  assert.equal(toolResult?.role, "toolResult");
  if (toolResult?.role === "toolResult") {
    assert.equal(toolResult.toolName, "echo");
    assert.equal(toolResult.isError, false);
    assert.deepEqual(toolResult.content, [{ type: "text", text: "echo: hi" }]);
  }
});

test("a tool that terminates ends the run without another model request", async (t) => {
  const dir = tempDir(t);
  const file = writeScript(dir, {
    agents: {
      worker: [{ toolCalls: [{ name: "finish", arguments: { summary: "shipped" } }] }],
    },
  });
  const model = resolveModel("faux/m1", { slot: "worker", env: envWith(file) });
  const calls: unknown[] = [];
  const records: RecordedMessage[] = [];
  const runtime = new PiAgentRuntime();
  const conversation = runtime.open({
    slot: "worker",
    systemPrompt: "You are the worker.",
    model,
    tools: [finishTool((params) => calls.push(params))],
    onMessage: (record) => records.push(record),
  });

  const outcome = await conversation.send("go", { purpose: "task" });
  assert.equal(outcome.reason, "stopped");
  assert.equal(outcome.turns, 1, "no request after the terminating tool result");
  assert.deepEqual(calls, [{ summary: "shipped" }]);
  assert.equal(conversation.toolCallsInCurrentTurn(), 1);
  assert.equal(records[records.length - 1]?.message.role, "toolResult");
});

test("a script that runs out of turns stops the run with a clear error", async (t) => {
  const dir = tempDir(t);
  const file = writeScript(dir, { agents: { worker: ["only one turn"] } });
  const model = resolveModel("faux/m1", { slot: "worker", env: envWith(file) });
  const records: RecordedMessage[] = [];
  const conversation = new PiAgentRuntime().open({
    slot: "worker",
    systemPrompt: "You are the worker.",
    model,
    tools: [],
    onMessage: (record) => records.push(record),
  });

  const first = await conversation.send("one", { purpose: "task" });
  assert.equal(first.reason, "stopped");
  assert.equal(first.turns, 1);

  const second = await conversation.send("two", { purpose: "nudge" });
  assert.equal(second.reason, "error");
  assert.match(second.error ?? "", /No more faux responses queued/);
  assert.equal(records[records.length - 1]?.message.role, "assistant");
});

test("the before-request gate runs for every model request", async (t) => {
  const dir = tempDir(t);
  const file = writeScript(dir, {
    agents: {
      worker: [{ toolCalls: [{ name: "echo", arguments: { text: "one" } }] }, "done"],
    },
  });
  const model = resolveModel("faux/m1", { slot: "worker", env: envWith(file) });
  const seen: number[] = [];
  const conversation = new PiAgentRuntime().open({
    slot: "worker",
    systemPrompt: "You are the worker.",
    model,
    tools: [echoTool()],
    onMessage: () => {},
    beforeRequest: (context) => {
      seen.push(context.requestIndex);
    },
  });
  await conversation.send("go", { purpose: "task" });
  assert.deepEqual(seen, [1, 2], "one gate call per request");
});

test("a conversation reopened from its history continues where it stopped, without a second system prompt", async (t) => {
  const dir = tempDir(t);
  const file = writeScript(dir, {
    agents: {
      worker: [
        // The first turn hands over through a terminating tool, so the run
        // ends — as a crash would — with a tool result as the last message.
        { text: "handing over", toolCalls: [{ name: "finish", arguments: { summary: "first part" } }] },
        "the answer after the restart",
      ],
    },
  });
  const runtime = new PiAgentRuntime();
  const first: RecordedMessage[] = [];
  const before = runtime.open({
    slot: "worker",
    systemPrompt: "You are the worker.",
    model: resolveModel("faux/m1", { slot: "worker", env: envWith(file) }),
    tools: [finishTool(() => {})],
    onMessage: (record) => first.push(record),
  });
  await before.send("do the thing", { purpose: "task" });
  const history = first.map((record) => record.message);
  assert.equal(history[history.length - 1]?.role, "toolResult");

  // The Factory restarted: a new conversation replays the log and continues.
  const second: RecordedMessage[] = [];
  const conversation = runtime.open({
    slot: "worker",
    systemPrompt: "You are the worker.",
    model: resolveModel("faux/m1", { slot: "worker", env: envWith(file), consumed: 1 }),
    tools: [finishTool(() => {})],
    history,
    onMessage: (record) => second.push(record),
  });
  const outcome = await conversation.continue();
  assert.deepEqual(outcome, { reason: "stopped", turns: 1 });
  assert.deepEqual(
    second.map((record) => [record.message.role, record.source]),
    [["assistant", "agent"]],
    "only the new turn is recorded: the history is not written again",
  );
  assert.equal((second[0]?.message as { content: Array<{ text?: string }> }).content[0]?.text, "the answer after the restart");
});

test("a resumed Agent skips the responses its conversation already holds", async (t) => {
  const dir = tempDir(t);
  const file = writeScript(dir, { agents: { worker: ["one", "two", "three"] } });

  const first = new PiAgentRuntime().open({
    slot: "worker",
    systemPrompt: "You are the worker.",
    model: resolveModel("faux/m1", { slot: "worker", env: envWith(file) }),
    tools: [],
    onMessage: () => {},
  });
  const one = await first.send("start", { purpose: "task" });
  assert.equal(one.reason, "stopped");
  assert.equal(one.turns, 1);

  // `consumed: 1` means the transcript already holds the first response.
  const resumed = new PiAgentRuntime().open({
    slot: "worker",
    systemPrompt: "You are the worker.",
    model: resolveModel("faux/m1", { slot: "worker", env: envWith(file), consumed: 1 }),
    tools: [],
    onMessage: () => {},
  });
  const two = await resumed.send("next", { purpose: "nudge" });
  assert.equal(two.reason, "stopped", "the script did not run out: it continued at the second turn");
  const third = await resumed.send("again", { purpose: "nudge" });
  assert.equal(third.reason, "stopped");
  const exhausted = await resumed.send("once more", { purpose: "nudge" });
  assert.equal(exhausted.reason, "error");
  assert.match(exhausted.error ?? "", /No more faux responses queued/);
});

test("a request the before-request gate refuses records no turn and leaves no trace", async (t) => {
  const dir = tempDir(t);
  const trace = path.join(dir, "trace.jsonl");
  const file = writeScript(dir, { agents: { worker: ["never answered"] } });
  const records: RecordedMessage[] = [];
  const conversation = new PiAgentRuntime().open({
    slot: "worker",
    systemPrompt: "You are the worker.",
    model: resolveModel("faux/m1", {
      slot: "worker",
      env: { [FAUX_SCRIPT_ENV]: file, [FAUX_TRACE_ENV]: trace },
    }),
    tools: [],
    onMessage: (record) => records.push(record),
    beforeRequest: () => {
      throw new Error("the Session was aborted");
    },
  });

  const outcome = await conversation.send("go", { purpose: "task" });
  assert.equal(outcome.reason, "error");
  assert.match(outcome.error ?? "", /refused|aborted/);
  assert.deepEqual(
    records.map((record) => record.message.role),
    ["system", "user"],
    "the refused request is not a turn of the conversation",
  );
  assert.deepEqual(readTrace(trace), [], "no request reached the model adapter");
});

test("the request trace records every request the gate lets through, with the context it carried", async (t) => {
  const dir = tempDir(t);
  const trace = path.join(dir, "trace.jsonl");
  const file = writeScript(dir, {
    agents: { worker: [{ text: "reading", toolCalls: [{ name: "echo", arguments: { text: "hi" } }] }, "done"] },
  });
  const conversation = new PiAgentRuntime().open({
    slot: "worker",
    systemPrompt: "You are the worker.",
    model: resolveModel("faux/m1", {
      slot: "worker",
      env: { [FAUX_SCRIPT_ENV]: file, [FAUX_TRACE_ENV]: trace },
    }),
    tools: [echoTool()],
    onMessage: () => {},
  });
  await conversation.send("do the thing", { purpose: "task" });

  const lines = readTrace(trace);
  assert.equal(lines.length, 2, "one line per model request");
  assert.equal(lines[0]?.slot, "worker");
  assert.deepEqual(lines[0]?.request, 1);
  assert.deepEqual(
    lines[0]?.messages.map((message) => message.role),
    ["system", "user"],
  );
  assert.match(lines[0]?.messages[1]?.text ?? "", /do the thing/);
  const second = lines[1];
  assert.ok(second !== undefined);
  assert.deepEqual(
    second.messages.map((message) => message.role),
    ["system", "user", "assistant", "toolResult"],
  );
  const result = second.messages[3];
  assert.equal(result?.toolName, "echo");
  assert.equal(result?.isError, false);
  assert.match(result?.text ?? "", /echo: hi/);
});

test("an invalid or unsupported model string is refused with a FactoryError", () => {
  assert.deepEqual(parseModelSpec("faux/m1"), { provider: "faux", modelId: "m1" });
  assert.deepEqual(parseModelSpec("openai/gpt-4o-mini"), { provider: "openai", modelId: "gpt-4o-mini" });
  assert.equal(parseModelSpec("no-slash"), null);
  assert.equal(parseModelSpec("/leading"), null);
  assert.equal(parseModelSpec("trailing/"), null);

  assert.throws(
    () => resolveModel("anthropic/claude-sonnet", { slot: "worker", env: {} }),
    (error: unknown) => error instanceof FactoryError && error.code === "unsupported_model",
  );
  assert.throws(
    () => resolveModel("faux/m1", { slot: "worker", env: {} }),
    (error: unknown) => error instanceof FactoryError && error.code === "faux_script_missing",
  );
});

test("faux scripts are validated and reported clearly", (t) => {
  const dir = tempDir(t);
  assert.deepEqual(parseFauxScript({ agents: { worker: ["hi", { toolCalls: [{ name: "x" }] }] } }), {
    agents: { worker: [{ text: "hi" }, { toolCalls: [{ name: "x" }] }] },
  });
  assert.throws(() => parseFauxScript([]), /must be a JSON object/);
  assert.throws(() => parseFauxScript({}), /`agents` must be an object/);
  assert.throws(() => parseFauxScript({ agents: { worker: {} } }), /agents.worker must be an array/);
  assert.throws(() => parseFauxScript({ agents: { worker: [{ toolCalls: [{ arguments: {} }] }] } }), /name/);

  const bad = path.join(dir, "bad.json");
  fs.writeFileSync(bad, "{ not json");
  assert.throws(
    () => loadFauxScript(bad),
    (error: unknown) => error instanceof FactoryError && error.code === "faux_script_invalid",
  );
  assert.throws(
    () => loadFauxScript(path.join(dir, "missing.json")),
    (error: unknown) => error instanceof FactoryError && error.code === "faux_script_missing",
  );

  const noSlot = writeScript(dir, { agents: { reviewer: ["hi"] } });
  const env = envWith(noSlot);
  assert.throws(
    () => resolveModel("faux/m1", { slot: "worker", env }),
    (error: unknown) =>
      error instanceof FactoryError &&
      error.code === "faux_script_invalid" &&
      /no turns for Slot "worker"/.test(error.message),
  );
});
