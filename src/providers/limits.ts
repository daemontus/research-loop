/**
 * Provider limits: the semaphore on concurrent in-flight requests, the request
 * budget per time window, the adaptive backoff on throttling and v1's outage
 * retry policy, all behind one wrapper around a Provider's `streamSimple`.
 *
 * **Where a request waits.** The `AgentRuntime` asks the Session's pause gate
 * first (`beforeRequest`); only when that gate lets the Agent through does the
 * request reach this module. Here a request waits, in this order, for
 *  1. the pause gate again, so an Agent that was paused while it queued holds
 *     no slot (its slot is given back before it parks);
 *  2. the semaphore of the Operator's model override (when one exists) and of
 *     the Provider;
 *  3. the request budget of the same two, when one is set.
 * A request holds its slot from the moment it may go out until its stream
 * settles — success, an error, a throttle or an outage — in a `finally`, so a
 * slot cannot leak. While it waits, the Agent is `queued`.
 *
 * **Throttling.** A 429 or a usage-limit error backs off with a delay that
 * doubles with every throttle (`baseMs * 2^level`, capped, +-jitter) and
 * halves again after a successful request, so a Provider that is throttling us
 * is approached more carefully and one that is happy earns its speed back. A
 * request is retried up to `throttle.maxRetries` times, and a delay the Provider
 * asked for (`retry-after`) is honoured. An account that has run out of credit
 * is not throttled: waiting does not help, so the request fails at once.
 *
 * **Outages.** v1's outage retry policy is ported: a transient provider or
 * transport failure is retried with exponential backoff until one outage has
 * lasted `outage.budgetMs` (8 h by default), and the outage's bookkeeping is
 * cleared by any successful request. A failure that is neither throttling nor
 * a recognised transient failure (a bad request, a rejected key, a context
 * overflow, an exhausted faux script) is not retried at all: it fails the
 * request with the Provider's own message.
 *
 * Every wait here is cancellable: an abort (the Operator aborting the Session,
 * the daemon shutting down) rejects at once, clears its timer and empties its
 * queues, so nothing keeps the process alive.
 */
import { createAssistantMessageEventStream, isContextOverflow } from "@earendil-works/pi-ai";
import type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  Model,
  SimpleStreamOptions,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";

import type { OutageRetryPolicy, ProviderLimits, RequestBudget, ThrottlePolicy } from "../schema.ts";

/** The limits one Provider starts with: no concurrency cap, no budget, v1's retry policies. */
export const DEFAULT_THROTTLE: ThrottlePolicy = {
  baseMs: 1000,
  maxMs: 5 * 60 * 1000,
  // About six hours of waiting: long enough for a subscription's 5-hour usage
  // window to pass, so an unattended Session carries on by itself.
  maxRetries: 80,
  jitter: 0.2,
};
export const DEFAULT_OUTAGE: OutageRetryPolicy = {
  baseMs: 5000,
  maxMs: 15 * 60 * 1000,
  budgetMs: 8 * 60 * 60 * 1000,
  jitter: 0.2,
};

/** Limits a fresh Provider record starts with. */
export function defaultLimits(): ProviderLimits {
  return {
    concurrency: null,
    requestBudget: null,
    throttle: { ...DEFAULT_THROTTLE },
    outage: { ...DEFAULT_OUTAGE },
    perModel: {},
  };
}

/**
 * Limits of the built-in faux Provider: everything off, so a test or a demo
 * that does not ask for limits fails fast instead of waiting out a retry. A
 * test that wants the retry policies switches them on through the API, like
 * an Operator would.
 */
export function fauxLimits(): ProviderLimits {
  return {
    concurrency: null,
    requestBudget: null,
    throttle: { baseMs: 100, maxMs: 1000, maxRetries: 0, jitter: 0 },
    outage: { baseMs: 100, maxMs: 1000, budgetMs: 0, jitter: 0 },
    perModel: {},
  };
}

/** The limits that apply to one request: the Provider's, with the model's override merged in. */
export interface EffectiveLimits {
  concurrency: number | null;
  requestBudget: RequestBudget | null;
  throttle: ThrottlePolicy;
  outage: OutageRetryPolicy;
}

/** Merge the per-model override (if any) over the Provider's limits. */
export function effectiveLimits(limits: ProviderLimits, modelId: string): EffectiveLimits {
  const override = limits.perModel[modelId];
  return {
    concurrency: override?.concurrency === undefined ? limits.concurrency : override.concurrency,
    requestBudget: override?.requestBudget === undefined ? limits.requestBudget : override.requestBudget,
    throttle: { ...limits.throttle, ...(override?.throttle ?? {}) },
    outage: { ...limits.outage, ...(override?.outage ?? {}) },
  };
}

/** True when a model has its own concurrency cap or budget, so it needs its own bucket. */
export function hasOwnBucket(limits: ProviderLimits, modelId: string): boolean {
  const override = limits.perModel[modelId];
  return override !== undefined && (override.concurrency !== undefined || override.requestBudget !== undefined);
}

// ---------------------------------------------------------------------------
// Failures
// ---------------------------------------------------------------------------

/** What a failed model request means for the Factory's retry policies. */
export type FailureKind = "abort" | "throttle" | "outage" | "fatal";

/** An account without credit: no amount of waiting helps, only the Operator does. */
const NO_CREDIT_PATTERNS: RegExp[] = [
  /insufficient_quota/i,
  /insufficient (?:account )?(?:balance|credit|funds)/i,
  /available balance/i,
  /credit balance is too low/i,
  /out of budget/i,
];

/**
 * The wordings a *Provider* uses when it throttles us — matched against the
 * error text of a failed request, never the Factory's own caps (those are
 * Provider limits): HTTP 429, "too many requests", provider capacity, and the
 * usage-limit and quota errors that reset after a while (the 5-hour and
 * monthly limits of subscription and free-tier endpoints).
 */
const THROTTLE_PATTERNS: RegExp[] = [
  /(?<![a-z0-9])429(?![a-z0-9])/i,
  /too many requests/i,
  /rate.?limit/i,
  /usage.?limit/i,
  /quota/i,
  /billing/i,
  /allowance/i,
  /limit reached/i,
  /overloaded/i,
  /at capacity/i,
  /slow_down/i,
  /rate increased too quickly/i,
];

/**
 * Outages: transient provider and transport failures — 5xx, dropped streams,
 * gateway and network errors, timeouts. The wording follows pi-ai's own
 * `isRetryableAssistantError` plus v1's list; anything unrecognised is not
 * retried.
 */
const OUTAGE_PATTERNS: RegExp[] = [
  /(?<![a-z0-9])(?:500|502|503|504|520|522|524|525)(?![a-z0-9])/i,
  /internal.?error/i,
  /server.?error/i,
  /service.?(?:is.?)?(?:temporarily.?)?unavailable/i,
  /temporarily unavailable/i,
  /bad gateway/i,
  /gateway/i,
  /upstream/i,
  /provider.?returned.?(?:an.?)?.?error/i,
  /server.?busy/i,
  /high demand/i,
  /connection/i,
  /econnreset|econnaborted|econnrefused|etimedout|epipe|enotfound|eai_again/i,
  /socket/i,
  /network/i,
  /fetch failed/i,
  /timed?.?out/i,
  /timeout/i,
  /terminated/i,
  /stream (?:was )?(?:interrupted|closed|disconnected|failed)/i,
  /ended without/i,
  /request.?failed/i,
  /try again|retry your request|repeat the request later/i,
  /throttl/i,
  /temporarily/i,
  /resource.?exhausted/i,
  /cannot hold/i,
  /\(?(?:pool|table)\)? .{0,30}exhausted/i,
];

/**
 * What a failed model request means: `abort` (the Operator or the daemon
 * stopped it, never retried), `throttle` (adaptive backoff), `outage` (v1's
 * outage retry policy) or `fatal` (the Provider said no; no retry).
 */
export function classifyFailure(message: Pick<AssistantMessage, "stopReason" | "errorMessage">): FailureKind {
  if (message.stopReason === "aborted") return "abort";
  if (message.stopReason !== "error") return "fatal";
  return classifyErrorText(message.errorMessage ?? "");
}

/** The classification of a Provider's error text. */
export function classifyErrorText(text: string): FailureKind {
  if (text.trim() === "") return "fatal";
  for (const pattern of NO_CREDIT_PATTERNS) if (pattern.test(text)) return "fatal";
  for (const pattern of THROTTLE_PATTERNS) if (pattern.test(text)) return "throttle";
  for (const pattern of OUTAGE_PATTERNS) if (pattern.test(text)) return "outage";
  return "fatal";
}

/** Seconds from a "retry after N" hint in a Provider error, if the Provider gave one. */
export function retryAfterMs(text: string): number {
  const match = /retry[-_ ]?after["':\s]+(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds)?/i.exec(text);
  if (match === null) return 0;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount < 0) return 0;
  return match[2] === "ms" ? amount : amount * 1000;
}

/**
 * How long the Provider asked us to wait in its response headers
 * (`retry-after-ms`, or `retry-after` in seconds or as a date); 0 when it did not.
 */
export function retryAfterHeaderMs(headers: Record<string, string>, now = Date.now()): number {
  const header = (name: string): string | undefined =>
    Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
  const ms = Number(header("retry-after-ms") ?? Number.NaN);
  if (Number.isFinite(ms) && ms >= 0) return ms;
  const raw = header("retry-after");
  if (raw === undefined || raw.trim() === "") return 0;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(raw);
  return Number.isNaN(at) ? 0 : Math.max(0, at - now);
}

/** The longest a Provider's own `retry-after` is followed: anything longer is retried sooner. */
const MAX_RETRY_AFTER_MS = 6 * 60 * 60 * 1000;

/**
 * The delay before retry number `attempt` (0-based): `baseMs * 2^attempt`,
 * capped at `maxMs`, varied by +-`jitter`. v1's schedule, verbatim.
 */
export function backoffDelay(
  attempt: number,
  policy: { baseMs: number; maxMs: number; jitter?: number },
  random: () => number = Math.random,
): number {
  if (!(policy.baseMs > 0)) return 0;
  const raw = Math.min(policy.maxMs, policy.baseMs * 2 ** Math.min(Math.max(0, attempt), 30));
  const jitter = policy.jitter ?? 0;
  return Math.max(0, Math.round(raw * (1 + jitter * (2 * random() - 1))));
}

// ---------------------------------------------------------------------------
// Cancellable waits
// ---------------------------------------------------------------------------

/** Thrown when a wait was cancelled by an abort. */
export class WaitAbortedError extends Error {
  constructor(message = "the wait was aborted") {
    super(message);
    this.name = "WaitAbortedError";
  }
}

/**
 * Sleep `ms`, or less when `signal` aborts: the timer is cleared and the
 * promise rejects, so no timer outlives the wait.
 */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new WaitAbortedError());
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new WaitAbortedError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// ---------------------------------------------------------------------------
// The semaphore and the request budget
// ---------------------------------------------------------------------------

/** A slot of the concurrency semaphore; releasing it twice is a no-op. */
export interface Slot {
  release(): void;
}

/**
 * A FIFO counting semaphore. `limit: null` means unlimited, so no request
 * waits. Raising the limit lets waiting requests through at once.
 */
export class Semaphore {
  #limit: number | null;
  #inFlight = 0;
  #waiters: Array<{ grant: () => void; cancelled: boolean }> = [];

  constructor(limit: number | null) {
    this.#limit = limit;
  }

  get limit(): number | null {
    return this.#limit;
  }

  /** Requests in flight right now (for tests and diagnostics). */
  get inFlight(): number {
    return this.#inFlight;
  }

  /** How many requests are waiting for a slot. */
  get waiting(): number {
    return this.#waiters.filter((waiter) => !waiter.cancelled).length;
  }

  setLimit(limit: number | null): void {
    this.#limit = limit;
    this.#grantNext();
  }

  /** True when a request would have to wait right now. */
  wouldWait(): boolean {
    return this.#limit !== null && this.#inFlight >= this.#limit;
  }

  /** Take a slot: returns at once, or when one frees up, or rejects on abort. */
  async acquire(signal?: AbortSignal, onWait?: () => void): Promise<Slot> {
    if (signal?.aborted === true) throw new WaitAbortedError();
    if (this.#limit === null || this.#inFlight < this.#limit) {
      this.#inFlight += 1;
      return this.#slot();
    }
    onWait?.();
    await new Promise<void>((resolve, reject) => {
      const waiter = {
        cancelled: false,
        grant: (): void => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
      };
      const onAbort = (): void => {
        waiter.cancelled = true;
        reject(new WaitAbortedError());
      };
      this.#waiters.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    return this.#slot();
  }

  #slot(): Slot {
    let released = false;
    return {
      release: (): void => {
        if (released) return;
        released = true;
        this.#inFlight -= 1;
        this.#grantNext();
      },
    };
  }

  #grantNext(): void {
    // Grant as many waiting requests as the limit now allows: raising the
    // limit from 1 to 3 must let every queued request through at once.
    while (this.#waiters.length > 0) {
      const waiter = this.#waiters[0];
      if (waiter === undefined) return;
      if (waiter.cancelled) {
        this.#waiters.shift();
        continue;
      }
      if (this.#limit !== null && this.#inFlight >= this.#limit) return;
      this.#waiters.shift();
      this.#inFlight += 1;
      waiter.grant();
    }
  }
}

/**
 * A request budget: at most `requests` model requests in a fixed window of
 * `windowMs`. A window starts with the first request that opens it (they are
 * not aligned to the clock, so a budget of 10 per hour does not need 10
 * requests at exactly midnight). Requests beyond the budget wait for the next
 * window, cancellably.
 */
export class RequestWindow {
  #requests: number;
  #windowMs: number;
  #windowStart = 0;
  #used = 0;

  constructor(budget: RequestBudget) {
    this.#requests = budget.requests;
    this.#windowMs = budget.windowMs;
  }

  get budget(): RequestBudget {
    return { requests: this.#requests, windowMs: this.#windowMs };
  }

  /** Requests left in the current window and when it ends (for tests and diagnostics). */
  snapshot(now = Date.now()): { used: number; requests: number; windowEndsAt: number } {
    this.#roll(now);
    return { used: this.#used, requests: this.#requests, windowEndsAt: this.#windowStart + this.#windowMs };
  }

  setBudget(budget: RequestBudget): void {
    this.#requests = budget.requests;
    this.#windowMs = budget.windowMs;
  }

  #roll(now: number): void {
    if (this.#windowStart === 0 || now - this.#windowStart >= this.#windowMs) {
      this.#windowStart = now;
      this.#used = 0;
    }
  }

  /** How long a request must wait for the budget right now; 0 when one is available. */
  waitMs(now = Date.now()): number {
    this.#roll(now);
    if (this.#used < this.#requests) return 0;
    return Math.max(0, this.#windowStart + this.#windowMs - now);
  }

  /**
   * Take one request from the budget, waiting for the next window when the
   * current one is spent. The returned function cancels the reservation when
   * the request is not made after all.
   */
  async reserve(signal?: AbortSignal, onWait?: () => void): Promise<() => void> {
    for (;;) {
      if (signal?.aborted === true) throw new WaitAbortedError();
      const now = Date.now();
      this.#roll(now);
      if (this.#used < this.#requests) {
        this.#used += 1;
        const windowStart = this.#windowStart;
        return () => {
          if (this.#windowStart === windowStart && this.#used > 0) this.#used -= 1;
        };
      }
      onWait?.();
      await sleep(this.#windowStart + this.#windowMs - now, signal);
    }
  }
}

// ---------------------------------------------------------------------------
// The Provider's limiter
// ---------------------------------------------------------------------------

/** A bucket: the semaphore and the request budget of one limit level. */
class Bucket {
  semaphore: Semaphore;
  window: RequestWindow | null;

  constructor(limit: number | null, budget: RequestBudget | null) {
    this.semaphore = new Semaphore(limit);
    this.window = budget === null ? null : new RequestWindow(budget);
  }

  configure(limit: number | null, budget: RequestBudget | null): void {
    this.semaphore.setLimit(limit);
    if (budget === null) this.window = null;
    else if (this.window === null) this.window = new RequestWindow(budget);
    else this.window.setBudget(budget);
  }
}

/** One request's hold on the limits: give it back when the stream settles. */
export interface Lease {
  release(): void;
}

/** What the whole Factory gives every limiter: the log, the clock and the jitter source. */
export interface LimiterHooks {
  /** A line for the daemon log. Never carries a key. */
  log?: (line: string) => void;
  /** The delay randomiser; tests pass a constant. */
  random?: () => number;
  /** The clock; tests may replace it. */
  now?: () => number;
}

/**
 * What one Agent's request tells the limiter and hears back from it: how to
 * report that it is waiting (`queued`) and the pause gate to park at, so a
 * paused Agent holds no slot.
 */
export interface AgentHooks {
  /** True when the Agent starts waiting for a Provider limit, false when it stops. */
  onWait?: (waiting: boolean) => void;
  /** Parks a paused Session's request; holds no slot while parked. Throws when the Session stopped. */
  waitWhilePaused?: (signal: AbortSignal) => Promise<void>;
  /** True when the Session is paused right now (checked again after a wait). */
  isPaused?: () => boolean;
}

const DEFAULT_HOOKS: LimiterHooks = {};
const NO_AGENT_HOOKS: AgentHooks = {};

/**
 * The limiter of one Provider. One instance lives for the whole daemon so that
 * its semaphore, budget window and throttle/outage bookkeeping are shared by
 * every Session that uses the Provider.
 */
export class ProviderLimiter {
  readonly providerId: string;
  #limits: ProviderLimits;
  #providerBucket: Bucket;
  #modelBuckets = new Map<string, Bucket>();
  /** Adaptive backoff level: doubled by a throttle, halved by a success. */
  #throttleLevel = 0;
  /** The outage being waited out, if one is in progress. */
  #outage: { startedAt: number; attempts: number; lastAt: number } | null = null;
  #hooks: LimiterHooks;

  constructor(providerId: string, limits: ProviderLimits, hooks: LimiterHooks = DEFAULT_HOOKS) {
    this.providerId = providerId;
    this.#limits = limits;
    this.#hooks = hooks;
    this.#providerBucket = new Bucket(limits.concurrency, limits.requestBudget);
    this.#syncModelBuckets();
  }

  /** The limits as they are now (they can be edited while Sessions run). */
  get limits(): ProviderLimits {
    return this.#limits;
  }

  /**
   * The requests in flight right now, for tests and diagnostics: the
   * Provider's own concurrency bucket and each model's override bucket. A
   * Session's Agent that is paused or waiting on the event bus is in none of
   * them (ticket 25): it makes no request, so it holds no slot.
   */
  inFlight(): { provider: number; models: Record<string, number> } {
    const models: Record<string, number> = {};
    for (const [modelId, bucket] of this.#modelBuckets) models[modelId] = bucket.semaphore.inFlight;
    return { provider: this.#providerBucket.semaphore.inFlight, models };
  }

  /** The backoff level and outage state, for tests and diagnostics. */
  diagnostics(): { throttleLevel: number; outage: { startedAt: number; attempts: number } | null } {
    return {
      throttleLevel: this.#throttleLevel,
      outage:
        this.#outage === null ? null : { startedAt: this.#outage.startedAt, attempts: this.#outage.attempts },
    };
  }

  setHooks(hooks: LimiterHooks): void {
    this.#hooks = { ...this.#hooks, ...hooks };
  }

  /** One line for the daemon log. */
  log(line: string): void {
    this.#hooks.log?.(line);
  }

  /** Take new limits: later requests use them; a raised concurrency lets waiters through. */
  setLimits(limits: ProviderLimits): void {
    this.#limits = limits;
    this.#providerBucket.configure(limits.concurrency, limits.requestBudget);
    this.#syncModelBuckets();
  }

  #syncModelBuckets(): void {
    for (const modelId of Object.keys(this.#limits.perModel)) {
      if (!hasOwnBucket(this.#limits, modelId)) {
        this.#modelBuckets.delete(modelId);
        continue;
      }
      const effective = effectiveLimits(this.#limits, modelId);
      const existing = this.#modelBuckets.get(modelId);
      if (existing === undefined) {
        this.#modelBuckets.set(modelId, new Bucket(effective.concurrency, effective.requestBudget));
      } else {
        existing.configure(effective.concurrency, effective.requestBudget);
      }
    }
    for (const modelId of [...this.#modelBuckets.keys()]) {
      if (!hasOwnBucket(this.#limits, modelId)) this.#modelBuckets.delete(modelId);
    }
  }

  /** The limits that apply to one request of one model. */
  effective(modelId: string): EffectiveLimits {
    return effectiveLimits(this.#limits, modelId);
  }

  #now(): number {
    return this.#hooks.now?.() ?? Date.now();
  }

  /**
   * Take everything a request needs: the pause gate first (a paused Agent
   * holds nothing), then the model's own bucket when it has one, then the
   * Provider's. While the request waits, the Agent is reported `queued`.
   */
  async enter(modelId: string, signal: AbortSignal, agent: AgentHooks = NO_AGENT_HOOKS): Promise<Lease> {
    // A pause is only meaningful with a gate to park at: without one, checking
    // `isPaused` would spin.
    const paused = (): boolean => agent.waitWhilePaused !== undefined && agent.isPaused?.() === true;
    for (;;) {
      if (signal.aborted) throw new WaitAbortedError();
      await agent.waitWhilePaused?.(signal);
      if (signal.aborted) throw new WaitAbortedError();
      if (paused()) continue;

      const modelBucket = this.#modelBuckets.get(modelId);
      let waited = false;
      const noteWait = (): void => {
        if (waited) return;
        waited = true;
        agent.onWait?.(true);
      };
      const slots: Slot[] = [];
      let refund: (() => void) | null = null;
      try {
        if (modelBucket !== undefined) {
          slots.push(await modelBucket.semaphore.acquire(signal, noteWait));
          refund = await this.#reserve(modelBucket, signal, noteWait, refund);
        }
        slots.push(await this.#providerBucket.semaphore.acquire(signal, noteWait));
        refund = await this.#reserve(this.#providerBucket, signal, noteWait, refund);
      } catch (error) {
        if (refund !== null) refund();
        for (const slot of slots.splice(0)) slot.release();
        if (waited) agent.onWait?.(false);
        throw error;
      }
      if (paused()) {
        // The Session was paused while this request queued: give everything
        // back and park at the gate, holding no slot.
        if (refund !== null) refund();
        for (const slot of slots) slot.release();
        if (waited) agent.onWait?.(false);
        continue;
      }
      if (waited) agent.onWait?.(false);
      return {
        release: (): void => {
          for (const slot of slots) slot.release();
        },
      };
    }
  }

  async #reserve(
    bucket: Bucket,
    signal: AbortSignal,
    noteWait: () => void,
    previous: (() => void) | null,
  ): Promise<(() => void) | null> {
    if (bucket.window === null) return previous;
    const cancel = await bucket.window.reserve(signal, noteWait);
    const before = previous;
    return () => {
      cancel();
      before?.();
    };
  }

  /** A request's stream settled. `success` clears the outage and relaxes the throttle level. */
  noteResult(kind: "success" | FailureKind): void {
    if (kind === "success") {
      this.#outage = null;
      if (this.#throttleLevel > 0) this.#throttleLevel -= 1;
    }
  }

  /**
   * The delay before retrying a throttled request. The level rises with every
   * throttle, so consecutive throttles wait longer; a success lowers it again.
   */
  nextThrottleDelay(policy: ThrottlePolicy, hintMs = 0): number {
    const delay = Math.max(
      hintMs,
      backoffDelay(this.#throttleLevel, policy, this.#hooks.random ?? Math.random),
    );
    this.#throttleLevel = Math.min(this.#throttleLevel + 1, 30);
    return delay;
  }

  /**
   * The delay before retrying a request after an outage failure, or null when
   * the outage has outlasted its budget and the Factory gives up.
   */
  nextOutageDelay(policy: OutageRetryPolicy, hintMs = 0): number | null {
    if (!(policy.budgetMs > 0)) return null;
    const now = this.#now();
    // A failure long after the last one is a new outage, with a budget of its own.
    if (this.#outage !== null && now - this.#outage.lastAt > policy.budgetMs) this.#outage = null;
    if (this.#outage === null) this.#outage = { startedAt: now, attempts: 0, lastAt: now };
    this.#outage.lastAt = now;
    const elapsed = now - this.#outage.startedAt;
    const left = policy.budgetMs - elapsed;
    if (left <= 0) return null;
    const delay = Math.min(
      left,
      Math.max(hintMs, backoffDelay(this.#outage.attempts, policy, this.#hooks.random ?? Math.random)),
    );
    this.#outage.attempts += 1;
    return delay;
  }

  /**
   * The Factory gave up on an outage. What comes next (the Operator resumed the
   * Session, say) starts with a full budget instead of failing at once.
   */
  endOutage(): void {
    this.#outage = null;
  }

  /** How long this outage has lasted and how many retries it has had. */
  outageStatus(): { elapsedMs: number; attempts: number } {
    if (this.#outage === null) return { elapsedMs: 0, attempts: 0 };
    return { elapsedMs: this.#now() - this.#outage.startedAt, attempts: this.#outage.attempts };
  }
}

/** The limiters of every Provider, shared by all Sessions of the daemon. */
export class ProviderLimiters {
  #limiters = new Map<string, ProviderLimiter>();
  #hooks: LimiterHooks;

  constructor(hooks: LimiterHooks = DEFAULT_HOOKS) {
    this.#hooks = hooks;
  }

  setHooks(hooks: LimiterHooks): void {
    this.#hooks = { ...this.#hooks, ...hooks };
    for (const limiter of this.#limiters.values()) limiter.setHooks(this.#hooks);
  }

  /** The limiter of one Provider, created on first use, with its current limits. */
  for(providerId: string, limits: ProviderLimits): ProviderLimiter {
    let limiter = this.#limiters.get(providerId);
    if (limiter === undefined) {
      limiter = new ProviderLimiter(providerId, limits, this.#hooks);
      this.#limiters.set(providerId, limiter);
      return limiter;
    }
    limiter.setLimits(limits);
    return limiter;
  }

  /** Forget a Provider's limiter (it was deleted). */
  remove(providerId: string): void {
    this.#limiters.delete(providerId);
  }

  has(providerId: string): boolean {
    return this.#limiters.has(providerId);
  }
}

// ---------------------------------------------------------------------------
// The stream wrapper
// ---------------------------------------------------------------------------

/** Options of the limits wrapper around one Provider's `streamSimple`. */
export interface LimitedStreamOptions {
  limiter: ProviderLimiter;
  /** The model id, for the per-model override and for log lines. */
  modelId: string;
  /** The Provider's own streaming function. */
  underlying: StreamFn;
  /** The Agent's side of the limiter: `queued` reporting and the pause gate. */
  agent?: AgentHooks;
}

/** The aborted message a cancelled wait produces, so the loop ends as `aborted`. */
function abortedMessage(model: Model<Api>, error: unknown): AssistantMessage {
  return blankMessage(model, "aborted", error);
}

/** A failed message for a transport error the Provider threw instead of streaming. */
function thrownMessage(model: Model<Api>, error: unknown): AssistantMessage {
  return blankMessage(model, "error", error);
}

function blankMessage(
  model: Model<Api>,
  stopReason: "aborted" | "error",
  error: unknown,
): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    errorMessage: error instanceof Error ? error.message : String(error),
    timestamp: Date.now(),
  };
}

function durationLabel(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds >= 3600) return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
  if (seconds >= 60) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${seconds}s`;
}

/**
 * Wrap a Provider's `streamSimple` in its limits: one model request, retried
 * according to the Provider's throttle and outage policies, holding a slot and
 * a budget reservation for exactly as long as its stream is in flight.
 *
 * A failed attempt whose stream had not yet delivered any content is not
 * forwarded at all — the Agent loop never learns of it — so a retried request
 * is invisible in the conversation and leaves no half turn in the transcript.
 */
export function limitedStream(options: LimitedStreamOptions): StreamFn {
  const { limiter, underlying } = options;
  const agent = options.agent ?? NO_AGENT_HOOKS;

  return ((model: Model<Api>, context: TranscriptContext, streamOptions?: SimpleStreamOptions) => {
    const out: AssistantMessageEventStream = createAssistantMessageEventStream();
    const signal = streamOptions?.signal ?? new AbortController().signal;
    let ended = false;

    const finish = (event: AssistantMessageEvent, message: AssistantMessage): void => {
      if (ended) return;
      ended = true;
      out.push(event);
      out.end(message);
    };

    const pump = async (): Promise<void> => {
      let throttleRetries = 0;
      for (;;) {
        let lease: Lease;
        try {
          lease = await limiter.enter(options.modelId, signal, agent);
        } catch (error) {
          finish({ type: "error", reason: "aborted", error: abortedMessage(model, error) }, abortedMessage(model, error));
          return;
        }

        let failure: AssistantMessage | null = null;
        let terminal: "done" | "error" | null = null;
        let committed = false;
        let askedToWaitMs = 0;
        try {
          const inner = await underlying(model, context, {
            ...streamOptions,
            onResponse: async (response, respondingModel) => {
              askedToWaitMs = Math.min(retryAfterHeaderMs(response.headers), MAX_RETRY_AFTER_MS);
              await streamOptions?.onResponse?.(response, respondingModel);
            },
          });
          const held: AssistantMessageEvent[] = [];
          for await (const event of inner) {
            if (!committed) {
              if (event.type === "error") {
                failure = event.error;
                break;
              }
              if (event.type === "start") {
                held.push(event);
                continue;
              }
              committed = true;
              for (const heldEvent of held.splice(0)) out.push(heldEvent);
            }
            out.push(event);
            if (event.type === "done" || event.type === "error") {
              terminal = event.type;
              break;
            }
          }
        } catch (error) {
          if (!committed) failure = thrownMessage(model, error);
        } finally {
          // The slot goes back the moment the stream settled, whatever happened.
          lease.release();
        }

        if (terminal === "done") {
          limiter.noteResult("success");
          ended = true;
          out.end();
          return;
        }
        if (terminal === "error") {
          // Content had already gone out, so this failure is the answer.
          ended = true;
          out.end();
          return;
        }
        if (failure === null) {
          failure = thrownMessage(model, new Error("the model stream ended without a response"));
        }

        // A request too big for the model fails the same way every time, though
        // some Providers word it like an outage: the runtime has to shrink it.
        const kind = isContextOverflow(failure) ? "fatal" : classifyFailure(failure);
        const text = failure.errorMessage ?? "unknown error";
        const effective = limiter.effective(options.modelId);
        const name = `${limiter.providerId}/${options.modelId}`;

        if (kind === "abort" || signal.aborted) {
          const aborted = abortedMessage(model, text);
          finish({ type: "error", reason: "aborted", error: aborted }, aborted);
          return;
        }

        let delay: number | null = null;
        if (kind === "throttle" && throttleRetries < effective.throttle.maxRetries) {
          delay = limiter.nextThrottleDelay(effective.throttle, Math.max(askedToWaitMs, retryAfterMs(text)));
          limiter.log(
            `provider ${name}: throttled (${text}); retry ${throttleRetries + 1} of ${effective.throttle.maxRetries} ` +
              `in ${delay} ms`,
          );
        } else if (kind === "outage") {
          delay = limiter.nextOutageDelay(effective.outage, Math.max(askedToWaitMs, retryAfterMs(text)));
          const status = limiter.outageStatus();
          if (delay === null) {
            limiter.log(
              `provider ${name}: giving up after ${status.attempts} retries over ${durationLabel(status.elapsedMs)} ` +
                `(outage retry budget ${durationLabel(effective.outage.budgetMs)}): ${text}`,
            );
            limiter.endOutage();
          } else {
            limiter.log(
              `provider ${name}: ${text}; retrying in ${delay} ms (${status.attempts} retries, ` +
                `${durationLabel(Math.max(0, effective.outage.budgetMs - status.elapsedMs))} of the outage budget left)`,
            );
          }
        } else if (kind === "throttle") {
          limiter.log(`provider ${name}: still throttled (${text}) after ${throttleRetries} retries; giving up`);
        }

        if (delay !== null) {
          if (kind === "throttle") throttleRetries += 1;
          try {
            agent.onWait?.(true);
            await sleep(delay, signal);
          } catch {
            // Aborted while backing off: the request is over, not retried.
            const aborted = abortedMessage(model, new Error("the model request was aborted while backing off"));
            agent.onWait?.(false);
            finish({ type: "error", reason: "aborted", error: aborted }, aborted);
            return;
          }
          agent.onWait?.(false);
          continue;
        }

        finish({ type: "error", reason: "error", error: failure }, failure);
        return;
      }
    };

    void pump().catch((error: unknown) => {
      // The pump must always end the stream, or the Agent loop would hang.
      const message = thrownMessage(model, error);
      finish({ type: "error", reason: "error", error: message }, message);
    });

    return out;
  }) as StreamFn;
}
