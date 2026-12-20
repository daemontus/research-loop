/**
 * Deterministic tar archives for `export`.
 *
 * Written in pure TypeScript (no external `tar`): every header has mtime 0,
 * uid/gid 0 and empty user/group names; entries are sorted by path; modes keep
 * only the permission bits. Exporting the same content twice therefore yields
 * the same bytes and the same SHA-256. Long names use a PAX extended header.
 *
 * Ticket 07 adds importing the archive and the HTTP download; this baseline
 * already round-trips what `export` writes.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { SandboxError } from "./types.ts";

const BLOCK = 512;
const CHUNK = 1 << 16;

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
