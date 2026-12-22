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
 * **Handoffs (ticket 29).** The transcript is append-only whatever a
 * Compaction strategy does: a `handoff-restart` compaction does not remove a
 * single line. It inserts the three messages of its fresh context (the note,
 * the Session state and the instruction to continue) as ordinary entries that
 * carry the handoff's id (`handoffId`), so the boundary is durable and a
 * recovered Agent can rebuild the same fresh context from the file alone.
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
      ...(record.humanMessageId === undefined ? {} : { humanMessageId: record.humanMessageId }),
      ...(record.jobId === undefined ? {} : { jobId: record.jobId }),
      ...(record.waitWakeId === undefined ? {} : { waitWakeId: record.waitWakeId }),
      ...(record.handoffId === undefined ? {} : { handoffId: record.handoffId }),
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
 * The transcript pager (ticket 11).
 *
 * A page request must not re-read the whole transcript: a 20 000-entry file is
 * ~10 MB, and the Dashboard pages through it on every scroll. Each transcript
 * file therefore keeps a **line-offset index** in memory: the byte offset and
 * `seq` of every complete entry, the number of bytes that hold complete lines
 * and whether the file ends in a torn line.
 *
 * The index is keyed by the file's path and validated against its inode, size
 * and mtime (nanoseconds):
 *
 * - the same inode, size and mtime: the index is reused;
 * - the same inode and the file **grew**: only the bytes after the indexed
 *   prefix are scanned and appended to the index (an append, or a torn tail
 *   that was repaired and appended to);
 * - the same inode and the same size but another mtime: the file was rewritten
 *   in place, so it is re-indexed from the start;
 * - a **smaller** file (a truncation), or another inode (a replaced file): the
 *   index is discarded and rebuilt from byte 0.
 *
 * Reading a page then seeks to the entry's line offset and parses only the
 * lines the page returns. `readTranscript` is the only reader the API uses, so
 * no request ever re-scans a large transcript. (A crash can leave a torn last
 * line — the writer cuts it off on reopen; a torn line is never an entry and
 * never advances the indexed byte prefix.)
 */
interface IndexedTranscript {
  /** Inode of the file the index was built from (as a decimal string). */
  ino: string;
  /** Size in bytes at the last scan. */
  size: number;
  /** Modification time in nanoseconds at the last scan (as a decimal string). */
  mtimeNs: string;
  /** Bytes holding complete, newline-terminated entries. */
  validBytes: number;
  /** True when the file ends in a half-written line. */
  torn: boolean;
  /** Byte offset of each entry's line in the file, in order. */
  offsets: number[];
  /** `seq` of each entry, in order (gapless and ascending in a writer's file). */
  seqs: number[];
}

/** How many transcripts' indexes are kept in memory (least recently used out). */
const MAX_INDEXED_TRANSCRIPTS = 128;

const indexCache = new Map<string, IndexedTranscript>();

/** Counters for tests and for measuring what paging reads (reset with `resetTranscriptIndex`). */
export const transcriptIndexStats = {
  /** Full scans of a file from byte 0. */
  scans: 0,
  /** Incremental scans of bytes appended since the last scan. */
  incrementalScans: 0,
  /** Bytes read by scans (not by serving a page's lines). */
  bytesScanned: 0,
  /** Page requests served straight from an up-to-date index. */
  cacheHits: 0,
};

/** Forget every cached index (tests, and a clean slate on demand). */
export function resetTranscriptIndex(): void {
  indexCache.clear();
  transcriptIndexStats.scans = 0;
  transcriptIndexStats.incrementalScans = 0;
  transcriptIndexStats.bytesScanned = 0;
  transcriptIndexStats.cacheHits = 0;
}

interface ScanState {
  offsets: number[];
  seqs: number[];
  validBytes: number;
  torn: boolean;
}

/**
 * Scan whole lines of `raw` (which starts at `baseOffset` in the file) into
 * `state`. Stops at the first line that is not a transcript entry (a torn
 * line); a trailing piece without a newline is torn when it is not blank.
 */
function scanLines(raw: Buffer, baseOffset: number, state: ScanState): void {
  let start = 0;
  for (let index = 0; index < raw.length; index += 1) {
    if (raw[index] !== 0x0a) continue; // "\n"
    const text = raw.subarray(start, index).toString("utf8").trim();
    if (text !== "") {
      const entry = parseEntry(text);
      if (entry === null) {
        state.torn = true;
        return;
      }
      state.offsets.push(baseOffset + start);
      state.seqs.push(entry.seq);
    }
    start = index + 1;
    state.validBytes = baseOffset + start;
  }
  if (raw.subarray(start).toString("utf8").trim() !== "") state.torn = true;
}

function bytesOf(stat: fs.BigIntStats): { ino: string; size: number; mtimeNs: string } {
  return { ino: stat.ino.toString(), size: Number(stat.size), mtimeNs: stat.mtimeNs.toString() };
}

function readRange(file: string, start: number, length: number): Buffer {
  const buffer = Buffer.allocUnsafe(length);
  const fd = fs.openSync(file, "r");
  try {
    let read = 0;
    while (read < length) {
      const got = fs.readSync(fd, buffer, read, length - read, start + read);
      if (got === 0) break;
      read += got;
    }
    return read === length ? buffer : buffer.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

/** Index a transcript file now, reusing (or incrementally extending) the cached index when it is still valid. */
function indexOf(file: string): IndexedTranscript | null {
  let stat: fs.BigIntStats;
  try {
    stat = fs.statSync(file, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      indexCache.delete(file);
      return null;
    }
    throw error;
  }
  const current = bytesOf(stat);
  const cached = indexCache.get(file);
  if (cached !== undefined) {
    if (cached.ino === current.ino && cached.size === current.size && cached.mtimeNs === current.mtimeNs) {
      // Touch: move to the back of the Map so eviction drops the coldest index.
      indexCache.delete(file);
      indexCache.set(file, cached);
      transcriptIndexStats.cacheHits += 1;
      return cached;
    }
    if (current.ino === cached.ino && current.size > cached.size) {
      // The file grew: scan only what was appended after the indexed prefix
      // (or after its complete-line prefix, when the old tail was torn).
      const from = cached.validBytes;
      const length = current.size - from;
      const raw = length > 0 ? readRange(file, from, length) : Buffer.alloc(0);
      transcriptIndexStats.incrementalScans += 1;
      transcriptIndexStats.bytesScanned += raw.length;
      const state: ScanState = {
        offsets: [...cached.offsets],
        seqs: [...cached.seqs],
        validBytes: from,
        torn: false,
      };
      scanLines(raw, from, state);
      const next: IndexedTranscript = {
        ino: current.ino,
        size: current.size,
        mtimeNs: current.mtimeNs,
        validBytes: state.validBytes,
        torn: state.torn,
        offsets: state.offsets,
        seqs: state.seqs,
      };
      indexCache.delete(file);
      indexCache.set(file, next);
      evictOldIndexes();
      return next;
    }
    // Anything else — a smaller file (truncation), another inode (the file was
    // replaced), the same size with another mtime (rewritten in place), or a
    // torn file that was rewritten — is re-indexed from byte 0 below.
  }
  // Full scan from byte 0.
  let raw: Buffer;
  try {
    raw = fs.readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      indexCache.delete(file);
      return null;
    }
    throw error;
  }
  transcriptIndexStats.scans += 1;
  transcriptIndexStats.bytesScanned += raw.length;
  const state: ScanState = { offsets: [], seqs: [], validBytes: 0, torn: false };
  scanLines(raw, 0, state);
  const next: IndexedTranscript = {
    ino: current.ino,
    size: current.size,
    mtimeNs: current.mtimeNs,
    validBytes: state.validBytes,
    torn: state.torn,
    offsets: state.offsets,
    seqs: state.seqs,
  };
  indexCache.delete(file);
  indexCache.set(file, next);
  evictOldIndexes();
  return next;
}

function evictOldIndexes(): void {
  while (indexCache.size > MAX_INDEXED_TRANSCRIPTS) {
    const oldest = indexCache.keys().next();
    if (oldest.done === true) break;
    indexCache.delete(oldest.value);
  }
}

/** First index in `seqs` whose value is greater than `value`. */
function upperBound(seqs: readonly number[], value: number): number {
  let low = 0;
  let high = seqs.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if ((seqs[mid] as number) <= value) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** First index in `seqs` whose value is at least `value`. */
function lowerBound(seqs: readonly number[], value: number): number {
  let low = 0;
  let high = seqs.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if ((seqs[mid] as number) < value) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** Parse the entries of lines [start..end) out of the indexed byte range, or null when a line is unreadable. */
function readIndexedEntries(
  file: string,
  index: IndexedTranscript,
  start: number,
  end: number,
): TranscriptEntry[] | null {
  if (end <= start) return [];
  const from = index.offsets[start] as number;
  const to = end < index.offsets.length ? (index.offsets[end] as number) : index.validBytes;
  if (to <= from) return null;
  const raw = readRange(file, from, to - from);
  const entries: TranscriptEntry[] = [];
  let lineStart = 0;
  for (let position = 0; position <= raw.length; position += 1) {
    const atEnd = position === raw.length;
    if (!atEnd && raw[position] !== 0x0a) continue;
    const text = raw.subarray(lineStart, position).toString("utf8").trim();
    lineStart = position + 1;
    if (text === "") continue;
    const entry = parseEntry(text);
    if (entry === null) return null;
    entries.push(entry);
  }
  return entries;
}

/** Options for one page of a transcript. */
export interface ReadTranscriptOptions {
  /** Return entries with `seq` greater than this (the forward cursor). */
  after?: number;
  /**
   * Return the `limit` entries immediately older than this `seq` (the
   * backward cursor). `after` and `before` are mutually exclusive.
   */
  before?: number;
  /** Page size; clamped to `MAX_TRANSCRIPT_PAGE` (default 200). */
  limit?: number;
  agentId?: string;
  slot?: string;
}

/** Largest page a transcript read returns, however large a `limit` asks for. */
export const MAX_TRANSCRIPT_PAGE = 500;
/** Page size when the request does not say. */
export const DEFAULT_TRANSCRIPT_PAGE = 200;

/**
 * Read one page of a transcript, newest/older by cursor. Returns the entries in
 * ascending `seq` order, the cursors for the neighbouring pages and the index
 * of the first entry.
 *
 * - no cursor: the oldest page (entries from `seq` 1), so `after=0` means the
 *   same thing and existing callers keep working;
 * - `after`: entries with `seq > after`, at most `limit`, ascending;
 * - `before`: the `limit` entries with `seq < before` that sit closest to
 *   `before` (the page just older than that cursor), ascending.
 *
 * `nextCursor` is the last returned entry's `seq` when newer entries exist (so
 * it is the `after` cursor of the next newer page) and null at the end;
 * `prevCursor` is the first returned entry's `seq` when older entries exist (so
 * it is the `before` cursor of the next older page) and null at entry 1.
 */
export function readTranscript(file: string, options: ReadTranscriptOptions = {}): TranscriptPage {
  const limit = Math.max(
    1,
    Math.min(MAX_TRANSCRIPT_PAGE, Math.floor(Number.isFinite(options.limit) ? (options.limit as number) : DEFAULT_TRANSCRIPT_PAGE)),
  );
  if (options.after !== undefined && options.before !== undefined) {
    throw new Error("readTranscript takes either `after` or `before`, not both");
  }

  let index = indexOf(file);
  if (index === null) {
    return emptyPage(options);
  }
  const seqs = index.seqs;
  const total = seqs.length;
  let start: number;
  let end: number;
  if (options.before !== undefined) {
    const before = Math.max(0, Math.floor(Number.isFinite(options.before) ? options.before : 0));
    const edge = lowerBound(seqs, before);
    end = edge;
    start = Math.max(0, edge - limit);
  } else {
    const after = Number.isFinite(options.after) ? Math.max(0, Math.floor(options.after as number)) : 0;
    start = upperBound(seqs, after);
    end = Math.min(total, start + limit);
  }

  let entries = readIndexedEntries(file, index, start, end);
  if (entries === null) {
    // The file changed under the index (a rewrite that kept size and mtime, or
    // a corrupt line): drop the index and read once more from scratch.
    indexCache.delete(file);
    index = indexOf(file);
    if (index === null) return emptyPage(options);
    return readTranscript(file, options);
  }
  if (entries.length > end - start) entries = entries.slice(0, end - start);

  const lastSeq = total === 0 ? 0 : (seqs[total - 1] as number);
  const hasMore = entries.length > 0 && end < total;
  const hasOlder = entries.length > 0 && start > 0;
  return {
    agentId: options.agentId ?? "",
    slot: options.slot ?? "",
    entries,
    nextCursor: hasMore ? String(seqs[end - 1]) : null,
    prevCursor: hasOlder ? String(seqs[start]) : null,
    hasMore,
    hasOlder,
    index: entries.length === 0 ? null : start,
    total,
    lastSeq,
  };
}

function emptyPage(options: { agentId?: string; slot?: string }): TranscriptPage {
  return {
    agentId: options.agentId ?? "",
    slot: options.slot ?? "",
    entries: [],
    nextCursor: null,
    prevCursor: null,
    hasMore: false,
    hasOlder: false,
    index: null,
    total: 0,
    lastSeq: 0,
  };
}

/** What `readTranscript` used to be called with; kept as the metadata a page carries. */
export type { TranscriptPage };
