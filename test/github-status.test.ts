/**
 * Does GitHub work? `GET /api/github/status`, `GET /api/mentions`, the check of
 * one Git identity and the Owner's notice when GitHub keeps refusing a token —
 * with the real poller of an in-process Factory against the loopback fake
 * GitHub API. No Session is launched, so nothing here needs a Container.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Value } from "typebox/value";

import { FactoryStore } from "../src/daemon/store.ts";
import { GitHubApiClient } from "../src/github/api.ts";
import { mentionEvent } from "../src/github/fake-event-source.ts";
import { GitHubStatusResponse, GitIdentityCheck, MentionListResponse } from "../src/schema.ts";
import { Factory } from "../src/sessions/manager.ts";
import { getJson, postJson, startDaemonProcess, waitFor } from "./helpers/daemon.ts";
import { startFakeGitHub } from "./helpers/github.ts";

const TOKEN = "ghp_statusSentinelToken0123456789abcdef";

async function setUp(t: { after: (fn: () => Promise<void> | void) => void }, options: { token?: string } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-github-status-"));
  const api = await startFakeGitHub({ token: TOKEN, issues: [{ number: 12, title: "One" }] });
  const store = new FactoryStore(path.join(home, "factory.db"));
  const factory = new Factory({
    home,
    store,
    githubApiUrl: api.baseUrl,
    githubPollIntervalMs: 50,
    log: () => {},
  });
  t.after(async () => {
    await factory.close();
    await api.close();
    store.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  factory.gitIdentities.create({ id: "bot", login: "pat-a-mat-bot", token: options.token ?? TOKEN });
  factory.projects.create({
    id: "widget",
    name: "Widget",
    repo: { url: "https://github.com/example/project" },
    environment: "default",
    workflow: "one-shot",
    model: "faux/m1",
    identity: "bot",
    secrets: [],
    recipients: [],
    allowlist: ["octocat"],
    replyToMentions: false,
  });
  return { api, factory, store };
}

test("the status says what is read per identity, and never carries the token", async (t) => {
  const { api, factory } = await setUp(t);
  factory.gitIdentities.create({ id: "spare", login: "spare-bot", token: "ghp_spare", tokenSecret: "SPARE_TOKEN" });
  const status = await waitFor(
    "the first successful poll",
    async () => {
      const now = factory.githubStatus();
      return now.identities.some((entry) => entry.state === "ok") ? now : null;
    },
    { timeoutMs: 20_000, intervalMs: 20 },
  );
  assert.ok(Value.Check(GitHubStatusResponse, status), JSON.stringify(status));
  assert.equal(status.eventSource, "polling");
  const bot = status.identities.find((entry) => entry.identity === "bot");
  assert.deepEqual(bot?.repositories, [{ owner: "example", repo: "project", mentions: true, bindings: 0, error: null }]);
  assert.ok((bot?.lastCycleRequests ?? 0) >= 3);
  assert.notEqual(bot?.nextPollAt, null);
  assert.equal(status.identities.find((entry) => entry.identity === "spare")?.state, "idle", "nothing is read as it");
  assert.equal(JSON.stringify(status).includes(TOKEN), false);
  assert.equal(api.requests.some((request) => request.path === "/notifications"), false);
});

test("the Owner is told once that GitHub refuses a token", async (t) => {
  const { factory } = await setUp(t, { token: "ghp_revoked" });
  const [item] = await waitFor(
    "the notice",
    async () => {
      const { items } = factory.inbox();
      return items.length > 0 ? items : null;
    },
    { timeoutMs: 30_000, intervalMs: 50 },
  );
  assert.equal(item?.kind, "github_access");
  assert.match(item?.text ?? "", /refuses the token of the Git identity "bot" \(@pat-a-mat-bot\)/);
  assert.match(item?.text ?? "", /Store a new token/);
  assert.equal(item?.text.includes("ghp_revoked"), false);
  const [status] = factory.githubStatus().identities;
  assert.equal(status?.state, "unauthorized");
  assert.ok((status?.authenticationFailures ?? 0) >= 3);
  await waitFor(
    "another refusal",
    async () => ((factory.githubStatus().identities[0]?.authenticationFailures ?? 0) >= 4 ? true : null),
    { timeoutMs: 30_000, intervalMs: 50 },
  );
  assert.equal(factory.inbox().count, 1);
});

test("checking an identity names what is wrong and what to do", async (t) => {
  const { api, factory } = await setUp(t);
  const good = await factory.checkGitIdentity("bot", "widget");
  assert.ok(Value.Check(GitIdentityCheck, good), JSON.stringify(good));
  assert.deepEqual(good.problems, []);
  assert.equal(good.ok, true);
  assert.equal(good.tokenLogin, "pat-a-mat-bot");
  assert.equal(good.tokenKind, "classic");
  assert.deepEqual(good.repository, { owner: "example", repo: "project", readable: true, push: true });

  api.answers.set("/repos/example/project", { permissions: { push: false } });
  const readOnly = await factory.checkGitIdentity("bot", "widget");
  assert.equal(readOnly.ok, false);
  assert.match(readOnly.problems.join(), /may not push to example\/project/);

  api.errors.set("GET /repos/example/project", 404);
  const missing = await factory.checkGitIdentity("bot", "widget");
  assert.equal(missing.repository?.readable, false);
  assert.match(missing.problems.join(), /404 for example\/project/);
  assert.equal((await factory.checkGitIdentity("bot")).ok, true, "without a Project only the token is asked about");

  api.answers.set("/user", { login: "someone-else" });
  assert.match((await factory.checkGitIdentity("bot")).problems.join(), /belongs to @someone-else, not to @pat-a-mat-bot/);

  factory.gitIdentities.create({ id: "stale", login: "stale-bot", token: "github_pat_expired", tokenSecret: "STALE_TOKEN" });
  const stale = await factory.checkGitIdentity("stale", "widget");
  assert.equal(stale.tokenKind, "fine-grained");
  assert.match(stale.problems.join(), /refuses the token \(401\)/);
  assert.equal(JSON.stringify([good, stale]).includes("github_pat_expired"), false);
  await assert.rejects(factory.checkGitIdentity("nobody"), /nobody/);
  await assert.rejects(factory.checkGitIdentity("bot", "no-such-project"), /no-such-project/);
});

test("a classic token without the repo scope is named", async () => {
  const client = new GitHubApiClient({
    baseUrl: "http://127.0.0.1:9",
    fetch: async () => new Response('{"login":"bot"}', { headers: { "x-oauth-scopes": "public_repo, workflow" } }),
  });
  assert.deepEqual(await client.getTokenOwner({ token: TOKEN }), { login: "bot", scopes: ["public_repo", "workflow"] });
});

test("the routes: mentions, status and the check, behind the API token", async (t) => {
  const api = await startFakeGitHub({ token: TOKEN });
  t.after(() => api.close());
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_GITHUB_API_URL: api.baseUrl } });
  t.after(() => daemon.stop());
  const created = await postJson(`${daemon.url}/api/git-identities`, daemon.token, { id: "bot", login: "pat-a-mat-bot", token: TOKEN });
  assert.equal(created.status, 201);

  const mentions = await getJson(`${daemon.url}/api/mentions?sessionId=none&limit=5`, daemon.token);
  assert.equal(mentions.status, 200);
  assert.ok(Value.Check(MentionListResponse, mentions.body));
  assert.equal((await getJson(`${daemon.url}/api/mentions?limit=0`, daemon.token)).status, 400);
  const status = await getJson(`${daemon.url}/api/github/status`, daemon.token);
  assert.equal(status.status, 200);
  assert.ok(Value.Check(GitHubStatusResponse, status.body));
  assert.equal((status.body as GitHubStatusResponse).intervalSeconds, 60);
  const check = await postJson(`${daemon.url}/api/git-identities/bot/check`, daemon.token, {});
  assert.equal(check.status, 200, JSON.stringify(check.body));
  assert.equal((check.body as GitIdentityCheck).ok, true);
  assert.equal((await postJson(`${daemon.url}/api/git-identities/bot/check`, daemon.token, { project: "nope" })).status, 404);
  assert.equal((await getJson(`${daemon.url}/api/git-identities/bot/check`, daemon.token)).status, 405);
  assert.equal((await getJson(`${daemon.url}/api/github/status`, "wrong")).status, 401);
});

test("the list of mentions is newest first and says what each came to", async (t) => {
  const { factory, store } = await setUp(t);
  const event = (commentId: number) => mentionEvent({ commentId, owner: "example", repo: "project", number: 12, actor: "alice", body: "@pat-a-mat-bot hi" });
  store.claimMention("comment:1", event(1));
  store.updateMention("comment:1", { action: "ignored", detail: "not a command" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  store.claimMention("comment:2", event(2));
  const mentions = factory.mentionList();
  assert.ok(Value.Check(MentionListResponse, { mentions }), JSON.stringify(mentions));
  assert.deepEqual(mentions.map((mention) => [mention.id, mention.action]), [["comment:2", "received"], ["comment:1", "ignored"]]);
  assert.equal(mentions[1]?.url, "https://github.com/example/project/issues/12");
  assert.equal(factory.mentionList({ limit: 1 }).length, 1);
});
