/**
 * What every review loop of the built-in Workflows shares: the arguments a
 * reviewer sends work back with, and the message the Agent it goes back to
 * reads. How often a loop may go round is the engine's to count (see
 * `reviewItem` in `types.ts`).
 */
import { Type } from "typebox";
import type { Handoff } from "../sessions/control-tools.ts";

/** The `required` argument of a review rejection: at least one change, or the Agent sent back has nothing to act on. */
export function requiredChanges(description: string) {
  return Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description });
}

/** The changes a reviewer asked for as a Markdown list; `""` when there are none or all are blank. */
export function requiredList(value: unknown): string {
  if (!Array.isArray(value)) return "";
  return value
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter((item) => item !== "")
    .map((item) => `- ${item}`)
    .join("\n");
}

/** The message that sends work back: `intro` names the work, `next` says how to hand it over again. */
export function changesRequestedText(intro: string, handoff: Handoff, next: readonly string[]): string {
  const feedback = typeof handoff.params.feedback === "string" ? handoff.params.feedback.trim() : "";
  const required = requiredList(handoff.params.required);
  return [
    intro,
    "",
    "## Feedback",
    feedback === "" ? "(no feedback given)" : feedback,
    "",
    "## Required changes",
    required === "" ? "- (none listed)" : required,
    "",
    ...next,
  ].join("\n");
}

/** A list with new items put in: one with the id of an item already there takes its place, the others are appended. */
export function withReplaced<A extends { id: string }, B extends { id: string }>(
  existing: readonly A[],
  added: readonly B[],
): Array<A | B> {
  const byId = new Map(added.map((item) => [item.id, item]));
  const kept = new Set(existing.map((item) => item.id));
  return [...existing.map((item) => byId.get(item.id) ?? item), ...added.filter((item) => !kept.has(item.id))];
}
