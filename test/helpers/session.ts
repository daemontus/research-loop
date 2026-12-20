/**
 * Helpers the Session tests share: launch and read Sessions through the API,
 * read whole transcripts page by page, and read the faux request trace.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Value } from "typebox/value";

import {
  Session as SessionSchema,
  TranscriptEntry as TranscriptEntrySchema,
  TranscriptPage as TranscriptPageSchema,
  type Session,
  type TranscriptEntry,
  type TranscriptPage,
} from "../../src/schema.ts";
import { getJson, waitFor, type DaemonHandle } from "./daemon.ts";

/** Write a faux script for one test and return its path. */
export function writeScript(dir: string, name: string, script: unknown): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(script, null, 2));
  return file;
}

/** The text a transcript entry's message carries. */
export function textOf(entry: TranscriptEntry): string {
  const message = entry.message as { content?: unknown };
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .map((block: { type?: string; text?: string }) =>
      block.type === "text" && typeof block.text === "string" ? block.text : "",
    )
    .filter((text: string) => text !== "")
    .join("\n");
}

/** A Session body, checked against the shared schema. */
export function sessionOf(body: unknown): Session {
  assert.ok(Value.Check(SessionSchema, body), `a Session body: ${JSON.stringify(body)}`);
  return body as Session;
}

/** Poll until the Session reaches one of `statuses`. */
export async function waitForStatus(daemon: DaemonHandle, sessionId: string, statuses: string[]): Promise<Session> {
  return await waitFor(`Session ${sessionId} to be ${statuses.join(" or ")}`, async () => {
    const { status, body } = await getJson(`${daemon.url}/api/sessions/${sessionId}`, daemon.token);
    if (status !== 200) return null;
    const session = sessionOf(body);
    return statuses.includes(session.status) ? session : null;
  });
}

/**
 * The whole transcript of one Agent, page by page, checking every page and
 * entry against the schemas and that `seq` is gapless from 1.
 */
export async function transcriptOf(daemon: DaemonHandle, sessionId: string, slot: string): Promise<TranscriptEntry[]> {
  const entries: TranscriptEntry[] = [];
  let after = 0;
  for (;;) {
    const { status, body } = await getJson(
      `${daemon.url}/api/sessions/${sessionId}/agents/${slot}/transcript?after=${after}&limit=4`,
      daemon.token,
    );
    assert.equal(status, 200, `transcript page: ${JSON.stringify(body)}`);
    assert.ok(Value.Check(TranscriptPageSchema, body), "the page matches the shared schema");
    const page = body as TranscriptPage;
    assert.ok(page.entries.length <= 4, "a page never exceeds its limit");
    for (const entry of page.entries) {
      assert.ok(Value.Check(TranscriptEntrySchema, entry), `entry matches the shared schema: ${JSON.stringify(entry)}`);
    }
    entries.push(...page.entries);
    if (page.nextCursor === null) break;
    after = Number(page.nextCursor);
    assert.ok(after > 0, "the cursor advances");
  }
  assert.deepEqual(
    entries.map((entry) => entry.seq),
    entries.map((_, index) => index + 1),
    "the transcript is complete and gapless",
  );
  return entries;
}

/** Tool result entries for one tool, in order. */
export function toolResults(entries: readonly TranscriptEntry[], toolName: string): TranscriptEntry[] {
  return entries.filter(
    (entry) => entry.role === "toolResult" && (entry.message as { toolName?: string }).toolName === toolName,
  );
}

/** The tool calls of an assistant turn, in order. */
export function toolCallsOf(entry: TranscriptEntry): Array<{ id: string; name: string }> {
  const message = entry.message as { content?: unknown };
  if (!Array.isArray(message.content)) return [];
  return (message.content as Array<{ type?: string; id?: string; name?: string }>)
    .filter((block) => block.type === "toolCall" && typeof block.id === "string" && typeof block.name === "string")
    .map((block) => ({ id: block.id as string, name: block.name as string }));
}

/** True when a tool result entry is an error. */
export function isErrorResult(entry: TranscriptEntry): boolean {
  return (entry.message as { isError?: boolean }).isError === true;
}

/** One line of the faux request trace. */
export interface TraceLine {
  at: string;
  slot: string;
  model: string;
  request: number;
  messages: Array<{
    role: string;
    text?: string;
    toolCalls?: Array<{ id: string; name: string }>;
    toolCallId?: string;
    toolName?: string;
    isError?: boolean;
    stopReason?: string;
  }>;
}

/** Every request the faux adapter has seen so far, in order. */
export function readTrace(file: string): TraceLine[] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as TraceLine);
}

/** Wait `ms`. */
export function settle(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
