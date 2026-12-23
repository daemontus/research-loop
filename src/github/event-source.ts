/**
 * GitHub events (ticket 31): where the Factory hears about a watched pull
 * request or issue changing, and the **polling** implementation of that seam.
 *
 * The interface is one method pair — `start(listener)` / `stop()` — so that a
 * later GitHub App with webhooks can be a second implementation of the same
 * seam (ADR-0004). v2 implements **polling**: every 60 s by default the poller
 * asks the notifications API what is new, and for a watched resource with
 * activity it reads the resource itself and the events, comments, reviews and
 * check runs APIs through the one `GitHubApiClient` (ticket 30's seam), and
 * turns what is new since the last cycle into `GitHubEvent`s.
 *
 * **What a wake is about.** The poller says only *what happened*: the kind, the
 * id that makes it unique, who wrote it and the text. Whether that text is
 * **trusted** (the author is on the Session's Project's Allowlist) is the
 * Factory's decision, not the poller's, and so is the wording the Agent reads.
 *
 * **Rate limits.** Every response's rate-limit headers are read (ticket 31's
 * `GitHubRateLimit`): a 403/429 that is a rate limit backs the poller off
 * until the window resets (or `retry-after`), and a window that is running low
 * stretches the interval so what is left lasts until the reset. Nothing is
 * lost by a backoff: the next cycle polls from the same cursors.
 *
 * **The seam a test drives.** The clock and the sleep are injected, and
 * `pollOnce(listener)` runs one cycle on its own, so the polling tests replay
 * recorded API responses with no real time and no network.
 */
import type { BindingKind, BindingState } from "../schema.ts";
import {
  GitHubApiError,
  issueUrlOf,
  pullUrlOf,
  type GitHubApiClient,
  type GitHubComment,
  type GitHubNotification,
  type GitHubRateLimit,
} from "./api.ts";
import { mentionsBot } from "./mention.ts";

/** The default poll interval: one cycle a minute (SPEC, GitHub: Events). */
export const POLL_INTERVAL_MS = 60_000;

/** The shortest delay a cycle may ask for (a rate-limit reset that is due now). */
export const MIN_POLL_INTERVAL_MS = 1_000;

/** The longest delay a rate-limit backoff may ask for. */
export const MAX_BACKOFF_MS = 60 * 60 * 1000;

/** A little air after a rate-limit reset, so the first request is not early. */
export const RATE_LIMIT_MARGIN_MS = 1_000;

/** What happened on a **bound** pull request or issue (ticket 31). */
export type BindingEventKind = "comment" | "review_comment" | "review" | "ci" | "merged" | "closed";

/** One thing that happened on a bound pull request or issue (ticket 31). */
export interface BindingGitHubEvent {
  kind: BindingEventKind;
  /**
   * The event's own identity, unique per thing that happened (`comment:123`,
   * `review:9`, `ci:<sha>:failure`, `merged`): a wake is deduplicated by it, so
   * the same event can never wake an Agent twice.
   */
  id: string;
  /** The Binding the event is about. */
  bindingId: string;
  sessionId: string;
  /** The Agent key of the Binding (`worker`, `sa-1.worker`). */
  agent: string;
  owner: string;
  repo: string;
  number: number;
  /** The pull request's or issue's web URL. */
  url: string;
  /** The GitHub login who wrote the comment or review; null for CI and state changes. */
  actor: string | null;
  /** The comment's or review's text; null when there is none. */
  body: string | null;
  /** A review's state (`APPROVED`, `CHANGES_REQUESTED`, `COMMENTED`); null otherwise. */
  reviewState: string | null;
  /** A check run's overall status and conclusion for a `ci` event. */
  ciStatus: string | null;
  ciConclusion: string | null;
  /** When GitHub says it happened (ISO), when it says. */
  at: string | null;
}

/**
 * A **mention** of the bot (ticket 34): a comment on an issue or pull request
 * whose text names the bot's login.
 *
 * It is deliberately **not** shaped like a Binding event: a mention on an issue
 * with no Binding has no Binding, no Session and no Agent yet, and filling
 * those fields with something invented would be a lie. What it carries is what
 * the comment is — the repository, the resource, the comment's own id (which is
 * what makes a mention unique and a reply idempotent), who wrote it and its
 * text — and what the Factory does with it is its own decision.
 */
export interface MentionGitHubEvent {
  kind: "mention";
  /** `mention:<comment id>`: unique per comment, so one comment is one mention. */
  id: string;
  owner: string;
  repo: string;
  number: number;
  /** The issue's or pull request's web URL. */
  url: string;
  /** The GitHub login who wrote the comment; null when GitHub named none. */
  actor: string | null;
  /** The comment's text. */
  body: string;
  /** When GitHub says the comment was written (ISO), when it says. */
  at: string | null;
  /** The GitHub comment's id: the record a reply is deduplicated by. */
  commentId: number;
  /** Whether the mentioned resource is an issue or a pull request. */
  resourceKind: "issue" | "pr";
  /**
   * Whether the mention is in the issue's (or pull request's) conversation —
   * an issue comment — or in an **inline review comment** of a pull request.
   * It is what keeps an inline review comment's own identity: an untrusted one
   * reaches its Agent worded as an inline review comment and keyed by
   * `review_comment:<id>`, exactly as ticket 31's Binding event would.
   */
  commentKind: "issue" | "review";
}

/** One GitHub event: a bound resource's activity, or a mention of the bot. */
export type GitHubEvent = BindingGitHubEvent | MentionGitHubEvent;

/** A listener the events are delivered to; it must not throw. */
export type GitHubEventListener = (event: GitHubEvent) => void;

/**
 * Where the Factory's GitHub events come from (ticket 31): the notifications
 * and events APIs polled today; a GitHub App with webhooks would be a second
 * implementation of this same interface.
 */
export interface EventSource {
  /** A short name for the daemon log: `polling` or `fake`. */
  readonly name: string;
  /** Start delivering events to `listener`. */
  start(listener: GitHubEventListener): void | Promise<void>;
  /** Stop delivering events; resolves once a cycle in flight is over. */
  stop(): Promise<void> | void;
}

/** One Binding, as the poller needs it (a `Binding` row, minus what it does not read). */
export interface WatchTarget {
  bindingId: string;
  sessionId: string;
  agent: string;
  owner: string;
  repo: string;
  kind: BindingKind;
  number: number;
  url: string;
}

/**
 * A Project repository the poller reads for **mentions** of the bot (ticket
 * 34): the repository, the bot's login for it (the login of the Git identity
 * the Project names — that is the handle a mention has to name) and that
 * identity's token, because the notifications API is the authenticated user's
 * own.
 *
 * A mention on an issue with **no Binding** has nothing else to bring it in:
 * the poller's Binding targets are Bindings, and an unbound issue has none, so
 * mentions are read from the notifications API's own subjects (a comment that
 * mentions the bot notifies it) and their issue comments (and, for a pull
 * request, its inline review comments). A mention that does name a bound
 * resource arrives twice — as the Binding's `comment` event and as a `mention`
 * event — and the Factory's claim on the comment's id is what makes that
 * idempotent (`src/sessions/manager.ts`, `#onMentionEvent`).
 */
export interface MentionSource {
  owner: string;
  repo: string;
  /** The bot's login for this repository: the Project's Git identity login, without the `@`. */
  login: string;
  /** That identity's token (the notifications API is the authenticated user's). */
  token: string;
}

/** What one poll of a watched resource found. */
export interface WatchObservation {
  /** `open`, `merged` or `closed`. */
  state: BindingState;
  /** True while a pull request is a draft (always false for an issue). */
  draft: boolean;
  title: string;
}

/** What one poll cycle came to. */
export interface PollResult {
  /** How long the poller should wait before the next cycle. */
  delayMs: number;
  /** How many events the cycle delivered. */
  events: number;
  /** True when the cycle backed off because GitHub rate-limited it. */
  rateLimited: boolean;
}

/** Options for the polling `EventSource`. */
export interface PollingEventSourceOptions {
  /** The Bindings that exist now: read at the start of every cycle. */
  targets: () => readonly WatchTarget[];
  /** The GitHub REST client (its base URL is injected, like every GitHub call). */
  github: GitHubApiClient;
  /** The identity token for one target's Session, or null when it has none (the target is skipped). */
  tokenFor: (target: WatchTarget) => string | null;
  /**
   * Called with what a poll of a watched resource observed (its state, whether
   * a pull request is a draft, its title), whether or not anything woke an
   * Agent: the Factory raises the "pull request ready for review" notification
   * from it (ticket 31) and refreshes the Binding's title.
   */
  observe?: (target: WatchTarget, observation: WatchObservation) => void;
  /**
   * The Bot repositories whose mentions the poller reads (ticket 34): the
   * Projects' repositories with the bot's login and token for each. Absent
   * means no mention is ever read (a test that only drives Binding events).
   */
  mentions?: () => readonly MentionSource[];
  /** How often a cycle runs when nothing is rate-limited (default `POLL_INTERVAL_MS`). */
  intervalMs?: number;
  minIntervalMs?: number;
  maxBackoffMs?: number;
  /** The clock in milliseconds (default `Date.now`); a test injects a fake one. */
  clock?: () => number;
  /** Where the poller waits between cycles (default a real, `unref`'d timer). */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  log?: (line: string) => void;
}

/** What the poller remembers about one Binding between cycles. */
interface TargetState {
  seeded: boolean;
  /** The highest comment id seen (issue comments and review comments share GitHub's id space). */
  lastCommentId: number;
  lastReviewId: number;
  lastEventId: number;
  /** `open`, `merged` or `closed`, as last observed. */
  state: string;
  headSha: string;
  /** The last CI state delivered: `<sha>:<status>:<conclusion>`. */
  ciKey: string | null;
}

function newTargetState(): TargetState {
  return { seeded: false, lastCommentId: 0, lastReviewId: 0, lastEventId: 0, state: "open", headSha: "", ciKey: null };
}

/** The default sleep: a real timer that never keeps the process alive and gives up when aborted. */
function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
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
 * backoff: the poller logs it and retries at its ordinary interval.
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

/** The share of the remaining rate-limit budget under which the poller slows down. */
const LOW_REMAINING_FRACTION = 0.1;

/**
 * The delay the rate-limit headers ask for: `intervalMs` while the budget is
 * comfortable, and — when a tenth of it or less is left — the time it would
 * take to spend what remains, one request per cycle, until the window resets.
 */
export function adaptiveDelayMs(
  limit: GitHubRateLimit | null,
  now: number,
  intervalMs: number,
): number {
  if (limit === null) return intervalMs;
  if (limit.limit === null || limit.remaining === null || limit.resetAt === null) return intervalMs;
  if (limit.limit <= 0 || limit.remaining <= 0) return intervalMs;
  const untilReset = Date.parse(limit.resetAt) - now;
  if (!Number.isFinite(untilReset) || untilReset <= 0) return intervalMs;
  const floor = Math.max(1, Math.floor(limit.limit * LOW_REMAINING_FRACTION));
  if (limit.remaining > floor) return intervalMs;
  return Math.max(intervalMs, Math.ceil(untilReset / limit.remaining));
}

/** The `(owner, repo, number)` a notification's subject names, or null when it names none. */
function notificationResource(
  notification: GitHubNotification,
): { owner: string; repo: string; number: number } | null {
  const url = notification.subjectUrl;
  const match = /(?:api\.github\.com)?\/repos\/([^/]+)\/([^/]+)\/(?:pulls|issues)\/(\d+)/.exec(url);
  if (match === null) return null;
  return {
    owner: decodeURIComponent(match[1] as string),
    repo: decodeURIComponent(match[2] as string),
    number: Number.parseInt(match[3] as string, 10),
  };
}

/** The comment event of one GitHub comment. */
function commentEvent(
  target: WatchTarget,
  kind: "comment" | "review_comment",
  comment: GitHubComment,
): BindingGitHubEvent {
  return {
    kind,
    id: `${kind}:${comment.id}`,
    bindingId: target.bindingId,
    sessionId: target.sessionId,
    agent: target.agent,
    owner: target.owner,
    repo: target.repo,
    number: target.number,
    url: target.url,
    actor: comment.author === "" ? null : comment.author,
    body: comment.body,
    reviewState: null,
    ciStatus: null,
    ciConclusion: null,
    at: comment.createdAt ?? comment.updatedAt,
  };
}

/** The poller: the v2 implementation of `EventSource` (ticket 31). */
export class PollingEventSource implements EventSource {
  readonly name = "polling";
  #targets: () => readonly WatchTarget[];
  #github: GitHubApiClient;
  #tokenFor: (target: WatchTarget) => string | null;
  #observe: ((target: WatchTarget, observation: WatchObservation) => void) | null;
  #mentions: (() => readonly MentionSource[]) | null;
  #intervalMs: number;
  #minIntervalMs: number;
  #maxBackoffMs: number;
  #clock: () => number;
  #sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  #log: (line: string) => void;
  #states = new Map<string, TargetState>();
  /** What the mention sweep remembers per mentioned resource: its newest comment id. */
  #mentionStates = new Map<string, { seeded: boolean; lastCommentId: number }>();
  /**
   * The clock reading of the mention sweep's **first** cycle (milliseconds):
   * a comment written before it was there before the Factory looked for
   * mentions, and is never a mention; a comment written after it is one — the
   * comment whose `@mention` produced the notification included.
   */
  #mentionSince: number | null = null;
  /**
   * The newest notification `updated_at` seen **per identity token**: the
   * `since` of that token's next notifications call. One map per token, so two
   * identities polled by one Factory never advance each other's cursor.
   */
  #since = new Map<string, string>();
  /** The most restrictive rate-limit budget the current cycle has seen. */
  #lowest: GitHubRateLimit | null = null;
  #stopped = true;
  #controller: AbortController | null = null;
  #loop: Promise<void> | null = null;

  constructor(options: PollingEventSourceOptions) {
    this.#targets = options.targets;
    this.#github = options.github;
    this.#tokenFor = options.tokenFor;
    this.#observe = options.observe ?? null;
    this.#mentions = options.mentions ?? null;
    this.#intervalMs = options.intervalMs ?? POLL_INTERVAL_MS;
    this.#minIntervalMs = options.minIntervalMs ?? MIN_POLL_INTERVAL_MS;
    this.#maxBackoffMs = options.maxBackoffMs ?? MAX_BACKOFF_MS;
    this.#clock = options.clock ?? ((): number => Date.now());
    this.#sleep = options.sleep ?? defaultSleep;
    this.#log = options.log ?? (() => {});
  }

  /** The poll interval the poller was built with. */
  get intervalMs(): number {
    return this.#intervalMs;
  }

  /** Start polling every `intervalMs` (sooner after a rate limit); resolves at once. */
  start(listener: GitHubEventListener): void {
    if (this.#loop !== null) return;
    this.#stopped = false;
    this.#controller = new AbortController();
    this.#loop = this.#run(listener);
  }

  /** Stop polling and wait for a cycle in flight to finish. */
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#controller?.abort();
    const loop = this.#loop;
    this.#loop = null;
    if (loop !== null) await loop;
    this.#controller = null;
  }

  async #run(listener: GitHubEventListener): Promise<void> {
    while (!this.#stopped) {
      let delayMs = this.#intervalMs;
      try {
        const result = await this.pollOnce(listener);
        delayMs = result.delayMs;
      } catch (error) {
        this.#log(`github events: the poll cycle failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (this.#stopped) break;
      await this.#sleep(delayMs, this.#controller?.signal);
    }
  }

  /**
   * One poll cycle — the unit a test drives: read the targets, ask the
   * notifications API what is new, read the watched resources that have
   * activity, deliver what is new since the last cycle, and say how long to
   * wait before the next one.
   */
  async pollOnce(listener: GitHubEventListener): Promise<PollResult> {
    const targets = this.#targets();
    // One notifications call per identity token: notifications are the
    // authenticated user's own. A token may bring Binding targets, mention
    // sources (ticket 34) or both.
    const groups = new Map<string, { targets: WatchTarget[]; mentions: MentionSource[] }>();
    const groupOf = (token: string): { targets: WatchTarget[]; mentions: MentionSource[] } => {
      const existing = groups.get(token);
      if (existing !== undefined) return existing;
      const group = { targets: [] as WatchTarget[], mentions: [] as MentionSource[] };
      groups.set(token, group);
      return group;
    };
    for (const target of targets) {
      const token = this.#tokenFor(target);
      if (token === null || token === "") continue;
      groupOf(token).targets.push(target);
    }
    for (const source of this.#mentions?.() ?? []) {
      if (source.token === "") continue;
      groupOf(source.token).mentions.push(source);
    }
    if (groups.size === 0) return { delayMs: this.#intervalMs, events: 0, rateLimited: false };

    let events = 0;
    let delayMs = this.#intervalMs;
    let rateLimited = false;
    this.#lowest = null;
    for (const [token, group] of groups) {
      let notifications: GitHubNotification[];
      try {
        notifications = await this.#github.listNotifications({
          since: this.#since.get(token) ?? null,
          token,
          ...(this.#controller === null ? {} : { signal: this.#controller.signal }),
        });
        this.#track();
      } catch (error) {
        // A stop() aborts the request in flight: that is not a failure to log.
        if (this.#controller?.signal.aborted === true) {
          return { delayMs: this.#intervalMs, events, rateLimited };
        }
        const backoff = this.#backoffFor(error);
        if (backoff !== null) {
          rateLimited = true;
          delayMs = Math.max(backoff, this.#lowest === null ? 0 : adaptiveDelayMs(this.#lowest, this.#clock(), 0));
          this.#log(`github events: rate limited; waiting ${String(delayMs)} ms before the next poll`);
          break;
        }
        this.#log(
          `github events: the notifications poll failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }
      const newest = this.#since.get(token) ?? null;
      let seen = newest;
      for (const notification of notifications) {
        if (notification.updatedAt !== null && (seen === null || notification.updatedAt > seen)) {
          seen = notification.updatedAt;
        }
      }
      if (seen !== null) this.#since.set(token, seen);
      for (const target of activeTargets(group.targets, notifications, this.#states)) {
        try {
          events += await this.#pollTarget(target, token, listener);
        } catch (error) {
          if (this.#controller?.signal.aborted === true) {
            return { delayMs: this.#intervalMs, events, rateLimited };
          }
          const backoff = this.#backoffFor(error);
          if (backoff !== null) {
            rateLimited = true;
            delayMs = Math.max(backoff, this.#lowest === null ? 0 : adaptiveDelayMs(this.#lowest, this.#clock(), 0));
            this.#log(`github events: rate limited; waiting ${String(delayMs)} ms before the next poll`);
            break;
          }
          this.#log(
            `github events: polling ${target.url} failed: ${error instanceof Error ? error.message : String(error)}`,
          );
          continue;
        }
      }
      // Mentions (ticket 34): the issue comments of the notification subjects
      // of a Project's repository, read for comments the bot's handle is named
      // in. An issue with no Binding has nothing else to bring a mention in.
      if (group.mentions.length > 0) {
        try {
          events += await this.#pollMentions(group.mentions, notifications, token, listener);
        } catch (error) {
          if (this.#controller?.signal.aborted === true) {
            return { delayMs: this.#intervalMs, events, rateLimited };
          }
          const backoff = this.#backoffFor(error);
          if (backoff !== null) {
            rateLimited = true;
            delayMs = Math.max(backoff, this.#lowest === null ? 0 : adaptiveDelayMs(this.#lowest, this.#clock(), 0));
            this.#log(`github events: rate limited; waiting ${String(delayMs)} ms before the next poll`);
            break;
          }
          this.#log(
            `github events: the mention sweep failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }
    if (!rateLimited) {
      // The most restrictive rate-limit budget the cycle saw decides whether
      // the next cycle waits longer than the plain interval.
      const adaptive = adaptiveDelayMs(this.#lowest, this.#clock(), this.#intervalMs);
      if (adaptive > delayMs) {
        delayMs = adaptive;
        this.#log(`github events: the rate-limit budget is low; waiting ${String(delayMs)} ms before the next poll`);
      }
    }
    const bounded = Math.min(this.#maxBackoffMs, Math.max(this.#minIntervalMs, delayMs));
    return { delayMs: bounded, events, rateLimited };
  }

  /**
   * Remember the most restrictive rate-limit budget the current cycle has seen
   * (the fewest requests left, whatever call it came from).
   */
  #track(): void {
    const limit = this.#github.rateLimit();
    if (limit === null || limit.remaining === null) return;
    const lowest = this.#lowest;
    if (lowest === null || lowest.remaining === null || limit.remaining < lowest.remaining) this.#lowest = limit;
  }

  /** The backoff a failed request asks for, or null when the failure is not a rate limit. */
  #backoffFor(error: unknown): number | null {
    if (!(error instanceof GitHubApiError)) return null;
    return rateLimitBackoffMs(error, this.#clock());
  }

  /**
   * Read one watched resource and deliver what is new. The first cycle for a
   * Binding only records where things stand (the comments, reviews, checks and
   * state it already has): a Binding never wakes its Agent for what was there
   * before it.
   */
  async #pollTarget(target: WatchTarget, token: string, listener: GitHubEventListener): Promise<number> {
    const state = this.#states.get(target.bindingId) ?? newTargetState();
    this.#states.set(target.bindingId, state);
    // The stop signal: a shutdown does not wait for a request that is in flight.
    const opts = { token, ...(this.#controller === null ? {} : { signal: this.#controller.signal }) };
    const pending: BindingGitHubEvent[] = [];

    if (target.kind === "pr") {
      const pull = await this.#github.getPull(target.owner, target.repo, target.number, opts);
      this.#track();
      const next = pull.merged ? "merged" : pull.state === "closed" ? "closed" : "open";
      this.#observe?.(target, { state: next, draft: pull.draft, title: pull.title });
      state.headSha = pull.headSha;

      // The events API first: its `merged` and `closed` events carry the time
      // and are the authorization's own record. A merged pull request's
      // timeline holds both `merged` and `closed`: one event, not two.
      const issueEvents = await this.#github.listIssueEvents(target.owner, target.repo, target.number, opts);
      this.#track();
      for (const event of [...issueEvents].sort((a, b) => a.id - b.id)) {
        if (event.id <= state.lastEventId) continue;
        state.lastEventId = event.id;
        if (!state.seeded) continue;
        if (event.event === "merged") {
          // A merged pull request's timeline can hold both `merged` and
          // `closed`, and their ids need not put `merged` first: a merge is
          // **one** `merged` event whatever order they come in, so a pending
          // `closed` is replaced rather than followed by a second event.
          for (let index = pending.length - 1; index >= 0; index -= 1) {
            if (pending[index]?.kind === "closed") pending.splice(index, 1);
          }
          if (!pending.some((entry) => entry.kind === "merged")) {
            pending.push(this.#stateEvent(target, "merged", state, event.createdAt));
          }
        } else if (event.event === "closed") {
          if (!pending.some((entry) => entry.kind === "merged" || entry.kind === "closed") && state.state === "open") {
            pending.push(this.#stateEvent(target, "closed", state, event.createdAt));
          }
        }
      }
      // The resource's own state is the backstop for a state change the
      // timeline events do not name (an API that has not written the event
      // yet). The resource decides, so a pending state event of the other
      // kind is replaced rather than followed: a merged pull whose timeline
      // names only `closed` is still **one** `merged` event.
      if (next === "open") state.state = "open";
      else if (state.seeded && next !== state.state) {
        for (let index = pending.length - 1; index >= 0; index -= 1) {
          const entry = pending[index];
          if (entry !== undefined && (entry.kind === "merged" || entry.kind === "closed")) pending.splice(index, 1);
        }
        pending.push(this.#stateEvent(target, next, state, pull.mergedAt ?? null));
      }

      const issueComments = await this.#github.listIssueComments(target.owner, target.repo, target.number, opts);
      this.#track();
      const reviewComments = await this.#github.listReviewComments(target.owner, target.repo, target.number, opts);
      this.#track();
      const commentEvents: Array<{ kind: "comment" | "review_comment"; comment: GitHubComment }> = [
        ...issueComments.map((comment) => ({ kind: "comment" as const, comment })),
        ...reviewComments.map((comment) => ({ kind: "review_comment" as const, comment })),
      ];
      for (const entry of commentEvents.sort((a, b) => a.comment.id - b.comment.id)) {
        if (entry.comment.id <= state.lastCommentId) continue;
        state.lastCommentId = entry.comment.id;
        if (!state.seeded) continue;
        pending.push(commentEvent(target, entry.kind, entry.comment));
      }

      const reviews = await this.#github.listReviews(target.owner, target.repo, target.number, opts);
      this.#track();
      for (const review of [...reviews].sort((a, b) => a.id - b.id)) {
        if (review.id <= state.lastReviewId) continue;
        state.lastReviewId = review.id;
        if (!state.seeded || review.state === "PENDING") continue;
        pending.push({
          kind: "review",
          id: `review:${review.id}`,
          bindingId: target.bindingId,
          sessionId: target.sessionId,
          agent: target.agent,
          owner: target.owner,
          repo: target.repo,
          number: target.number,
          url: target.url,
          actor: review.author === "" ? null : review.author,
          body: review.body,
          reviewState: review.state,
          ciStatus: null,
          ciConclusion: null,
          at: review.submittedAt,
        });
      }

      if (pull.headSha !== "") {
        const checks = await this.#github.listCheckRuns(target.owner, target.repo, pull.headSha, opts);
        this.#track();
        const key = `${pull.headSha}:${checks.status}:${checks.conclusion ?? ""}`;
        if (checks.total > 0 && checks.status === "completed") {
          if (state.seeded && state.ciKey !== key) {
            pending.push({
              kind: "ci",
              id: `ci:${key}`,
              bindingId: target.bindingId,
              sessionId: target.sessionId,
              agent: target.agent,
              owner: target.owner,
              repo: target.repo,
              number: target.number,
              url: target.url,
              actor: null,
              body: null,
              reviewState: null,
              ciStatus: checks.status,
              ciConclusion: checks.conclusion,
              at: null,
            });
          }
          state.ciKey = key;
        }
      }
    } else {
      const issue = await this.#github.getIssue(target.owner, target.repo, target.number, opts);
      this.#track();
      const next = issue.state === "closed" ? "closed" : "open";
      this.#observe?.(target, { state: next, draft: false, title: issue.title });
      const issueEvents = await this.#github.listIssueEvents(target.owner, target.repo, target.number, opts);
      this.#track();
      for (const event of [...issueEvents].sort((a, b) => a.id - b.id)) {
        if (event.id <= state.lastEventId) continue;
        state.lastEventId = event.id;
        if (!state.seeded) continue;
        if (event.event === "closed" && state.state === "open" && !pending.some((entry) => entry.kind === "closed")) {
          pending.push(this.#stateEvent(target, "closed", state, event.createdAt));
        }
      }
      // The resource's own state is the backstop for a close the timeline does
      // not name.
      if (next === "open") state.state = "open";
      else if (state.seeded && next !== state.state) {
        pending.push(this.#stateEvent(target, "closed", state, null));
      }
      const issueComments = await this.#github.listIssueComments(target.owner, target.repo, target.number, opts);
      this.#track();
      for (const comment of [...issueComments].sort((a, b) => a.id - b.id)) {
        if (comment.id <= state.lastCommentId) continue;
        state.lastCommentId = comment.id;
        if (!state.seeded) continue;
        pending.push(commentEvent(target, "comment", comment));
      }
    }

    state.seeded = true;
    for (const event of pending) this.#deliver(event, listener);
    return pending.length;
  }

  /** Hand one event to the daemon's listener; a listener that throws is logged, not fatal. */
  #deliver(event: GitHubEvent, listener: GitHubEventListener): void {
    try {
      listener(event);
    } catch (error) {
      this.#log(
        `github events: the listener for ${event.kind} ${event.id} failed: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * The **mention sweep** (ticket 34): the notification subjects of a Project's
   * repositories, whose comments (the issue's or pull request's conversation,
   * and a pull request's inline review comments) are read for comments that
   * name the bot's login. One `mention` event per such comment, once.
   *
   * The first sweep of a resource is bounded by **the sweep's own start**: a
   * comment written before the Factory looked for mentions is what was there
   * before and is not a mention, while a comment written since is — the one
   * whose `@mention` produced the notification that brought the resource in
   * included. After that first sweep the cursor is the comment id, as for a
   * Binding.
   */
  async #pollMentions(
    sources: readonly MentionSource[],
    notifications: readonly GitHubNotification[],
    token: string,
    listener: GitHubEventListener,
  ): Promise<number> {
    interface MentionTarget {
      source: MentionSource;
      owner: string;
      repo: string;
      number: number;
      resourceKind: "issue" | "pr";
    }
    // The boundary the first sweep of a resource is seeded by: comments older
    // than the sweep's own start are what was there before the Factory looked,
    // and everything newer is news — including the very comment whose `@mention`
    // produced the notification that brought the resource in, which is the
    // first mention on a fresh issue and must not be dropped.
    if (this.#mentionSince === null) this.#mentionSince = this.#clock();
    const since = this.#mentionSince;
    const isNew = (at: string | null): boolean => at !== null && Date.parse(at) >= since;

    const wanted: MentionTarget[] = [];
    const seen = new Set<string>();
    for (const notification of notifications) {
      const resource = notificationResource(notification);
      if (resource === null) continue;
      const source = sources.find((entry) => entry.owner === resource.owner && entry.repo === resource.repo);
      if (source === undefined) continue;
      const key = `${resource.owner}/${resource.repo}#${String(resource.number)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      wanted.push({
        source,
        owner: resource.owner,
        repo: resource.repo,
        number: resource.number,
        resourceKind: /\/pulls\//.test(notification.subjectUrl) ? "pr" : "issue",
      });
    }
    let events = 0;
    for (const entry of wanted) {
      const key = `${entry.source.login.toLowerCase()}|${entry.owner}/${entry.repo}#${String(entry.number)}`;
      const state = this.#mentionStates.get(key) ?? { seeded: false, lastCommentId: 0 };
      this.#mentionStates.set(key, state);
      const opts = { token, ...(this.#controller === null ? {} : { signal: this.#controller.signal }) };
      const issueComments = await this.#github.listIssueComments(entry.owner, entry.repo, entry.number, opts);
      this.#track();
      // A pull request's **inline review comments** too: a mention there is a
      // mention like any other, and GitHub's issue and review comments share
      // one id space, so the one cursor covers both.
      const reviewComments =
        entry.resourceKind === "pr"
          ? await this.#github.listReviewComments(entry.owner, entry.repo, entry.number, opts)
          : [];
      if (entry.resourceKind === "pr") this.#track();
      const comments = [
        ...issueComments.map((comment) => ({ comment, commentKind: "issue" as const })),
        ...reviewComments.map((comment) => ({ comment, commentKind: "review" as const })),
      ].sort((a, b) => a.comment.id - b.comment.id);
      const pending: MentionGitHubEvent[] = [];
      for (const { comment, commentKind } of comments) {
        if (comment.id <= state.lastCommentId) continue;
        state.lastCommentId = comment.id;
        const at = comment.createdAt ?? comment.updatedAt;
        if (!state.seeded && !isNew(at)) continue;
        if (!mentionsBot(comment.body, entry.source.login)) continue;
        pending.push({
          kind: "mention",
          id: `mention:${String(comment.id)}`,
          owner: entry.owner,
          repo: entry.repo,
          number: entry.number,
          url:
            entry.resourceKind === "pr"
              ? pullUrlOf(entry.owner, entry.repo, entry.number)
              : issueUrlOf(entry.owner, entry.repo, entry.number),
          actor: comment.author === "" ? null : comment.author,
          body: comment.body,
          at,
          commentId: comment.id,
          resourceKind: entry.resourceKind,
          commentKind,
        });
      }
      state.seeded = true;
      for (const event of pending) this.#deliver(event, listener);
      events += pending.length;
    }
    return events;
  }

  /** One merged/closed event, keyed by the Binding and the new state (so it fires once). */
  #stateEvent(target: WatchTarget, kind: "merged" | "closed", state: TargetState, at: string | null): BindingGitHubEvent {
    state.state = kind;
    return {
      kind,
      id: `${kind}`,
      bindingId: target.bindingId,
      sessionId: target.sessionId,
      agent: target.agent,
      owner: target.owner,
      repo: target.repo,
      number: target.number,
      url: target.url,
      actor: null,
      body: null,
      reviewState: null,
      ciStatus: null,
      ciConclusion: null,
      at,
    };
  }
}

/**
 * Which of a group's targets to read this cycle: a Binding that has never
 * been polled (its cursors have to be seeded), or one whose resource shows
 * activity in the notifications API — its own thread, or for a pull request
 * any notification from its repository (CI results arrive under the check
 * suite's own URL, not the pull request's).
 */
function activeTargets(
  group: readonly WatchTarget[],
  notifications: readonly GitHubNotification[],
  states: ReadonlyMap<string, TargetState>,
): WatchTarget[] {
  const threads = new Set<string>();
  const repos = new Set<string>();
  for (const notification of notifications) {
    const resource = notificationResource(notification);
    if (resource !== null) threads.add(`${resource.owner}/${resource.repo}#${resource.number}`);
    // Any notification from the repository counts — a check suite's own URL
    // names no pull request, and its CI result is the pull request's.
    if (notification.owner !== "" && notification.repo !== "") {
      repos.add(`${notification.owner}/${notification.repo}`);
    }
  }
  const active: WatchTarget[] = [];
  for (const target of group) {
    const state = states.get(target.bindingId);
    const repo = `${target.owner}/${target.repo}`;
    if (state === undefined || !state.seeded) {
      active.push(target);
      continue;
    }
    if (state.state === "merged" || state.state === "closed") continue;
    if (threads.has(`${repo}#${target.number}`) || (target.kind === "pr" && repos.has(repo))) active.push(target);
  }
  return active;
}
