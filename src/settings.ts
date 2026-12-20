/**
 * The Operator's settings (ticket 07).
 *
 * Settings are configuration records in the SQLite `settings` table, so no
 * schema migration was needed to add the Import roots: one record under
 * `sandbox.importRoots` holds a JSON array of absolute host directories. The
 * list is read from SQLite on every launch, so a change made in the Dashboard
 * takes effect for the next launch without restarting the daemon.
 *
 * An **Import root** is a host directory the Operator has marked as allowed to
 * seed new Sandboxes: a `host-path` source must name a directory inside one of
 * them. A root must be an absolute path to an existing directory; it is stored
 * as its resolved real path.
 */
import type { FactoryStore } from "./daemon/store.ts";
import { badRequest, errorMessage } from "./errors.ts";
import { validateImportRoots } from "./sandbox/sources.ts";
import { SandboxError } from "./sandbox/types.ts";
import type { Settings, UpdateSettingsRequest } from "./schema.ts";

/** The configuration record that holds the Import roots. */
export const IMPORT_ROOTS_SETTING = "sandbox.importRoots";

/** The Factory's settings: the Operator's Import roots today. */
export class SettingsService {
  #store: FactoryStore;

  constructor(store: FactoryStore) {
    this.#store = store;
  }

  /** The settings as the API reports them. */
  get(): Settings {
    return { importRoots: this.importRoots() };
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
   * Replace the Import roots. Every root must be an absolute path to an
   * existing directory, and no directory may be listed twice; anything else is
   * `400 invalid_import_root` and nothing is stored.
   */
  update(request: UpdateSettingsRequest): Settings {
    let roots: string[];
    try {
      roots = validateImportRoots(request.importRoots);
    } catch (error) {
      if (error instanceof SandboxError) throw badRequest("invalid_import_root", error.message);
      throw badRequest("invalid_import_root", errorMessage(error));
    }
    this.#store.setSetting(IMPORT_ROOTS_SETTING, JSON.stringify(roots));
    return this.get();
  }
}
