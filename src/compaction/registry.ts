/**
 * The Compaction strategy registry (ticket 26; option specs by ticket 27).
 *
 * A strategy is looked up by name: at launch, to validate the `strategy` and
 * `options` a Slot's binding names, and at request time, to run it. The
 * registry is the one injection seam: the built-ins `truncation`,
 * `threshold-summary` (ticket 27), `triage-walk` (ticket 28) and
 * `handoff-restart` (ticket 29) are registered by `defaultCompactionRegistry()`,
 * and `FactoryOptions.compactionStrategies` registers more — which is how a
 * test registers a strategy of its own (for instance one that calls a
 * compaction model, to prove the framework's usage and cost accounting without
 * a real Provider).
 *
 * A name nothing registered is refused: `400 unknown_compaction_strategy`,
 * listing what is registered. `PLANNED_COMPACTION_STRATEGIES` (the SPEC's four
 * names, all registered since ticket 29) exists for the docs and the error
 * message, not for a silent fallback.
 *
 * A strategy declares the **options** a Slot may set for it
 * (`CompactionOptionSpec`: name, description, default, min, max — all whole
 * numbers). `resolveCompactionOptions` turns a Slot's raw options into the
 * effective record (defaults filled in) or throws with the reason;
 * `#resolveCompaction` turns that into `400 invalid_compaction_option` before
 * anything exists, and the effective record is what the Session persists and
 * the strategy is handed.
 */
import type { CompactionOptionSpec, CompactionStrategyEntry } from "./types.ts";
import { handoffRestartEntry } from "./handoff-restart.ts";
import { thresholdSummaryEntry } from "./threshold-summary.ts";
import { triageWalkEntry } from "./triage-walk.ts";
import { truncationStrategy } from "./truncate.ts";

/** The strategy every Slot gets when its binding names none. */
export const DEFAULT_COMPACTION_STRATEGY = "truncation";

/** The four strategies of the SPEC: all four are registered by `defaultCompactionRegistry`. */
export const PLANNED_COMPACTION_STRATEGIES = [
  "truncation",
  "threshold-summary",
  "triage-walk",
  "handoff-restart",
] as const;

/** A strategy name: lower-case letters, digits and dashes, at most 32 characters. */
export const COMPACTION_STRATEGY_NAME = /^[a-z][a-z0-9-]{0,31}$/;

/** An option name: lower-case first letter, then letters and digits (`thresholdPercent`), at most 32 characters. */
export const COMPACTION_OPTION_NAME = /^[a-z][A-Za-z0-9]{0,31}$/;

/** The built-in `truncation` strategy, the default of every Slot. */
export function truncationEntry(): CompactionStrategyEntry {
  return {
    name: "truncation",
    description:
      "forget the oldest detail first, only as much as needed: outline old tool output and arguments, then clip the newest output, then drop the oldest messages; calls no model",
    requiresModel: false,
    run: truncationStrategy,
  };
}

/** Check one option spec a strategy declared; throws with the reason when it is unusable. */
function checkOptionSpec(strategy: string, spec: CompactionOptionSpec): CompactionOptionSpec {
  if (!COMPACTION_OPTION_NAME.test(spec.name)) {
    throw new Error(
      `the Compaction strategy ${JSON.stringify(strategy)} declares an invalid option name ${JSON.stringify(spec.name)}: ` +
        "use a lower-case first letter, then letters and digits, at most 32 characters",
    );
  }
  if (typeof spec.description !== "string" || spec.description.trim() === "") {
    throw new Error(`the Compaction strategy ${JSON.stringify(strategy)}'s option ${spec.name} has no description`);
  }
  for (const key of ["default", "min", "max"] as const) {
    if (typeof spec[key] !== "number" || !Number.isFinite(spec[key]) || !Number.isInteger(spec[key])) {
      throw new Error(
        `the Compaction strategy ${JSON.stringify(strategy)}'s option ${spec.name} has a non-whole ${key}: ` +
          `${JSON.stringify(spec[key])}`,
      );
    }
  }
  if (spec.min > spec.max) {
    throw new Error(
      `the Compaction strategy ${JSON.stringify(strategy)}'s option ${spec.name} has min ${spec.min} above max ${spec.max}`,
    );
  }
  if (spec.default < spec.min || spec.default > spec.max) {
    throw new Error(
      `the Compaction strategy ${JSON.stringify(strategy)}'s option ${spec.name} has default ${spec.default} outside ` +
        `${spec.min}–${spec.max}`,
    );
  }
  return { name: spec.name, description: spec.description, default: spec.default, min: spec.min, max: spec.max };
}

/** Check a strategy's declared option specs: usable names, no duplicates, defaults inside their ranges. */
export function checkOptionSpecs(strategy: string, specs: readonly CompactionOptionSpec[] = []): CompactionOptionSpec[] {
  const out: CompactionOptionSpec[] = [];
  const seen = new Set<string>();
  for (const spec of specs) {
    const checked = checkOptionSpec(strategy, spec);
    if (seen.has(checked.name)) {
      throw new Error(`the Compaction strategy ${JSON.stringify(strategy)} declares the option ${checked.name} twice`);
    }
    seen.add(checked.name);
    out.push(checked);
  }
  return out;
}

/**
 * Turn a Slot's raw compaction options into the **effective** options of its
 * strategy: every declared option, the Slot's value or the default. An unknown
 * option name, a missing value that is not a whole number, or a value outside
 * the option's range throws an `Error` whose message says what is wrong —
 * `#resolveCompaction` wraps it in `400 invalid_compaction_option`. A strategy
 * that declares no options accepts `{}` only.
 */
export function resolveCompactionOptions(
  entry: Pick<CompactionStrategyEntry, "name" | "options">,
  raw: Readonly<Record<string, unknown>> | undefined,
): Record<string, number> {
  const specs = entry.options ?? [];
  const given = raw ?? {};
  const names = specs.map((spec) => spec.name);
  for (const key of Object.keys(given)) {
    if (!names.includes(key)) {
      throw new Error(
        `the ${entry.name} Compaction strategy has no option ${JSON.stringify(key)}: ` +
          (names.length === 0 ? "it takes no options" : `it accepts ${names.join(", ")}`),
      );
    }
  }
  const out: Record<string, number> = {};
  for (const spec of specs) {
    const value = given[spec.name] === undefined ? spec.default : given[spec.name];
    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      !Number.isInteger(value) ||
      value < spec.min ||
      value > spec.max
    ) {
      throw new Error(
        `the ${entry.name} Compaction strategy's option ${spec.name} must be a whole number between ${spec.min} ` +
          `and ${spec.max}, got ${JSON.stringify(value)}`,
      );
    }
    out[spec.name] = value;
  }
  return out;
}

/** The registry of Compaction strategies that can be bound to a Slot. */
export class CompactionRegistry {
  #entries = new Map<string, CompactionStrategyEntry>();

  constructor(entries: readonly CompactionStrategyEntry[] = []) {
    for (const entry of entries) this.register(entry);
  }

  /**
   * Add one strategy. The name must be a usable name and must not be taken;
   * `requiresModel` says whether the strategy needs the Slot's compaction
   * model; `options` are the option specs a Slot may set (checked here, so a
   * strategy author sees a bad spec at start-up).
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
      options: checkOptionSpecs(entry.name, entry.options ?? []),
      ...(entry.handoff === true ? { handoff: true } : {}),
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

/**
 * The registry a daemon starts with: the SPEC's four strategies —
 * `truncation`, `threshold-summary`, `triage-walk` and `handoff-restart` — plus
 * whatever a test registers. `handoff-restart` (ticket 29) is the only one that
 * declares `handoff`: its result restarts the Agent in a fresh context instead
 * of replacing one request's messages.
 */
export function defaultCompactionRegistry(
  extra: readonly CompactionStrategyEntry[] = [],
): CompactionRegistry {
  return new CompactionRegistry([
    truncationEntry(),
    thresholdSummaryEntry(),
    triageWalkEntry(),
    handoffRestartEntry(),
    ...extra,
  ]);
}
