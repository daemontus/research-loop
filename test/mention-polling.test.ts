/**
 * How the poller finds **mentions** of the bot: the recent comments, inline
 * comments and issues of every Project's repository, against a small GitHub in
 * memory (`test/helpers/github-world.ts`).
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { GitHubApiClient } from "../src/github/api.ts";
import type { RepositoryCursor } from "../src/github/diff.ts";
import type { MentionGitHubEvent, MentionSource } from "../src/github/event-source.ts";
import { POLL_INTERVAL_MS } from "../src/github/poll-budget.ts";
import { PollingEventSource } from "../src/github/poller.ts";
import { GitHubWorld } from "./helpers/github-world.ts";

const BOT = { id: "bot", login: "pat-a-mat-bot", token: "ghp_T34mentionToken0123456789abcdefgh" };
// The Project spells the repository in its own case; GitHub calls it Example/Project.
const SOURCE: MentionSource = { owner: "example", repo: "project", identity: BOT };

function setUp(sources: MentionSource[] = [SOURCE]) {
  const world = new GitHubWorld();
  world.issue(12);
  world.pull(7);
  const cursors = new Map<string, string>();
  const open = (): PollingEventSource =>
    new PollingEventSource({
      github: new GitHubApiClient({ baseUrl: "http://127.0.0.1:9", fetch: world.fetch }),
      cursors: {
        bindingCursor: () => null,
        setBindingCursor: () => {},
        repositoryCursor: (key) => {
          const text = cursors.get(key);
          return text === undefined ? null : (JSON.parse(text) as RepositoryCursor);
        },
        setRepositoryCursor: (key, cursor) => cursors.set(key, JSON.stringify(cursor)),
      },
      targets: () => [],
      mentions: () => sources,
      clock: () => world.now,
    });
  let source = open();
  return {
    world,
    cursors,
    restart: (): void => {
      source = open();
    },
    cycle: async (ms = POLL_INTERVAL_MS): Promise<MentionGitHubEvent[]> => {
      world.advance(ms);
      const events: MentionGitHubEvent[] = [];
      await source.pollOnce((event) => {
        if (event.kind === "mention") events.push(event);
      });
      return events;
    },
  };
}

test("a mention on an issue is one event, once; what was written before the first look is not", async () => {
  const h = setUp();
  h.world.comment(12, "alice", "@pat-a-mat-bot from long ago");
  assert.deepEqual(await h.cycle(), []);
  const comment = h.world.comment(12, "alice", '@Pat-A-Mat-Bot one-shot "add the test"');
  h.world.comment(12, "alice", "nothing for the bot");
  const [event, ...rest] = await h.cycle();
  assert.deepEqual(rest, []);
  assert.equal(event?.commentId, comment.id);
  assert.equal(event?.commentKind, "issue");
  assert.equal(event?.resourceKind, "issue");
  assert.equal(event?.number, 12);
  assert.equal(event?.actor, "alice");
  assert.equal(event?.url, "https://github.com/example/project/issues/12");
  for (let index = 0; index < 4; index += 1) assert.deepEqual(await h.cycle(), []);
  assert.equal(h.world.count(/notifications/), 0);
});

test("a pull request's mention is told apart from an issue's, in its conversation and on a line", async () => {
  const h = setUp();
  await h.cycle();
  const comment = h.world.comment(7, "alice", "@pat-a-mat-bot look");
  h.world.advance(1000);
  const { inline } = h.world.review(7, "alice", { inline: [{ path: "a.ts", line: 3, body: "@pat-a-mat-bot why?" }] });
  const events = await h.cycle();
  assert.deepEqual(
    events.map((event) => [event.commentId, event.resourceKind, event.commentKind, event.url]),
    [
      [comment.id, "pr", "issue", "https://github.com/example/project/pull/7"],
      [inline[0]?.id, "pr", "review", "https://github.com/example/project/pull/7"],
    ],
  );
  assert.equal(events[1]?.inline?.path, "a.ts");
  assert.equal(events[1]?.inline?.line, 3);
});

test("the description of a newly opened issue counts, a pull request's does not", async () => {
  const h = setUp();
  await h.cycle();
  h.world.issue(20, { body: '@pat-a-mat-bot one-shot "do it"' });
  h.world.pull(21, { body: "@pat-a-mat-bot hello" });
  const events = await h.cycle();
  assert.deepEqual(events.map((event) => [event.number, event.commentKind, event.actor]), [[20, "body", "alice"]]);
  assert.deepEqual(await h.cycle(), []);
});

test("an old comment that is edited to name the bot is not a mention", async () => {
  const h = setUp();
  const old = h.world.comment(12, "alice", "a typo");
  h.world.advance(600_000);
  await h.cycle();
  Object.assign(old, { body: "@pat-a-mat-bot now", updatedAt: h.world.iso(1000) });
  assert.deepEqual(await h.cycle(), []);
});

test("mentions written while the Factory was down, more than a page of them, arrive after the restart", async () => {
  const h = setUp();
  await h.cycle();
  for (let index = 0; index < 230; index += 1) {
    h.world.comment(12, "alice", `@pat-a-mat-bot number ${String(index)}`);
    h.world.advance(1000);
  }
  h.restart();
  const events = await h.cycle(3600_000);
  assert.equal(events.length, 230);
  assert.equal(events[0]?.body, "@pat-a-mat-bot number 0");
  assert.equal(events[229]?.body, "@pat-a-mat-bot number 229");
  assert.deepEqual(await h.cycle(), []);
});

test("a failed list loses nothing, the first look included", async () => {
  for (const path of [/issues\/comments$/, /pulls\/comments$/, /project\/issues$/]) {
    const h = setUp();
    h.world.failures.push({ path, failure: { status: 500 } });
    assert.deepEqual(await h.cycle(), []);
    h.world.comment(12, "alice", "@pat-a-mat-bot hi");
    assert.deepEqual(await h.cycle(), []);
    h.world.failures.length = 0;
    assert.equal((await h.cycle()).length, 1, String(path));
    assert.deepEqual(await h.cycle(), []);
  }
});

test("a comment that shows up late, with an earlier time than one already read, is still found", async () => {
  const h = setUp();
  await h.cycle();
  h.world.advance(60_000);
  h.world.comment(12, "alice", "@pat-a-mat-bot first");
  assert.equal((await h.cycle()).length, 1);
  const late = h.world.comment(12, "alice", "@pat-a-mat-bot late");
  late.createdAt = late.updatedAt = h.world.iso(-POLL_INTERVAL_MS - 20_000);
  assert.deepEqual((await h.cycle()).map((event) => event.body), ["@pat-a-mat-bot late"]);
});

test("a quiet repository costs nothing of the budget, and two spellings of one are read once", async () => {
  const h = setUp([SOURCE, { ...SOURCE, owner: "Example", repo: "Project" }]);
  await h.cycle();
  await h.cycle();
  const [asked, remaining] = [h.world.requests.length, h.world.remaining];
  await h.cycle();
  assert.equal(h.world.requests.length, asked + 3);
  assert.equal(h.world.remaining, remaining);
});

test("two bots on one repository each hear their own mentions", async () => {
  const other = { id: "other", login: "other-bot", token: "ghp_other" };
  const h = setUp([SOURCE, { ...SOURCE, identity: other }]);
  await h.cycle();
  h.world.comment(12, "alice", "@other-bot hi");
  assert.equal((await h.cycle()).length, 1);
  assert.equal(h.cursors.size, 2);
});
