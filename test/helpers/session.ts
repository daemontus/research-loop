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
import { getJson, GiveUp, waitFor, type DaemonHandle } from "./daemon.ts";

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
export async function waitForStatus(
  daemon: DaemonHandle,
  sessionId: string,
  statuses: string[],
  timeoutMs = 240_000,
): Promise<Session> {
  return await waitFor(
    `Session ${sessionId} to be ${statuses.join(" or ")}`,
    async () => {
      const { status, body } = await getJson(`${daemon.url}/api/sessions/${sessionId}`, daemon.token);
      if (status !== 200) return null;
      const session = sessionOf(body);
      if (statuses.includes(session.status)) return session;
      // Paused by the Factory for a reason only the Operator can clear: it
      // would wait until the timeout, so say at once what went wrong.
      if (session.pauseReason === "provider_unavailable" || session.pauseReason === "agent_stuck") {
        throw new GiveUp(`the Session ${sessionId} is paused (${session.pauseReason}): ${session.pauseDetail ?? ""}`);
      }
      return null;
    },
    { timeoutMs },
  );
}

/** Poll until the Factory paused the Session for `reason`. */
export async function waitForPause(
  daemon: DaemonHandle,
  sessionId: string,
  reason: Session["pauseReason"],
  timeoutMs = 240_000,
): Promise<Session> {
  return await waitFor(
    `Session ${sessionId} to be paused (${reason})`,
    async () => {
      const { status, body } = await getJson(`${daemon.url}/api/sessions/${sessionId}`, daemon.token);
      if (status !== 200) return null;
      const session = sessionOf(body);
      if (session.status === "failed") throw new GiveUp(`the Session failed: ${session.error ?? ""}`);
      return session.pauseReason === reason ? session : null;
    },
    { timeoutMs },
  );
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

/** One line of the faux request trace: one model request. */
export interface TraceLine {
  kind: "request";
  /** Identifies the request; its end line carries the same id. */
  id: string;
  at: string;
  slot: string;
  provider: string;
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

/** The end of one model request: when its stream settled, and how. */
export interface TraceEndLine {
  kind: "end";
  id: string;
  at: string;
  slot: string;
  provider: string;
  model: string;
  request: number;
  durationMs: number;
  stopReason: string;
}

/** Every line of the faux request trace so far: requests and their ends, in order. */
export function readTraceEvents(file: string): Array<TraceLine | TraceEndLine> {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as TraceLine | TraceEndLine);
}

/**
 * Every model request the faux adapter has seen so far, in order. The trace
 * also holds an `end` line per request (see `readTraceEvents`); those are left
 * out here, so `readTrace(file).length` is the number of requests made.
 */
export function readTrace(file: string): TraceLine[] {
  return readTraceEvents(file).filter((line): line is TraceLine => line.kind === "request");
}

/** One request with the span its stream was in flight, when its end line is already there. */
export interface TraceSpan {
  id: string;
  slot: string;
  model: string;
  request: number;
  start: number;
  /** When the stream settled, or null while it is still open. */
  end: number | null;
  stopReason: string | null;
  durationMs: number | null;
}

/** Pair every request of the trace with its end line: the spans requests were in flight. */
export function traceSpans(file: string): TraceSpan[] {
  const spans = new Map<string, TraceSpan>();
  const out: TraceSpan[] = [];
  for (const line of readTraceEvents(file)) {
    if (line.kind === "request") {
      const span: TraceSpan = {
        id: line.id,
        slot: line.slot,
        model: line.model,
        request: line.request,
        start: Date.parse(line.at),
        end: null,
        stopReason: null,
        durationMs: null,
      };
      spans.set(line.id, span);
      out.push(span);
      continue;
    }
    const span = spans.get(line.id);
    if (span === undefined) continue;
    span.end = Date.parse(line.at);
    span.stopReason = line.stopReason;
    span.durationMs = line.durationMs;
  }
  return out;
}

/**
 * The most requests that were ever in flight at the same time, read off the
 * spans of the trace. A request is in flight from its start line to its end
 * line; an end line lands a millisecond after the start of a request that
 * began in the same tick, so the count is the honest high-water mark of
 * overlapping streams.
 */
export function maxInFlight(spans: readonly TraceSpan[]): number {
  type Point = { at: number; delta: number };
  const points: Point[] = [];
  for (const span of spans) {
    if (span.end === null) continue;
    points.push({ at: span.start, delta: 1 });
    points.push({ at: span.end, delta: -1 });
  }
  // At the same millisecond an end comes before a start, so a request that
  // starts in the very millisecond its predecessor's stream settled is not
  // counted as overlapping it.
  points.sort((a, b) => (a.at === b.at ? a.delta - b.delta : a.at - b.at));
  let current = 0;
  let highest = 0;
  for (const point of points) {
    current += point.delta;
    if (current > highest) highest = current;
  }
  return highest;
}

/** Wait `ms`. */
export function settle(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
