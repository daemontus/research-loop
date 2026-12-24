/**
 * Reading the arguments of an accepted control tool call (R2).
 *
 * A handoff's `params` are whatever the model passed, typed only as
 * `Record<string, unknown>`. A Workflow's openings, messages and `validate`
 * checks read them defensively with these helpers instead of repeating
 * `typeof … === "string"` in every Workflow. Both are exported from
 * `src/workflows/index.ts`.
 */

/** A string parameter, trimmed, or `fallback` when it is missing, not a string or blank. */
export function stringParam(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : fallback;
}

/** A list parameter as strings (each item via `String`), or `[]` when it is missing or not a list. */
export function stringListParam(value: unknown): string[] {
  return Array.isArray(value) ? value.map((entry) => String(entry)) : [];
}
