/**
 * The polling `EventSource`: every minute, per Git identity, it reads
 *
 * - every **active Binding's** pull request or issue directly, and
 * - the recent comments and issues of every **Project's repository**, for
 *   mentions of the bot,
 *
 * compares them with the stored cursors (`src/github/diff.ts`) and delivers
 * what is new. It does not use `GET /notifications`: that list needs a classic
 * token, tells nothing about CI, and stays empty for an account that is not
 * subscribed to a thread.
 *
 * **Nothing is lost.** A cursor is stored after every event in front of it was
 * recorded by the listener, so a failed request, a crash or a restart repeats
 * an event instead of dropping it, and the event's id makes a repeat harmless.
 * What happened while the Factory was down is found by the first cycle.
 *
 * **Identities are independent.** Each has its own due time: a rate limit or a
 * refused token of one does not hold up another.
 *
 * The clock and the sleep are injected and `pollOnce(listener)` runs one cycle,
 * so the tests need no real time and no network.
 */
import { GitHubApiError, RequestMeter, type GitHubApiClient, type GitHubRateLimit } from "./api.ts";
import {
  baselineOf,
  diffRepository,
  diffResource,
  newRepositoryCursor,
  type BindingCursor,
  type RepositoryCursor,
  type ResourceSnapshot,
} from "./diff.ts";
import type {
  EventSource,
  GitHubEventListener,
  MentionSource,
  PollIdentity,
  WatchTarget,
} from "./event-source.ts";
import {
  MAX_BACKOFF_MS,
  MIN_POLL_INTERVAL_MS,
  POLL_INTERVAL_MS,
  authBackoffMs,
  rateLimitBackoffMs,
  spreadDelayMs,
} from "./poll-budget.ts";
import { readRepository, readResource } from "./snapshot.ts";

/** How many cycles in a row a token or a repository has to be refused before somebody is told. */
export const PROBLEM_THRESHOLD = 3;

/** Where the cursors live. */
export interface CursorStore {
  bindingCursor(bindingId: string): BindingCursor | null;
  setBindingCursor(bindingId: string, cursor: BindingCursor): void;
  repositoryCursor(key: string): RepositoryCursor | null;
  setRepositoryCursor(key: string, cursor: RepositoryCursor): void;
}

/** Access GitHub keeps refusing: a token (`authentication`), or one repository (`repository`). */
export interface AccessProblem {
  kind: "authentication" | "repository";
  identity: PollIdentity;
  /** `owner/repo` of a `repository` problem; null for a token. */
  repository: string | null;
  status: number;
  /** When it was refused first (ISO). */
  since: string;
}

/** What one poll cycle came to. */
export interface PollResult {
  /** How long the poller should wait before the next cycle. */
  delayMs: number;
  /** How many events the cycle delivered. */
  events: number;
  /** True when an identity backed off because GitHub rate-limited it. */
  rateLimited: boolean;
}

/** Something that went wrong, and when (ISO). */
export interface PollError {
  message: string;
  at: string;
}

/** One repository as the poller sees it. */
export interface RepositoryPollStatus {
  owner: string;
  repo: string;
  /** Read for mentions (it is a Project's repository). */
  mentions: boolean;
  /** How many active Bindings are on it. */
  bindings: number;
  /** What the last cycle that read it ran into; null when it was read. */
  error: PollError | null;
}

/** One Git identity as the poller sees it. */
export interface IdentityPollStatus {
  identity: string;
  lastSuccessAt: string | null;
  lastError: PollError | null;
  nextPollAt: string | null;
  authenticationFailures: number;
  rateLimit: GitHubRateLimit | null;
  /** The requests of the last cycle, and how many of them counted against the budget. */
  requests: number;
  chargedRequests: number;
  repositories: RepositoryPollStatus[];
}

/** Options for the polling `EventSource`. */
export interface PollingEventSourceOptions {
  github: GitHubApiClient;
  cursors: CursorStore;
  /** The active Bindings: read at the start of every cycle. */
  targets: () => readonly WatchTarget[];
  /** The Projects' repositories, read for mentions. Absent means none. */
  mentions?: () => readonly MentionSource[];
  /** Called with every snapshot of a watched resource, before its events are delivered. */
  observe?: (target: WatchTarget, snapshot: ResourceSnapshot) => void;
  /** Called when an issue that was closed (`WatchTarget.closed`) is open again, before its events are delivered. */
  reopened?: (target: WatchTarget) => void;
  /** Called once when a token or a repository was refused `PROBLEM_THRESHOLD` cycles in a row. */
  onProblem?: (problem: AccessProblem) => void;
  /** How often a cycle runs when nothing asks for longer (default `POLL_INTERVAL_MS`). */
  intervalMs?: number;
  minIntervalMs?: number;
  maxBackoffMs?: number;
  /** The clock in milliseconds (default `Date.now`); a test injects a fake one. */
  clock?: () => number;
  /** Where the poller waits between cycles (default a real, `unref`'d timer). */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  log?: (line: string) => void;
}

/** The work of one identity in one cycle. */
interface Group {
  identity: PollIdentity;
  targets: WatchTarget[];
  sources: MentionSource[];
}

interface RepositoryState {
  error: PollError | null;
  refusals: number;
  refusedSince: string | null;
}

/** What the poller remembers about one identity between cycles. */
interface IdentityState {
  token: string;
  /** When its next cycle is due (clock milliseconds). */
  dueAt: number;
  lastSuccessAt: string | null;
  lastError: PollError | null;
  authFailures: number;
  authFailedSince: string | null;
  rateLimit: GitHubRateLimit | null;
  requests: number;
  charged: number;
  repositories: Map<string, RepositoryState>;
}

/** Why the rest of an identity's cycle is not run. */
type Halt = "rate-limited" | "unauthenticated" | "stopped";

/** `owner/repo` as a key: GitHub's names are case-insensitive. */
function repositoryKey(repository: { owner: string; repo: string }): string {
  return `${repository.owner}/${repository.repo}`.toLowerCase();
}

/** The key of a repository's mention cursor: each bot login has read its own part. */
export function mentionCursorKey(source: MentionSource): string {
  return `${source.identity.login.toLowerCase()}@${repositoryKey(source)}`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

export class PollingEventSource implements EventSource {
  readonly name = "polling";
  #options: PollingEventSourceOptions;
  #github: GitHubApiClient;
  #cursors: CursorStore;
  #intervalMs: number;
  #minIntervalMs: number;
  #maxBackoffMs: number;
  #clock: () => number;
  #sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  #log: (line: string) => void;
  #states = new Map<string, IdentityState>();
  #stopped = true;
  #controller: AbortController | null = null;
  #loop: Promise<void> | null = null;

  constructor(options: PollingEventSourceOptions) {
    this.#options = options;
    this.#github = options.github;
    this.#cursors = options.cursors;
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

  /** Start polling; resolves at once. */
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
        delayMs = (await this.pollOnce(listener)).delayMs;
      } catch (error) {
        this.#log(`github events: the poll cycle failed: ${messageOf(error)}`);
      }
      if (this.#stopped) break;
      await this.#sleep(delayMs, this.#controller?.signal);
    }
  }

  /**
   * One poll cycle — the unit a test drives: every identity that is due reads
   * its Bindings and repositories and delivers what is new. The answer says how
   * long to wait until the next identity is due.
   */
  async pollOnce(listener: GitHubEventListener): Promise<PollResult> {
    let events = 0;
    let rateLimited = false;
    const groups = this.#groups();
    for (const group of groups) {
      const state = this.#stateOf(group.identity);
      if (state.dueAt > this.#clock()) continue;
      const outcome = await this.#pollIdentity(group, state, listener);
      events += outcome.events;
      if (outcome.halt === "rate-limited") rateLimited = true;
      if (outcome.halt === "stopped") break;
    }
    // Never longer than the interval: a new Binding or Project, or another
    // identity's turn, is noticed by the next look, which costs no request.
    const now = this.#clock();
    const waits = groups.map((group) => this.#stateOf(group.identity).dueAt - now);
    const delayMs = Math.min(this.#intervalMs, ...waits);
    return { delayMs: Math.max(this.#minIntervalMs, delayMs), events, rateLimited };
  }

  /** What the poller knows about every identity it polls for, for `GET /api/github/status`. */
  status(): IdentityPollStatus[] {
    return this.#groups().map((group) => {
      const state = this.#states.get(group.identity.id);
      const repositories = new Map<string, RepositoryPollStatus>();
      const repositoryOf = (entry: { owner: string; repo: string }): RepositoryPollStatus => {
        const key = repositoryKey(entry);
        const existing = repositories.get(key);
        if (existing !== undefined) return existing;
        const created = {
          owner: entry.owner,
          repo: entry.repo,
          mentions: false,
          bindings: 0,
          error: state?.repositories.get(key)?.error ?? null,
        };
        repositories.set(key, created);
        return created;
      };
      for (const source of group.sources) repositoryOf(source).mentions = true;
      for (const target of group.targets) repositoryOf(target).bindings += 1;
      const known = state !== undefined && state.token === group.identity.token ? state : undefined;
      return {
        identity: group.identity.id,
        lastSuccessAt: known?.lastSuccessAt ?? null,
        lastError: known?.lastError ?? null,
        nextPollAt: known === undefined || known.dueAt === 0 ? null : new Date(known.dueAt).toISOString(),
        authenticationFailures: known?.authFailures ?? 0,
        rateLimit: known?.rateLimit ?? null,
        requests: known?.requests ?? 0,
        chargedRequests: known?.charged ?? 0,
        repositories: [...repositories.values()],
      };
    });
  }

  /** The work of this cycle, per identity. */
  #groups(): Group[] {
    const groups = new Map<string, Group>();
    const groupOf = (identity: PollIdentity): Group => {
      const existing = groups.get(identity.id);
      if (existing !== undefined) return existing;
      const group: Group = { identity, targets: [], sources: [] };
      groups.set(identity.id, group);
      return group;
    };
    for (const target of this.#options.targets()) {
      if (target.identity !== null) groupOf(target.identity).targets.push(target);
    }
    const seen = new Set<string>();
    for (const source of this.#options.mentions?.() ?? []) {
      const key = mentionCursorKey(source);
      if (seen.has(key)) continue;
      seen.add(key);
      groupOf(source.identity).sources.push(source);
    }
    return [...groups.values()];
  }

  /** What is remembered about an identity. A new token starts over, so a corrected one is tried at once. */
  #stateOf(identity: PollIdentity): IdentityState {
    const existing = this.#states.get(identity.id);
    if (existing !== undefined && existing.token === identity.token) return existing;
    const state: IdentityState = {
      token: identity.token,
      dueAt: 0,
      lastSuccessAt: existing?.lastSuccessAt ?? null,
      lastError: null,
      authFailures: 0,
      authFailedSince: null,
      rateLimit: null,
      requests: 0,
      charged: 0,
      repositories: new Map(),
    };
    this.#states.set(identity.id, state);
    return state;
  }

  async #pollIdentity(
    group: Group,
    state: IdentityState,
    listener: GitHubEventListener,
  ): Promise<{ events: number; halt: Halt | null }> {
    const { identity } = group;
    const meter = new RequestMeter();
    const signal = this.#controller?.signal;
    const request = {
      token: identity.token,
      conditional: true,
      meter,
      ...(signal === undefined ? {} : { signal }),
    };
    let events = 0;
    let failed = false;
    let halt: Halt | null = null;
    let backoffMs = 0;

    /** Run one read-and-deliver step; a failure is noted and never stops the others, unless it is about the token. */
    const step = async (
      what: string,
      repository: { owner: string; repo: string },
      isSource: boolean,
      run: () => Promise<number>,
    ): Promise<void> => {
      if (halt !== null) return;
      const key = repositoryKey(repository);
      const previous = state.repositories.get(key) ?? { error: null, refusals: 0, refusedSince: null };
      try {
        events += await run();
        // A Binding's read says nothing about the repository's lists, and the other way round.
        if (isSource || previous.refusals === 0) {
          state.repositories.set(key, { error: null, refusals: 0, refusedSince: null });
        }
      } catch (error) {
        if (signal?.aborted === true) {
          halt = "stopped";
          return;
        }
        failed = true;
        const at = new Date(this.#clock()).toISOString();
        const failure: PollError = { message: `${what}: ${messageOf(error)}`, at };
        if (state.lastError?.message !== failure.message) this.#log(`github events: ${failure.message}`);
        state.lastError = failure;
        if (error instanceof GitHubApiError) {
          const backoff = rateLimitBackoffMs(error, this.#clock());
          if (backoff !== null) {
            halt = "rate-limited";
            backoffMs = backoff;
            return;
          }
          if (error.status === 401) {
            halt = "unauthenticated";
            return;
          }
        }
        const refused = isSource && error instanceof GitHubApiError && (error.status === 403 || error.status === 404);
        const next: RepositoryState = {
          error: failure,
          refusals: refused ? previous.refusals + 1 : previous.refusals,
          refusedSince: refused ? (previous.refusedSince ?? at) : previous.refusedSince,
        };
        state.repositories.set(key, next);
        if (refused && next.refusals === PROBLEM_THRESHOLD) {
          this.#options.onProblem?.({
            kind: "repository",
            identity,
            repository: `${repository.owner}/${repository.repo}`,
            status: error.status,
            since: next.refusedSince as string,
          });
        }
      }
    };

    for (const target of group.targets) {
      await step(`reading ${target.url} failed`, target, false, async () => {
        if (target.closed === true) {
          const issue = await this.#github.getIssue(target.owner, target.repo, target.number, request);
          if (issue.state === "closed") return 0;
          // What was written while it was closed is still in front of the cursor.
          const cursor = this.#cursors.bindingCursor(target.bindingId);
          if (cursor !== null) this.#cursors.setBindingCursor(target.bindingId, { ...cursor, state: "open" });
          this.#options.reopened?.(target);
        }
        const snapshot = await readResource(this.#github, target, request);
        return this.#deliverResource(target, snapshot, listener);
      });
    }
    // The Bindings come first: a review on a bound pull request then arrives as
    // one event before its single comments are met in the repository's list.
    for (const source of group.sources) {
      await step(`reading the mentions of ${source.owner}/${source.repo} failed`, source, true, async () => {
        const key = mentionCursorKey(source);
        const stored = this.#cursors.repositoryCursor(key);
        const cursor = stored ?? newRepositoryCursor(this.#clock());
        // Stored before the first read: a first read that fails must not move
        // the time from which a comment counts.
        if (stored === null) this.#cursors.setRepositoryCursor(key, cursor);
        const snapshot = await readRepository(this.#github, source, cursor, request);
        const { cursor: next, mentions } = diffRepository(cursor, snapshot, {
          owner: source.owner,
          repo: source.repo,
          login: identity.login,
        });
        for (const mention of mentions) listener(mention);
        if (JSON.stringify(next) !== JSON.stringify(cursor)) this.#cursors.setRepositoryCursor(key, next);
        return mentions.length;
      });
    }

    this.#settle(group, state, meter, { halt, failed, backoffMs });
    return { events, halt };
  }

  /** Book what a cycle cost and came to, and when the identity is due again. */
  #settle(
    group: Group,
    state: IdentityState,
    meter: RequestMeter,
    outcome: { halt: Halt | null; failed: boolean; backoffMs: number },
  ): void {
    if (outcome.halt === "stopped") return;
    const now = this.#clock();
    const at = new Date(now).toISOString();
    state.requests = meter.requests;
    state.charged = meter.charged;
    if (meter.rateLimit !== null) state.rateLimit = meter.rateLimit;
    let delayMs: number;
    if (outcome.halt === "unauthenticated") {
      state.authFailures += 1;
      state.authFailedSince ??= at;
      delayMs = authBackoffMs(state.authFailures, this.#intervalMs);
      if (state.authFailures === PROBLEM_THRESHOLD) {
        this.#options.onProblem?.({
          kind: "authentication",
          identity: group.identity,
          repository: null,
          status: 401,
          since: state.authFailedSince,
        });
      }
    } else {
      if (outcome.halt === null) {
        state.authFailures = 0;
        state.authFailedSince = null;
        if (!outcome.failed) state.lastSuccessAt = at;
      }
      delayMs = spreadDelayMs(state.rateLimit, meter.charged, now, this.#intervalMs);
      if (outcome.halt === "rate-limited") delayMs = Math.max(outcome.backoffMs, this.#minIntervalMs);
      if (delayMs > this.#intervalMs || outcome.halt === "rate-limited") {
        this.#log(
          `github events: ${outcome.halt === "rate-limited" ? "rate limited" : "the rate-limit budget is low"}; ` +
            `the identity ${group.identity.id} is polled again in ${String(Math.round(delayMs / 1000))} s`,
        );
      }
    }
    state.dueAt = now + Math.min(this.#maxBackoffMs, delayMs);
  }

  /** Compare one bound resource with its cursor, deliver what is new, then move the cursor. */
  #deliverResource(target: WatchTarget, snapshot: ResourceSnapshot, listener: GitHubEventListener): number {
    this.#options.observe?.(target, snapshot);
    const cursor = this.#cursors.bindingCursor(target.bindingId);
    if (cursor === null) {
      // A Binding from before cursors were stored: it starts from now.
      this.#cursors.setBindingCursor(target.bindingId, { ...baselineOf(snapshot), state: "open" });
      if (snapshot.state === "open") return 0;
      return this.#deliverResource(target, snapshot, listener);
    }
    const { cursor: next, changes } = diffResource(cursor, snapshot);
    for (const change of changes) {
      const ended = change.kind === "merged" || change.kind === "closed";
      listener({
        ...change,
        // The end of a resource has no id of its own on GitHub, and one that is
        // opened and watched again may end twice.
        id: ended ? [change.kind, target.bindingId, change.at ?? "end"].join(":") : change.id,
        bindingId: target.bindingId,
        sessionId: target.sessionId,
        agent: target.agent,
        owner: target.owner,
        repo: target.repo,
        number: target.number,
        url: target.url,
      });
    }
    if (JSON.stringify(next) !== JSON.stringify(cursor)) this.#cursors.setBindingCursor(target.bindingId, next);
    return changes.length;
  }
}
