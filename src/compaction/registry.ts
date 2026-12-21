/**
 * The Compaction strategy registry (ticket 26).
 *
 * A strategy is looked up by name: at launch, to validate the `strategy` a
 * Slot's binding names, and at request time, to run it. The registry is the one
 * injection seam: the built-in `truncation` is registered by
 * `defaultCompactionRegistry()`, and `FactoryOptions.compactionStrategies`
 * registers more — which is how tickets 27–29 add `threshold-summary`,
 * `triage-walk` and `handoff-restart` and how a test registers a strategy of
 * its own (for instance one that calls a compaction model, to prove the
 * framework's usage and cost accounting without a real Provider).
 *
 * Names of strategies that are planned but not registered yet are refused like
 * any unknown name: `400 unknown_compaction_strategy`, listing what is
 * registered. `RESERVED_COMPACTION_STRATEGIES` exists for the docs, the error
 * message and the progress notes, not for a silent fallback.
 */
import type { CompactionStrategyEntry } from "./types.ts";
import { truncationStrategy } from "./truncate.ts";

/** The strategy every Slot gets when its binding names none. */
export const DEFAULT_COMPACTION_STRATEGY = "truncation";

/** The four strategies of the SPEC; `truncation` is the one this build registers. */
export const PLANNED_COMPACTION_STRATEGIES = [
  "truncation",
  "threshold-summary",
  "triage-walk",
  "handoff-restart",
] as const;

/** A strategy name: lower-case letters, digits and dashes, at most 32 characters. */
export const COMPACTION_STRATEGY_NAME = /^[a-z][a-z0-9-]{0,31}$/;

/** The built-in `truncation` strategy: v1's heuristics, the default of every Slot. */
export function truncationEntry(): CompactionStrategyEntry {
  return {
    name: "truncation",
    description:
      "v1's heuristics: strip older tool output, clip the last turn's results, truncate tool-call arguments, drop the oldest messages and keep the bootstrap",
    requiresModel: false,
    run: truncationStrategy,
  };
}

/** The registry of Compaction strategies that can be bound to a Slot. */
export class CompactionRegistry {
  #entries = new Map<string, CompactionStrategyEntry>();

  constructor(entries: readonly CompactionStrategyEntry[] = []) {
    for (const entry of entries) this.register(entry);
  }

  /**
   * Add one strategy. The name must be a usable name and must not be taken;
   * `requiresModel` says whether the strategy needs the Slot's compaction model.
   */
  register(entry: CompactionStrategyEntry): void {
    if (!COMPACTION_STRATEGY_NAME.test(entry.name)) {
      throw new Error(
        `invalid Compaction strategy name ${JSON.stringify(entry.name)}: use lower-case letters, digits and dashes, ` +
          "at most 32 characters",
      );
    }
    if (typeof entry.run !== "function") {
      throw new Error(`the Compaction strategy ${JSON.stringify(entry.name)} has no run function`);
    }
    if (this.#entries.has(entry.name)) {
      throw new Error(`the Compaction strategy ${JSON.stringify(entry.name)} is registered twice`);
    }
    this.#entries.set(entry.name, {
      name: entry.name,
      description: entry.description,
      requiresModel: entry.requiresModel === true,
      run: entry.run,
    });
  }

  /** One strategy, or null when no strategy of that name is registered. */
  get(name: string): CompactionStrategyEntry | null {
    return this.#entries.get(name) ?? null;
  }

  has(name: string): boolean {
    return this.#entries.has(name);
  }

  /** The registered strategies, in the order they were registered. */
  list(): CompactionStrategyEntry[] {
    return [...this.#entries.values()];
  }

  /** The registered strategy names, in registration order. */
  names(): string[] {
    return [...this.#entries.keys()];
  }
}

/** The registry a daemon starts with: `truncation`, plus whatever a test registers. */
export function defaultCompactionRegistry(
  extra: readonly CompactionStrategyEntry[] = [],
): CompactionRegistry {
  return new CompactionRegistry([truncationEntry(), ...extra]);
}
