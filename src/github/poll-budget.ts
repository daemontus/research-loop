/**
 * How long the poller waits: after a rate limit, after a refused token, and
 * between ordinary cycles so that the rate-limit budget lasts.
 */
import { GitHubApiError, type GitHubRateLimit } from "./api.ts";

/** The default poll interval: one cycle a minute (SPEC, GitHub: Events). */
export const POLL_INTERVAL_MS = 60_000;

/** The shortest delay a cycle may ask for (a rate-limit reset that is due now). */
export const MIN_POLL_INTERVAL_MS = 1_000;

/** The longest delay a rate-limit backoff may ask for. */
export const MAX_BACKOFF_MS = 60 * 60 * 1000;

/** A little air after a rate-limit reset, so the first request is not early. */
export const RATE_LIMIT_MARGIN_MS = 1_000;

/** The longest wait after a refused token: a corrected one is a new token, and is tried at once. */
export const MAX_AUTH_BACKOFF_MS = 15 * 60_000;

/** The part of the remaining budget the poller may spend: Agents use `gh` with the same token. */
export const POLL_BUDGET_SHARE = 0.5;

/** Did GitHub refuse this request because of a rate limit (the primary or a secondary one)? */
export function isRateLimited(error: GitHubApiError): boolean {
  return rateLimitBackoffMs(error, 0) !== null;
}

/**
 * How long to wait after a failed request that GitHub rate-limited, or null
 * when the failure was not a rate limit.
 *
 * - `retry-after` (seconds or an HTTP date) wins when the response carried it;
 * - otherwise a `x-ratelimit-remaining: 0` waits until `x-ratelimit-reset`
 *   (epoch seconds) plus a small margin;
 * - a 429 or a 403 that says it is a rate limit with no headers waits a minute.
 *
 * Everything else — a 401, a 404, a 403 that is a permission problem — is not a
 * rate limit.
 */
export function rateLimitBackoffMs(error: GitHubApiError, now: number = Date.now()): number | null {
  if (error.status !== 403 && error.status !== 429) return null;
  const limit = error.rateLimit;
  if (limit !== null) {
    if (limit.retryAfterMs !== null) return Math.max(0, limit.retryAfterMs);
    if (limit.remaining === 0) {
      if (limit.resetAt !== null) {
        const untilReset = Date.parse(limit.resetAt) - now;
        return Math.max(0, untilReset) + RATE_LIMIT_MARGIN_MS;
      }
      return POLL_INTERVAL_MS;
    }
  }
  // No headers: a 429 is a rate limit, a 403 is one only when GitHub says so.
  if (error.status === 429) return POLL_INTERVAL_MS;
  return /rate limit/i.test(`${error.message} ${error.body}`) ? POLL_INTERVAL_MS : null;
}

/**
 * The delay until the next cycle: `intervalMs`, or longer when cycles that
 * cost `cost` requests each would spend more than the poller's share of what
 * is left before the window resets.
 */
export function spreadDelayMs(
  limit: GitHubRateLimit | null,
  cost: number,
  now: number,
  intervalMs: number,
): number {
  if (limit === null || limit.remaining === null || limit.resetAt === null || cost <= 0) return intervalMs;
  const untilReset = Date.parse(limit.resetAt) - now;
  if (!Number.isFinite(untilReset) || untilReset <= 0) return intervalMs;
  const cycles = Math.floor((limit.remaining * POLL_BUDGET_SHARE) / cost);
  if (cycles < 1) return Math.max(intervalMs, untilReset + RATE_LIMIT_MARGIN_MS);
  return Math.max(intervalMs, Math.ceil(untilReset / cycles));
}

/** The delay after the `failures`th refusal in a row of one token. */
export function authBackoffMs(failures: number, intervalMs: number): number {
  return Math.min(Math.max(intervalMs, MAX_AUTH_BACKOFF_MS), intervalMs * 2 ** Math.max(0, failures - 1));
}
