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
import { FAUX_PROVIDER, FAUX_SCRIPT_ENV, loadFauxScript, parseFauxScript } from "../src/models/faux.ts";
import { parseModelSpec, resolveModel } from "../src/models/model.ts";
import { PiAgentRuntime } from "../src/runtime/pi-agent-runtime.ts";
import type { RecordedMessage } from "../src/runtime/types.ts";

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
