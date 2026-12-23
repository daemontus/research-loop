/**
 * Ticket 34: the polling `EventSource`'s **mention sweep**, against recorded
 * GitHub API responses.
 *
 * Nothing here opens a socket: the poller is handed a `GitHubApiClient` whose
 * `fetch` answers from `test/fixtures/github/*.json` (recorded responses) and
 * records every request, with a fake clock and a fake sleep. What is proven:
 *
 * - mentions are read even when there is **no Binding at all** — an unbound
 *   issue has no `WatchTarget`, so the notifications API's own subjects are
 *   what brings a mention in;
 * - the first sweep of a resource is bounded by the sweep's own start: a comment
 *   written before the Factory looked for mentions is not a mention, and the
 *   comment whose `@mention` produced the notification **is** — the first
 *   mention on a fresh issue must not be dropped;
 * - a comment that names the bot's login is **one** `mention` event, with the
 *   comment's own id, its author and its text; a comment that does not name it
 *   is nothing;
 * - the bot's own comment is delivered like any other (the *Factory* decides
 *   that a bot's own comment is never a command, so the poller states the fact
 *   and does not judge it);
 * - a notification for a repository that is not a Project reads no comments at
 *   all;
 * - a pull request's mention carries `resourceKind: "pr"` and the pull
 *   request's URL; an issue's carries `"issue"` and the issue's URL;
 * - a rate-limited notifications call backs the cycle off and loses nothing.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { GitHubApiClient } from "../src/github/api.ts";
import {
  MIN_POLL_INTERVAL_MS,
  POLL_INTERVAL_MS,
  PollingEventSource,
  type GitHubEvent,
  type MentionGitHubEvent,
  type MentionSource,
  type WatchTarget,
} from "../src/github/event-source.ts";
import { githubFixture, recorded, recordedGitHub, type RecordedRequest, type RecordedResponse } from "./helpers/github.ts";

const TOKEN = "ghp_T34recordedToken0123456789abcdefgh";
const LOGIN = "pat-a-mat-bot";

const SOURCE: MentionSource = { owner: "example", repo: "project", login: LOGIN, token: TOKEN };

/** What the recorded GitHub answered with, cycle by cycle. */
interface ApiState {
  notifications: string | null;
  notificationsError: { status: number; headers: Record<string, string> } | null;
  issueComments: string | null;
  pullComments: string | null;
  reviewComments: string | null;
}

function newState(): ApiState {
  return {
    notifications: "notifications-mention-issue",
    notificationsError: null,
    issueComments: "issue-comments-mention-issue",
    pullComments: "issue-comments-mention-pull",
    reviewComments: null,
  };
}

function handlerFor(state: ApiState): (request: RecordedRequest) => RecordedResponse | null {
  return (request) => {
    if (request.path === "/notifications") {
      if (state.notificationsError !== null) {
        return {
          status: state.notificationsError.status,
          headers: state.notificationsError.headers,
          body: { message: "API rate limit exceeded for user ID 1." },
        };
      }
      if (state.notifications === null) return recorded([]);
      return recorded(githubFixture(state.notifications));
    }
    if (request.path === "/repos/example/project/issues/12/comments") {
      return state.issueComments === null ? recorded([]) : recorded(githubFixture(state.issueComments));
    }
    if (request.path === "/repos/example/project/issues/7/comments") {
      return state.pullComments === null ? recorded([]) : recorded(githubFixture(state.pullComments));
    }
    if (request.path === "/repos/example/project/pulls/7/comments") {
      return state.reviewComments === null ? recorded([]) : recorded(githubFixture(state.reviewComments));
    }
    return null;
  };
}

function poller(state: ApiState, options: { mentions?: MentionSource[]; targets?: WatchTarget[] } = {}) {
  const fake = recordedGitHub(handlerFor(state));
  const client = new GitHubApiClient({ baseUrl: "http://127.0.0.1:9", fetch: fake.fetch, log: () => {} });
  const sleeps: number[] = [];
  const logs: string[] = [];
  let now = Date.parse("2026-02-01T10:00:00Z");
  const source = new PollingEventSource({
    targets: () => options.targets ?? [],
    github: client,
    tokenFor: () => TOKEN,
    mentions: () => options.mentions ?? [SOURCE],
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
    advance: (ms: number): void => {
      now += ms;
    },
  };
}

async function cycle(source: PollingEventSource): Promise<GitHubEvent[]> {
  const events: GitHubEvent[] = [];
  await source.pollOnce((event) => events.push(event));
  return events;
}

/** Only the `mention` events of one cycle (a cycle with no targets delivers nothing else). */
async function mentionsOf(source: PollingEventSource): Promise<MentionGitHubEvent[]> {
  const events = await cycle(source);
  assert.deepEqual(
    events.filter((event) => event.kind !== "mention"),
    [],
    "a poller with no Binding targets delivers no Binding event",
  );
  return events.filter((event): event is MentionGitHubEvent => event.kind === "mention");
}

// ---------------------------------------------------------------------------

test("the first sweep delivers the comment whose mention brought the resource in, and nothing older than the sweep itself", async () => {
  // The poller's clock starts at 2026-02-01T10:00:00Z: the sweep's own start.
  // A mention from before that (the fixture's comment 1900, 31 January) was
  // there before the Factory looked for mentions: it is not a mention.
  const state = newState();
  state.issueComments = "issue-comments-mention-old";
  const p = poller(state);
  assert.equal(
    p.requests.length,
    0,
    "nothing is requested before the first cycle",
  );
  assert.deepEqual(await mentionsOf(p.source), [], "a comment from before the sweep started is not a mention");
  assert.deepEqual(
    p.requests.map((request) => `${request.method} ${request.path}`),
    ["GET /notifications", "GET /repos/example/project/issues/12/comments"],
    "the notification's subject is read: one notifications call and one comment read",
  );
  assert.equal(p.requests[0]?.authorization, `Bearer ${TOKEN}`, "the identity's token, and nothing else");

  // Now the recorded fixture: comment 2002 is the command at 10:04 that
  // produced the notification itself (updated 10:05), and 2003 is the bot's
  // own comment at 10:05 — both are newer than the sweep's start.
  state.issueComments = "issue-comments-mention-issue";
  const events = await mentionsOf(p.source);
  assert.deepEqual(
    events.map((event) => `${event.id} ${event.actor ?? "none"}`),
    ["mention:2002 octocat", "mention:2003 pat-a-mat-bot"],
    "the coordinate comment and the bot's own are delivered; nothing older is",
  );
  const mention = events[0] as MentionGitHubEvent;
  assert.deepEqual(mention, {
    kind: "mention",
    id: "mention:2002",
    owner: "example",
    repo: "project",
    number: 12,
    url: "https://github.com/example/project/issues/12",
    actor: "octocat",
    body: '@pat-a-mat-bot one-shot "Add the missing test"',
    at: "2026-02-01T10:04:00Z",
    commentId: 2002,
    resourceKind: "issue",
    commentKind: "issue",
  });
  // The same comments again: nothing is delivered twice.
  assert.deepEqual(await mentionsOf(p.source), [], "a comment is one mention, once");

  // A poller that starts now and reads this issue for the very first time:
  // the comment that mentions the bot is delivered at once — the first mention
  // on a fresh issue is the headline case, and it is not swallowed by a seed.
  const fresh = poller(newState());
  const first = await mentionsOf(fresh.source);
  assert.deepEqual(
    first.map((event) => event.id),
    ["mention:2002", "mention:2003"],
    "the first sweep of a fresh issue delivers the trigger mention",
  );
});

test("a pull request's mention carries its own URL — from its conversation and from an inline review comment", async () => {
  const state = newState();
  state.notifications = "notifications-mention-pull";
  // A pull request's conversation is its issue comments; its inline review
  // comments are read too, and GitHub's issue and review comments share one id
  // space, so the one cursor covers both.
  state.pullComments = null;
  const p = poller(state);
  assert.deepEqual(await mentionsOf(p.source), [], "no comment yet");
  assert.deepEqual(
    p.requests.map((request) => request.path),
    [
      "/notifications",
      "/repos/example/project/issues/7/comments",
      "/repos/example/project/pulls/7/comments",
    ],
    "the pull request's conversation comments and its inline review comments are read",
  );
  state.pullComments = "issue-comments-mention-pull";
  state.reviewComments = "review-comments-mention-pull";
  const events = await mentionsOf(p.source);
  assert.deepEqual(
    events.map((event) => `${event.id} ${event.commentKind}`),
    ["mention:2101 issue", "mention:3001 review"],
    "one mention per comment, in id order, each with the kind of comment it is",
  );
  assert.deepEqual(events[0], {
    kind: "mention",
    id: "mention:2101",
    owner: "example",
    repo: "project",
    number: 7,
    url: "https://github.com/example/project/pull/7",
    actor: "octocat",
    body: "@pat-a-mat-bot please look at the failing check",
    at: "2026-02-01T10:04:00Z",
    commentId: 2101,
    resourceKind: "pr",
    commentKind: "issue",
  });
  const inline = events[1] as MentionGitHubEvent;
  assert.equal(inline.commentId, 3001);
  assert.equal(inline.commentKind, "review", "an inline review comment keeps its own kind: review_comment:<id>");
  assert.equal(inline.resourceKind, "pr");
  assert.equal(inline.url, "https://github.com/example/project/pull/7");
  assert.equal(inline.actor, "octocat");
  assert.equal(inline.body, "@pat-a-mat-bot please fix this line");
  assert.equal(inline.at, "2026-02-01T10:06:00Z");
  assert.deepEqual(await mentionsOf(p.source), [], "a comment is one mention, once");

  // An issue's sweep never reads review comments (an issue has none).
  const issue = poller({ ...newState(), issueComments: null });
  assert.deepEqual(await mentionsOf(issue.source), []);
  assert.deepEqual(
    issue.requests.map((request) => request.path),
    ["/notifications", "/repos/example/project/issues/12/comments"],
  );
});

test("every comment that names the login is one mention event — the bot's own included", async () => {
  const state = newState();
  // Seed on the issue's first comment only, so the three comments of the
  // second fixture are all newer than the cursor.
  state.issueComments = "issue-comments-first";
  const p = poller(state);
  assert.deepEqual(await mentionsOf(p.source), [], "seeding on the first comment");
  state.issueComments = "issue-comments-mention-second";
  const events = await mentionsOf(p.source);
  assert.deepEqual(
    events.map((event) => `${event.id} ${event.actor ?? "none"}`),
    ["mention:2002 octocat", "mention:2003 pat-a-mat-bot", "mention:2004 mallory"],
    "2001 (no mention) is nothing; the command, the bot's own comment and the stranger's are one event each",
  );
  assert.deepEqual(
    events.map((event) => event.commentId),
    [2002, 2003, 2004],
    "each mention carries the comment's own id: what a reply is deduplicated by",
  );
  // The poller states the fact; the Factory is what decides that the bot's own
  // comment is never a command (test/mention-factory.test.ts).
  assert.match(events[0]?.body ?? "", /^@pat-a-mat-bot one-shot "Add the missing test"$/);
  assert.equal(events[1]?.actor, "pat-a-mat-bot");
});

test("a notification for a repository that is not a Project reads no comments, and no mentions means no call at all", async () => {
  const state = newState();
  // No mention source: the poller makes no request at all (no targets either).
  const idle = poller(state, { mentions: [] });
  assert.deepEqual(await cycle(idle.source), []);
  assert.deepEqual(idle.requests, [], "nothing to poll: no notifications call, no comment read");

  // A notification for another repository: only the notifications call.
  state.notifications = "notifications-other-repo";
  const p = poller(state, {
    mentions: [{ owner: "example", repo: "project", login: LOGIN, token: TOKEN }],
  });
  assert.deepEqual(await mentionsOf(p.source), []);
  assert.deepEqual(
    p.requests.map((request) => request.path),
    ["/notifications"],
    "a notification for a repository no Project names reads nothing",
  );
});

test("a rate-limited notifications call backs the mention sweep off and loses nothing", async () => {
  const state = newState();
  state.notificationsError = {
    status: 403,
    headers: { "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Date.parse("2026-02-01T10:02:00Z") / 1000) },
  };
  const p = poller(state);
  const result = await p.source.pollOnce((event) => {
    throw new Error(`no event may arrive while rate limited: ${JSON.stringify(event)}`);
  });
  assert.equal(result.rateLimited, true);
  assert.equal(result.events, 0);
  assert.equal(result.delayMs, 120_000 + 1_000, "it waits for the reset, plus the margin");
  assert.deepEqual(p.requests.map((request) => request.path), ["/notifications"], "no comment read while limited");
  assert.match(p.logs.join("\n"), /rate limited; waiting \d+ ms before the next poll/);

  // The limit clears: the next cycle reads the resource for the first time, and
  // the mention that came in with the notification is delivered — nothing was
  // lost by the backoff.
  state.notificationsError = null;
  const events = await mentionsOf(p.source);
  assert.deepEqual(
    events.map((event) => event.id),
    ["mention:2002", "mention:2003"],
    "nothing was lost by the backoff: the first successful sweep delivers the trigger mention",
  );
  assert.deepEqual(await mentionsOf(p.source), [], "and then nothing twice");
  assert.ok(MIN_POLL_INTERVAL_MS <= POLL_INTERVAL_MS);
});
