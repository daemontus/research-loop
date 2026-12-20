/**
 * Usage and the cost estimate (ticket 13).
 *
 * Every model request a Session finalizes reports what it used: input tokens,
 * output tokens, cache-read tokens and cache-write tokens. The Factory records
 * those counts with the request, takes the model's price **at that moment**
 * (the catalog's price, or the Operator's Override in the model's metadata —
 * see `ModelPricing` in `src/schema.ts`) and stores the estimated cost with
 * the record. Rollups (per Agent, Session, Provider and day) are sums of the
 * stored costs, so a later price change never rewrites history: it applies to
 * the requests made after it.
 *
 * ## The formula
 *
 * Prices are in US dollars per **million** tokens. So for one request:
 *
 *     cost_usd    = (input * input_price + output * output_price
 *                    + cacheRead * cacheRead_price + cacheWrite * cacheWrite_price) / 1_000_000
 *     cost_micros = input * input_price + output * output_price
 *                   + cacheRead * cacheRead_price + cacheWrite * cacheWrite_price
 *
 * A micro-USD (1 µUSD) is one millionth of a dollar, so the multiplication by
 * one million cancels the division: `costMicros` is the sum of each token
 * count times its price, rounded to the nearest micro-USD, halves away from
 * zero. The arithmetic is exact — the prices are read as the decimal numbers
 * they are written as, and summed as integer fractions with `BigInt` — so the
 * stored cost has no floating-point drift, and a rollup (a sum of integers) is
 * exact by construction.
 *
 * ## Prices that are missing
 *
 * - A model with **no price** (`ModelMetadata.cost` is `null`, which is what a
 *   model the Operator never priced and the catalog knows nothing about looks
 *   like) is **unpriced**: the request is recorded with its tokens and no cost
 *   (`costMicros` null), and is counted as an unpriced request in every
 *   rollup. Nothing is guessed for it.
 * - A model whose price record exists but whose **cache price is 0** is
 *   charged its **input price** for those tokens: a zero cache rate in a
 *   catalog means "this Provider does not publish one", not "cache tokens are
 *   free", and pi-ai's own cost calculation falls back the same way for cache
 *   writes. The rates actually applied are stored with the request
 *   (`effectiveRates`), so a row always explains its own cost.
 * - A price record whose four rates are all 0 is a **free** model: its
 *   requests are priced, and cost 0.
 *
 * ## What is not used
 *
 * pi-ai's models also carry a `usage.cost` (the Provider's own estimate, or
 * what a Provider reported it billed). The Factory does not use it: the
 * estimate recorded here is always computed from the price stored with the
 * model, so the Operator's prices are what the Dashboard shows. A Provider
 * that reports its own billed cost is a possible refinement for a later
 * ticket. Anthropic's 1-hour cache writes (`usage.cacheWrite1h`) are charged
 * at the cache-write rate like any other cache write.
 */
import type { ModelPricing, UsageTokens, UsageTotals } from "../schema.ts";

/** How many micro-USD make one US dollar. */
export const MICROS_PER_USD = 1_000_000;

/** The four token counts one model request reported. */
export interface TokenCounts {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** No tokens at all. */
export const NO_TOKENS: TokenCounts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** The sum of the four token counts. */
export function tokenTotal(counts: TokenCounts): number {
  return counts.input + counts.output + counts.cacheRead + counts.cacheWrite;
}

/**
 * Read the token counts out of the `usage` of a pi-ai `AssistantMessage`.
 * Returns null when there is no usage object at all; a missing or nonsensical
 * field counts as 0, and token counts are whole numbers.
 */
export function tokenCountsOf(usage: unknown): TokenCounts | null {
  if (typeof usage !== "object" || usage === null || Array.isArray(usage)) return null;
  const record = usage as Record<string, unknown>;
  const count = (value: unknown): number => {
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
    return Math.floor(value);
  };
  return {
    input: count(record.input),
    output: count(record.output),
    cacheRead: count(record.cacheRead),
    cacheWrite: count(record.cacheWrite),
  };
}

/** Token counts as the API reports them. */
export function usageTokensOf(counts: TokenCounts): UsageTokens {
  return {
    input: counts.input,
    output: counts.output,
    cacheRead: counts.cacheRead,
    cacheWrite: counts.cacheWrite,
    total: tokenTotal(counts),
  };
}

/** An empty rollup: no requests, no tokens, no cost. */
export function emptyUsageTotals(): UsageTotals {
  return { requests: 0, unpricedRequests: 0, tokens: usageTokensOf(NO_TOKENS), costMicros: 0 };
}

/**
 * The rates actually applied to one request: the model's price, with a zero
 * cache rate replaced by the input rate (see "Prices that are missing" above).
 */
export function effectiveRates(price: ModelPricing): ModelPricing {
  return {
    input: price.input,
    output: price.output,
    cacheRead: price.cacheRead > 0 ? price.cacheRead : price.input,
    cacheWrite: price.cacheWrite > 0 ? price.cacheWrite : price.input,
  };
}

/** An exact non-negative decimal: `units / 10^scale`. */
interface Decimal {
  units: bigint;
  scale: number;
}

const DECIMAL_PATTERN = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i;

/** Read a non-negative finite number as the decimal it is written as. */
function decimalOf(value: number): Decimal {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`a price must be a non-negative number (got ${String(value)})`);
  }
  const text = String(value);
  const match = DECIMAL_PATTERN.exec(text);
  if (match === null) throw new Error(`cannot read the price ${text} as a decimal`);
  const whole = match[1] ?? "0";
  const fraction = match[2] ?? "";
  const exponent = match[3] === undefined ? 0 : Number.parseInt(match[3], 10);
  const units = BigInt(`${whole}${fraction}`);
  const scale = fraction.length - exponent;
  if (scale < 0) return { units: units * 10n ** BigInt(-scale), scale: 0 };
  return { units, scale };
}

/**
 * The estimated cost of one request in micro-USD: `Σ tokens × price`, rounded
 * to the nearest micro-USD (halves away from zero). Exact: the prices are
 * handled as decimals, never as floating point.
 */
export function estimateCostMicros(counts: TokenCounts, rates: ModelPricing): number {
  const terms: Array<{ tokens: number; rate: Decimal }> = [
    { tokens: counts.input, rate: decimalOf(rates.input) },
    { tokens: counts.output, rate: decimalOf(rates.output) },
    { tokens: counts.cacheRead, rate: decimalOf(rates.cacheRead) },
    { tokens: counts.cacheWrite, rate: decimalOf(rates.cacheWrite) },
  ];
  let scale = 0;
  for (const term of terms) scale = Math.max(scale, term.rate.scale);
  let numerator = 0n;
  for (const term of terms) {
    const factor = 10n ** BigInt(scale - term.rate.scale);
    numerator += BigInt(term.tokens) * term.rate.units * factor;
  }
  const denominator = 10n ** BigInt(scale);
  // Round half away from zero: floor((2 * numerator + denominator) / (2 * denominator)).
  const rounded = (numerator * 2n + denominator) / (2n * denominator);
  const micros = Number(rounded);
  if (!Number.isSafeInteger(micros)) throw new Error(`the cost ${String(rounded)} micro-USD is out of range`);
  return micros;
}

/** The UTC day of an ISO timestamp: `YYYY-MM-DD`. Days run 00:00:00Z to 24:00:00Z. */
export function utcDayOf(at: string): string {
  const parsed = new Date(at);
  if (Number.isNaN(parsed.getTime())) throw new Error(`not a timestamp: ${JSON.stringify(at)}`);
  return parsed.toISOString().slice(0, 10);
}

/** Add one request's stored cost and tokens to a rollup (used by tests and the CLI). */
export function addToUsageTotals(
  totals: UsageTotals,
  counts: TokenCounts,
  costMicros: number | null,
): UsageTotals {
  return {
    requests: totals.requests + 1,
    unpricedRequests: totals.unpricedRequests + (costMicros === null ? 1 : 0),
    tokens: {
      input: totals.tokens.input + counts.input,
      output: totals.tokens.output + counts.output,
      cacheRead: totals.tokens.cacheRead + counts.cacheRead,
      cacheWrite: totals.tokens.cacheWrite + counts.cacheWrite,
      total: totals.tokens.total + tokenTotal(counts),
    },
    costMicros: totals.costMicros + (costMicros ?? 0),
  };
}
