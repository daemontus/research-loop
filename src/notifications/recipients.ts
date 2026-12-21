/**
 * A Session's **recipients** (ticket 15): the email addresses its notifications
 * go to.
 *
 * They are set per Session at launch (`LaunchSessionRequest.recipients`) and
 * resolved there and then, so recovery keeps exactly what the Session was
 * launched with: an empty or absent list means "the Operator's address from
 * the notification settings", and when no Operator address is configured the
 * Session has **no** recipients at all — its notifications are still recorded
 * and still reach the Dashboard, and their email is recorded as `skipped`.
 * (Ticket 30 adds Project defaults in front of this.)
 *
 * Every address is validated here: a plain `name@example.com` and nothing else
 * (no display name, no comma, no angle bracket, no control character), so no
 * value from a launch request can add a `To:` or `Bcc:` header of its own.
 */
import { FactoryError } from "../errors.ts";
import { MAX_RECIPIENTS, emailAddressProblem } from "./content.ts";

/** Why a list cannot be a Session's recipients, or null when it can. */
export function recipientsProblem(value: unknown): string | null {
  if (!Array.isArray(value)) return "recipients must be an array of email addresses";
  if (value.length > MAX_RECIPIENTS) return `a Session may name at most ${MAX_RECIPIENTS} recipients`;
  for (const entry of value) {
    const problem = emailAddressProblem(entry);
    if (problem !== null) return problem;
  }
  return null;
}

/**
 * Resolve the recipients of a new Session: the list given at launch (each
 * address validated, duplicates dropped, order kept), or the Operator's
 * address when the launch named none, or an empty list when there is no
 * Operator address either. A list that cannot be used is a `400
 * invalid_recipient` — the launch fails and nothing is created.
 */
export function normalizeEmailRecipients(input: unknown, operatorEmail: string): string[] {
  const operator = operatorEmail.trim();
  if (input === undefined || input === null) return operator === "" ? [] : [operator];
  const problem = input instanceof Array ? recipientsProblem(input) : "recipients must be an array of email addresses";
  // An empty list means "the Operator's address": the same as naming none.
  if (input instanceof Array && input.length === 0) return operator === "" ? [] : [operator];
  if (problem !== null) throw new FactoryError(400, "invalid_recipient", problem as string);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of input as string[]) {
    const trimmed = entry.trim();
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}
