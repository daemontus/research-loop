/**
 * Deterministic tar archives for `export`, and safe extraction for the
 * `archive` Sandbox source (ticket 07).
 *
 * Written in pure TypeScript (no external `tar`): every header has mtime 0,
 * uid/gid 0 and empty user/group names; entries are sorted by path; modes keep
 * only the permission bits. Exporting the same content twice therefore yields
 * the same bytes and the same SHA-256. Long names use a PAX extended header.
 *
 * `extractTarFile` reads what `writeTarFile` writes — ustar with PAX extended
 * headers, and (since an Operator may upload any archive) gzip-compressed
 * archives and GNU long names too. It is a **safe** extractor: absolute paths,
 * `..` components, entries that would land outside the destination (directly or
 * through a symlink or hard link), overlay whiteout names, device and fifo
 * entries and archives over the documented caps are all refused, and a refused
 * archive leaves nothing behind (the caller extracts into a scratch directory
 * and removes it).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

import { isWithin } from "./format.ts";
import { SandboxError } from "./types.ts";

const BLOCK = 512;
const CHUNK = 1 << 16;

/** The caps a `archive` source is held to (documented in `docs/v2/api.md`). */
export interface ArchiveLimits {
  /** Largest archive file accepted, in bytes (32 MiB). */
  maxBytes: number;
  /** Most entries an archive may hold. */
  maxEntries: number;
  /** Most content bytes the archive may declare (the sum of its file sizes). */
  maxContentBytes: number;
}

export const ARCHIVE_LIMITS: ArchiveLimits = {
  maxBytes: 32 * 1024 * 1024,
  maxEntries: 20_000,
  maxContentBytes: 256 * 1024 * 1024,
};

/** What `extractTarFile` wrote. */
export interface ExtractResult {
  entries: number;
  files: number;
  dirs: number;
  symlinks: number;
  hardLinks: number;
  /** Content bytes extracted (the sum of the files' sizes). */
  bytes: number;
}

interface TarEntry {
  name: string;
  type: "file" | "dir" | "symlink";
  mode: number;
  size: number;
  source: string;
  target?: string;
}

function collect(root: string): TarEntry[] {
  const entries: TarEntry[] = [];
  const walk = (dir: string, prefix: string): void => {
    const names = fs.readdirSync(dir).sort();
    for (const name of names) {
      const abs = path.join(dir, name);
      const rel = prefix === "" ? name : `${prefix}/${name}`;
      const st = fs.lstatSync(abs);
      if (st.isDirectory()) {
        entries.push({ name: rel, type: "dir", mode: st.mode & 0o7777, size: 0, source: abs });
        walk(abs, rel);
      } else if (st.isFile()) {
        entries.push({ name: rel, type: "file", mode: st.mode & 0o7777, size: st.size, source: abs });
      } else if (st.isSymbolicLink()) {
        entries.push({ name: rel, type: "symlink", mode: st.mode & 0o7777, size: 0, source: abs, target: fs.readlinkSync(abs) });
      } else {
        throw new SandboxError("unsupported_entry", `cannot export ${rel}: it is not a file, directory or symlink`);
      }
    }
  };
  walk(root, "");
  return entries;
}

function putString(buffer: Buffer, offset: number, length: number, value: string): void {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length > length) throw new SandboxError("io_error", `tar field too long: ${value}`);
  bytes.copy(buffer, offset);
  buffer.fill(0, offset + bytes.length, offset + length);
}

function putOctal(buffer: Buffer, offset: number, length: number, value: number): void {
  const text = Math.max(0, Math.floor(value)).toString(8);
  const padded = text.padStart(length - 1, "0");
  if (padded.length > length - 1) throw new SandboxError("io_error", `tar numeric field overflow: ${value}`);
  buffer.write(padded, offset, length - 1, "ascii");
  buffer.write("\0", offset + length - 1, 1, "ascii");
}

/** One 512-byte ustar header. */
function tarHeader(entry: {
  name: string;
  prefix: string;
  mode: number;
  size: number;
  typeflag: string;
  linkname: string;
}): Buffer {
  const header = Buffer.alloc(BLOCK, 0);
  putString(header, 0, 100, entry.name);
  putOctal(header, 100, 8, entry.mode);
  putOctal(header, 108, 8, 0);
  putOctal(header, 116, 8, 0);
  putOctal(header, 124, 12, entry.size);
  putOctal(header, 136, 12, 0);
  header.fill(0x20, 148, 156);
  header.write(entry.typeflag, 156, 1, "ascii");
  putString(header, 157, 100, entry.linkname);
  putString(header, 257, 6, "ustar");
  putString(header, 263, 2, "00");
  putString(header, 265, 32, "");
  putString(header, 297, 32, "");
  putOctal(header, 329, 8, 0);
  putOctal(header, 337, 8, 0);
  putString(header, 345, 155, entry.prefix);
  let checksum = 0;
  for (const byte of header) checksum += byte;
  const sum = checksum.toString(8).padStart(6, "0");
  header.write(sum, 148, 6, "ascii");
  header.write("\0", 154, 1, "ascii");
  header.write(" ", 155, 1, "ascii");
  return header;
}

function padding(size: number): Buffer {
  const remainder = size % BLOCK;
  return remainder === 0 ? Buffer.alloc(0) : Buffer.alloc(BLOCK - remainder, 0);
}

function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(body) + 1;
  while (String(length).length + Buffer.byteLength(body) !== length) {
    length = String(length).length + Buffer.byteLength(body);
  }
  return `${length}${body}`;
}

function splitUSTARName(full: string): { name: string; prefix: string } | null {
  const bytes = Buffer.byteLength(full);
  if (bytes <= 100) return { name: full, prefix: "" };
  if (bytes > 255) return null;
  for (let index = full.length - 1; index > 0; index -= 1) {
    if (full[index] !== "/") continue;
    const prefix = full.slice(0, index);
    const name = full.slice(index + 1);
    if (name === "") continue;
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(name) <= 100) return { name, prefix };
  }
  return null;
}

/**
 * Write a deterministic tar of `root`'s contents to `file`. Returns the byte
 * count, the SHA-256 of the archive and the number of entries.
 */
export function writeTarFile(
  root: string,
  file: string,
): { bytes: number; sha256: string; entries: number } {
  const entries = collect(root);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const hash = crypto.createHash("sha256");
  let written = 0;
  const fd = fs.openSync(file, "w", 0o600);
  const emit = (buffer: Buffer): void => {
    if (buffer.length === 0) return;
    let offset = 0;
    while (offset < buffer.length) {
      offset += fs.writeSync(fd, buffer, offset, buffer.length - offset);
    }
    hash.update(buffer);
    written += buffer.length;
  };

  try {
    for (const entry of entries) {
      const isDir = entry.type === "dir";
      const fullName = isDir ? `${entry.name}/` : entry.name;
      const typeflag = isDir ? "5" : entry.type === "symlink" ? "2" : "0";
      const linkname = entry.target ?? "";
      let split = splitUSTARName(fullName);
      if (split === null) {
        // PAX extended header carries the real path; the ustar name is a stub.
        const pax = paxRecord("path", fullName);
        emit(
          tarHeader({
            name: `PaxHeaders/${entry.name.slice(0, 60)}`,
            prefix: "",
            mode: 0o644,
            size: Buffer.byteLength(pax),
            typeflag: "x",
            linkname: "",
          }),
        );
        emit(Buffer.from(pax, "utf8"));
        emit(padding(Buffer.byteLength(pax)));
        split = { name: fullName.slice(-100), prefix: "" };
      }
      emit(
        tarHeader({
          name: split.name,
          prefix: split.prefix,
          mode: entry.mode,
          size: isDir ? 0 : entry.size,
          typeflag,
          linkname,
        }),
      );
      if (entry.type === "file") {
        const buffer = Buffer.allocUnsafe(CHUNK);
        const source = fs.openSync(entry.source, "r");
        try {
          let remaining = entry.size;
          while (remaining > 0) {
            const read = fs.readSync(source, buffer, 0, Math.min(CHUNK, remaining), null);
            if (read <= 0) throw new SandboxError("io_error", `${entry.name} shrank while it was being exported`);
            emit(buffer.subarray(0, read));
            remaining -= read;
          }
        } finally {
          fs.closeSync(source);
        }
        emit(padding(entry.size));
      }
    }
    emit(Buffer.alloc(BLOCK * 2, 0));
  } finally {
    fs.closeSync(fd);
  }
  return { bytes: written, sha256: hash.digest("hex"), entries: entries.length };
}

// ---------------------------------------------------------------------------
// Reading an archive (the `archive` Sandbox source)
// ---------------------------------------------------------------------------

/** A tar header field holding a NUL-terminated string. */
function headerString(header: Buffer, offset: number, length: number): string {
  const field = header.subarray(offset, offset + length);
  const end = field.indexOf(0);
  return field.subarray(0, end === -1 ? field.length : end).toString("utf8");
}

/**
 * A tar numeric field: octal digits (with a trailing NUL or space), or GNU's
 * base-256 form when the high bit of the first byte is set.
 */
function headerNumber(header: Buffer, offset: number, length: number, what: string): number {
  const field = header.subarray(offset, offset + length);
  if (field.length === 0) return 0;
  if ((field[0] as number) & 0x80) {
    let value = 0;
    for (let index = 1; index < field.length; index += 1) value = value * 256 + (field[index] as number);
    if (!Number.isSafeInteger(value)) throw new SandboxError("invalid_source", `tar header field ${what} is out of range`);
    return value;
  }
  const text = field.toString("ascii").replace(/[\0 ]+$/u, "").trim();
  if (text === "") return 0;
  if (!/^[0-7]+$/.test(text)) {
    throw new SandboxError("invalid_source", `tar header field ${what} is not octal: ${JSON.stringify(text)}`);
  }
  return Number.parseInt(text, 8);
}

function isZeroBlock(block: Buffer): boolean {
  for (const byte of block) {
    if (byte !== 0) return false;
  }
  return true;
}

/** The checksum a header claims, checked the way tar does: its own field counts as spaces. */
function headerChecksumOk(header: Buffer): boolean {
  const claimed = headerNumber(header, 148, 8, "checksum");
  let sum = 0;
  for (let index = 0; index < BLOCK; index += 1) {
    const byte = index >= 148 && index < 156 ? 0x20 : (header[index] as number);
    sum += byte;
  }
  return sum === claimed;
}

/** One PAX extended header's records (`<length> <key>=<value>\n`). */
function parsePaxRecords(data: Buffer): Map<string, string> {
  const records = new Map<string, string>();
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) break;
    const length = Number.parseInt(data.subarray(offset, space).toString("ascii"), 10);
    if (!Number.isInteger(length) || length <= 0 || offset + length > data.length) break;
    const body = data.subarray(space + 1, offset + length).toString("utf8").replace(/\n$/u, "");
    const equals = body.indexOf("=");
    if (equals > 0) records.set(body.slice(0, equals), body.slice(equals + 1));
    offset += length;
  }
  return records;
}

/**
 * Turn an archive entry name into a relative path inside the destination, or
 * refuse it. Never returns an absolute path, a path with a `..` component or
 * an empty component, and never a name overlayfs would read as a whiteout.
 */
function safeEntryPath(raw: string, what: string): string {
  if (raw.includes("\0")) {
    throw new SandboxError("invalid_source", `the archive holds a ${what} whose name has a NUL byte`);
  }
  let name = raw;
  while (name.startsWith("./")) name = name.slice(2);
  if (name.startsWith("/")) {
    throw new SandboxError("invalid_source", `the archive holds an absolute path (${JSON.stringify(raw)}); refusing it`);
  }
  const parts: string[] = [];
  for (const part of name.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      throw new SandboxError(
        "invalid_source",
        `the archive holds a ${what} with a ".." component (${JSON.stringify(raw)}); refusing it`,
      );
    }
    if (part.startsWith(".wh.")) {
      throw new SandboxError(
        "invalid_source",
        `the archive holds a ${what} named ${JSON.stringify(raw)}: a ".wh." name is an overlayfs whiteout, not a file`,
      );
    }
    parts.push(part);
  }
  return parts.join("/");
}

function entryMode(mode: number, kind: "file" | "dir"): number {
  // Permission bits only: no setuid, setgid or sticky bit from an archive.
  const bits = mode & 0o777;
  // A directory keeps its owner's read/write/exec bits, so the Layer stays usable.
  return kind === "dir" ? bits | 0o700 : bits;
}

/**
 * Extract a tar archive into `dest` (which must be an empty directory the
 * caller owns and removes if this throws). Refuses, with a clear
 * `SandboxError`, anything that is not safe to extract:
 *
 * - an absolute entry path or one with a `..` component;
 * - an entry that would be written through a symlink, or a symlink or hard
 *   link whose target leaves `dest`;
 * - a `.wh.` name (overlayfs would read it as a whiteout);
 * - a device, fifo or unknown entry type;
 * - a duplicate file entry, or one that collides with a directory;
 * - an archive larger than `limits.maxBytes`, with more than
 *   `limits.maxEntries` entries, or declaring more than
 *   `limits.maxContentBytes` of content;
 * - a corrupt or truncated archive.
 */
export function extractTarFile(
  file: string,
  dest: string,
  options: { limits?: Partial<ArchiveLimits> } = {},
): ExtractResult {
  const limits: ArchiveLimits = { ...ARCHIVE_LIMITS, ...(options.limits ?? {}) };
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch (error) {
    throw new SandboxError("invalid_source", `the archive ${file} cannot be read: ${errorText(error)}`);
  }
  if (!stat.isFile()) throw new SandboxError("invalid_source", `the archive ${file} is not a file`);
  if (stat.size > limits.maxBytes) {
    throw new SandboxError(
      "archive_too_large",
      `the archive is ${stat.size} bytes, over the ${limits.maxBytes}-byte limit for an uploaded archive`,
    );
  }

  let buffer = fs.readFileSync(file);
  if (buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b) {
    try {
      buffer = zlib.gunzipSync(buffer, { maxOutputLength: limits.maxContentBytes + 16 * 1024 * 1024 });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ERR_BUFFER_TOO_LARGE") {
        throw new SandboxError(
          "archive_too_large",
          `the compressed archive expands past the ${limits.maxContentBytes}-byte content limit`,
        );
      }
      throw new SandboxError("invalid_source", `the archive is not a valid gzip file: ${errorText(error)}`);
    }
  }

  fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
  const realDest = fs.realpathSync(dest);
  const result: ExtractResult = { entries: 0, files: 0, dirs: 0, symlinks: 0, hardLinks: 0, bytes: 0 };
  const dirModes = new Map<string, number>();
  const symlinks = new Set<string>();
  let declaredBytes = 0;
  let paxPath: string | null = null;
  let paxLink: string | null = null;
  let paxSize: number | null = null;
  let gnuLongName: string | null = null;
  let gnuLongLink: string | null = null;

  const takePax = (): void => {
    paxPath = null;
    paxLink = null;
    paxSize = null;
  };
  const takeGnu = (): void => {
    gnuLongName = null;
    gnuLongLink = null;
  };

  let offset = 0;
  for (;;) {
    if (offset === buffer.length) break;
    if (offset + BLOCK > buffer.length) {
      if (isZeroBlock(buffer.subarray(offset))) break;
      throw new SandboxError("invalid_source", `the archive is truncated at byte ${offset}`);
    }
    const header = buffer.subarray(offset, offset + BLOCK);
    if (isZeroBlock(header)) break;
    if (!headerChecksumOk(header)) {
      throw new SandboxError(
        "invalid_source",
        `the archive is corrupt or not a tar: the header at byte ${offset} fails its checksum`,
      );
    }
    const typeflag = String.fromCharCode(header[156] ?? 0x30);
    const rawSize = headerNumber(header, 124, 12, "size");
    const size = paxSize !== null && typeflag !== "x" && typeflag !== "g" ? paxSize : rawSize;
    const dataStart = offset + BLOCK;
    const dataEnd = dataStart + size;
    if (size < 0) {
      throw new SandboxError("invalid_source", `the archive is corrupt: an entry declares a negative size`);
    }
    const isFileEntry = typeflag === "0" || typeflag === "\0";
    if (isFileEntry) {
      declaredBytes += size;
      if (declaredBytes > limits.maxContentBytes) {
        throw new SandboxError(
          "archive_too_large",
          `the archive declares more than ${limits.maxContentBytes} bytes of content, the limit for an uploaded archive`,
        );
      }
    }
    if (dataEnd > buffer.length) {
      throw new SandboxError(
        "invalid_source",
        `the archive is truncated: entry ${JSON.stringify(headerString(header, 0, 100))} claims ${size} bytes`,
      );
    }
    const data = buffer.subarray(dataStart, dataEnd);
    const next = dataStart + Math.ceil(size / BLOCK) * BLOCK;

    // Metadata entries carry no content of their own.
    if (typeflag === "x" || typeflag === "g") {
      const records = parsePaxRecords(data);
      if (typeflag === "x") {
        if (records.has("path")) paxPath = records.get("path") ?? null;
        if (records.has("linkpath")) paxLink = records.get("linkpath") ?? null;
        if (records.has("size")) {
          const parsed = Number.parseInt(records.get("size") ?? "", 10);
          if (Number.isInteger(parsed) && parsed >= 0) paxSize = parsed;
        }
      }
      offset = next;
      continue;
    }
    if (typeflag === "L" || typeflag === "K") {
      const value = data.toString("utf8").replace(/\0+$/u, "");
      if (typeflag === "L") gnuLongName = value;
      else gnuLongLink = value;
      offset = next;
      continue;
    }

    const headerName = headerString(header, 0, 100);
    const headerPrefix = headerString(header, 345, 155);
    const name = paxPath ?? gnuLongName ?? (headerPrefix === "" ? headerName : `${headerPrefix}/${headerName}`);
    const linkName = paxLink ?? gnuLongLink ?? headerString(header, 157, 100);
    const mode = headerNumber(header, 100, 8, "mode");
    takePax();
    takeGnu();

    result.entries += 1;
    if (result.entries > limits.maxEntries) {
      throw new SandboxError(
        "archive_too_large",
        `the archive holds more than ${limits.maxEntries} entries, the limit for an uploaded archive`,
      );
    }
    if (typeflag === "3" || typeflag === "4" || typeflag === "6") {
      const kind = typeflag === "6" ? "fifo" : "device";
      throw new SandboxError(
        "unsupported_entry",
        `the archive holds a ${kind} entry (${JSON.stringify(name)}); only files, directories, symlinks and hard links are imported`,
      );
    }
    if (typeflag !== "0" && typeflag !== "\0" && typeflag !== "5" && typeflag !== "2" && typeflag !== "1") {
      throw new SandboxError(
        "unsupported_entry",
        `the archive holds an entry of an unsupported type (${JSON.stringify(typeflag)}) at ${JSON.stringify(name)}`,
      );
    }

    const rel = safeEntryPath(name, typeflag === "5" ? "directory" : "entry");
    if (rel === "") {
      // The archive's root directory itself.
      offset = next;
      continue;
    }
    const absolute = path.join(realDest, ...rel.split("/"));
    if (!isWithin(realDest, absolute)) {
      throw new SandboxError("invalid_source", `the archive entry ${JSON.stringify(name)} would land outside the Sandbox`);
    }
    // Nothing may be written through a symlink an earlier entry created.
    const parts = rel.split("/");
    for (let index = 1; index < parts.length; index += 1) {
      const ancestor = parts.slice(0, index).join("/");
      if (symlinks.has(ancestor)) {
        throw new SandboxError(
          "invalid_source",
          `the archive entry ${JSON.stringify(name)} would be written through the symlink ${JSON.stringify(ancestor)}`,
        );
      }
    }

    if (typeflag === "5") {
      fs.mkdirSync(path.dirname(absolute), { recursive: true, mode: 0o700 });
      let existing: fs.Stats | null = null;
      try {
        existing = fs.lstatSync(absolute);
      } catch {
        existing = null;
      }
      if (existing === null) fs.mkdirSync(absolute, { mode: 0o700 });
      else if (!existing.isDirectory()) {
        throw new SandboxError(
          "invalid_source",
          `the archive entry ${JSON.stringify(name)} is a directory but that path is already there as something else`,
        );
      }
      dirModes.set(absolute, entryMode(mode, "dir"));
      result.dirs += 1;
      offset = next;
      continue;
    }

    fs.mkdirSync(path.dirname(absolute), { recursive: true, mode: 0o700 });

    if (typeflag === "2") {
      const target = linkName;
      if (target === "") {
        throw new SandboxError("invalid_source", `the archive holds a symlink with no target (${JSON.stringify(name)})`);
      }
      if (path.isAbsolute(target)) {
        throw new SandboxError(
          "invalid_source",
          `the archive holds the symlink ${JSON.stringify(name)} → ${JSON.stringify(target)}, which points outside the Sandbox`,
        );
      }
      const resolved = path.resolve(path.dirname(absolute), target);
      if (!isWithin(realDest, resolved)) {
        throw new SandboxError(
          "invalid_source",
          `the archive holds the symlink ${JSON.stringify(name)} → ${JSON.stringify(target)}, which leaves the Sandbox`,
        );
      }
      try {
        fs.symlinkSync(target, absolute);
      } catch (error) {
        throw new SandboxError(
          "invalid_source",
          `the archive's symlink ${JSON.stringify(name)} cannot be created: ${errorText(error)}`,
        );
      }
      symlinks.add(rel);
      result.symlinks += 1;
      offset = next;
      continue;
    }

    if (typeflag === "1") {
      const targetRel = safeEntryPath(linkName, "hard link");
      if (targetRel === "") {
        throw new SandboxError("invalid_source", `the archive holds a hard link to the archive root (${JSON.stringify(name)})`);
      }
      const targetPath = path.join(realDest, ...targetRel.split("/"));
      if (!isWithin(realDest, targetPath) || symlinks.has(targetRel)) {
        throw new SandboxError(
          "invalid_source",
          `the archive holds the hard link ${JSON.stringify(name)} → ${JSON.stringify(linkName)}, which leaves the Sandbox`,
        );
      }
      let targetStat: fs.Stats | null = null;
      try {
        targetStat = fs.lstatSync(targetPath);
      } catch {
        targetStat = null;
      }
      if (targetStat === null || !targetStat.isFile()) {
        throw new SandboxError(
          "invalid_source",
          `the archive holds the hard link ${JSON.stringify(name)} → ${JSON.stringify(linkName)}, which is not a file extracted before it`,
        );
      }
      try {
        fs.linkSync(targetPath, absolute);
      } catch (error) {
        throw new SandboxError(
          "invalid_source",
          `the archive's hard link ${JSON.stringify(name)} cannot be created: ${errorText(error)}`,
        );
      }
      result.hardLinks += 1;
      offset = next;
      continue;
    }

    let fd: number;
    try {
      fd = fs.openSync(absolute, "wx", 0o600);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") {
        throw new SandboxError("invalid_source", `the archive holds the entry ${JSON.stringify(name)} twice`);
      }
      throw new SandboxError("io_error", `could not write the archive entry ${JSON.stringify(name)}: ${errorText(error)}`);
    }
    try {
      let written = 0;
      while (written < size) {
        written += fs.writeSync(fd, data, written, size - written);
      }
    } finally {
      fs.closeSync(fd);
    }
    fs.chmodSync(absolute, entryMode(mode, "file"));
    result.files += 1;
    result.bytes += size;
    offset = next;
  }

  // Directory modes last, deepest first, so a read-only directory does not
  // block the entries inside it.
  for (const dir of [...dirModes.keys()].sort((a, b) => b.length - a.length)) {
    fs.chmodSync(dir, dirModes.get(dir) as number);
  }
  return result;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
