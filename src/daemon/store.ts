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
export const SCHEMA_VERSION = 3;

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
  // 2: Sessions and the Agents that take part in them.
  `
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    workflow TEXT NOT NULL,
    prompt TEXT NOT NULL,
    model TEXT NOT NULL,
    auto_approve_final INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE agents (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    slot TEXT NOT NULL,
    role TEXT NOT NULL,
    model TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (session_id, slot)
  );
  CREATE INDEX agents_session ON agents(session_id);
  `,
  // 3: pausing a Session is durable, so a Session paused before a restart
  // stays paused after it.
  `
  ALTER TABLE sessions ADD COLUMN paused INTEGER NOT NULL DEFAULT 0;
  `,
];

/** A Session as stored. */
export interface SessionRow {
  id: string;
  workflow: string;
  prompt: string;
  model: string;
  autoApproveFinal: boolean;
  status: string;
  paused: boolean;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

/** An Agent as stored. */
export interface AgentRow {
  id: string;
  sessionId: string;
  slot: string;
  role: string;
  model: string;
  status: string;
  createdAt: string;
  updatedAt: string;
}

/** What is needed to record a new Session. */
export interface NewSession {
  id: string;
  workflow: string;
  prompt: string;
  model: string;
  autoApproveFinal: boolean;
  status: string;
  /** A Session starts unpaused unless it says otherwise. */
  paused?: boolean;
}

/** What is needed to record a new Agent. */
export interface NewAgent {
  id: string;
  sessionId: string;
  slot: string;
  role: string;
  model: string;
  status: string;
}

/** A configuration record as stored. */
export interface SettingRow {
  key: string;
  value: string;
  updatedAt: string;
}

interface RawSession {
  id: string;
  workflow: string;
  prompt: string;
  model: string;
  auto_approve_final: number;
  status: string;
  paused: number;
  error: string | null;
  created_at: string;
  updated_at: string;
}

interface RawAgent {
  id: string;
  session_id: string;
  slot: string;
  role: string;
  model: string;
  status: string;
  created_at: string;
  updated_at: string;
}

const SESSION_COLUMNS =
  "SELECT id, workflow, prompt, model, auto_approve_final, status, paused, error, created_at, updated_at";
const AGENT_COLUMNS = "SELECT id, session_id, slot, role, model, status, created_at, updated_at";

function toSessionRow(row: RawSession): SessionRow {
  return {
    id: row.id,
    workflow: row.workflow,
    prompt: row.prompt,
    model: row.model,
    autoApproveFinal: row.auto_approve_final === 1,
    status: row.status,
    paused: row.paused === 1,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toAgentRow(row: RawAgent): AgentRow {
  return {
    id: row.id,
    sessionId: row.session_id,
    slot: row.slot,
    role: row.role,
    model: row.model,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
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

  // -- Sessions -----------------------------------------------------------

  /** Record a new Session. */
  createSession(session: NewSession): SessionRow {
    const now = new Date().toISOString();
    this.#db
      .prepare(
        `INSERT INTO sessions
           (id, workflow, prompt, model, auto_approve_final, status, paused, error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(
        session.id,
        session.workflow,
        session.prompt,
        session.model,
        session.autoApproveFinal ? 1 : 0,
        session.status,
        session.paused === true ? 1 : 0,
        now,
        now,
      );
    const row = this.getSession(session.id);
    if (row === null) throw new Error(`the Session ${session.id} was not stored`);
    return row;
  }

  /** Read one Session, or null when there is none with that id. */
  getSession(id: string): SessionRow | null {
    const row = this.#db.prepare(`${SESSION_COLUMNS} FROM sessions WHERE id = ?`).get(id) as unknown as
      | RawSession
      | undefined;
    return row === undefined ? null : toSessionRow(row);
  }

  /** Every Session, newest first. */
  listSessions(): SessionRow[] {
    const rows = this.#db.prepare(`${SESSION_COLUMNS} FROM sessions ORDER BY rowid DESC`).all() as unknown as RawSession[];
    return rows.map(toSessionRow);
  }

  /** Set a Session's status (and its error text, null when there is none). */
  setSessionStatus(id: string, status: string, error: string | null = null): void {
    this.#db
      .prepare("UPDATE sessions SET status = ?, error = ?, updated_at = ? WHERE id = ?")
      .run(status, error, new Date().toISOString(), id);
  }

  /** Pause or resume a Session. The flag is durable: it survives a restart. */
  setSessionPaused(id: string, paused: boolean): void {
    this.#db
      .prepare("UPDATE sessions SET paused = ?, updated_at = ? WHERE id = ?")
      .run(paused ? 1 : 0, new Date().toISOString(), id);
  }

  // -- Agents -------------------------------------------------------------

  /** Record a new Agent. */
  createAgent(agent: NewAgent): AgentRow {
    const now = new Date().toISOString();
    this.#db
      .prepare(
        `INSERT INTO agents (id, session_id, slot, role, model, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(agent.id, agent.sessionId, agent.slot, agent.role, agent.model, agent.status, now, now);
    const row = this.getAgent(agent.sessionId, agent.slot);
    if (row === null) throw new Error(`the Agent ${agent.slot} of ${agent.sessionId} was not stored`);
    return row;
  }

  /** One Agent by its Slot in a Session, or null. */
  getAgent(sessionId: string, slot: string): AgentRow | null {
    const row = this.#db
      .prepare(`${AGENT_COLUMNS} FROM agents WHERE session_id = ? AND slot = ?`)
      .get(sessionId, slot) as unknown as RawAgent | undefined;
    return row === undefined ? null : toAgentRow(row);
  }

  /** Every Agent of a Session, in the order they were created (Slot order). */
  listAgents(sessionId: string): AgentRow[] {
    const rows = this.#db
      .prepare(`${AGENT_COLUMNS} FROM agents WHERE session_id = ? ORDER BY rowid`)
      .all(sessionId) as unknown as RawAgent[];
    return rows.map(toAgentRow);
  }

  /** Set an Agent's status. */
  setAgentStatus(sessionId: string, slot: string, status: string): void {
    this.#db
      .prepare("UPDATE agents SET status = ?, updated_at = ? WHERE session_id = ? AND slot = ?")
      .run(status, new Date().toISOString(), sessionId, slot);
  }

  /** Close the database. Safe to call twice. */
  close(): void {
    this.#db.close();
  }
}
