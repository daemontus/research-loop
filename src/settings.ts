/**
 * The Operator's settings: the Import roots (ticket 07), the Container idle
 * grace period (ticket 12) and the disk guard's free-space threshold (ticket
 * 14).
 *
 * Settings are configuration records in the SQLite `settings` table, so no
 * schema migration was needed for any of them: one record under
 * `sandbox.importRoots` holds a JSON array of absolute host directories, one
 * under `container.idleGraceSeconds` holds a JSON number of seconds, and one
 * under `disk.guardFreeBytes` holds a JSON integer of bytes. All are read from
 * SQLite whenever they are needed, so a change made in the Dashboard takes
 * effect without restarting the daemon.
 *
 * An **Import root** is a host directory the Operator has marked as allowed to
 * seed new Sandboxes: a `host-path` source must name a directory inside one of
 * them. A root must be an absolute path to an existing directory; it is stored
 * as its resolved real path.
 *
 * The **free-space threshold** is what the disk guard watches (ticket 14): when
 * the data directory's filesystem has less free space than this many bytes,
 * the guard pauses every Session that is not yet terminal. It is stored under
 * `disk.guardFreeBytes` as a JSON integer; the default is
 * `DEFAULT_DISK_GUARD_FREE_BYTES` (10 GiB, the spec's 10 GB) and 0 disables the
 * guard.
 *
 * The **idle grace period** is how long an Agent must be idle before its
 * Container is stopped (default 600 s: 10 minutes). It is validated to be a
 * number of seconds between `MIN_IDLE_GRACE_SECONDS` (0.1: the shortest grace
 * a test can use) and `MAX_IDLE_GRACE_SECONDS` (86 400: a day). Fractions are
 * allowed.
 */
import type { FactoryStore } from "./daemon/store.ts";
import { badRequest, errorMessage } from "./errors.ts";
import { validateImportRoots } from "./sandbox/sources.ts";
import { SandboxError } from "./sandbox/types.ts";
import { emailAddressProblem } from "./notifications/content.ts";
import {
  DEFAULT_DISK_GUARD_FREE_BYTES,
  DEFAULT_IDLE_GRACE_SECONDS,
  MAX_DISK_GUARD_FREE_BYTES,
  MAX_IDLE_GRACE_SECONDS,
  MIN_DISK_GUARD_FREE_BYTES,
  MIN_IDLE_GRACE_SECONDS,
  SMTP_PASSWORD_SECRET,
  type Settings,
  type SmtpSettings,
  type UpdateSettingsRequest,
  type UpdateSmtpSettings,
} from "./schema.ts";

/** The configuration record that holds the Import roots. */
export const IMPORT_ROOTS_SETTING = "sandbox.importRoots";
/** The configuration record that holds the Container idle grace period, in seconds (ticket 12). */
export const IDLE_GRACE_SETTING = "container.idleGraceSeconds";
/** The configuration record that holds the disk guard's free-space threshold, in bytes (ticket 14). */
export const DISK_GUARD_SETTING = "disk.guardFreeBytes";
/** The configuration record that holds the notification email settings (ticket 15). */
export const SMTP_SETTING = "notifications.smtp";

/** The SMTP settings before the Operator has configured anything: email off, nothing filled in. */
export const DEFAULT_SMTP_SETTINGS: SmtpSettings = {
  enabled: false,
  host: "",
  port: 587,
  secure: false,
  username: "",
  from: "",
  operatorEmail: "",
  hasPassword: false,
};

/**
 * The fields of the SMTP settings the Operator sets, with the defaults for
 * anything not stored yet. `hasPassword` is not stored: it is read from the
 * Secrets every time, so a Secret deleted in the Dashboard is reflected at once.
 */
export type StoredSmtpSettings = Omit<SmtpSettings, "hasPassword">;

/** A stored SMTP record, with any field that is missing or unusable defaulted. */
function storedSmtp(record: string | null): StoredSmtpSettings {
  const base: StoredSmtpSettings = { ...DEFAULT_SMTP_SETTINGS };
  delete (base as Partial<SmtpSettings>).hasPassword;
  if (record === null) return base;
  let parsed: unknown;
  try {
    parsed = JSON.parse(record);
  } catch (error) {
    void error;
    return base;
  }
  if (typeof parsed !== "object" || parsed === null) return base;
  const value = parsed as Record<string, unknown>;
  const out: StoredSmtpSettings = { ...base };
  if (typeof value.enabled === "boolean") out.enabled = value.enabled;
  if (typeof value.host === "string") out.host = value.host;
  if (typeof value.port === "number" && Number.isInteger(value.port) && value.port >= 1 && value.port <= 65535) {
    out.port = value.port;
  }
  if (typeof value.secure === "boolean") out.secure = value.secure;
  if (typeof value.username === "string") out.username = value.username;
  if (typeof value.from === "string") out.from = value.from;
  if (typeof value.operatorEmail === "string") out.operatorEmail = value.operatorEmail;
  return out;
}

/** Why a string cannot be a host name in the SMTP settings, or null when it can. */
function hostProblem(value: unknown): string | null {
  if (typeof value !== "string") return "smtp.host must be a string";
  if (value.length > 255) return "smtp.host must be at most 255 characters";
  if (value === "") return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\s]/.test(value)) return "smtp.host must not contain whitespace or control characters";
  if (!/^[A-Za-z0-9._\-:[\]]+$/.test(value)) {
    return `smtp.host ${JSON.stringify(value)} is not a host name or address`;
  }
  return null;
}

/** Why a string cannot be an SMTP username, or null when it can. */
function usernameProblem(value: unknown): string | null {
  if (typeof value !== "string") return "smtp.username must be a string";
  if (value.length > 320) return "smtp.username must be at most 320 characters";
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return "smtp.username must not contain control characters";
  return null;
}

/** Options for the settings service. */
export interface SettingsServiceOptions {
  /**
   * Called after a change was stored (ticket 12: the Factory re-plans its idle
   * timer, so a shorter grace period applies at once; ticket 14: the disk
   * guard takes one check right away, so a raised threshold acts at once).
   */
  onChange?: () => void;
  /**
   * Reads the value of the `SMTP_PASSWORD` Secret (ticket 15). The Factory
   * installs it, so the settings can report `hasPassword` without a value ever
   * being stored in the settings table.
   */
  smtpPassword?: () => string | null;
}

/** The Factory's settings: the Import roots and the Container idle grace period. */
export class SettingsService {
  #store: FactoryStore;
  #onChange: (() => void) | null;
  #passwordReader: (() => string | null) | null;

  constructor(store: FactoryStore, options: SettingsServiceOptions = {}) {
    this.#store = store;
    this.#onChange = options.onChange ?? null;
    this.#passwordReader = options.smtpPassword ?? null;
  }

  /** The settings as the API reports them. */
  get(): Settings {
    return {
      importRoots: this.importRoots(),
      idleGraceSeconds: this.idleGraceSeconds(),
      diskGuardFreeBytes: this.diskGuardFreeBytes(),
      smtp: this.smtp(),
    };
  }

  /**
   * The notification email settings in force (ticket 15), read fresh from
   * SQLite so a change applies to the next email. `hasPassword` reports
   * whether a Secret named `SMTP_PASSWORD` is stored — the value itself never
   * leaves the secrets file.
   */
  smtp(): SmtpSettings {
    const stored = storedSmtp(this.#store.getSetting(SMTP_SETTING)?.value ?? null);
    return { ...stored, hasPassword: this.smtpPassword() !== null };
  }

  /**
   * The SMTP password: the value of the `SMTP_PASSWORD` Secret, read from the
   * owner-only secrets file through the reader the Factory installed. Null
   * when no such Secret is stored. Nothing but the mail transport may call
   * this, and nothing logs its result.
   */
  smtpPassword(): string | null {
    const reader = this.#passwordReader;
    if (reader === null) return null;
    const value = reader();
    return value === null || value === "" ? null : value;
  }

  /** The Operator's own email address: the default Session recipient and the owner-notice recipient. */
  operatorEmail(): string {
    return this.smtp().operatorEmail;
  }

  /**
   * The disk guard's free-space threshold in force, in bytes: the stored
   * setting, or the 10 GiB default when none was stored (or the record is
   * unreadable). Read fresh every time, so a change applies to the next check.
   */
  diskGuardFreeBytes(): number {
    const record = this.#store.getSetting(DISK_GUARD_SETTING);
    if (record === null) return DEFAULT_DISK_GUARD_FREE_BYTES;
    try {
      const parsed: unknown = JSON.parse(record.value);
      if (
        typeof parsed === "number" &&
        Number.isInteger(parsed) &&
        parsed >= MIN_DISK_GUARD_FREE_BYTES &&
        parsed <= MAX_DISK_GUARD_FREE_BYTES
      ) {
        return parsed;
      }
    } catch (error) {
      void error;
    }
    return DEFAULT_DISK_GUARD_FREE_BYTES;
  }

  /** The Import roots, read fresh from SQLite (so an edit applies to the next launch). */
  importRoots(): string[] {
    const record = this.#store.getSetting(IMPORT_ROOTS_SETTING);
    if (record === null) return [];
    try {
      const parsed: unknown = JSON.parse(record.value);
      if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) return parsed as string[];
    } catch (error) {
      // A record that cannot be read is treated as no Import roots at all.
      void error;
    }
    return [];
  }

  /**
   * The idle grace period in force, in seconds: the stored setting, or the
   * 10-minute default when none was stored (or the record is unreadable). Read
   * fresh every time, so a change applies at the next idle Agent.
   */
  idleGraceSeconds(): number {
    const record = this.#store.getSetting(IDLE_GRACE_SETTING);
    if (record === null) return DEFAULT_IDLE_GRACE_SECONDS;
    try {
      const parsed: unknown = JSON.parse(record.value);
      if (
        typeof parsed === "number" &&
        Number.isFinite(parsed) &&
        parsed >= MIN_IDLE_GRACE_SECONDS &&
        parsed <= MAX_IDLE_GRACE_SECONDS
      ) {
        return parsed;
      }
    } catch (error) {
      void error;
    }
    return DEFAULT_IDLE_GRACE_SECONDS;
  }

  /** The idle grace period in milliseconds (what the idle monitor counts). */
  idleGraceMs(): number {
    return Math.round(this.idleGraceSeconds() * 1000);
  }

  /**
   * Change the settings: replace the Import roots (every root must be an
   * absolute path to an existing directory, and no directory may be listed
   * twice; anything else is `400 invalid_import_root`) and/or set the idle
   * grace period (a number of seconds from 0.1 to 86400; anything else is
   * `400 invalid_request`) and/or the disk guard's threshold (a whole number of
   * bytes from 0 to 1 PiB; anything else is `400 invalid_request`) and/or the
   * notification email settings (ticket 15: a host, a port, a username, a
   * From address and the Operator's address — each validated, `400
   * invalid_request` otherwise; the password is a Secret and is never part of
   * these settings). A field that is absent keeps its value; nothing is stored
   * when a field is refused.
   */
  update(request: UpdateSettingsRequest): Settings {
    let roots: string[] | null = null;
    if (request.importRoots !== undefined) {
      try {
        roots = validateImportRoots(request.importRoots);
      } catch (error) {
        if (error instanceof SandboxError) throw badRequest("invalid_import_root", error.message);
        throw badRequest("invalid_import_root", errorMessage(error));
      }
    }
    let grace: number | null = null;
    if (request.idleGraceSeconds !== undefined) {
      const value: unknown = request.idleGraceSeconds;
      if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        value < MIN_IDLE_GRACE_SECONDS ||
        value > MAX_IDLE_GRACE_SECONDS
      ) {
        throw badRequest(
          "invalid_request",
          `idleGraceSeconds must be a number of seconds between ${MIN_IDLE_GRACE_SECONDS} and ` +
            `${MAX_IDLE_GRACE_SECONDS} (got ${JSON.stringify(value)})`,
        );
      }
      grace = value;
    }
    let threshold: number | null = null;
    if (request.diskGuardFreeBytes !== undefined) {
      const value: unknown = request.diskGuardFreeBytes;
      if (
        typeof value !== "number" ||
        !Number.isInteger(value) ||
        value < MIN_DISK_GUARD_FREE_BYTES ||
        value > MAX_DISK_GUARD_FREE_BYTES
      ) {
        throw badRequest(
          "invalid_request",
          `diskGuardFreeBytes must be a whole number of bytes between ${MIN_DISK_GUARD_FREE_BYTES} and ` +
            `${MAX_DISK_GUARD_FREE_BYTES} (got ${JSON.stringify(value)})`,
        );
      }
      threshold = value;
    }
    let smtp: StoredSmtpSettings | null = null;
    if (request.smtp !== undefined) smtp = this.#validateSmtp(request.smtp);
    if (roots !== null) this.#store.setSetting(IMPORT_ROOTS_SETTING, JSON.stringify(roots));
    if (grace !== null) this.#store.setSetting(IDLE_GRACE_SETTING, JSON.stringify(grace));
    if (threshold !== null) this.#store.setSetting(DISK_GUARD_SETTING, JSON.stringify(threshold));
    if (smtp !== null) this.#store.setSetting(SMTP_SETTING, JSON.stringify(smtp));
    if (roots !== null || grace !== null || threshold !== null || smtp !== null) this.#onChange?.();
    return this.get();
  }

  /**
   * Check an SMTP update and merge it over what is stored: every field is
   * optional and an absent one keeps its value. An address that is not a plain
   * email address (or is empty, which means "not set") is `400
   * invalid_request`.
   */
  #validateSmtp(patch: UpdateSmtpSettings): StoredSmtpSettings {
    const stored = storedSmtp(this.#store.getSetting(SMTP_SETTING)?.value ?? null);
    const next: StoredSmtpSettings = { ...stored };
    if (patch.enabled !== undefined) {
      if (typeof patch.enabled !== "boolean") throw badRequest("invalid_request", "smtp.enabled must be true or false");
      next.enabled = patch.enabled;
    }
    if (patch.host !== undefined) {
      const problem = hostProblem(patch.host);
      if (problem !== null) throw badRequest("invalid_request", problem);
      next.host = patch.host.trim();
    }
    if (patch.port !== undefined) {
      const port: unknown = patch.port;
      if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
        throw badRequest("invalid_request", `smtp.port must be a whole number from 1 to 65535 (got ${JSON.stringify(port)})`);
      }
      next.port = port;
    }
    if (patch.secure !== undefined) {
      if (typeof patch.secure !== "boolean") throw badRequest("invalid_request", "smtp.secure must be true or false");
      next.secure = patch.secure;
    }
    if (patch.username !== undefined) {
      const problem = usernameProblem(patch.username);
      if (problem !== null) throw badRequest("invalid_request", problem);
      next.username = patch.username.trim();
    }
    if (patch.from !== undefined) {
      if (patch.from !== "" && patch.from.trim() !== "") {
        const problem = emailAddressProblem(patch.from, "smtp.from");
        if (problem !== null) throw badRequest("invalid_request", problem);
      }
      next.from = patch.from.trim();
    }
    if (patch.operatorEmail !== undefined) {
      if (patch.operatorEmail !== "" && patch.operatorEmail.trim() !== "") {
        const problem = emailAddressProblem(patch.operatorEmail, "smtp.operatorEmail");
        if (problem !== null) throw badRequest("invalid_request", problem);
      }
      next.operatorEmail = patch.operatorEmail.trim();
    }
    return next;
  }
}
