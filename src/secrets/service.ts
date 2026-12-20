/**
 * Named Secrets (ticket 09).
 *
 * A **Secret** is a named credential that the Operator stores once and grants
 * to a Session at launch, and that its Agents can read. The values live in the
 * owner-only secrets file (`<data dir>/secrets.json`, mode `0600`) under
 * `secret/<NAME>`, next to the Provider API keys (`provider/<id>`) — one file,
 * one atomic writer, one place an Operator can look. This service is the only
 * code that reads or writes them.
 *
 * What a Secret is, by decision:
 *
 * - **The name is the environment variable.** A Secret named `OPENALEX_KEY` is
 *   injected into a Session's tool execs as `OPENALEX_KEY`. There is no second
 *   mapping to get wrong, and the Agent needs no extra metadata to use it.
 *   Names must be usable as environment variable names
 *   (`SECRET_NAME_PATTERN`), must not be one of the Factory's own
 *   (`RESERVED_SECRET_NAMES`, and nothing under `PAT_A_MAT_`).
 * - **A value must be at least eight characters** (`MIN_SECRET_VALUE_LENGTH`)
 *   and hold no control characters. Redaction replaces the *literal* value in
 *   tool output; a one-character Secret would blank out every occurrence of
 *   that character in everything an Agent reads, so short values are refused
 *   with a `400 invalid_secret` instead of being stored.
 * - **No API response ever carries a value.** `Secret` is the name, the
 *   environment variable it maps to and its timestamps — nothing else. There
 *   is no `maskKey` for named Secrets: a masked tail would be a piece of the
 *   value, and the value is redacted literally everywhere else.
 * - **The value goes straight into the secrets file** and is never written to
 *   SQLite, a Session record, a launch request, the daemon log or a
 *   transcript. Only the names are stored elsewhere.
 *
 * Grants are by name (a Session records the names, see `Session.secrets`): the
 * value is looked up when an Agent's tool exec needs it, so replacing a value
 * takes effect on the next exec and deleting a Secret stops it being injected —
 * and stops it being redacted, since there is nothing left to redact.
 */
import fs from "node:fs";

import type { FactoryStore } from "../daemon/store.ts";
import { conflict, FactoryError, notFound } from "../errors.ts";
import type { Secret } from "../schema.ts";
import { Redactor, type SecretValue } from "./redact.ts";
import { namedSecretName, SecretFile } from "./secrets-file.ts";

/** The key prefix named Secrets live under in the secrets file. */
export const SECRET_KEY_PREFIX = "secret/";

/** A Secret name: usable as an environment variable name. */
export const SECRET_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** Shortest value a Secret may hold: see the module comment. */
export const MIN_SECRET_VALUE_LENGTH = 8;
/** Longest value a Secret may hold. */
export const MAX_SECRET_VALUE_LENGTH = 8192;

/**
 * Names a Secret may not take: every Container has them (the Factory's own
 * `--env` set and what a login shell or Podman sets), so a Secret named after
 * one of them could not be told apart from the Container's own environment.
 */
export const RESERVED_SECRET_NAMES: readonly string[] = [
  "PATH",
  "HOME",
  "TERM",
  "HOSTNAME",
  "PWD",
  "OLDPWD",
  "USER",
  "LOGNAME",
  "SHELL",
  "IFS",
  "ENV",
  "BASH_ENV",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "container",
  // The Podman client's own variables: a Secret is handed to an exec through
  // the `podman` child's environment, so a Secret named like one of these
  // would be read by Podman instead of (only) by the tool.
  "CONTAINER_HOST",
  "CONTAINER_CONNECTION",
  "CONTAINER_SSHKEY",
  "CONTAINERS_CONF",
  "REGISTRY_AUTH_FILE",
];

/** The prefix the Factory keeps for itself. */
export const RESERVED_SECRET_PREFIX = "PAT_A_MAT_";

/** Why a name cannot be a Secret's, or null when it can. */
export function secretNameProblem(name: string): string | null {
  if (!SECRET_NAME_PATTERN.test(name)) {
    return (
      "a Secret name must be usable as an environment variable name: a letter or underscore, " +
      "then letters, digits or underscores (at most 64 characters)"
    );
  }
  if (RESERVED_SECRET_NAMES.includes(name)) {
    return `${name} is reserved: every Container and shell uses it for its own environment`;
  }
  if (name.startsWith(RESERVED_SECRET_PREFIX)) {
    return `names starting with ${RESERVED_SECRET_PREFIX} are reserved for the Factory`;
  }
  return null;
}

/** Why a value cannot be a Secret's, or null when it can. */
export function secretValueProblem(value: string): string | null {
  if (value.length < MIN_SECRET_VALUE_LENGTH) {
    return (
      `a Secret value must be at least ${MIN_SECRET_VALUE_LENGTH} characters: the Factory redacts the ` +
      "literal value from all tool output, and a shorter one would match ordinary text"
    );
  }
  if (value.length > MAX_SECRET_VALUE_LENGTH) {
    return `a Secret value must be at most ${MAX_SECRET_VALUE_LENGTH} characters`;
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    return "a Secret value must not contain control characters (newlines, tabs, NUL, ...)";
  }
  return null;
}

function invalidSecret(message: string): FactoryError {
  return new FactoryError(400, "invalid_secret", message);
}

/** What a caller needs to keep named Secrets. */
export interface SecretsServiceOptions {
  /** The owner-only secrets file (`<data dir>/secrets.json`). */
  secrets: SecretFile;
  /** Where names and timestamps are kept; absent in a unit test of the service alone. */
  store?: FactoryStore;
  /** Where progress lines go. A value is never logged. */
  log?: (line: string) => void;
}

/** One Secret's metadata row. */
interface SecretMeta {
  name: string;
  createdAt: string;
  updatedAt: string;
}

/** The named Secrets: their storage, their metadata and the redaction they need. */
export class SecretsService {
  readonly file: SecretFile;
  #store: FactoryStore | null;
  #log: (line: string) => void;
  /** The parsed secrets file, keyed by its size and mtime, so a read is cheap. */
  #cached: { key: string; entries: Record<string, string> } | null = null;

  constructor(options: SecretsServiceOptions) {
    this.file = options.secrets;
    this.#store = options.store ?? null;
    this.#log = options.log ?? (() => {});
  }

  /** Every stored Secret, by name. Values are not part of it. */
  list(): Secret[] {
    const meta = new Map<string, SecretMeta>();
    for (const entry of this.#store?.listSecretMeta() ?? []) meta.set(entry.name, entry);
    return this.names().map((name) => this.#toSecret(name, meta.get(name) ?? null));
  }

  /** The names of every stored Secret, sorted. */
  names(): string[] {
    return this.file
      .names()
      .filter((key) => key.startsWith(SECRET_KEY_PREFIX))
      .map((key) => key.slice(SECRET_KEY_PREFIX.length))
      .sort();
  }

  /** True when a Secret with that name is stored. */
  has(name: string): boolean {
    return SECRET_NAME_PATTERN.test(name) && this.file.has(namedSecretName(name));
  }

  /** One Secret's metadata. A 404 `FactoryError` when there is none with that name. */
  get(name: string): Secret {
    if (!this.has(name)) throw notFound(`no Secret named ${JSON.stringify(name)}`);
    const meta = this.#store?.secretMeta(name) ?? null;
    return this.#toSecret(name, meta);
  }

  /**
   * Store a new Secret. A name that is already stored is a `409 already_exists`
   * (replace its value with `setValue`); a name or value that cannot be a
   * Secret's is a `400 invalid_secret`.
   */
  create(request: { name: string; value: string }): Secret {
    const nameProblem = secretNameProblem(request.name);
    if (nameProblem !== null) throw invalidSecret(nameProblem);
    const valueProblem = secretValueProblem(request.value);
    if (valueProblem !== null) throw invalidSecret(valueProblem);
    if (this.has(request.name)) {
      throw conflict(
        "already_exists",
        `a Secret named ${request.name} is already stored; replace its value with PUT /api/secrets/${request.name}`,
      );
    }
    this.#write(request.name, request.value);
    this.#log(`secret ${request.name}: stored (${request.value.length} characters)`);
    return this.get(request.name);
  }

  /** Replace a stored Secret's value atomically. `404 not_found` for an unknown name. */
  setValue(name: string, value: string): Secret {
    if (!this.has(name)) throw notFound(`no Secret named ${JSON.stringify(name)}`);
    const valueProblem = secretValueProblem(value);
    if (valueProblem !== null) throw invalidSecret(valueProblem);
    this.#write(name, value);
    this.#log(`secret ${name}: value replaced (${value.length} characters)`);
    return this.get(name);
  }

  /**
   * Delete a Secret. A Session that was granted it keeps the name in its
   * record but its Agents get no environment variable for it from the next
   * tool exec on. `404 not_found` for an unknown name.
   */
  delete(name: string): void {
    if (!this.has(name)) throw notFound(`no Secret named ${JSON.stringify(name)}`);
    this.file.delete(namedSecretName(name));
    this.#cached = null;
    this.#store?.deleteSecretMeta(name);
    this.#log(`secret ${name}: deleted`);
  }

  #write(name: string, value: string): void {
    this.file.set(namedSecretName(name), value);
    this.#cached = null;
    this.#store?.touchSecretMeta(name);
  }

  #toSecret(name: string, meta: { createdAt: string; updatedAt: string } | null): Secret {
    return {
      name,
      envVar: name,
      createdAt: meta === null ? null : meta.createdAt,
      updatedAt: meta === null ? null : meta.updatedAt,
    };
  }

  /**
   * The whole secrets file, re-read only when it changed on disk. Redaction
   * runs on every tool call and every log line, so this stays cheap; a value
   * written by hand into the file is still seen, because the cache key is the
   * file's size and modification time.
   */
  #entries(): Record<string, string> {
    let key = "";
    try {
      const stat = fs.statSync(this.file.file);
      key = `${stat.size}:${stat.mtimeMs}`;
    } catch {
      return {};
    }
    if (this.#cached !== null && this.#cached.key === key) return this.#cached.entries;
    const entries = this.file.entries();
    this.#cached = { key, entries };
    return entries;
  }

  /**
   * The literal values of some Secrets, in the order asked for. A name with no
   * stored Secret is left out: a Session granted a Secret that has since been
   * deleted simply gets no environment variable for it. A Session with no
   * grants reads nothing at all.
   */
  values(names: readonly string[]): SecretValue[] {
    if (names.length === 0) return [];
    const all = this.#entries();
    const out: SecretValue[] = [];
    for (const name of names) {
      const key = namedSecretName(name);
      const value = Object.hasOwn(all, key) ? (all[key] as string) : undefined;
      if (value === undefined || value === "") continue;
      out.push({ name, value });
    }
    return out;
  }

  /** The literal values of every stored Secret. */
  allValues(): SecretValue[] {
    const all = this.#entries();
    const out: SecretValue[] = [];
    for (const [key, value] of Object.entries(all)) {
      if (!key.startsWith(SECRET_KEY_PREFIX) || value === "") continue;
      out.push({ name: key.slice(SECRET_KEY_PREFIX.length), value });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** A Redactor for the granted Secrets of one Session. */
  redactorFor(names: readonly string[]): Redactor {
    return new Redactor(this.values(names));
  }

  /**
   * Redact every stored Secret's value from text — for the daemon log and API
   * error messages, which are not tied to one Session.
   */
  redactAll(text: string): string {
    if (text === "") return text;
    const redactor = new Redactor(this.allValues());
    return redactor.text(text);
  }

  /**
   * Check the Secrets a launch asks for: every name must be a stored Secret
   * (`400 unknown_secret`), and a name listed twice is granted once. The names
   * are returned in the order asked for.
   */
  requireGranted(names: readonly string[]): string[] {
    const out: string[] = [];
    for (const name of names) {
      if (out.includes(name)) continue;
      if (!this.has(name)) {
        throw new FactoryError(
          400,
          "unknown_secret",
          `there is no Secret named ${JSON.stringify(name)}; store it with POST /api/secrets first`,
        );
      }
      out.push(name);
    }
    return out;
  }
}
