/** The GitHub page over stubbed API answers: polling status, mentions, Bindings and the token check. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";

import type { Binding, GitHubStatusResponse, GitIdentityCheck, Mention } from "../src/schema.ts";
import { completeSetup, startDaemonProcess } from "./helpers/daemon.ts";

const AT = "2026-01-02T03:04:05.000Z";
const STATUS: GitHubStatusResponse = {
  eventSource: "polling",
  intervalSeconds: 60,
  identities: [
    {
      identity: "bot",
      login: "example-bot",
      hasToken: true,
      state: "failing",
      lastSuccessAt: null,
      lastError: { message: "GitHub answered 502", at: AT },
      nextPollAt: AT,
      authenticationFailures: 0,
      rateBudget: { limit: 5000, remaining: 4321, resetAt: AT },
      lastCycleRequests: 3,
      lastCycleChargedRequests: 1,
      repositories: [
        { owner: "example", repo: "widgets", mentions: true, bindings: 1, error: { message: "404: no access", at: AT } },
      ],
    },
  ],
};
const mention = (id: string, change: Partial<Mention>): Mention => ({
  id,
  place: "issue",
  owner: "example",
  repo: "widgets",
  number: 12,
  resourceKind: "issue",
  url: "https://github.com/example/widgets/issues/12",
  commentUrl: null,
  actor: "octocat",
  text: "@example-bot please fix",
  action: "started",
  sessionId: null,
  detail: null,
  replyCommentId: null,
  attempts: 0,
  nextAttemptAt: null,
  createdAt: AT,
  updatedAt: AT,
  ...change,
});
const MENTIONS = [
  mention("comment:1", { sessionId: "ses_0123456789ab" }),
  mention("comment:2", { action: "refused", detail: "mallory is not on the Allowlist" }),
  mention("comment:3", { action: "received", attempts: 2, nextAttemptAt: AT }),
];
const BINDING: Binding & { releasedAt: string | null } = {
  id: "bnd_0123456789ab",
  sessionId: "ses_0123456789ab",
  agent: "worker",
  host: "github.com",
  owner: "example",
  repo: "widgets",
  kind: "pr",
  number: 5,
  url: "https://github.com/example/widgets/pull/5",
  title: "Fix the widget",
  state: "open",
  createdAt: AT,
  updatedAt: AT,
  finishedAt: null,
  releasedAt: null,
};
const CHECK: GitIdentityCheck = {
  identity: "bot",
  ok: false,
  login: "example-bot",
  tokenLogin: "someone-else",
  tokenKind: "classic",
  scopes: ["notifications", "repo"],
  repository: null,
  problems: ["The token belongs to someone-else: store the bot's own token."],
};

test("the GitHub page shows the polling, every mention with its outcome, the Bindings and a token check", async (t) => {
  const daemon = await startDaemonProcess({ env: {} });
  t.after(() => daemon.stop());
  await completeSetup(daemon);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route("**/api/github/status", (route) => route.fulfill({ json: STATUS }));
  await page.route("**/api/mentions?*", (route) => route.fulfill({ json: { mentions: MENTIONS } }));
  await page.route("**/api/bindings", (route) => route.fulfill({ json: { bindings: [BINDING, { ...BINDING, id: "bnd_1", number: 6, releasedAt: AT }] } }));
  const issue = { owner: "example", repo: "widgets", number: 12, url: "https://github.com/example/widgets/issues/12" };
  await page.route("**/api/sessions", (route) =>
    route.fulfill({ json: { sessions: [{ id: "ses_0123456789ab", status: "worker_working", issue }, { id: "ses_1", issue: null }] } }),
  );
  await page.route("**/api/git-identities/bot/check", (route) => route.fulfill({ json: CHECK }));
  await page.goto(`${daemon.url}/#/github`, { waitUntil: "domcontentloaded" });
  await page.getByLabel("API token").fill(daemon.token);
  await page.getByRole("button", { name: "Unlock" }).click();
  assert.equal((await page.getByTestId("daemon-version").locator("..").textContent())?.match(/pat-a-mat/g)?.length, 1);
  // A deep link: the overview behind it would need whole Sessions, not these stubs.

  const identity = page.locator('[data-testid="github-identity"][data-identity="bot"]');
  await identity.waitFor({ timeout: 60_000 });
  assert.equal(await identity.getAttribute("data-state"), "failing");
  assert.match((await page.getByTestId("github-identity-error").textContent()) ?? "", /GitHub answered 502/);
  assert.match((await page.getByTestId("github-repository").textContent()) ?? "", /example\/widgets: read for mentions, 1 watched — 404/);
  assert.match((await identity.textContent()) ?? "", /4321 of 5000 requests left/);

  await page.getByTestId("mentions").waitFor({ timeout: 60_000 });
  const outcomes = await page.getByTestId("mention-action").allTextContents();
  assert.deepEqual(outcomes.slice(0, 2), ["started", "refused"]);
  assert.match(outcomes[2] ?? "", /^tried 2 times, again at /);
  assert.equal(await page.getByTestId("mention-session").getAttribute("href"), "#/sessions/ses_0123456789ab");
  assert.match((await page.getByTestId("mentions").textContent()) ?? "", /mallory is not on the Allowlist/);
  assert.match((await page.getByTestId("bindings").textContent()) ?? "", /Pull request example\/widgets#5 open Fix the widget/);

  const released = await page.getByTestId("binding").allTextContents();
  assert.deepEqual(released.map((text) => text.includes("no longer watched")), [false, true]);
  await page.getByTestId("session-issues").waitFor({ timeout: 60_000 });
  assert.deepEqual(await page.getByTestId("issue-session").allTextContents(), ["Issue example/widgets#12 worker working Session"]);

  await page.getByTestId("check-identity").click();
  await page.getByTestId("identity-check").waitFor({ timeout: 60_000 });
  assert.equal(await page.getByTestId("identity-check").getAttribute("data-ok"), "false");
  assert.match((await page.getByTestId("identity-check").textContent()) ?? "", /it belongs to @someone-else, classic, scopes notifications, repo/);
});
