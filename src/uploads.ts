/**
 * Uploaded archives (ticket 07).
 *
 * An uploaded archive is one file the Operator sends to the daemon before
 * launching a Session from it: `POST /api/uploads` takes the raw bytes (up to
 * `ARCHIVE_LIMITS.maxBytes`), stores them under `<data dir>/uploads/<id>.tar`
 * with a small metadata record beside it, and answers with an id. The launch
 * request then names that id (`source: { kind: "archive", upload: "<id>" }`).
 *
 * The upload is **consumed** by the launch that uses it: once the Session's
 * Sandbox has been filled from the archive, the file is deleted. An upload
 * whose launch fails is kept, so the Operator can try again; a daemon restart
 * keeps the directory, and ticket 14's retention work prunes whatever is left.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { errorMessage } from "./errors.ts";

/** An upload id: `upl_` and twelve hex characters. */
export const UPLOAD_ID_PATTERN = /^upl_[0-9a-f]{12}$/;

/** What the daemon recorded about one uploaded archive. */
export interface UploadRecord {
  id: string;
  /** The Operator's file name, for display only (never used as a path). */
  name: string | null;
  bytes: number;
  sha256: string;
  createdAt: string;
}

/** The directory holding uploads under a data directory. */
export function uploadsDir(home: string): string {
  return path.join(home, "uploads");
}

/** Clean a display name: no path separators, no control characters, bounded. */
export function uploadName(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]/gu, "")
    .replace(/[\\/]+/gu, "_")
    .trim()
    .slice(0, 200);
  return cleaned === "" ? null : cleaned;
}

/** The uploads directory of one daemon. */
export class UploadStore {
  readonly dir: string;

  constructor(home: string) {
    this.dir = uploadsDir(home);
  }

  #file(id: string): string {
    return path.join(this.dir, `${id}.tar`);
  }

  #metaFile(id: string): string {
    return path.join(this.dir, `${id}.json`);
  }

  /** Store one uploaded archive and return its record. */
  save(data: Buffer, name: string | null): UploadRecord {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    let id: string;
    do {
      id = `upl_${crypto.randomBytes(6).toString("hex")}`;
    } while (fs.existsSync(this.#file(id)));
    const record: UploadRecord = {
      id,
      name: uploadName(name),
      bytes: data.length,
      sha256: crypto.createHash("sha256").update(data).digest("hex"),
      createdAt: new Date().toISOString(),
    };
    const file = this.#file(id);
    const tmp = `${file}.tmp-${crypto.randomBytes(4).toString("hex")}`;
    fs.writeFileSync(tmp, data, { mode: 0o600 });
    fs.renameSync(tmp, file);
    fs.writeFileSync(this.#metaFile(id), JSON.stringify(record, null, 2), { mode: 0o600 });
    return record;
  }

  /** One upload's record, or null when there is no such upload. */
  get(id: string): UploadRecord | null {
    if (!UPLOAD_ID_PATTERN.test(id)) return null;
    try {
      const raw = fs.readFileSync(this.#metaFile(id), "utf8");
      const parsed = JSON.parse(raw) as UploadRecord;
      if (typeof parsed.id !== "string" || parsed.id !== id) return null;
      if (!fs.existsSync(this.#file(id))) return null;
      return parsed;
    } catch (error) {
      void error;
      return null;
    }
  }

  /** The host path of an upload's archive, or null when there is no such upload. */
  file(id: string): string | null {
    return this.get(id) === null ? null : this.#file(id);
  }

  /** Delete an upload's archive and its record. */
  delete(id: string): boolean {
    if (!UPLOAD_ID_PATTERN.test(id)) return false;
    let removed = false;
    for (const file of [this.#file(id), this.#metaFile(id)]) {
      try {
        fs.rmSync(file, { force: true });
        removed = true;
      } catch (error) {
        void errorMessage(error);
      }
    }
    return removed;
  }
}
