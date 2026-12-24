/**
 * The polling `EventSource`, cycle by cycle, against a small GitHub in memory
 * (`test/helpers/github-world.ts`): no socket, an injected clock and sleep.
 *
 * What is proven here:
 *
 * - a Binding is told everything that happened after the state `watch` read,
 *   once, whichever of the poller's requests it falls between, whatever the
 *   ids of the different lists are, past the first page of a list, and after
 *   a restart;
 * - a cursor moves only after its events were recorded;
 * - nothing calls `GET /notifications`;
 * - CI is read from check runs and commit statuses, failures and re-runs
 *   included, and a token that may not read one of them still gets the other;
 * - a rate limit, a refused token or a missing repository of one identity does
 *   not hold up another, and the Owner's notice is raised once per streak.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { GitHubApiClient, GitHubApiError, parseWatchReference, type GitHubRateLimit } from "../src/github/api.ts";
import type { BindingCursor, RepositoryCursor } from "../src/github/diff.ts";
import { baselineOf } from "../src/github/diff.ts";
import type { BindingGitHubEvent, GitHubEvent, MentionSource, PollIdentity, WatchTarget } from "../src/github/event-source.ts";
import {
  MAX_AUTH_BACKOFF_MS,
  MIN_POLL_INTERVAL_MS,
  POLL_INTERVAL_MS,
  RATE_LIMIT_MARGIN_MS,
  authBackoffMs,
  rateLimitBackoffMs,
  spreadDelayMs,
} from "../src/github/poll-budget.ts";
import { PollingEventSource, type AccessProblem, type CursorStore } from "../src/github/poller.ts";
import { readResource } from "../src/github/snapshot.ts";
import { GITHUB_WAIT_EVENT_KINDS, isAllowlisted, waitKindOfEvent } from "../src/github/watch.ts";
import { WAIT_EVENT_KINDS } from "../src/sessions/bus.ts";
import { GitHubWorld } from "./helpers/github-world.ts";

const TOKEN = "ghp_T31recordedToken0123456789abcdefgh";
const PR_URL = "https://github.com/example/project/pull/7";
const ISSUE_URL = "https://github.com/example/project/issues/8";
const BOT: PollIdentity = { id: "bot", login: "pat-a-mat-bot", token: TOKEN };

function target(kind: "pr" | "issue", number: number, identity: PollIdentity | null = BOT): WatchTarget {
  return {
    bindingId: `bnd_${kind}${String(number)}`,
    sessionId: "ses_000000000001",
    agent: "worker",
    owner: "example",
    repo: "project",
    kind,
    number,
    url: `https://github.com/example/project/${kind === "pr" ? "pull" : "issues"}/${String(number)}`,
    identity,
  };
}

/** Cursors that outlive a poller, as the SQLite ones do. */
class MemoryCursors implements CursorStore {
  bindings = new Map<string, string>();
  repositories = new Map<string, string>();
  bindingCursor(id: string): BindingCursor | null {
    const text = this.bindings.get(id);
    return text === undefined ? null : (JSON.parse(text) as BindingCursor);
  }
  setBindingCursor(id: string, cursor: BindingCursor): void {
    this.bindings.set(id, JSON.stringify(cursor));
  }
  repositoryCursor(key: string): RepositoryCursor | null {
    const text = this.repositories.get(key);
    return text === undefined ? null : (JSON.parse(text) as RepositoryCursor);
  }
  setRepositoryCursor(key: string, cursor: RepositoryCursor): void {
    this.repositories.set(key, JSON.stringify(cursor));
  }
}

/** A world with an open pull request 7 and an open issue 8, and a poller over it. */
function setUp(options: { targets?: WatchTarget[]; mentions?: MentionSource[] } = {}) {
  const world = new GitHubWorld();
  world.pull(7);
  world.issue(8);
  const cursors = new MemoryCursors();
  const targets = options.targets ?? [target("pr", 7)];
  const problems: AccessProblem[] = [];
  const reopened: string[] = [];
  const logs: string[] = [];
  const client = (): GitHubApiClient => new GitHubApiClient({ baseUrl: "http://127.0.0.1:9", fetch: world.fetch });
  const open = (sleep?: (ms: number) => Promise<void>): PollingEventSource =>
    new PollingEventSource({
      github: client(),
      cursors,
      targets: () => targets,
      mentions: () => options.mentions ?? [],
      reopened: (entry) => {
        entry.closed = false;
        reopened.push(entry.bindingId);
      },
      onProblem: (problem) => problems.push(problem),
      clock: () => world.now,
      ...(sleep === undefined ? {} : { sleep }),
      log: (line) => logs.push(line),
    });
  let source = open();
  return {
    world,
    cursors,
    targets,
    problems,
    reopened,
    logs,
    open,
    get source() {
      return source;
    },
    /** What `watch` does: read the resource and store where the Binding starts. */
    watch: async (entry: WatchTarget = targets[0] as WatchTarget): Promise<void> => {
      const snapshot = await readResource(client(), entry, { token: TOKEN });
      cursors.setBindingCursor(entry.bindingId, baselineOf(snapshot));
    },
    /** A minute passes and the poller runs once. */
    cycle: async (ms = POLL_INTERVAL_MS): Promise<BindingGitHubEvent[]> => {
      world.advance(ms);
      const events: GitHubEvent[] = [];
      await source.pollOnce((event) => events.push(event));
      return events.filter((event): event is BindingGitHubEvent => event.kind !== "mention");
    },
    restart: (): void => {
      source = open();
    },
  };
}

const kinds = (events: readonly BindingGitHubEvent[]): string[] => events.map((event) => event.kind);
const HEAD = "a".repeat(40);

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

test("spreadDelayMs stretches the interval by what the cycles really cost", () => {
  const now = Date.parse("2026-02-01T10:00:00Z");
  const limit = (remaining: number, seconds = 600): GitHubRateLimit => ({
    limit: 5000,
    remaining,
    resetAt: new Date(now + seconds * 1000).toISOString(),
    retryAfterMs: null,
  });
  assert.equal(spreadDelayMs(limit(4990), 10, now, POLL_INTERVAL_MS), POLL_INTERVAL_MS, "plenty left");
  // 100 left, half of it the poller's: 5 cycles of 10 requests in 600 s.
  assert.equal(spreadDelayMs(limit(100), 10, now, POLL_INTERVAL_MS), 120_000);
  assert.equal(spreadDelayMs(limit(100), 1, now, POLL_INTERVAL_MS), POLL_INTERVAL_MS, "a cheap cycle stays at the interval");
  assert.equal(spreadDelayMs(limit(5), 10, now, POLL_INTERVAL_MS), 600_000 + RATE_LIMIT_MARGIN_MS, "not one more cycle: the reset");
  // Nothing was charged, nothing is known, or the window is over: the interval.
  assert.equal(spreadDelayMs(limit(1), 0, now, POLL_INTERVAL_MS), POLL_INTERVAL_MS);
  assert.equal(spreadDelayMs(null, 10, now, POLL_INTERVAL_MS), POLL_INTERVAL_MS);
  assert.equal(spreadDelayMs(limit(1, -1), 10, now, POLL_INTERVAL_MS), POLL_INTERVAL_MS);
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
// A Binding: nothing is lost, nothing is told twice
// ---------------------------------------------------------------------------

test("a Binding hears only what came after `watch`, each once, and never through the notifications API", async () => {
  const h = setUp();
  h.world.comment(7, "alice", "before the watch");
  h.world.review(7, "alice", { state: "APPROVED", body: "old" });
  await h.watch();
  assert.deepEqual(await h.cycle(), []);

  const comment = h.world.comment(7, "alice", "Please rename it.");
  const [event, ...rest] = await h.cycle();
  assert.deepEqual(rest, []);
  assert.equal(event?.kind, "comment");
  assert.equal(event?.id, `comment:${String(comment.id)}`);
  assert.equal(event?.actor, "alice");
  assert.equal(event?.body, "Please rename it.");
  assert.equal(event?.url, PR_URL);
  assert.match(event?.commentUrl ?? "", /#issuecomment-\d+$/);
  assert.deepEqual(await h.cycle(), []);
  assert.equal(h.world.count(/notifications/), 0);
});

test("a comment and a CI failure between `watch` and the first poll are told by the first poll", async () => {
  const h = setUp();
  await h.watch();
  h.world.comment(7, "alice", "right after");
  h.world.checks(HEAD, { build: "failure" });
  assert.deepEqual(kinds(await h.cycle()), ["comment", "ci"]);
});

test("an inline comment is told although its id is far below every conversation comment's", async () => {
  const h = setUp();
  await h.watch();
  const conversation = h.world.comment(7, "alice", "a conversation comment");
  assert.deepEqual(kinds(await h.cycle()), ["comment"]);
  const { inline } = h.world.review(7, "bob", { inline: [{ path: "src/app.ts", line: 12, body: "Why?" }] });
  assert.ok((inline[0]?.id ?? 0) < conversation.id);
  const events = await h.cycle();
  assert.deepEqual(kinds(events), ["review_comment"], "a single comment is a comment, not a review");
  assert.equal(events[0]?.id, `review_comment:${String(inline[0]?.id)}`);
  assert.equal(events[0]?.inline?.path, "src/app.ts");
  assert.equal(events[0]?.inline?.line, 12);
  assert.match(events[0]?.inline?.url ?? "", /#discussion_r\d+$/);
});

test("a review that was started early and submitted late has a lower id and is told", async () => {
  const h = setUp();
  await h.watch();
  h.world.review(7, "alice", { state: "APPROVED", body: "fine" });
  assert.deepEqual(kinds(await h.cycle()), ["review"]);
  h.world.review(7, "bob", { id: 100, state: "CHANGES_REQUESTED", body: "not fine" });
  const events = await h.cycle();
  assert.deepEqual(events.map((event) => [event.id, event.reviewState]), [["review:100", "CHANGES_REQUESTED"]]);
});

test("a review arrives as one event with its inline comments", async () => {
  const h = setUp();
  await h.watch();
  const { review, inline } = h.world.review(7, "alice", {
    state: "CHANGES_REQUESTED",
    body: "Two things.",
    inline: [
      { path: "a.ts", line: 1, body: "first" },
      { path: "b.ts", line: 2, body: "second" },
    ],
  });
  const events = await h.cycle();
  assert.deepEqual(events.map((event) => event.id), [`review:${String(review.id)}`]);
  assert.deepEqual(events[0]?.comments?.map((entry) => [entry.id, entry.path, entry.line, entry.body]), [
    [inline[0]?.id, "a.ts", 1, "first"],
    [inline[1]?.id, "b.ts", 2, "second"],
  ]);
  assert.deepEqual(await h.cycle(), []);
});

test("a review submitted between the reviews request and the comments request still arrives as one", async () => {
  const h = setUp();
  await h.watch();
  let done = false;
  h.world.before = (path) => {
    if (done || !path.endsWith("/pulls/7/comments")) return;
    done = true;
    h.world.review(7, "alice", { body: "whole", inline: [{ path: "a.ts", line: 1, body: "part" }] });
  };
  assert.deepEqual(await h.cycle(), [], "its comments wait for it");
  const events = await h.cycle();
  assert.deepEqual(kinds(events), ["review"]);
  assert.equal(events[0]?.comments?.length, 1);
});

test("a failure of any one of a cycle's requests loses nothing", async () => {
  const paths = [/\/pulls\/7$/, /\/issues\/7\/comments$/, /\/pulls\/7\/comments$/, /\/pulls\/7\/reviews$/, /\/check-runs$/, /\/status$/];
  for (const path of paths) {
    const h = setUp();
    await h.watch();
    h.world.comment(7, "alice", "one");
    h.world.review(7, "alice", { state: "APPROVED", body: "two" });
    h.world.checks(HEAD, { build: "failure" });
    h.world.failures.push({ path, failure: { status: 502 } });
    assert.deepEqual(await h.cycle(), [], String(path));
    h.world.failures.length = 0;
    assert.deepEqual(kinds(await h.cycle()), ["comment", "review", "ci"], String(path));
    assert.deepEqual(await h.cycle(), [], String(path));
  }
});

test("a cursor moves only after its events were recorded: a listener that throws gets them again", async () => {
  const h = setUp();
  await h.watch();
  h.world.comment(7, "alice", "one");
  h.world.advance(POLL_INTERVAL_MS);
  await h.source.pollOnce(() => {
    throw new Error("the disk is full");
  });
  assert.match(h.logs.join("\n"), /the disk is full/);
  assert.deepEqual(kinds(await h.cycle()), ["comment"]);
});

test("what happened while the Factory was down arrives after the restart", async () => {
  const h = setUp();
  await h.watch();
  h.world.comment(7, "alice", "one");
  assert.deepEqual(kinds(await h.cycle()), ["comment"]);
  h.world.comment(7, "alice", "two");
  h.world.advance(3600_000);
  h.world.close(7, true);
  h.restart();
  const events = await h.cycle();
  assert.deepEqual(kinds(events), ["comment", "merged"], "the words before the end, and only the new ones");
  assert.equal(events[0]?.body, "two");
});

test("a comment past the first page of a long conversation is told", async () => {
  const h = setUp();
  for (let index = 0; index < 250; index += 1) h.world.comment(7, "alice", `old ${String(index)}`);
  await h.watch();
  h.world.comment(7, "alice", "the 251st");
  assert.deepEqual((await h.cycle()).map((event) => event.body), ["the 251st"]);
});

test("a comment that opens a second page is told, although the first page did not change", async () => {
  const h = setUp();
  for (let index = 0; index < 100; index += 1) h.world.comment(7, "alice", `comment ${String(index)}`);
  await h.watch();
  await h.cycle();
  h.world.comment(7, "alice", "number 101");
  assert.deepEqual((await h.cycle()).map((event) => event.body), ["number 101"]);
});

test("a merged pull request is one merged event and a closed one a closed event; an issue closes too", async () => {
  const issue = target("issue", 8);
  const h = setUp({ targets: [target("pr", 7), issue] });
  await h.watch();
  await h.watch(issue);
  h.world.close(7, true);
  h.world.close(8);
  const events = await h.cycle();
  assert.deepEqual(events.map((event) => [event.kind, event.url]), [["merged", PR_URL], ["closed", ISSUE_URL]]);
  assert.match(events[0]?.id ?? "", /^merged:bnd_pr7:/);
  assert.equal(h.world.count(/pulls\/8/), 0, "an issue's reads never touch the pull request endpoints");
  assert.deepEqual(await h.cycle(), []);
});

test("an issue that was closed costs one request a cycle, and is told of again once it is open", async () => {
  const issue = target("issue", 8);
  const h = setUp({ targets: [issue] });
  await h.watch(issue);
  h.world.close(8);
  assert.deepEqual(kinds(await h.cycle()), ["closed"]);
  // What `BindingService.targets` says of it from now on.
  issue.closed = true;
  h.world.comment(8, "alice", "while it was closed");
  const before = h.world.requests.length;
  assert.deepEqual(await h.cycle(), []);
  assert.equal(h.world.requests.length - before, 1);
  assert.deepEqual(h.reopened, []);

  Object.assign(h.world.issues.get(8) as object, { state: "open", closedAt: null, updatedAt: h.world.iso() });
  assert.deepEqual((await h.cycle()).map((event) => event.body), ["while it was closed"]);
  assert.deepEqual(h.reopened, [issue.bindingId]);
  h.world.close(8);
  assert.deepEqual(kinds(await h.cycle()), ["closed"], "it can end again");
});

test("a Binding from before cursors were stored starts from now, but an end it missed is told", async () => {
  const h = setUp();
  h.world.comment(7, "alice", "old");
  assert.deepEqual(await h.cycle(), []);
  const ended = setUp();
  ended.world.close(7, true);
  assert.deepEqual(kinds(await ended.cycle()), ["merged"]);
});

// ---------------------------------------------------------------------------
// CI
// ---------------------------------------------------------------------------

test("a failed check is told at once with its name and URL, and the rest only when more fails", async () => {
  const h = setUp();
  await h.watch();
  h.world.checks(HEAD, { lint: "failure", build: null, test: null });
  const [early] = await h.cycle();
  assert.equal(early?.ciConclusion, "failure");
  assert.equal(early?.ci?.pending, 2);
  assert.deepEqual(early?.ci?.failing.map((check) => check.name), ["lint"]);
  assert.match(early?.ci?.failing[0]?.url ?? "", /\/runs\/\d+$/);
  h.world.checks(HEAD, { lint: "failure", build: "success", test: null });
  assert.deepEqual(await h.cycle(), []);
  h.world.checks(HEAD, { lint: "failure", build: "success", test: "timed_out" });
  const [full] = await h.cycle();
  assert.deepEqual(full?.ci?.failing.map((check) => check.name), ["lint", "test"]);
  assert.deepEqual(await h.cycle(), []);
});

test("a success is told once it was seen twice: the first check to pass does not speak for the others", async () => {
  const h = setUp();
  await h.watch();
  h.world.checks(HEAD, { lint: "success" });
  assert.deepEqual(await h.cycle(), []);
  h.world.checks(HEAD, { lint: "success", build: null });
  assert.deepEqual(await h.cycle(), []);
  h.world.checks(HEAD, { lint: "success", build: "success" });
  assert.deepEqual(await h.cycle(), []);
  const [event] = await h.cycle();
  assert.equal(event?.ciConclusion, "success");
  assert.equal(event?.ci?.total, 2);
  assert.deepEqual(await h.cycle(), []);
});

test("a re-run on the same commit is a new result, failed or passed", async () => {
  const h = setUp();
  await h.watch();
  h.world.checks(HEAD, { build: "failure" });
  const [first] = await h.cycle();
  h.world.checks(HEAD, { build: "failure" }, { rerun: true });
  const [second] = await h.cycle();
  assert.equal(second?.ciConclusion, "failure");
  assert.notEqual(second?.id, first?.id);
  h.world.checks(HEAD, { build: "success" }, { rerun: true });
  assert.deepEqual(await h.cycle(), []);
  assert.equal((await h.cycle())[0]?.ciConclusion, "success");
});

test("commit statuses count as CI, and a token that may not read check runs still gets them", async () => {
  const h = setUp();
  h.world.failures.push({ path: /check-runs$/, failure: { status: 403, message: "Resource not accessible by personal access token" } });
  await h.watch();
  h.world.statuses.set(HEAD, [{ id: 501, context: "ci/external", state: "failure" }]);
  const [event] = await h.cycle();
  assert.equal(event?.ciConclusion, "failure");
  assert.deepEqual(event?.ci?.failing.map((check) => check.name), ["ci/external"]);
  assert.deepEqual(event?.ci?.unreadable, ["check runs"]);
});

test("CI that had failed before `watch` is not told again; the next push is", async () => {
  const h = setUp();
  h.world.checks(HEAD, { build: "failure" });
  await h.watch();
  assert.deepEqual(await h.cycle(), []);
  const next = "b".repeat(40);
  h.world.pull(7, { headSha: next });
  h.world.checks(next, { build: "failure" });
  assert.equal((await h.cycle())[0]?.ci?.headSha, next);
});

// ---------------------------------------------------------------------------
// Budget, refusals, identities
// ---------------------------------------------------------------------------

test("a quiet cycle is answered 304 throughout and costs nothing of the budget", async () => {
  const h = setUp();
  await h.watch();
  await h.cycle();
  const before = h.world.remaining;
  await h.cycle();
  assert.equal(h.world.remaining, before);
  const [status] = h.source.status();
  assert.equal(status?.chargedRequests, 0);
  assert.ok((status?.requests ?? 0) >= 6);
});

test("a rate limit is waited out, and what happened meanwhile is told after it", async () => {
  const h = setUp();
  await h.watch();
  h.world.comment(7, "alice", "during the limit");
  h.world.failures.push({
    path: /./,
    failure: {
      status: 403,
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor((h.world.now + 600_000) / 1000)) },
    },
  });
  assert.deepEqual(await h.cycle(), []);
  assert.equal(h.world.requests.at(-1)?.status, 403);
  const asked = h.world.requests.length;
  assert.deepEqual(await h.cycle(), []);
  assert.equal(h.world.requests.length, asked, "nothing is asked before the reset");
  h.world.failures.length = 0;
  assert.deepEqual(kinds(await h.cycle(600_000)), ["comment"]);
});

test("a refused token backs off, is reported once, and does not hold up another identity", async () => {
  const other: PollIdentity = { id: "other", login: "other-bot", token: "ghp_other" };
  const h = setUp({ targets: [target("pr", 7), target("issue", 8, other)] });
  await h.watch();
  await h.watch(h.targets[1] as WatchTarget);
  h.world.failures.push({ path: /./, token: TOKEN, failure: { status: 401, message: "Bad credentials" } });
  h.world.comment(8, "alice", "for the other one");
  assert.deepEqual((await h.cycle()).map((event) => event.url), [ISSUE_URL]);
  for (let index = 0; index < 10; index += 1) await h.cycle();
  assert.deepEqual(h.problems.map((problem) => [problem.kind, problem.identity.id, problem.status]), [["authentication", "bot", 401]]);
  const refused = h.world.requests.filter((request) => request.status === 401).length;
  assert.ok(refused <= 5, `the refused token is tried less and less often (${String(refused)} times in 11 minutes)`);
  const status = h.source.status();
  assert.ok((status.find((entry) => entry.identity === "bot")?.authenticationFailures ?? 0) >= 3);
  assert.equal(status.find((entry) => entry.identity === "other")?.lastError, null);

  // A corrected token is another token: it is tried at the next look.
  h.targets[0] = target("pr", 7, { ...BOT, token: "ghp_new" });
  h.world.comment(7, "alice", "while the token was refused");
  assert.deepEqual(kinds(await h.cycle()), ["comment"]);
  assert.equal(authBackoffMs(20, POLL_INTERVAL_MS), MAX_AUTH_BACKOFF_MS);
});

test("a repository that stays missing is reported once; its Bindings are still read", async () => {
  const gone: MentionSource = { owner: "example", repo: "gone", identity: BOT };
  const h = setUp({ mentions: [gone] });
  await h.watch();
  h.world.comment(7, "alice", "still heard");
  assert.deepEqual(kinds(await h.cycle()), ["comment"]);
  for (let index = 0; index < 5; index += 1) await h.cycle();
  assert.deepEqual(h.problems.map((problem) => [problem.kind, problem.repository, problem.status]), [["repository", "example/gone", 404]]);
  const [status] = h.source.status();
  assert.deepEqual(status?.repositories.map((entry) => [entry.repo, entry.mentions, entry.bindings, entry.error === null]), [
    ["gone", true, 0, false],
    ["project", false, 1, true],
  ]);
});

test("the loop sleeps what the cycle asked for, and stops", async () => {
  const h = setUp();
  await h.watch();
  h.world.remaining = 40;
  h.world.resetAt = h.world.now + 3600_000;
  h.world.comment(7, "alice", "one");
  const sleeps: number[] = [];
  let source: PollingEventSource | null = null;
  await new Promise<void>((resolve) => {
    source = h.open(async (ms) => {
      sleeps.push(ms);
      h.world.advance(ms);
      if (sleeps.length === 3) resolve();
    });
    source.start(() => {});
  });
  await (source as PollingEventSource | null)?.stop();
  assert.ok(sleeps.slice(0, 3).every((ms) => ms === POLL_INTERVAL_MS), "a look costs nothing, so it is never further away");
  assert.match(h.logs.join("\n"), /the rate-limit budget is low/);
  const seen = h.world.requests.length;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.world.requests.length, seen);
});

test("a Binding whose Session has no token is skipped, and nothing to read means no request", async () => {
  const h = setUp({ targets: [target("pr", 7, null)] });
  assert.deepEqual(await h.cycle(), []);
  assert.equal(h.world.requests.length, 0);
  assert.deepEqual(h.source.status(), []);
});
