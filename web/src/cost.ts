/**
 * How usage and the cost estimate read on the Dashboard (ticket 13).
 *
 * No imports: the shapes below are what `web/src/api.ts` reports, declared
 * here structurally so this file can be unit-tested without the browser.
 *
 * Costs are integers in micro-USD (one millionth of a US dollar) — see
 * `docs/v2/api.md` → "Usage and cost" — and a rollup also says how many of its
 * requests were made on a model with no price (`unpricedRequests`). A cost is
 * only shown when something is priced: with no priced request at all the page
 * says "unpriced" instead of inventing a number.
 */

/** The token counts of a rollup. */
export interface UsageTokensLike {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

/** What a group of requests used and is estimated to have cost. */
export interface UsageLike {
  requests: number;
  unpricedRequests: number;
  tokens: UsageTokensLike;
  costMicros: number;
}

/** How many micro-USD make one US dollar. */
export const MICROS_PER_USD = 1_000_000;

/**
 * A cost in micro-USD as dollars: `$0.0042`, `$1.23`. Sub-dollar amounts show
 * up to six decimals with the trailing zeros of digits past the second
 * dropped (`$0.004200` reads `$0.0042`, a single micro-USD reads `$0.000001`);
 * a whole dollar or more is rounded to cents. `0` reads `$0.00`.
 */
export function formatCostMicros(micros: number): string {
  if (!Number.isFinite(micros) || micros <= 0) return "$0.00";
  const usd = micros / MICROS_PER_USD;
  if (usd >= 1) return `$${usd.toFixed(2)}`;
  const fixed = usd.toFixed(6);
  const trimmed = fixed.replace(/0+$/, "");
  const [whole, fraction = ""] = trimmed.split(".");
  const digits = fraction.padEnd(2, "0");
  return `$${whole ?? "0"}.${digits}`;
}

/** The cost cell of one row: the money, and what to say when it is not the whole story. */
export interface CostLabel {
  /** The text of the cost cell: `$0.0042`, or `—` when nothing is priced. */
  text: string;
  /** What the label does not say, or null when it says everything. */
  note: string | null;
}

/**
 * What a row's cost cell says.
 *
 * - no requests: `—`, "no requests yet";
 * - requests, none of them priced: `—`, "unpriced": the cost is unknown, and
 *   the token counts are still shown next to it;
 * - some priced, some not: the priced ones' cost, and a note that the unpriced
 *   requests are left out (the number is a lower bound);
 * - every request priced: the cost, and no note.
 */
export function costLabel(usage: UsageLike): CostLabel {
  if (usage.requests === 0) return { text: "—", note: "no requests yet" };
  if (usage.unpricedRequests >= usage.requests) return { text: "—", note: "unpriced" };
  const text = formatCostMicros(usage.costMicros);
  if (usage.unpricedRequests > 0) {
    const count = usage.unpricedRequests;
    return { text, note: `${count} unpriced ${count === 1 ? "request" : "requests"} not included` };
  }
  return { text, note: null };
}

/** Token counts with thousands separators: `12,345`. */
export function formatTokens(count: number): string {
  return Math.round(count).toLocaleString("en-US");
}

/** `1,200 tokens`, the short form a row shows next to its cost. */
export function tokensLabel(usage: UsageLike): string {
  return `${formatTokens(usage.tokens.total)} tokens`;
}

/** `3 requests`, for the usage page. */
export function requestsLabel(usage: UsageLike): string {
  const count = usage.requests;
  return `${formatTokens(count)} ${count === 1 ? "request" : "requests"}`;
}

/** The four token counts of one rollup, for a details line: `in 1,000 · out 200 · cache read 400 · cache write 40`. */
export function tokenBreakdown(tokens: UsageTokensLike): string {
  return (
    `in ${formatTokens(tokens.input)} · out ${formatTokens(tokens.output)} · ` +
    `cache read ${formatTokens(tokens.cacheRead)} · cache write ${formatTokens(tokens.cacheWrite)}`
  );
}

/** Sum several rollups into one (the overview's total across the Sessions it lists). */
export function sumUsage(list: readonly UsageLike[]): UsageLike {
  const total: UsageLike = {
    requests: 0,
    unpricedRequests: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    costMicros: 0,
  };
  for (const entry of list) {
    total.requests += entry.requests;
    total.unpricedRequests += entry.unpricedRequests;
    total.tokens.input += entry.tokens.input;
    total.tokens.output += entry.tokens.output;
    total.tokens.cacheRead += entry.tokens.cacheRead;
    total.tokens.cacheWrite += entry.tokens.cacheWrite;
    total.tokens.total += entry.tokens.total;
    total.costMicros += entry.costMicros;
  }
  return total;
}
