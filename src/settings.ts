/**
 * The Operator's settings: the Import roots (ticket 07) and the Container idle
 * grace period (ticket 12).
 *
 * Settings are configuration records in the SQLite `settings` table, so no
 * schema migration was needed for either of them: one record under
 * `sandbox.importRoots` holds a JSON array of absolute host directories, and
 * one under `container.idleGraceSeconds` holds a JSON number of seconds. Both
 * are read from SQLite whenever they are needed, so a change made in the
 * Dashboard takes effect without restarting the daemon.
 *
 * An **Import root** is a host directory the Operator has marked as allowed to
 * seed new Sandboxes: a `host-path` source must name a directory inside one of
 * them. A root must be an absolute path to an existing directory; it is stored
 * as its resolved real path.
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
import {
  DEFAULT_IDLE_GRACE_SECONDS,
  MAX_IDLE_GRACE_SECONDS,
  MIN_IDLE_GRACE_SECONDS,
  type Settings,
  type UpdateSettingsRequest,
} from "./schema.ts";

/** The configuration record that holds the Import roots. */
export const IMPORT_ROOTS_SETTING = "sandbox.importRoots";
/** The configuration record that holds the Container idle grace period, in seconds (ticket 12). */
export const IDLE_GRACE_SETTING = "container.idleGraceSeconds";

/** Options for the settings service. */
export interface SettingsServiceOptions {
  /**
   * Called after a change was stored (ticket 12: the Factory re-plans its idle
   * timer, so a shorter grace period applies at once).
   */
  onChange?: () => void;
}

/** The Factory's settings: the Import roots and the Container idle grace period. */
export class SettingsService {
  #store: FactoryStore;
  #onChange: (() => void) | null;

  constructor(store: FactoryStore, options: SettingsServiceOptions = {}) {
    this.#store = store;
    this.#onChange = options.onChange ?? null;
  }

  /** The settings as the API reports them. */
  get(): Settings {
    return { importRoots: this.importRoots(), idleGraceSeconds: this.idleGraceSeconds() };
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
   * `400 invalid_request`). A field that is absent keeps its value; nothing is
   * stored when a field is refused.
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
    if (roots !== null) this.#store.setSetting(IMPORT_ROOTS_SETTING, JSON.stringify(roots));
    if (grace !== null) this.#store.setSetting(IDLE_GRACE_SETTING, JSON.stringify(grace));
    if (roots !== null || grace !== null) this.#onChange?.();
    return this.get();
  }
}
