/**
 * The owner-only secrets file.
 *
 * Secrets — today the API keys of Providers, in ticket 09 the named Secrets an
 * Operator grants to a Session — live in one plain file in the data directory
 * (`<data dir>/secrets.json`) that only the owner can read: the file is
 * written atomically with mode `0600`, inside the data directory the Factory
 * creates with mode `0700`. Nothing here ever logs a value, and no API
 * response carries one: callers get `maskKey(...)`.
 *
 * The store is a flat, named key/value map, so ticket 09 can keep its named
 * Secrets in the same file next to the Provider keys (the names differ:
 * Provider keys are `provider/<id>`, ticket 09's Secrets are `secret/<NAME>`).
 *
 * This module is deliberately small: reading, writing, deleting and listing
 * names. Grants, redaction and the API of ticket 09 are not here.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** How the secrets file is shaped on disk. */
interface SecretsFileContents {
  version: 1;
  /** The secrets, by name. */
  secrets: Record<string, string>;
}

/** The name a Provider's API key is stored under. */
export function providerKeyName(providerId: string): string {
  return `provider/${providerId}`;
}

/** The name a ticket-09 named Secret is stored under. */
export function namedSecretName(name: string): string {
  return `secret/${name}`;
}

/**
 * The masked form of a key, the only shape a key ever leaves the Factory in:
 * the last four characters of a key of eight characters or more (so at least
 * four characters stay hidden), and a fixed mask for anything shorter.
 */
export function maskKey(key: string): string {
  if (key.length >= 8) return `••••${key.slice(-4)}`;
  return "••••";
}

/** True when the masked form really hides the key it masks. */
export function keyIsMasked(key: string, mask: string): boolean {
  return mask !== key && !mask.includes(key);
}

/** A parse failure of the secrets file: it is not something the Factory wrote. */
export class SecretsFileError extends Error {}

export class SecretFile {
  readonly file: string;

  constructor(file: string) {
    this.file = path.resolve(file);
  }

  /** Read every secret. A missing file is an empty store. */
  #read(): SecretsFileContents {
    let text: string;
    try {
      text = fs.readFileSync(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, secrets: {} };
      throw error;
    }
    if (text.trim() === "") return { version: 1, secrets: {} };
    let raw: unknown;
    try {
      raw = JSON.parse(text) as unknown;
    } catch (error) {
      throw new SecretsFileError(
        `the secrets file ${this.file} is not valid JSON (${error instanceof Error ? error.message : String(error)})`,
      );
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new SecretsFileError(`the secrets file ${this.file} is not a JSON object`);
    }
    const secrets = (raw as { secrets?: unknown }).secrets;
    if (typeof secrets !== "object" || secrets === null || Array.isArray(secrets)) {
      throw new SecretsFileError(`the secrets file ${this.file} has no "secrets" object`);
    }
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(secrets as Record<string, unknown>)) {
      if (typeof value !== "string") {
        throw new SecretsFileError(`the secret ${JSON.stringify(name)} in ${this.file} is not a string`);
      }
      out[name] = value;
    }
    return { version: 1, secrets: out };
  }

  /**
   * Write the whole file atomically with mode 0600: a reader sees either the
   * old file or the new one, never a half-written one, and the file is never
   * readable by anyone but its owner.
   */
  #write(contents: SecretsFileContents): void {
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temp = path.join(dir, `.${path.basename(this.file)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
    const payload = `${JSON.stringify(contents, null, 2)}\n`;
    const fd = fs.openSync(temp, "wx", 0o600);
    try {
      fs.writeFileSync(fd, payload, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // A umask can only remove bits, but be explicit: the file is 0600.
    fs.chmodSync(temp, 0o600);
    fs.renameSync(temp, this.file);
    fs.chmodSync(this.file, 0o600);
  }

  /** One secret, or null when the store has none with that name. */
  get(name: string): string | null {
    const { secrets } = this.#read();
    return Object.hasOwn(secrets, name) ? (secrets[name] as string) : null;
  }

  /** True when a secret with that name exists. */
  has(name: string): boolean {
    return this.get(name) !== null;
  }

  /** Every secret name, sorted. Values are not returned. */
  names(): string[] {
    return Object.keys(this.#read().secrets).sort();
  }

  /**
   * Every secret, by name — the whole store in one read, for a caller that
   * needs several values at once (ticket 09's Secrets and its redaction). The
   * copy is the caller's own: changing it changes nothing here.
   */
  entries(): Record<string, string> {
    return { ...this.#read().secrets };
  }

  /** Set a secret, creating the file on first use. */
  set(name: string, value: string): void {
    if (name.trim() === "") throw new SecretsFileError("a secret needs a name");
    const contents = this.#read();
    contents.secrets[name] = value;
    this.#write(contents);
  }

  /** Delete a secret. Deleting a name that is not there changes nothing. */
  delete(name: string): void {
    const contents = this.#read();
    if (!Object.hasOwn(contents.secrets, name)) return;
    delete contents.secrets[name];
    this.#write(contents);
  }

  /** The file's mode, for tests and diagnostics; null when it does not exist. */
  mode(): number | null {
    try {
      return fs.statSync(this.file).mode & 0o777;
    } catch {
      return null;
    }
  }
}
