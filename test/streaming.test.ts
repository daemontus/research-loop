/**
 * Partial-token streaming (ticket 11): the `AgentRuntime`'s `onDelta` hook
 * forwards the tokens of the streaming assistant message, and a partial token
 * is never written into the JSONL transcript — only the finalized message at
 * `message_end` is.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { FAUX_SCRIPT_ENV } from "../src/models/faux.ts";
import { resolveModel } from "../src/models/model.ts";
import { PiAgentRuntime } from "../src/runtime/pi-agent-runtime.ts";
import type { RecordedMessage, StreamDelta } from "../src/runtime/types.ts";
import { TranscriptWriter, transcriptPath } from "../src/transcripts/transcript.ts";

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-streaming-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function assistantText(record: RecordedMessage): string {
  const message = record.message as { content?: Array<{ type?: string; text?: string }> };
  return (message.content ?? [])
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("");
}

test("partial tokens stream through onDelta and never reach the JSONL transcript", async (t) => {
  const dir = tempDir(t);
  const scriptFile = path.join(dir, "faux-script.json");
  const FULL = "Streaming partial tokens arrive in chunks before the final entry.";
  fs.writeFileSync(
    scriptFile,
    JSON.stringify({
      // Slow the faux provider down so each text chunk is a separate event.
      tokensPerSecond: 60,
      agents: { worker: [{ text: FULL, delayMs: 30 }] },
    }),
  );
  const model = resolveModel("faux/m1", { slot: "worker", env: { [FAUX_SCRIPT_ENV]: scriptFile } });
  const runtime = new PiAgentRuntime();

  const records: RecordedMessage[] = [];
  const deltas: StreamDelta[] = [];
  const timeline: string[] = [];
  const conversation = runtime.open({
    slot: "worker",
    systemPrompt: "You are the worker.",
    model,
    tools: [],
    onMessage: (record) => {
      records.push(record);
      timeline.push(`message:${record.message.role}:${record.source}`);
    },
    onDelta: (delta) => {
      deltas.push(delta);
      timeline.push(`delta:${delta.phase}${delta.field === undefined ? "" : `:${delta.field}`}`);
    },
  });

  const outcome = await conversation.send("go", { purpose: "task" });
  assert.equal(outcome.reason, "stopped");

  // The stream starts, then text deltas arrive, then the finalized message.
  assert.deepEqual(deltas[0], { phase: "start" });
  const textDeltas = deltas.filter((delta) => delta.phase === "delta" && delta.field === "text");
  assert.ok(textDeltas.length >= 2, `the text was streamed in several chunks: ${textDeltas.length}`);
  assert.equal(
    textDeltas.map((delta) => delta.text ?? "").join(""),
    FULL,
    "the deltas concatenate to the whole answer",
  );
  const assistantIndex = timeline.findIndex((entry) => entry === "message:assistant:agent");
  const lastDeltaIndex = timeline.findLastIndex((entry) => entry.startsWith("delta:delta"));
  assert.ok(assistantIndex > 0, "the assistant message was recorded");
  assert.ok(lastDeltaIndex < assistantIndex, "every delta came before the finalized message");
  assert.equal(
    timeline.filter((entry) => entry === "message:assistant:agent").length,
    1,
    "exactly one finalized assistant message is recorded for the streamed turn",
  );

  // No recorded message is a partial: the assistant record holds the whole text.
  const assistant = records.filter((record) => record.message.role === "assistant");
  assert.equal(assistant.length, 1);
  assert.equal(assistantText(assistant[0] as RecordedMessage), FULL);
  for (const record of records) {
    if (record.message.role !== "assistant") continue;
    const text = assistantText(record);
    assert.ok(text === FULL || text === "", "a recorded assistant message is never a truncated prefix");
  }

  // Write the records into a transcript the way the Factory does and check the
  // file: one line per finalized message, no partial token anywhere.
  const file = transcriptPath(dir, "ses_stream", "worker");
  const writer = new TranscriptWriter(file, { sessionId: "ses_stream", agentId: "agt_stream", slot: "worker" });
  for (const record of records) writer.append(record);
  writer.close();
  const lines = fs
    .readFileSync(file, "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as { seq: number; role: string; source: string; message: unknown });
  assert.equal(lines.length, records.length, "the JSONL transcript holds only finalized messages");
  const jsonlAssistant = lines.filter((line) => line.role === "assistant");
  assert.equal(jsonlAssistant.length, 1, "the streamed answer is one entry, not one per chunk");
  assert.match(JSON.stringify(jsonlAssistant[0]?.message), /Streaming partial tokens arrive in chunks before the final entry\./);
  assert.equal(JSON.stringify(lines).includes("delta"), false, "no partial token or delta marker is stored");
  const prefixes = textDeltas
    .map((delta) => delta.text ?? "")
    .filter((fragment) => fragment.length > 0 && fragment !== FULL);
  for (const prefix of prefixes) {
    for (const line of lines) {
      const text = JSON.stringify(line.message);
      assert.equal(
        text.includes(`"text":"${prefix}"`),
        false,
        `a partial chunk must not be stored as a message text: ${prefix}`,
      );
    }
  }
});

test("a refused request emits a reset delta and records no message", async (t) => {
  const dir = tempDir(t);
  const scriptFile = path.join(dir, "faux-script.json");
  fs.writeFileSync(
    scriptFile,
    JSON.stringify({ agents: { worker: [{ text: "never asked" }] } }),
  );
  const model = resolveModel("faux/m1", { slot: "worker", env: { [FAUX_SCRIPT_ENV]: scriptFile } });
  const runtime = new PiAgentRuntime();
  const records: RecordedMessage[] = [];
  const deltas: StreamDelta[] = [];
  const conversation = runtime.open({
    slot: "worker",
    systemPrompt: "You are the worker.",
    model,
    tools: [],
    onMessage: (record) => records.push(record),
    onDelta: (delta) => deltas.push(delta),
    beforeRequest: () => {
      throw new Error("the Session was aborted");
    },
  });
  const outcome = await conversation.send("go", { purpose: "task" });
  assert.equal(outcome.reason, "error");
  assert.equal(
    records.some((record) => record.message.role === "assistant"),
    false,
    "a refused request records no assistant message",
  );
  assert.equal(deltas.at(-1)?.phase, "reset", "subscribers are told to drop any partial text");
  assert.equal(
    deltas.some((delta) => delta.phase === "delta"),
    false,
    "no partial token was ever streamed for a refused request",
  );
});
