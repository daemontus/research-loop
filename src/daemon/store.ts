/**
 * The Factory's SQLite store.
 *
 * It lives in the data directory (`factory.db`) and holds the Factory's
 * records. This ticket creates the store, its schema version and the
 * configuration records; later tickets add Sessions, Agents, usage and
 * tombstones.
 *
 * Node's built-in `node:sqlite` is used, so the daemon has no native module to
 * build and no dependency to install for its store.
 */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Value } from "typebox/value";

import { ConfigRecord } from "../schema.ts";

/** Schema version written by this build. */
export const SCHEMA_VERSION = 1;

const MIGRATIONS: string[] = [
  // 1: the configuration records and the Factory's own metadata.
  `
  CREATE TABLE meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  `,
];

/** A configuration record as stored. */
export interface SettingRow {
  key: string;
  value: string;
  updatedAt: string;
}

/** The Factory's SQLite store. Close it when the daemon stops. */
export class FactoryStore {
  readonly file: string;
  #db: DatabaseSync;

  constructor(file: string) {
    this.file = path.resolve(file);
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    this.#db = new DatabaseSync(this.file);
    this.#db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.#migrate();
  }

  #migrate(): void {
    const current = this.schemaVersion();
    for (let version = current; version < MIGRATIONS.length; version += 1) {
      const sql = MIGRATIONS[version];
      if (sql === undefined) throw new Error(`missing migration ${version + 1}`);
      this.#db.exec("BEGIN");
      try {
        this.#db.exec(sql);
        this.#setMeta("schemaVersion", String(version + 1));
        this.#db.exec("COMMIT");
      } catch (error) {
        this.#db.exec("ROLLBACK");
        throw error;
      }
    }
    if (this.getMeta("createdAt") === null) {
      this.#setMeta("createdAt", new Date().toISOString());
    }
  }

  /** The schema version of the database on disk (0 for an empty database). */
  schemaVersion(): number {
    const table = this.#db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
      .get();
    if (table === undefined) return 0;
    const raw = this.getMeta("schemaVersion");
    return raw === null ? 0 : Number.parseInt(raw, 10);
  }

  getMeta(key: string): string | null {
    const row = this.#db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  #setMeta(key: string, value: string): void {
    this.#db
      .prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, value);
  }

  /** Read one configuration record, or null when it is not set. */
  getSetting(key: string): SettingRow | null {
    const row = this.#db.prepare("SELECT key, value, updated_at FROM settings WHERE key = ?").get(key) as
      | { key: string; value: string; updated_at: string }
      | undefined;
    if (row === undefined) return null;
    const record: SettingRow = { key: row.key, value: row.value, updatedAt: row.updated_at };
    return record;
  }

  /** Write one configuration record. `value` is JSON text. */
  setSetting(key: string, value: string): SettingRow {
    const record: SettingRow = { key, value, updatedAt: new Date().toISOString() };
    // Every record that leaves the store is well formed.
    if (!Value.Check(ConfigRecord, record)) {
      throw new Error(`invalid configuration record for key ${JSON.stringify(key)}`);
    }
    this.#db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(record.key, record.value, record.updatedAt);
    return record;
  }

  /** Every configuration record, ordered by key. */
  listSettings(): SettingRow[] {
    const rows = this.#db.prepare("SELECT key, value, updated_at FROM settings ORDER BY key").all() as Array<{
      key: string;
      value: string;
      updated_at: string;
    }>;
    return rows.map((row) => ({ key: row.key, value: row.value, updatedAt: row.updated_at }));
  }

  /** Close the database. Safe to call twice. */
  close(): void {
    this.#db.close();
  }
}
