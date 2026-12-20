/**
 * Append-only JSONL transcripts: one stream per Agent.
 *
 * Every message that is sent to or received from an Agent's `AgentRuntime` is
 * appended, in order, as one JSON object on its own line. Lines are never
 * rewritten: the file is the durable record that ticket 04 rehydrates an
 * Agent's conversation from and that compaction (ticket 26) reads.
 *
 * The record shape is the `TranscriptEntry` schema in `src/schema.ts`. `seq`
 * makes order and dedupe trivial (it is gapless per Agent and starts at 1),
 * `id` is a stable random identifier and `message` is the pi-ai message object
 * exactly as the `AgentRuntime` saw it.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { TranscriptEntry, TranscriptPage, TranscriptRole } from "../schema.ts";
import type { RecordedMessage } from "../runtime/types.ts";

/** What a caller hands the writer for one message. */
export type TranscriptRecord = RecordedMessage;

const ROLES: readonly string[] = ["system", "user", "assistant", "toolResult"];

function roleOf(message: unknown): TranscriptRole {
  const role = typeof message === "object" && message !== null ? (message as { role?: unknown }).role : undefined;
  if (typeof role !== "string" || !ROLES.includes(role)) {
    throw new Error(`a transcript message must have role system, user, assistant or toolResult (got ${String(role)})`);
  }
  return role as TranscriptRole;
}

/** The Agent and Session a transcript file belongs to. */
export interface TranscriptMeta {
  sessionId: string;
  agentId: string;
  slot: string;
}

/** Where an Agent's transcript lives, under the Factory's data directory. */
export function transcriptPath(home: string, sessionId: string, slot: string): string {
  return path.join(home, "sessions", sessionId, "agents", slot, "transcript.jsonl");
}

function parseLine(line: string): TranscriptEntry | null {
  if (line.trim() === "") return null;
  const parsed: unknown = JSON.parse(line);
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("a transcript line is not a JSON object");
  }
  return parsed as TranscriptEntry;
}

/** The sequence number of the last entry in a transcript file (0 when it has none). */
export function lastSeq(file: string): number {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
  const lines = raw.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] ?? "";
    if (line.trim() === "") continue;
    const entry = parseLine(line);
    return entry === null ? 0 : entry.seq;
  }
  return 0;
}

/**
 * Appends one JSONL record per message to an Agent's transcript. It opens the
 * file for appending and never rewrites it, so a daemon that stops at any
 * point leaves a valid transcript behind.
 */
export class TranscriptWriter {
  readonly file: string;
  readonly meta: TranscriptMeta;
  #fd: number;
  #seq: number;
  #closed = false;

  constructor(file: string, meta: TranscriptMeta) {
    this.file = path.resolve(file);
    this.meta = meta;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    this.#seq = lastSeq(this.file);
    this.#fd = fs.openSync(this.file, "a", 0o600);
  }

  /** Entries written so far (the last `seq`). */
  get count(): number {
    return this.#seq;
  }

  /** Append one message. Returns the entry as stored. */
  append(record: TranscriptRecord): TranscriptEntry {
    if (this.#closed) throw new Error(`transcript ${this.file} is closed`);
    this.#seq += 1;
    const entry: TranscriptEntry = {
      seq: this.#seq,
      id: crypto.randomUUID(),
      at: new Date().toISOString(),
      sessionId: this.meta.sessionId,
      agentId: this.meta.agentId,
      slot: this.meta.slot,
      role: roleOf(record.message),
      source: record.source,
      ...(record.purpose === undefined ? {} : { purpose: record.purpose }),
      message: record.message,
    };
    fs.writeSync(this.#fd, `${JSON.stringify(entry)}\n`);
    return entry;
  }

  /** Close the file. Safe to call twice. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    fs.closeSync(this.#fd);
  }
}

/**
 * Read one page of a transcript: the entries after `after` (a `seq`, default
 * 0), at most `limit` of them. The page never holds the whole transcript when
 * `limit` is set; `nextCursor` is the `seq` to pass as `after` for the next
 * page, or null when `entries` ran to the end.
 */
export function readTranscript(
  file: string,
  options: { after?: number; limit?: number; agentId?: string; slot?: string } = {},
): TranscriptPage {
  const limit = Math.max(1, Math.min(1000, Math.floor(options.limit ?? 200)));
  const after = Number.isFinite(options.after) ? Math.max(0, Math.floor(options.after ?? 0)) : 0;

  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { agentId: options.agentId ?? "", slot: options.slot ?? "", entries: [], nextCursor: null, total: 0 };
    }
    throw error;
  }

  const all: TranscriptEntry[] = [];
  for (const line of raw.split("\n")) {
    const entry = parseLine(line);
    if (entry !== null) all.push(entry);
  }
  const total = all.length === 0 ? 0 : (all[all.length - 1] as TranscriptEntry).seq;
  const remaining = all.filter((entry) => entry.seq > after);
  const entries = remaining.slice(0, limit);
  const reachedEnd = entries.length >= remaining.length;
  const last = entries[entries.length - 1];
  return {
    agentId: options.agentId ?? "",
    slot: options.slot ?? "",
    entries,
    nextCursor: reachedEnd || last === undefined ? null : String(last.seq),
    total,
  };
}
