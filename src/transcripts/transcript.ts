/**
 * Append-only JSONL transcripts: one stream per Agent.
 *
 * Every message that is sent to or received from an Agent's `AgentRuntime` is
 * appended, in order, as one JSON object on its own line. Lines are never
 * rewritten: the file is the durable record that an Agent's conversation is
 * rehydrated from after a Factory restart and that compaction (ticket 26)
 * reads.
 *
 * The record shape is the `TranscriptEntry` schema in `src/schema.ts`. `seq`
 * makes order and dedupe trivial (it is gapless per Agent and starts at 1),
 * `id` is a stable random identifier and `message` is the pi-ai message object
 * exactly as the `AgentRuntime` saw it.
 *
 * A crash can interrupt an append in the middle of a line. A transcript is
 * therefore read as *complete* newline-terminated entries: whatever follows
 * the last complete line (a half-written entry) is ignored, and the writer cuts
 * it off before appending, so the next entry starts on a fresh line.
 *
 * **Secrets (ticket 09).** The writer is given the redactor of the Secrets
 * granted to the Session and applies it to every message before the line is
 * written, so no stored entry — and therefore no transcript page the API serves
 * and no history a restarted Agent replays — can hold a granted Secret's
 * literal value. Tool output is already redacted at the tool (and before any
 * truncation); this is the last line of defence, and the one that also covers
 * the prompt, the system prompt and anything else written into a conversation.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { TranscriptEntry, TranscriptPage, TranscriptRole } from "../schema.ts";
import type { RecordedMessage } from "../runtime/types.ts";
import { Redactor } from "../secrets/redact.ts";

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

/** Options for the writer. */
export interface TranscriptWriterOptions {
  /**
   * Redacts the Secrets granted to the Session from every message before it
   * is written. Absent when the Session was granted none.
   */
  redact?: () => Redactor;
}

/** What reading a transcript file found. */
export interface TranscriptScan {
  /** Every complete entry, in file order. */
  entries: TranscriptEntry[];
  /** Bytes of the file that hold complete, newline-terminated entries. */
  validBytes: number;
  /** True when the file ends in a half-written line (a crash mid-append). */
  torn: boolean;
}

/** Parse one transcript line, or null when it is not a transcript entry. */
function parseEntry(line: string): TranscriptEntry | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const seq = (parsed as { seq?: unknown }).seq;
  if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 1) return null;
  return parsed as TranscriptEntry;
}

/**
 * Read a whole transcript file: every complete entry in order, plus how many
 * bytes of the file are complete lines. A trailing half-written line (what a
 * crash mid-append leaves behind) is reported as `torn` and left out.
 */
export function scanTranscript(file: string): TranscriptScan {
  let raw: Buffer;
  try {
    raw = fs.readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { entries: [], validBytes: 0, torn: false };
    throw error;
  }
  const entries: TranscriptEntry[] = [];
  let validBytes = 0;
  let start = 0;
  let torn = false;
  for (let index = 0; index < raw.length; index += 1) {
    if (raw[index] !== 0x0a) continue; // "\n"
    const text = raw.subarray(start, index).toString("utf8").trim();
    if (text !== "") {
      const entry = parseEntry(text);
      if (entry === null) {
        torn = true;
        break;
      }
      entries.push(entry);
    }
    start = index + 1;
    validBytes = start;
  }
  if (!torn && start < raw.length && raw.subarray(start).toString("utf8").trim() !== "") torn = true;
  return { entries, validBytes, torn };
}

/** The sequence number of the last entry in a transcript file (0 when it has none). */
export function lastSeq(file: string): number {
  const { entries } = scanTranscript(file);
  const last = entries[entries.length - 1];
  return last === undefined ? 0 : last.seq;
}

/**
 * Appends one JSONL record per message to an Agent's transcript. It opens the
 * file for appending and never rewrites it, so a daemon that stops at any
 * point leaves a valid transcript behind. A half-written last line (a crash
 * mid-append) is cut off first, so the next entry starts on a fresh line.
 */
export class TranscriptWriter {
  readonly file: string;
  readonly meta: TranscriptMeta;
  /** The entries the file held when it was opened, before any new append. */
  readonly existing: TranscriptEntry[];
  /** True when opening the file cut off a half-written last line. */
  readonly repairedTornTail: boolean;
  #fd: number;
  #seq: number;
  #closed = false;
  #redact: () => Redactor;

  constructor(file: string, meta: TranscriptMeta, options: TranscriptWriterOptions = {}) {
    this.file = path.resolve(file);
    this.meta = meta;
    this.#redact = options.redact ?? ((): Redactor => Redactor.none);
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const scan = scanTranscript(this.file);
    this.existing = scan.entries;
    this.repairedTornTail = scan.torn;
    const last = scan.entries[scan.entries.length - 1];
    this.#seq = last === undefined ? 0 : last.seq;
    if (scan.torn) fs.truncateSync(this.file, scan.validBytes);
    this.#fd = fs.openSync(this.file, "a", 0o600);
  }

  /** Entries written so far (the last `seq`). */
  get count(): number {
    return this.#seq;
  }

  /** Append one message. Returns the entry as stored (with any granted Secret value redacted). */
  append(record: TranscriptRecord): TranscriptEntry {
    if (this.#closed) throw new Error(`transcript ${this.file} is closed`);
    this.#seq += 1;
    const message = this.#redact().deep(record.message);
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
      message,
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

  const { entries: all } = scanTranscript(file);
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
