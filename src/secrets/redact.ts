/**
 * Redaction of granted Secret values (ticket 09).
 *
 * A Secret's **literal value** must never be stored in a transcript, sent to
 * the LLM, written to the daemon log, or returned by the API. The Factory
 * therefore replaces every literal occurrence of a granted Secret's value with
 * a marker (`[REDACTED:<NAME>]`) at the last point where the raw text is still
 * whole — right where a tool's raw output comes back, **before** it is
 * truncated, clipped down to a line budget or capped by the Container runtime.
 *
 * What this is and is not:
 *
 * - The match is the exact literal value, case-sensitive. A value that the
 *   Agent transforms (split over lines with `fold`, base64, hashed, printed
 *   with escapes) is not a literal occurrence and is not matched; a value the
 *   Agent copies into a file inside the Sandbox also stays in the Sandbox.
 * - Longer values are matched before shorter ones, so a value that contains
 *   another Secret's value is replaced whole.
 * - Two Secrets with the same value: the first by name is the one the marker
 *   names.
 * - The marker holds the Secret's name, never the value or any part of it.
 *   (A pathological value that is itself a substring of the marker text would
 *   be replaced inside a marker when the same text is redacted twice; that
 *   costs nothing but a garbled marker and never leaks a value.)
 *
 * The Secret Service refuses values shorter than eight characters, so a
 * trivially matching value (one character, say) cannot exist: see
 * `src/secrets/service.ts`.
 */

/** One Secret's literal value, as it is matched. */
export interface SecretValue {
  /** The Secret's name (also the environment variable its value is injected as). */
  name: string;
  /** The literal value. Never log it, never return it. */
  value: string;
}

/** The marker that stands in for a redacted value: `[REDACTED:<NAME>]`. */
export function redactionMarker(name: string): string {
  return `[REDACTED:${name}]`;
}

/**
 * Replaces the literal values of the granted Secrets in text. An empty
 * Redactor (`Redactor.none`) changes nothing and copies nothing.
 */
export class Redactor {
  /** The values, longest first, one per distinct value. */
  readonly values: readonly SecretValue[];
  /** Length of the longest value (0 when there is nothing to redact). */
  readonly maxLength: number;

  constructor(values: readonly SecretValue[]) {
    const seen = new Set<string>();
    const unique: SecretValue[] = [];
    const sorted = values
      .filter((entry) => entry.value !== "")
      .sort((a, b) => b.value.length - a.value.length || a.name.localeCompare(b.name));
    for (const entry of sorted) {
      if (seen.has(entry.value)) continue;
      seen.add(entry.value);
      unique.push({ name: entry.name, value: entry.value });
    }
    this.values = unique;
    this.maxLength = unique.length === 0 ? 0 : ((unique[0] as SecretValue).value.length);
  }

  /** Nothing to redact. */
  static readonly none = new Redactor([]);

  /** True when there is at least one value to redact. */
  get active(): boolean {
    return this.values.length > 0;
  }

  /** Replace every literal occurrence of every value. */
  text(value: string): string {
    if (this.values.length === 0 || value === "") return value;
    let out = value;
    for (const entry of this.values) {
      if (out.includes(entry.value)) out = out.split(entry.value).join(redactionMarker(entry.name));
    }
    return out;
  }

  /**
   * Redact output that a runtime already capped by bytes: the cap can cut a
   * value in half, and half a value is no longer a literal match. Complete
   * values are replaced first; then the last `maxLength - 1` characters are
   * dropped, which is longer than any fragment a byte cap can leave behind, so
   * no piece of a value survives the cut (at the cost of a few characters of
   * ordinary output at the very end, and possibly half a marker there).
   */
  capped(value: string): string {
    if (this.values.length === 0 || value === "") return value;
    const redacted = this.text(value);
    const keep = Math.max(0, redacted.length - (this.maxLength - 1));
    return redacted.slice(0, keep);
  }

  /**
   * Redact every string inside a JSON-like value (a pi-ai message, an entry of
   * a transcript). The input is not modified: a copy is returned when there was
   * something to redact, and the input itself when there was not.
   */
  deep<T>(value: T): T {
    if (!this.active) return value;
    return this.#deep(value, 0) as T;
  }

  #deep(value: unknown, depth: number): unknown {
    if (typeof value === "string") return this.text(value);
    if (value === null || typeof value !== "object" || depth > 8) return value;
    if (Array.isArray(value)) return value.map((entry) => this.#deep(entry, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = this.#deep(entry, depth + 1);
    }
    return out;
  }
}

/** A Redactor for one set of values. */
export function redactorOf(values: readonly SecretValue[]): Redactor {
  return new Redactor(values);
}
