/**
 * Ticket 31: the GitHub `EventSource` and the polling implementation, against
 * **recorded API responses**.
 *
 * Nothing here opens a socket. The polling source is given a
 * `GitHubApiClient` whose `fetch` is a script that answers from
 * `test/fixtures/github/*.json` (recorded GitHub API responses) and records
 * every request it saw, and its clock and sleep are injected, so a cycle, a
 * rate-limit backoff and a whole loop run in no real time.
 *
 * What is proven here:
 *
 * - the first cycle of a Binding only seeds its cursors: a Binding never wakes
 *   its Agent for what was on the pull request before it;
 * - comments, inline review comments, reviews, CI results and a merge each
 *   become one event, once, with the id a wake is deduplicated by;
 * - a merged pull request is one `merged` event, not merged and closed;
 * - the notifications API gates the per-resource reads, and a pull request is
 *   read when anything in its repository has a notification (CI arrives under
 *   the check suite's own URL);
 * - a rate-limited response (403 with `x-ratelimit-remaining: 0`, or 429 with
 *   `retry-after`) backs the poller off without losing an event, a 403 that is
 *   not a rate limit does not, and a low remaining budget stretches the
 *   interval.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  GitHubApiClient,
  GitHubApiError,
  parseWatchReference,
  type GitHubRateLimit,
} from "../src/github/api.ts";
import {
  MIN_POLL_INTERVAL_MS,
  POLL_INTERVAL_MS,
  PollingEventSource,
  RATE_LIMIT_MARGIN_MS,
  adaptiveDelayMs,
  rateLimitBackoffMs,
  type BindingGitHubEvent,
  type GitHubEvent,
  type WatchTarget,
} from "../src/github/event-source.ts";
import { GITHUB_WAIT_EVENT_KINDS, isAllowlisted, waitKindOfEvent } from "../src/github/watch.ts";
import { WAIT_EVENT_KINDS } from "../src/sessions/bus.ts";
import { githubFixture, recorded, recordedGitHub, type RecordedRequest, type RecordedResponse } from "./helpers/github.ts";

const TOKEN = "ghp_T31recordedToken0123456789abcdefgh";
const PR_URL = "https://github.com/example/project/pull/7";
const ISSUE_URL = "https://github.com/example/project/issues/8";

const PR_TARGET: WatchTarget = {
  bindingId: "bnd_000000000001",
  sessionId: "ses_000000000001",
  agent: "worker",
  owner: "example",
  repo: "project",
  kind: "pr",
  number: 7,
  url: PR_URL,
};

const ISSUE_TARGET: WatchTarget = {
  bindingId: "bnd_000000000002",
  sessionId: "ses_000000000001",
  agent: "sa-1.worker",
  owner: "example",
  repo: "project",
  kind: "issue",
  number: 8,
  url: ISSUE_URL,
};

/** What the recorded GitHub answered with, cycle by cycle. */
interface ApiState {
  notifications: string;
  notificationsError: { status: number; headers: Record<string, string>; body?: unknown } | null;
  notificationsHeaders: Record<string, string>;
  pull: string;
  issue: string;
  issueEvents: string;
  issueComments: string;
  reviewComments: string;
  reviews: string;
  checkRuns: string;
}

function newState(): ApiState {
  return {
    notifications: "notifications-pull",
    notificationsError: null,
    notificationsHeaders: {},
    pull: "pull-open",
    issue: "issue-open",
    issueEvents: "issue-events-labeled",
    issueComments: "issue-comments-first",
    reviewComments: "review-comments-none",
    reviews: "reviews-none",
    checkRuns: "check-runs-pending",
  };
}

/** The recorded GitHub API: answers from the fixtures the state names, per path. */
function handlerFor(state: ApiState): (request: RecordedRequest) => RecordedResponse | null {
  return (request) => {
    const path = request.path;
    if (path === "/notifications") {
      if (state.notificationsError !== null) {
        return {
          status: state.notificationsError.status,
          headers: state.notificationsError.headers,
          body: state.notificationsError.body ?? { message: "API rate limit exceeded for user ID 1." },
        };
      }
      return { ...recorded(githubFixture(state.notifications)), headers: state.notificationsHeaders };
    }
    if (path === "/repos/example/project/pulls/7") return recorded(githubFixture(state.pull));
    if (path === "/repos/example/project/issues/8") return recorded(githubFixture(state.issue));
    if (path === "/repos/example/project/issues/7/events") return recorded(githubFixture(state.issueEvents));
    if (path === "/repos/example/project/issues/8/events") return recorded(githubFixture("issue-events-labeled"));
    if (path === "/repos/example/project/issues/7/comments") return recorded(githubFixture(state.issueComments));
    if (path === "/repos/example/project/issues/8/comments") return recorded(githubFixture(state.issueComments));
    if (path === "/repos/example/project/pulls/7/comments") return recorded(githubFixture(state.reviewComments));
    if (path === "/repos/example/project/pulls/7/reviews") return recorded(githubFixture(state.reviews));
    if (path.endsWith("/check-runs")) return recorded(githubFixture(state.checkRuns));
    return null;
  };
}

/** A polling source over the recorded API, with a fake clock and a fake sleep. */
function poller(state: ApiState, targets: WatchTarget[] = [PR_TARGET]) {
  const fake = recordedGitHub(handlerFor(state));
  const client = new GitHubApiClient({ baseUrl: "http://127.0.0.1:9", fetch: fake.fetch, log: () => {} });
  const sleeps: number[] = [];
  const logs: string[] = [];
  let now = Date.parse("2026-02-01T10:00:00Z");
  const source = new PollingEventSource({
    targets: () => targets,
    github: client,
    tokenFor: () => TOKEN,
    clock: () => now,
    sleep: async (ms: number) => {
      sleeps.push(ms);
    },
    log: (line: string) => logs.push(line),
  });
  return {
    source,
    requests: fake.requests,
    sleeps,
    logs,
    setNow: (iso: string): void => {
      now = Date.parse(iso);
    },
    advance: (ms: number): void => {
      now += ms;
    },
  };
}

/** Run one cycle and collect the events it delivered. */
async function cycle(source: PollingEventSource): Promise<GitHubEvent[]> {
  const events: GitHubEvent[] = [];
  await source.pollOnce((event) => events.push(event));
  return events;
}

/**
 * Run one cycle and collect the **Binding** events it delivered. This file's
 * targets-only pollers never read a mention (ticket 34's mention sweep is
 * `test/github-mention-polling.test.ts`), so a `mention` here would be a bug.
 */
async function cycleBinding(source: PollingEventSource): Promise<BindingGitHubEvent[]> {
  const events = await cycle(source);
  assert.deepEqual(
    events.filter((event) => event.kind === "mention"),
    [],
    "a poller with no mention sources delivers no mention event",
  );
  return events.filter((event): event is BindingGitHubEvent => event.kind !== "mention");
}

// ---------------------------------------------------------------------------
// The pure parts: rate limits, references, trust
// ---------------------------------------------------------------------------

test("rateLimitBackoffMs backs off on a rate-limited 403 or 429 and on nothing else", () => {
  const now = Date.parse("2026-02-01T10:00:00Z");
  const reset = new Date(now + 120_000).toISOString();
  // 403 with the window exhausted: wait until the reset, plus a margin.
  const exhausted = new GitHubApiError(403, "the GitHub API answered 403", "", {
    limit: 5000,
    remaining: 0,
    resetAt: reset,
    retryAfterMs: null,
  });
  assert.equal(rateLimitBackoffMs(exhausted, now), 120_000 + RATE_LIMIT_MARGIN_MS);
  // A reset that has already passed: no wait (the clamp never goes below the minimum).
  assert.equal(
    rateLimitBackoffMs(exhausted, Date.parse(reset) + 60_000),
    RATE_LIMIT_MARGIN_MS,
    "a reset in the past waits only the margin",
  );
  // retry-after wins when the response carried it.
  const retryAfter = new GitHubApiError(429, "the GitHub API answered 429", "", {
    limit: 5000,
    remaining: 4990,
    resetAt: reset,
    retryAfterMs: 30_000,
  });
  assert.equal(rateLimitBackoffMs(retryAfter, now), 30_000);
  // A 429 with no headers at all is still a rate limit: a minute.
  assert.equal(rateLimitBackoffMs(new GitHubApiError(429, "the GitHub API answered 429"), now), POLL_INTERVAL_MS);
  // A 403 that says it is a rate limit with no headers: a minute; without that, nothing.
  assert.equal(
    rateLimitBackoffMs(new GitHubApiError(403, "the GitHub API answered 403", '{"message":"You have exceeded a secondary rate limit"}'), now),
    POLL_INTERVAL_MS,
  );
  assert.equal(rateLimitBackoffMs(new GitHubApiError(403, "the GitHub API answered 403", '{"message":"Resource not accessible"}'), now), null);
  // Everything else is an ordinary failure, not a backoff.
  assert.equal(rateLimitBackoffMs(new GitHubApiError(404, "the GitHub API answered 404"), now), null);
  assert.equal(rateLimitBackoffMs(new GitHubApiError(500, "the GitHub API answered 500"), now), null);
  assert.equal(rateLimitBackoffMs(new GitHubApiError(401, "the GitHub API answered 401"), now), null);
});

test("adaptiveDelayMs stretches the interval only when the remaining budget is low", () => {
  const now = Date.parse("2026-02-01T10:00:00Z");
  const reset = new Date(now + 600_000).toISOString();
  const comfortable: GitHubRateLimit = { limit: 5000, remaining: 4990, resetAt: reset, retryAfterMs: null };
  assert.equal(adaptiveDelayMs(comfortable, now, POLL_INTERVAL_MS), POLL_INTERVAL_MS, "plenty left: the plain interval");
  // A tenth of the budget or less left: spread what remains until the reset —
  // but never shorter than the interval itself, so 600 s / 100 requests (6 s)
  // leaves the plain 60 s interval standing.
  const low: GitHubRateLimit = { limit: 5000, remaining: 100, resetAt: reset, retryAfterMs: null };
  assert.equal(adaptiveDelayMs(low, now, POLL_INTERVAL_MS), POLL_INTERVAL_MS, "6 s is shorter than the interval");
  // Five requests of a 500-request budget: 600 s / 5 = one every 120 s.
  assert.equal(
    adaptiveDelayMs({ limit: 500, remaining: 5, resetAt: reset, retryAfterMs: null }, now, POLL_INTERVAL_MS),
    120_000,
    "600 s / 5 requests = one every 120 s",
  );
  const tiny: GitHubRateLimit = { limit: 5000, remaining: 1, resetAt: reset, retryAfterMs: null };
  assert.equal(adaptiveDelayMs(tiny, now, POLL_INTERVAL_MS), 600_000, "one request left: wait for the reset");
  // A tiny budget stretches at once: 600 s / 5 requests = one every 120 s.
  assert.equal(
    adaptiveDelayMs({ limit: 60, remaining: 5, resetAt: reset, retryAfterMs: null }, now, POLL_INTERVAL_MS),
    120_000,
  );
  // A response without the headers, or with a reset in the past, changes nothing.
  assert.equal(adaptiveDelayMs(null, now, POLL_INTERVAL_MS), POLL_INTERVAL_MS);
  assert.equal(
    adaptiveDelayMs({ limit: null, remaining: null, resetAt: null, retryAfterMs: null }, now, POLL_INTERVAL_MS),
    POLL_INTERVAL_MS,
  );
  assert.equal(
    adaptiveDelayMs({ limit: 5000, remaining: 1, resetAt: new Date(now - 1_000).toISOString(), retryAfterMs: null }, now, POLL_INTERVAL_MS),
    POLL_INTERVAL_MS,
  );
  // The default interval is the SPEC's 60 s.
  assert.equal(POLL_INTERVAL_MS, 60_000);
  assert.equal(MIN_POLL_INTERVAL_MS, 1_000);
});

test("a watch reference is a pull request or issue URL, owner/repo#n or #n inside a Project", () => {
  const pull = parseWatchReference("pr", PR_URL, {});
  assert.deepEqual(pull, {
    ok: true,
    reference: { kind: "pr", owner: "example", repo: "project", number: 7, url: PR_URL },
  });
  assert.deepEqual(parseWatchReference("issue", ISSUE_URL, {}), {
    ok: true,
    reference: { kind: "issue", owner: "example", repo: "project", number: 8, url: ISSUE_URL },
  });
  // `owner/repo#n` works for both kinds; `#n` needs the Project's repository.
  assert.deepEqual(parseWatchReference("pr", "example/project#12", {}), {
    ok: true,
    reference: { kind: "pr", owner: "example", repo: "project", number: 12, url: "https://github.com/example/project/pull/12" },
  });
  assert.deepEqual(parseWatchReference("issue", "#12", { repo: { url: "https://github.com/example/project" } }), {
    ok: true,
    reference: {
      kind: "issue",
      owner: "example",
      repo: "project",
      number: 12,
      url: "https://github.com/example/project/issues/12",
    },
  });
  // A URL of the other kind is refused by name, not silently accepted.
  const wrong = parseWatchReference("pr", ISSUE_URL, {});
  assert.equal(wrong.ok, false);
  assert.match(!wrong.ok ? wrong.reason : "", /is an issue, but `github` says `pr`/);
  // `#n` with no Project, a bare number, an empty string, other text: refused.
  assert.match((parseWatchReference("pr", "#12", {}) as { reason: string }).reason, /names no repository/);
  assert.equal(parseWatchReference("pr", "7", {}).ok, false);
  assert.equal(parseWatchReference("pr", "", {}).ok, false);
  assert.equal(parseWatchReference("pr", `please watch ${PR_URL}`, {}).ok, false);
});

test("a GitHub event kind maps to the wait kind that wakes an Agent, and the Allowlist decides trust", () => {
  assert.equal(waitKindOfEvent("comment"), "github_comment");
  assert.equal(waitKindOfEvent("review_comment"), "github_comment");
  assert.equal(waitKindOfEvent("review"), "github_review");
  assert.equal(waitKindOfEvent("ci"), "github_ci");
  assert.equal(waitKindOfEvent("merged"), "github_state");
  assert.equal(waitKindOfEvent("closed"), "github_state");
  // The four GitHub kinds are `wait` event kinds: a wait may name them.
  assert.deepEqual([...GITHUB_WAIT_EVENT_KINDS], ["github_comment", "github_review", "github_ci", "github_state"]);
  for (const kind of GITHUB_WAIT_EVENT_KINDS) {
    assert.ok((WAIT_EVENT_KINDS as readonly string[]).includes(kind), `${kind} is a wait event kind`);
  }
  assert.equal(WAIT_EVENT_KINDS.length, GITHUB_WAIT_EVENT_KINDS.length + 4, "four of ticket 25's, four of ticket 31's");
  // GitHub logins are case-insensitive; an empty Allowlist trusts nobody.
  assert.equal(isAllowlisted("Alice", ["alice", "bob"]), true);
  assert.equal(isAllowlisted("mallory", ["alice", "bob"]), false);
  assert.equal(isAllowlisted("alice", []), false);
  assert.equal(isAllowlisted(null, ["alice"]), false);
});

// ---------------------------------------------------------------------------
// The polling source, cycle by cycle, against recorded API responses
// ---------------------------------------------------------------------------

test("the first cycle of a Binding only seeds its cursors and makes no wake out of what was already there", async () => {
  const state = newState();
  // A pull request that already has a comment, a review, an inline comment and
  // a finished CI run on it before anything was bound.
  state.issueComments = "issue-comments-second";
  state.reviews = "reviews-changes-requested";
  state.reviewComments = "review-comments-first";
  state.checkRuns = "check-runs-failure";
  const p = poller(state);
  const events = await cycleBinding(p.source);
  assert.deepEqual(events, [], "seeding emits nothing");
  // The notifications API came first, then the resource and its events, the
  // comments, the reviews and the head commit's checks.
  assert.deepEqual(
    p.requests.map((request) => request.path),
    [
      "/notifications",
      "/repos/example/project/pulls/7",
      "/repos/example/project/issues/7/events",
      "/repos/example/project/issues/7/comments",
      "/repos/example/project/pulls/7/comments",
      "/repos/example/project/pulls/7/reviews",
      "/repos/example/project/commits/abc123def4567890abc123def4567890abc123de/check-runs",
    ],
  );
  assert.equal(p.requests[0]?.query.get("all"), "true", "the notifications call asks for read ones too");
  assert.equal(p.requests[0]?.query.get("per_page"), "100");
  assert.equal(p.requests[0]?.query.get("since"), null, "the first cycle has no since");
  assert.ok(p.requests.every((request) => request.authorization === `Bearer ${TOKEN}`), "every call carries the identity token");
  assert.ok(p.requests.every((request) => request.url.startsWith("http://127.0.0.1:9/")), "no request leaves the recorded API");
  // A second cycle over the same recorded responses emits nothing either.
  assert.deepEqual(await cycleBinding(p.source), []);
  // And `since` is the newest notification's updated_at from now on.
  const notifications = p.requests.filter((request) => request.path === "/notifications");
  assert.equal(notifications[0]?.query.get("since"), null, "the first notifications call has no since");
  assert.equal(notifications[1]?.query.get("since"), "2026-02-01T10:00:00Z", "the second asks only for what is newer");
});

test("a comment, an inline review comment, a review, CI and a merge each become one event, once", async () => {
  const state = newState();
  const p = poller(state);
  assert.deepEqual(await cycleBinding(p.source), [], "seeding");

  // A comment: the recorded issue comments now hold 1002 by alice.
  state.issueComments = "issue-comments-second";
  const commented = await cycleBinding(p.source);
  assert.equal(commented.length, 1);
  assert.equal(commented[0]?.kind, "comment");
  assert.equal(commented[0]?.id, "comment:1002");
  assert.equal(commented[0]?.actor, "alice");
  assert.equal(commented[0]?.body, "Please also handle the empty case.");
  assert.equal(commented[0]?.url, PR_URL);
  assert.equal(commented[0]?.bindingId, PR_TARGET.bindingId);
  assert.equal(commented[0]?.sessionId, PR_TARGET.sessionId);
  assert.equal(commented[0]?.agent, "worker");
  assert.equal(commented[0]?.at, "2026-02-01T10:01:00Z");
  assert.deepEqual(await cycleBinding(p.source), [], "the same comment is never delivered twice");

  // An inline review comment and a review (the recorded answers gained 2001 and 3001).
  state.reviewComments = "review-comments-first";
  state.reviews = "reviews-changes-requested";
  const reviewed = await cycleBinding(p.source);
  assert.deepEqual(
    reviewed.map((event) => `${event.kind} ${event.id}`),
    ["review_comment review_comment:2001", "review review:3001"],
    "oldest id first: the inline comment then the review",
  );
  const review = reviewed.find((event) => event.kind === "review");
  assert.equal(review?.actor, "bob");
  assert.equal(review?.reviewState, "CHANGES_REQUESTED");
  assert.equal(review?.body, "One change, then it is good.");

  // CI finished: pending becomes failure, on the same head commit.
  state.checkRuns = "check-runs-failure";
  const ci = await cycleBinding(p.source);
  assert.deepEqual(
    ci.map((event) => `${event.kind} ${event.id}`),
    ["ci ci:abc123def4567890abc123def4567890abc123de:completed:failure"],
  );
  assert.equal(ci[0]?.ciStatus, "completed");
  assert.equal(ci[0]?.ciConclusion, "failure");
  assert.equal(ci[0]?.actor, null);
  assert.deepEqual(await cycleBinding(p.source), [], "a finished CI run is delivered once");

  // Merged: the pull request is merged and its timeline holds merged and closed.
  state.pull = "pull-merged";
  state.issueEvents = "issue-events-merged";
  const merged = await cycleBinding(p.source);
  assert.deepEqual(
    merged.map((event) => `${event.kind} ${event.id}`),
    ["merged merged"],
    "a merged pull request is one merged event, not merged and closed",
  );
  assert.equal(merged[0]?.at, "2026-02-01T12:00:00Z", "the timeline event's own time");
  assert.deepEqual(await cycleBinding(p.source), [], "nothing more after the merge");
});

test("a closed (not merged) pull request is one closed event; a merged one that the timeline does not name still wakes", async () => {
  const state = newState();
  const p = poller(state);
  await cycleBinding(p.source);
  state.pull = "pull-closed";
  state.issueEvents = "issue-events-closed";
  const closed = await cycleBinding(p.source);
  assert.deepEqual(closed.map((event) => `${event.kind} ${event.id}`), ["closed closed"]);
  assert.equal(closed[0]?.at, "2026-02-01T13:00:00Z");

  // The state of the resource is the backstop: a merged pull request whose
  // recorded timeline names nothing still wakes once.
  const stateTwo = newState();
  const q = poller(stateTwo);
  await cycleBinding(q.source);
  stateTwo.pull = "pull-merged";
  stateTwo.issueEvents = "issue-events-labeled";
  const backstop = await cycleBinding(q.source);
  assert.deepEqual(backstop.map((event) => `${event.kind} ${event.id}`), ["merged merged"]);
  assert.equal(backstop[0]?.at, "2026-02-01T12:00:00Z");
  assert.deepEqual(await cycleBinding(q.source), []);
});

test("an issue Binding reports a comment and then its close, and never reads pull request endpoints", async () => {
  const state = newState();
  const p = poller(state, [ISSUE_TARGET]);
  assert.deepEqual(await cycleBinding(p.source), [], "seeding");
  assert.deepEqual(
    p.requests.map((request) => request.path),
    [
      "/notifications",
      "/repos/example/project/issues/8",
      "/repos/example/project/issues/8/events",
      "/repos/example/project/issues/8/comments",
    ],
    "an issue has no reviews, review comments or check runs",
  );
  // The issue's own notification thread is what makes the poller read it.
  state.notifications = "notifications-issue";
  state.issueComments = "issue-comments-second";
  const commented = await cycleBinding(p.source);
  assert.deepEqual(commented.map((event) => `${event.kind} ${event.id}`), ["comment comment:1002"]);
  assert.equal(commented[0]?.agent, "sa-1.worker", "the Binding's Agent key is the Subagent's Agent");
  assert.equal(commented[0]?.url, ISSUE_URL);
  state.issue = "issue-closed";
  const closed = await cycleBinding(p.source);
  assert.deepEqual(closed.map((event) => `${event.kind} ${event.id}`), ["closed closed"]);
});

test("the notifications API gates the per-resource reads: a quiet repository costs one request per cycle", async () => {
  const state = newState();
  const p = poller(state);
  await cycleBinding(p.source);
  const afterSeed = p.requests.length;
  // No notifications at all: nothing else is read.
  state.notifications = "notifications-empty";
  assert.deepEqual(await cycleBinding(p.source), []);
  assert.equal(p.requests.length, afterSeed + 1, "one notifications call, and nothing else");
  assert.equal(p.requests[afterSeed]?.path, "/notifications");
  // A notification from the repository — a check suite's, not the pull
  // request's own thread — is enough to read the pull request (CI results
  // arrive under the check suite's own URL).
  state.notifications = "notifications-check-suite";
  state.checkRuns = "check-runs-failure";
  const ci = await cycleBinding(p.source);
  assert.deepEqual(ci.map((event) => event.kind), ["ci"]);
  assert.equal(p.requests.some((request) => request.path === "/repos/example/project/pulls/7"), true);
});

test("a rate-limited 403 backs the poller off until the reset, and the event that was due is not lost", async () => {
  const state = newState();
  const p = poller(state);
  await cycleBinding(p.source);
  assert.equal(p.source.intervalMs, POLL_INTERVAL_MS);

  // GitHub says the window is exhausted until 10:02:00.
  state.notificationsError = {
    status: 403,
    headers: {
      "x-ratelimit-limit": "5000",
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": String(Date.parse("2026-02-01T10:02:00Z") / 1000),
    },
  };
  state.issueComments = "issue-comments-second";
  const before = p.requests.length;
  const limited = await p.source.pollOnce(() => {
    throw new Error("a rate-limited cycle delivers nothing");
  });
  assert.equal(limited.rateLimited, true);
  assert.equal(limited.events, 0);
  assert.equal(limited.delayMs, 120_000 + RATE_LIMIT_MARGIN_MS, "wait until the reset, plus the margin");
  assert.equal(p.requests.length, before + 1, "the cycle stopped at the rate-limited call");
  assert.match(p.logs.join("\n"), /rate limited; waiting 121000 ms/);

  // The next cycle, after the reset, delivers the comment that was due.
  state.notificationsError = null;
  p.setNow("2026-02-01T10:02:01Z");
  const events = await cycleBinding(p.source);
  assert.deepEqual(events.map((event) => `${event.kind} ${event.id}`), ["comment comment:1002"]);
});

test("a 429 with retry-after waits that long; a 403 that is not a rate limit is only logged", async () => {
  const state = newState();
  const p = poller(state);
  await cycleBinding(p.source);
  state.notificationsError = { status: 429, headers: { "retry-after": "30" } };
  const retried = await p.source.pollOnce(() => {
    throw new Error("nothing is delivered while rate limited");
  });
  assert.equal(retried.rateLimited, true);
  assert.equal(retried.delayMs, 30_000);

  // A 403 with no rate-limit headers and no rate-limit message (a permission
  // problem, not a rate limit): an ordinary failure. The cycle logs it and does
  // not back off.
  state.notificationsError = { status: 403, headers: {}, body: { message: "Resource not accessible by integration" } };
  state.notifications = "notifications-pull";
  const failed = await cycleBinding(p.source);
  assert.deepEqual(failed, [], "a forbidden notifications call reads nothing");
  assert.match(p.logs.join("\n"), /the notifications poll failed: the GitHub API answered 403/);
});

test("a low rate-limit budget stretches the interval, and the loop sleeps what the cycle asked for", async () => {
  const state = newState();
  state.notificationsHeaders = {
    "x-ratelimit-limit": "5000",
    "x-ratelimit-remaining": "60",
    "x-ratelimit-reset": String(Date.parse("2026-02-01T10:30:00Z") / 1000),
  };
  state.pull = "pull-open";
  const p = poller(state);
  // 1800 s until the reset, 60 requests left: one every 30 s — but the plain
  // interval is 60 s, which is longer, so the interval stands.
  const comfortable = await p.source.pollOnce(() => {});
  assert.equal(comfortable.rateLimited, false);
  assert.ok(comfortable.delayMs >= POLL_INTERVAL_MS);
  // Two left: 1800 s / 2 = one every 900 s.
  state.notificationsHeaders = {
    "x-ratelimit-limit": "5000",
    "x-ratelimit-remaining": "2",
    "x-ratelimit-reset": String(Date.parse("2026-02-01T10:30:00Z") / 1000),
  };
  const stretched = await p.source.pollOnce(() => {});
  assert.ok(stretched.delayMs >= 900_000, `the interval was stretched: ${stretched.delayMs} ms`);
  assert.match(p.logs.join("\n"), /the rate-limit budget is low/);

  // The loop: `start` runs cycles and sleeps what the cycle asked for, and
  // `stop` ends it without waiting for a real timer.
  const cycled: number[] = [];
  const looped = poller(state);
  const loopedSleeps: number[] = [];
  const client = new GitHubApiClient({
    baseUrl: "http://127.0.0.1:9",
    fetch: recordedGitHub(handlerFor(state)).fetch,
    log: () => {},
  });
  const source = new PollingEventSource({
    targets: () => [PR_TARGET],
    github: client,
    tokenFor: () => TOKEN,
    sleep: async (ms: number) => {
      loopedSleeps.push(ms);
      cycled.push(ms);
      if (cycled.length >= 2) await source.stop();
    },
    log: () => {},
  });
  source.start(() => {});
  const deadline = Date.now() + 5_000;
  while (cycled.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  await source.stop();
  assert.equal(cycled.length, 2, `the loop ran two cycles and stopped: ${JSON.stringify(loopedSleeps)}`);
  assert.ok(loopedSleeps.every((ms) => ms >= POLL_INTERVAL_MS), "each sleep was at least the interval");
  void looped;
});

test("a Binding whose Session has no token is skipped, and no Binding means no request at all", async () => {
  const state = newState();
  const fake = recordedGitHub(handlerFor(state));
  const client = new GitHubApiClient({ baseUrl: "http://127.0.0.1:9", fetch: fake.fetch, log: () => {} });
  let targets: WatchTarget[] = [];
  const source = new PollingEventSource({
    targets: () => targets,
    github: client,
    tokenFor: () => null,
    log: () => {},
  });
  const none = await source.pollOnce(() => {});
  assert.deepEqual(none, { delayMs: POLL_INTERVAL_MS, events: 0, rateLimited: false });
  assert.equal(fake.requests.length, 0, "no Binding, no request");

  targets = [PR_TARGET];
  const noToken = await source.pollOnce(() => {});
  assert.equal(noToken.events, 0);
  assert.equal(fake.requests.length, 0, "a Binding with no token is skipped, not polled without one");
});

test("a merged pull request whose timeline names closed before merged is still one merged event", async () => {
  // The first cycle seeds; afterwards the timeline lists a `closed` with a
  // lower event id than the `merged`: the merge is what happened, so the
  // poller delivers one `merged` event and never a `closed` before it.
  let merged = false;
  const fake = recordedGitHub((request) => {
    if (request.path === "/notifications") return recorded(githubFixture("notifications-pull"));
    if (request.path === "/repos/example/project/pulls/7") {
      return recorded(githubFixture(merged ? "pull-merged" : "pull-open"));
    }
    if (request.path === "/repos/example/project/issues/7/events") {
      if (!merged) return recorded(githubFixture("issue-events-labeled"));
      return recorded([
        { id: 9002, event: "closed", actor: { login: "octocat" }, created_at: "2026-02-01T12:00:00Z" },
        { id: 9003, event: "merged", actor: { login: "octocat" }, created_at: "2026-02-01T12:00:00Z" },
      ]);
    }
    if (request.path === "/repos/example/project/issues/7/comments") return recorded(githubFixture("issue-comments-first"));
    if (request.path === "/repos/example/project/pulls/7/comments") return recorded(githubFixture("review-comments-none"));
    if (request.path === "/repos/example/project/pulls/7/reviews") return recorded(githubFixture("reviews-none"));
    if (request.path.endsWith("/check-runs")) return recorded(githubFixture("check-runs-pending"));
    return null;
  });
  const client = new GitHubApiClient({ baseUrl: "http://127.0.0.1:9", fetch: fake.fetch, log: () => {} });
  const source = new PollingEventSource({
    targets: () => [PR_TARGET],
    github: client,
    tokenFor: () => TOKEN,
    clock: () => Date.parse("2026-02-01T10:00:00Z"),
    sleep: async () => {},
    log: () => {},
  });
  assert.deepEqual(await cycleBinding(source), [], "seeding");
  merged = true;
  const events = await cycleBinding(source);
  assert.deepEqual(
    events.map((event) => `${event.kind} ${event.id}`),
    ["merged merged"],
    "a merge is one merged event whatever order the timeline's closed and merged ids come in",
  );
  assert.equal(events[0]?.at, "2026-02-01T12:00:00Z", "the merged event's own time");
  assert.deepEqual(await cycleBinding(source), [], "and nothing more after it");
});

test("a merged pull request whose timeline names only closed still wakes one merged event", async () => {
  // The resource's own state is the backstop: the timeline names `closed`
  // only, the pull request is merged. The pending close is replaced by the
  // merge — one `merged` event, never a `closed` before it.
  let merged = false;
  const fake = recordedGitHub((request) => {
    if (request.path === "/notifications") return recorded(githubFixture("notifications-pull"));
    if (request.path === "/repos/example/project/pulls/7") {
      return recorded(githubFixture(merged ? "pull-merged" : "pull-open"));
    }
    if (request.path === "/repos/example/project/issues/7/events") {
      if (!merged) return recorded(githubFixture("issue-events-labeled"));
      return recorded([{ id: 9002, event: "closed", actor: { login: "octocat" }, created_at: "2026-02-01T12:00:00Z" }]);
    }
    if (request.path === "/repos/example/project/issues/7/comments") return recorded(githubFixture("issue-comments-first"));
    if (request.path === "/repos/example/project/pulls/7/comments") return recorded(githubFixture("review-comments-none"));
    if (request.path === "/repos/example/project/pulls/7/reviews") return recorded(githubFixture("reviews-none"));
    if (request.path.endsWith("/check-runs")) return recorded(githubFixture("check-runs-pending"));
    return null;
  });
  const client = new GitHubApiClient({ baseUrl: "http://127.0.0.1:9", fetch: fake.fetch, log: () => {} });
  const source = new PollingEventSource({
    targets: () => [PR_TARGET],
    github: client,
    tokenFor: () => TOKEN,
    clock: () => Date.parse("2026-02-01T10:00:00Z"),
    sleep: async () => {},
    log: () => {},
  });
  assert.deepEqual(await cycleBinding(source), [], "seeding");
  merged = true;
  const events = await cycleBinding(source);
  assert.deepEqual(
    events.map((event) => `${event.kind} ${event.id}`),
    ["merged merged"],
    "the pull request's own merged state decides: no closed event before the merge",
  );
  assert.equal(events[0]?.at, "2026-02-01T12:00:00Z");
  assert.deepEqual(await cycleBinding(source), [], "and nothing more after it");
});

test("two identities polled by one Factory keep their own notifications cursor", async () => {
  // Two Agents of two Sessions, two Git identities (two tokens). The
  // notifications API's `since` is per identity: what identity A has seen
  // must not hide what identity B has not seen yet.
  const TOKEN_A = TOKEN;
  const TOKEN_B = "ghp_T31recordedTokenBBBBBBBBBBBBBBBBBBBBBBB";
  const TARGET_A: WatchTarget = PR_TARGET;
  const TARGET_B: WatchTarget = {
    bindingId: "bnd_000000000002",
    sessionId: "ses_000000000002",
    agent: "worker",
    owner: "example",
    repo: "project",
    kind: "pr",
    number: 7,
    url: PR_URL,
  };
  const notification = (id: string, updatedAt: string): Record<string, unknown> => ({
    ...(githubFixture("notifications-pull") as Array<Record<string, unknown>>)[0],
    id,
    updated_at: updatedAt,
  });
  let aList: unknown[] = [notification("1", "2026-02-01T10:00:00Z")];
  let bList: unknown[] = [];
  let bComments: unknown = githubFixture("issue-comments-first");
  const fake = recordedGitHub((request) => {
    if (request.path === "/notifications") {
      const since = request.query.get("since");
      const list = (request.authorization === `Bearer ${TOKEN_A}` ? aList : bList) as Array<{ updated_at?: string }>;
      return recorded(since === null ? list : list.filter((entry) => (entry.updated_at ?? "") > since));
    }
    if (request.path === "/repos/example/project/pulls/7") return recorded(githubFixture("pull-open"));
    if (request.path === "/repos/example/project/issues/7/events") return recorded(githubFixture("issue-events-labeled"));
    if (request.path === "/repos/example/project/issues/7/comments") {
      return recorded(request.authorization === `Bearer ${TOKEN_B}` ? bComments : githubFixture("issue-comments-first"));
    }
    if (request.path === "/repos/example/project/pulls/7/comments") return recorded(githubFixture("review-comments-none"));
    if (request.path === "/repos/example/project/pulls/7/reviews") return recorded(githubFixture("reviews-none"));
    if (request.path.endsWith("/check-runs")) return recorded(githubFixture("check-runs-pending"));
    return null;
  });
  const client = new GitHubApiClient({ baseUrl: "http://127.0.0.1:9", fetch: fake.fetch, log: () => {} });
  const source = new PollingEventSource({
    targets: () => [TARGET_A, TARGET_B],
    github: client,
    tokenFor: (target) => (target.bindingId === TARGET_A.bindingId ? TOKEN_A : TOKEN_B),
    clock: () => Date.parse("2026-02-01T10:00:00Z"),
    sleep: async () => {},
    log: () => {},
  });
  // The seed cycle reads both identities; A has a notification, B none.
  assert.deepEqual(await cycleBinding(source), [], "seeding");
  assert.equal(fake.requests.filter((request) => request.path === "/notifications").length, 2, "one call per token");

  // Now identity A gets a newer notification at 11:00, and identity B gets one
  // at 10:30 (older than A's, newer than B has seen) with a new comment on its
  // pull request.
  aList = [notification("2", "2026-02-01T11:00:00Z")];
  bList = [notification("3", "2026-02-01T10:30:00Z")];
  bComments = githubFixture("issue-comments-second");
  const events = await cycleBinding(source);
  assert.deepEqual(
    events.map((event) => `${event.kind} ${event.id} ${event.bindingId}`),
    [`comment comment:1002 ${TARGET_B.bindingId}`],
    "identity B's comment is delivered: A's newer notification did not advance B's cursor",
  );
  // The next cycle asks with each identity's own newest time: B's is 10:30,
  // A's 11:00 — neither advanced the other's cursor.
  assert.deepEqual(await cycleBinding(source), [], "nothing new for either identity");
  const bCalls = fake.requests.filter(
    (request) => request.path === "/notifications" && request.authorization === `Bearer ${TOKEN_B}`,
  );
  assert.equal(bCalls.at(-1)?.query.get("since"), "2026-02-01T10:30:00Z", "B's cursor is B's own newest notification");
  const aCalls = fake.requests.filter(
    (request) => request.path === "/notifications" && request.authorization === `Bearer ${TOKEN_A}`,
  );
  assert.equal(aCalls.at(-1)?.query.get("since"), "2026-02-01T11:00:00Z", "A's cursor is A's own newest notification");
});
