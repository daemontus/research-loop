/**
 * Ticket 34, seam 1 end to end: a **spawned** daemon, a real rootless Podman
 * Sandbox, the faux Provider, the loopback fake GitHub API, a local bare
 * repository behind `git http-backend` — and the **fake `EventSource`** the
 * test appends events to (`PAT_A_MAT_EVENT_SOURCE=fake:<path>`).
 *
 * The four cases the ticket asks for, each from records and not from prose:
 *
 * 1. **start** — an allowlisted user's `@pat-a-mat-bot one-shot "…"` on an
 *    unbound issue of a Project starts a Session with the Project's defaults,
 *    the named Workflow and the instructions as its prompt, and binds its
 *    primary Agent (`worker`) to the issue: the Session record, the Binding
 *    (through `GET /api/bindings` *and* the store's own `getBindingByResource`)
 *    and the Sandbox's clone over the authenticated HTTP remote all say so;
 * 2. **route** — a mention on the bound issue and on the bound pull request
 *    reaches that Agent as a **human message** (`origin: "github"`, the
 *    transcript's `purpose: "human"` entry), and no second Session is started;
 * 3. **a repository that is not a Project** — no Session, no message, **no
 *    reply** and no outbound request, even with the Project's `replyToMentions`
 *    on;
 * 4. **a user not on the Allowlist** (and an **empty** Allowlist) — nothing is
 *    started or sent; with `replyToMentions` on, one polite reply is posted,
 *    read back from the loopback fake GitHub API's recorded POST.
 *
 * Plus the reply path end to end (an unknown Workflow's reply names the
 * Workflows that exist and the syntax), the replay of the same comment (one
 * reply, ever) and a **daemon restart** on the same data directory, whose fake
 * `EventSource` reads the whole event file again: the durable claim on the
 * comment's id means none of it starts or replies a second time.
 *
 * Nothing here contacts GitHub: the git remote is a local bare repository on
 * the host's non-loopback IPv4 (a rootless Container cannot reach the host's
 * loopback), the REST API is the loopback fake, and no Container is started at
 * all — every scripted turn is a control tool.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { FactoryStore } from "../src/daemon/store.ts";
import type { Binding, HumanMessage, Session, TranscriptPage } from "../src/schema.ts";
import { EVENT_SOURCE_ENV } from "../src/github/fake-event-source.ts";
import type { GitHubEvent } from "../src/github/event-source.ts";
import { githubEvent, mentionEvent } from "../src/github/fake-event-source.ts";
import { getJson, postJson, putJson, startDaemonProcess, waitFor, type DaemonHandle } from "./helpers/daemon.ts";
import { hostIpv4, makeBareRepo, startFakeGitHub, startGitHttpServer } from "./helpers/github.ts";
import { sessionOf, writeScript } from "./helpers/session.ts";

const LOGIN = "pat-a-mat-bot";
const SENTINEL = "ghp_T34sentinelE2Etoken0123456789abcdef";
const ISSUE_NUMBER = 12;
const ISSUE_URL = `https://github.com/example/project/issues/${ISSUE_NUMBER}`;
const UNBOUND_ISSUE = 14;
const PR_URL = "https://github.com/example/project/pull/1";

function tempDir(t: { after: (fn: () => Promise<void> | void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

/** Append one event to the fake `EventSource`'s file: the daemon reads it as its poller would. */
function emitEvent(file: string, event: GitHubEvent): void {
  fs.appendFileSync(file, `${JSON.stringify(event)}\n`);
}

/** The mentions a test emits, so it can replay exactly the same lines after a restart. */
function mention(fields: Parameters<typeof mentionEvent>[0]): GitHubEvent {
  return mentionEvent(fields);
}

/** The human messages of one Agent of a Session, through the API. */
async function humanMessages(daemon: DaemonHandle, sessionId: string, slot: string): Promise<HumanMessage[]> {
  const response = await getJson(`${daemon.url}/api/sessions/${sessionId}/agents/${slot}/messages`, daemon.token);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return (response.body as { messages: HumanMessage[] }).messages;
}

/** One Agent's transcript entries, from the transcript API. */
async function transcriptOf(
  daemon: DaemonHandle,
  sessionId: string,
  slot: string,
): Promise<Array<{ role: string; purpose?: string; humanMessageId?: string; text: string }>> {
  const response = await getJson(
    `${daemon.url}/api/sessions/${sessionId}/agents/${slot}/transcript?limit=500`,
    daemon.token,
  );
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const entries = (response.body as TranscriptPage).entries;
  return entries.map((entry) => {
    const message = entry.message as { content?: unknown };
    let text = "";
    if (typeof message.content === "string") text = message.content;
    else if (Array.isArray(message.content)) {
      text = (message.content as Array<{ type?: string; text?: string; name?: string; arguments?: unknown }>)
        .map((block) => {
          if (block.type === "text" && typeof block.text === "string") return block.text;
          if (block.type === "toolCall") return `${block.name ?? "?"} ${JSON.stringify(block.arguments ?? {})}`;
          return "";
        })
        .filter((part) => part !== "")
        .join("\n");
    }
    return {
      role: entry.role,
      ...(entry.purpose === undefined ? {} : { purpose: entry.purpose }),
      ...(entry.humanMessageId === undefined ? {} : { humanMessageId: entry.humanMessageId }),
      text,
    };
  });
}

test("an @mention command starts a bound Session, mentions on the bound issue and pull request reach its Agent, and no stranger or other repository is a command", async (t) => {
  const dir = tempDir(t, "pat-a-mat-mention-e2e-");
  const hostIp = hostIpv4();
  if (hostIp === null) {
    t.skip("no non-loopback IPv4 address: a Container cannot reach the host's loopback for the HTTP remote");
    return;
  }
  // The Project's repository: a bare repository whose path names
  // `example/project` (the last two segments), served over HTTP Basic auth.
  makeBareRepo(path.join(dir, "remotes", "example"), "project.git");
  const git = await startGitHttpServer({
    root: path.join(dir, "remotes"),
    login: LOGIN,
    token: SENTINEL,
    bindAddress: hostIp,
  });
  t.after(() => git.close());
  const repoUrl = `${git.baseUrl}/example/project.git`;
  const fakeApi = await startFakeGitHub({
    token: SENTINEL,
    issues: [
      { number: ISSUE_NUMBER, title: "Add the missing test", body: "The widget test is missing." },
      { number: UNBOUND_ISSUE, title: "A second issue", body: "Nothing is bound to this one." },
    ],
    pulls: [{ number: 1, title: "Fix the widget", state: "open", merged: false, draft: false }],
  });
  t.after(() => fakeApi.close());
  /** The comments but for the Session's own reports on its issue. */
  const replies = () => fakeApi.comments.filter((comment) => !comment.body.startsWith("<!-- pat-a-mat:"));
  const eventsFile = path.join(dir, "events.jsonl");

  // The script: every turn is a control tool, so no Container ever starts.
  const script = writeScript(dir, "faux.json", {
    agents: {
      worker: [
        { text: "Binding myself to the pull request.", toolCalls: [{ name: "watch", arguments: { github: "pr", ref: PR_URL } }] },
        { text: "Waiting for a message.", toolCalls: [{ name: "wait", arguments: { for: ["human_message"] } }] },
        { text: "Waiting for another message.", toolCalls: [{ name: "wait", arguments: { for: ["human_message"] } }] },
        {
          text: "Reporting the result.",
          toolCalls: [
            {
              name: "submit_result",
              arguments: { summary: "acted on both mentions", report: "Updated the changelog and fixed the check.", artifacts: [] },
            },
          ],
        },
        { text: "Waiting for the merge.", toolCalls: [{ name: "wait", arguments: { for: ["github_state"] } }] },
        {
          text: "It was merged.",
          toolCalls: [{ name: "finish_issue", arguments: { summary: "merged", report: "Pull request 1 was merged." } }],
        },
      ],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "accepted", verification: [] } }] }],
    },
  });
  const trace = path.join(dir, "faux-trace.jsonl");
  const mail = path.join(dir, "mail.jsonl");
  const env = {
    PAT_A_MAT_FAUX_SCRIPT: script,
    PAT_A_MAT_FAUX_TRACE: trace,
    PAT_A_MAT_GITHUB_API_URL: fakeApi.baseUrl,
    PAT_A_MAT_MAIL_TRANSPORT: `jsonl:${mail}`,
    // The fake `EventSource`: the daemon reads the events the test appends.
    [EVENT_SOURCE_ENV]: `fake:${eventsFile}`,
  };
  const home = path.join(dir, "home");
  const port = 0;
  let daemon = await startDaemonProcess({ home, args: ["--port", String(port)], env });
  t.after(() => daemon.stop());
  const api = (route: string): string => `${daemon.url}${route}`;

  // The identity (its host is the remote's host, so the credential helper
  // answers for it) and the Project with its Allowlist.
  const identity = await postJson(api("/api/git-identities"), daemon.token, {
    login: LOGIN,
    token: SENTINEL,
    host: hostIp,
  });
  assert.equal(identity.status, 201, JSON.stringify(identity.body));
  const project = await postJson(api("/api/projects"), daemon.token, {
    id: "widget",
    name: "Widget factory",
    repo: { url: repoUrl, branch: "main" },
    workflow: "one-shot",
    model: "faux/m1",
    identity: LOGIN,
    recipients: ["owner@example.com"],
    allowlist: ["octocat"],
  });
  assert.equal(project.status, 201, JSON.stringify(project.body));
  assert.equal((project.body as { replyToMentions: boolean }).replyToMentions, false, "replies are off by default");
  assert.equal(daemon.output().includes("api.github.com"), false, "no request left loopback so far");

  // ---- 1. START: a mention command on the unbound issue starts a Session ----
  const startEvent = mention({
    commentId: 1001,
    owner: "example",
    repo: "project",
    number: ISSUE_NUMBER,
    actor: "octocat",
    body: '@pat-a-mat-bot one-shot "Add the missing test"',
  });
  emitEvent(eventsFile, startEvent);
  const session = await waitFor(
    "the Session the mention started",
    async () => {
      const response = await getJson(api("/api/sessions"), daemon.token);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      const sessions = (response.body as { sessions: Session[] }).sessions;
      return sessions.length === 1 ? (sessions[0] as Session) : null;
    },
    { timeoutMs: 240_000 },
  );
  // The Session has the Project's defaults, the Workflow the command named and
  // the instructions as its prompt.
  assert.equal(session.project, "widget");
  assert.equal(session.identity, LOGIN);
  assert.equal(session.workflow, "one-shot");
  assert.match(session.prompt, /Work on GitHub issue #\d+ of example\/project: Add the missing test/);
  assert.match(session.prompt, /## Instructions from @octocat\n[^]*\nAdd the missing test$/);
  assert.equal(session.issue?.baseBranch, "main");
  assert.equal(session.model, "faux/m1");
  assert.deepEqual(session.recipients, ["owner@example.com"]);
  assert.equal(session.autoApproveFinal, false, "Final approval stays the Operator's");
  // It was launched into the Project's default Environment and cloned the
  // Project's repository as the bot, through the credential helper.
  assert.equal(session.environment, "default");
  await waitFor(
    "the clone of the Project's repository over the authenticated HTTP remote",
    async () =>
      git.requests.some((request) => request.auth === "good" && request.url.startsWith("/example/project.git"))
        ? true
        : null,
    { timeoutMs: 120_000 },
  );
  assert.match(daemon.output(), /sandbox: cloned http:\/\/\d+\.\d+\.\d+\.\d+:\d+\/example\/project\.git/);
  assert.equal(
    git.requests.every((request) => request.auth !== "bad"),
    true,
    "the clone authenticated as the bot: no request carried the wrong credentials",
  );

  // The Session is bound to the issue, and the Binding names the Workflow's
  // first Slot — `worker` for the one-shot.
  const bindings = await waitFor(
    "the Binding of the new Session to the issue",
    async () => {
      const response = await getJson(api(`/api/bindings?sessionId=${session.id}`), daemon.token);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      const list = (response.body as { bindings: Binding[] }).bindings;
      return list.length >= 1 ? list : null;
    },
    { timeoutMs: 120_000 },
  );
  const issueBinding = bindings.find((binding) => binding.kind === "issue");
  assert.ok(issueBinding !== undefined, "the Session holds an issue Binding");
  assert.equal(issueBinding.sessionId, session.id);
  assert.equal(issueBinding.agent, "worker");
  assert.equal(issueBinding.owner, "example");
  assert.equal(issueBinding.repo, "project");
  assert.equal(issueBinding.number, ISSUE_NUMBER);
  assert.equal(issueBinding.url, ISSUE_URL);
  assert.equal(issueBinding.title, "Add the missing test");
  assert.equal(issueBinding.state, "open");
  // The same Binding, from the store's own unique key.
  const store = new FactoryStore(path.join(home, "factory.db"));
  t.after(() => store.close());
  const stored = store.getBindingByResource("github.com", "example", "project", "issue", ISSUE_NUMBER);
  assert.equal(stored?.id, issueBinding.id, "getBindingByResource returns the issue's Binding");
  assert.equal(stored?.agent, "worker");
  assert.equal(stored?.sessionId, session.id);

  // The worker bound itself to the pull request (one Binding per kind) and is
  // waiting for a message.
  await waitFor(
    "the worker to watch the pull request and wait",
    async () => {
      const response = await getJson(api(`/api/bindings?sessionId=${session.id}`), daemon.token);
      const list = (response.body as { bindings: Binding[] }).bindings;
      const current = sessionOf((await getJson(api(`/api/sessions/${session.id}`), daemon.token)).body as Session);
      return list.some((binding) => binding.kind === "pr") &&
        current.agents.find((agent) => agent.slot === "worker")?.status === "waiting"
        ? true
        : null;
    },
    { timeoutMs: 240_000 },
  );

  // ---- 2. ROUTE: a mention on the bound pull request reaches the Agent -----
  const prMention = mention({
    commentId: 1002,
    owner: "example",
    repo: "project",
    number: 1,
    resourceKind: "pr",
    actor: "octocat",
    body: "@pat-a-mat-bot please look at the failing check",
  });
  emitEvent(eventsFile, prMention);
  const first = await waitFor(
    "the pull request mention to reach the worker as a human message",
    async () => {
      const messages = await humanMessages(daemon, session.id, "worker");
      return messages.length === 1 ? (messages[0] as HumanMessage) : null;
    },
    { timeoutMs: 120_000 },
  );
  assert.equal(first.origin, "github");
  assert.equal(first.slot, "worker");
  assert.match(first.text as string, /^## GitHub @mention on https:\/\/github\.com\/example\/project\/pull\/1 from @octocat \(on the Allowlist\)/);
  assert.match(first.text as string, /--- comment from @octocat ---\n@pat-a-mat-bot please look at the failing check\n--- end of comment ---/);
  await waitFor(
    "the worker to read the message and wait again",
    async () => {
      const entries = await transcriptOf(daemon, session.id, "worker");
      const current = sessionOf((await getJson(api(`/api/sessions/${session.id}`), daemon.token)).body as Session);
      return entries.some((entry) => entry.purpose === "human" && entry.humanMessageId === first.id) &&
        current.agents.find((agent) => agent.slot === "worker")?.status === "waiting"
        ? true
        : null;
    },
    { timeoutMs: 120_000 },
  );

  // ---- 2b. ROUTE: a mention on the bound issue reaches the Agent too -------
  const issueMention = mention({
    commentId: 1003,
    owner: "example",
    repo: "project",
    number: ISSUE_NUMBER,
    actor: "octocat",
    body: '@pat-a-mat-bot one-shot "Also update the changelog"',
  });
  emitEvent(eventsFile, issueMention);
  await waitFor(
    "two human messages on the worker",
    async () => ((await humanMessages(daemon, session.id, "worker")).length === 2 ? true : null),
    { timeoutMs: 120_000 },
  );
  const messages = await humanMessages(daemon, session.id, "worker");
  assert.equal(messages[1]?.origin, "github");
  assert.match(messages[1]?.text as string, /^## GitHub @mention on https:\/\/github\.com\/example\/project\/issues\/12 from @octocat/);
  assert.match(messages[1]?.text as string, /reads as a command for the `one-shot` Workflow, but an issue that already has an Agent is never started a second time/);
  assert.equal(
    messages.every((message) => message.slot === "worker"),
    true,
  );

  // The worker submits, its reviewer accepts, and the worker stays with its
  // pull request — no second Session, no second issue Binding.
  await waitFor(
    "the Session to wait for its pull request",
    async () => {
      const current = sessionOf((await getJson(api(`/api/sessions/${session.id}`), daemon.token)).body as Session);
      return current.status === "issue_pull_request" &&
        current.agents.find((agent) => agent.slot === "worker")?.status === "waiting"
        ? true
        : null;
    },
    { timeoutMs: 240_000 },
  );
  const humanEntries = (await transcriptOf(daemon, session.id, "worker")).filter((entry) => entry.purpose === "human");
  assert.equal(humanEntries.length, 2, "two human messages, both with purpose `human`");
  assert.match(humanEntries[0]?.text ?? "", /^## Message from GitHub/);
  assert.equal(humanEntries[0]?.humanMessageId, first.id);
  const allSessions = await getJson(api("/api/sessions"), daemon.token);
  assert.equal((allSessions.body as { sessions: Session[] }).sessions.length, 1, "one Session only");
  const finalList = await getJson(api(`/api/bindings?sessionId=${session.id}`), daemon.token);
  assert.equal((finalList.body as { bindings: Binding[] }).bindings.length, 2, "one issue Binding and one pull request Binding");
  assert.equal(replies().length, 0, "nothing was posted on GitHub for a routed mention");

  // The human merges: that is the Final approval, and the Session is completed.
  const pullBinding = (finalList.body as { bindings: Binding[] }).bindings.find((binding) => binding.kind === "pr");
  assert.ok(pullBinding !== undefined);
  emitEvent(
    eventsFile,
    githubEvent({
      kind: "merged",
      id: "merged",
      bindingId: pullBinding.id,
      sessionId: session.id,
      agent: "worker",
      url: PR_URL,
    }),
  );
  await waitFor(
    "the Session to complete on the merge",
    async () => {
      const current = sessionOf((await getJson(api(`/api/sessions/${session.id}`), daemon.token)).body as Session);
      return current.status === "completed" ? true : null;
    },
    { timeoutMs: 120_000 },
  );

  // ---- 3. A repository that is not a Project: nothing, and no reply -------
  // Replies are turned on first, so "no reply" is the rule and not the default.
  const turnedOn = await putJson(api("/api/projects/widget"), daemon.token, { replyToMentions: true });
  assert.equal(turnedOn.status, 200, JSON.stringify(turnedOn.body));
  assert.equal((turnedOn.body as { replyToMentions: boolean }).replyToMentions, true);
  const otherRepo = mention({
    commentId: 1004,
    owner: "someone",
    repo: "other",
    number: 3,
    actor: "octocat",
    body: '@pat-a-mat-bot one-shot "Do something on a stranger\'s repository"',
  });
  emitEvent(eventsFile, otherRepo);
  await waitFor(
    "the daemon to log that the repository is not a Project",
    async () => (/mention:1004 .*the repository is not a Project/.test(daemon.output()) ? true : null),
    { timeoutMs: 120_000 },
  );
  assert.equal(fakeApi.requests.some((request) => request.path.includes("/someone/other")), false, "no GitHub request at all for a repository that is not a Project");
  assert.equal(replies().length, 0, "and no reply — there is no Project whose setting could ask for one");
  const afterOther = await getJson(api("/api/sessions"), daemon.token);
  assert.equal((afterOther.body as { sessions: Session[] }).sessions.length, 1, "no Session was started");
  assert.equal((await humanMessages(daemon, session.id, "worker")).length, 2, "no message was passed on");

  // ---- 4. A user not on the Allowlist: nothing started --------------------
  const stranger = mention({
    commentId: 1005,
    owner: "example",
    repo: "project",
    number: UNBOUND_ISSUE,
    actor: "mallory",
    body: '@pat-a-mat-bot one-shot "Spend the Operator\'s budget"',
  });
  emitEvent(eventsFile, stranger);
  await waitFor(
    "the daemon to log that mallory is not on the Allowlist",
    async () => (/mention:1005 .*not on the Allowlist of the Project "widget"/.test(daemon.output()) ? true : null),
    { timeoutMs: 120_000 },
  );
  await waitFor(
    "the one polite reply to a user not on the Allowlist",
    async () => (replies().length === 1 ? true : null),
    { timeoutMs: 60_000 },
  );
  const allowlistReply = replies()[0];
  assert.equal(allowlistReply?.number, UNBOUND_ISSUE);
  assert.match(allowlistReply?.body ?? "", /Only GitHub users on this Project's Allowlist can start a Session with a mention, so this one is not a command and nothing was started or changed\./);
  const post = fakeApi.requests.filter(
    (request) => request.method === "POST" && !(request.body ?? "").includes("<!-- pat-a-mat:"),
  );
  assert.equal(post.length, 1, "one POST, to the issue's comments");
  assert.equal(post[0]?.path, `/repos/example/project/issues/${UNBOUND_ISSUE}/comments`);
  assert.equal(post[0]?.authorization, `Bearer ${SENTINEL}`, "posted with the identity's token");
  assert.deepEqual(JSON.parse(post[0]?.body ?? "{}"), { body: allowlistReply?.body });
  const afterStranger = await getJson(api("/api/sessions"), daemon.token);
  assert.equal((afterStranger.body as { sessions: Session[] }).sessions.length, 1, "nothing was started for a stranger");

  // The empty Allowlist trusts nobody: the very user who was allowlisted a
  // moment ago starts nothing either.
  const emptied = await putJson(api("/api/projects/widget"), daemon.token, { allowlist: [] });
  assert.equal(emptied.status, 200, JSON.stringify(emptied.body));
  emitEvent(
    eventsFile,
    mention({
      commentId: 1006,
      owner: "example",
      repo: "project",
      number: UNBOUND_ISSUE,
      actor: "octocat",
      body: '@pat-a-mat-bot one-shot "Start a Session with an empty Allowlist"',
    }),
  );
  await waitFor(
    "the second polite reply, for a mention under an empty Allowlist",
    async () => (replies().length === 2 ? true : null),
    { timeoutMs: 120_000 },
  );
  assert.match(replies()[1]?.body ?? "", /Only GitHub users on this Project's Allowlist can start a Session/);
  const afterEmpty = await getJson(api("/api/sessions"), daemon.token);
  assert.equal((afterEmpty.body as { sessions: Session[] }).sessions.length, 1, "an empty Allowlist trusts nobody");

  // ---- The reply path: an unknown Workflow gets a helpful reply, once ------
  const restored = await putJson(api("/api/projects/widget"), daemon.token, { allowlist: ["octocat"] });
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  const unknownWorkflow = mention({
    commentId: 1007,
    owner: "example",
    repo: "project",
    number: UNBOUND_ISSUE,
    actor: "octocat",
    body: '@pat-a-mat-bot shenanigans "Do things"',
  });
  emitEvent(eventsFile, unknownWorkflow);
  await waitFor(
    "the helpful reply for an unknown Workflow",
    async () => (replies().length === 3 ? true : null),
    { timeoutMs: 120_000 },
  );
  const helpful = replies()[2]?.body ?? "";
  assert.match(helpful, /There is no Workflow called `shenanigans` here, so nothing was started\./);
  for (const name of ["one-shot", "planned-one-shot", "multi-task", "planner", "epic-issue"]) {
    assert.match(helpful, new RegExp(`\`${name}\``), `the reply names the ${name} Workflow`);
  }
  assert.match(helpful, /@pat-a-mat-bot <workflow> "<instructions>"/);
  assert.equal((await getJson(api("/api/sessions"), daemon.token)).body !== null, true);
  const afterHelpful = await getJson(api("/api/sessions"), daemon.token);
  assert.equal((afterHelpful.body as { sessions: Session[] }).sessions.length, 1, "an unknown Workflow starts nothing");

  // The same comment again: no second reply, ever.
  emitEvent(eventsFile, unknownWorkflow);
  await waitFor(
    "the replayed comment to be refused as already handled",
    async () => (/mention:1007 .*was handled already/.test(daemon.output()) ? true : null),
    { timeoutMs: 120_000 },
  );
  assert.equal(replies().length, 3, "the replay posted nothing");

  // The durable records: one row per comment, with what came of it.
  assert.equal(store.getMention("comment:1001")?.action, "started");
  assert.equal(store.getMention("comment:1001")?.sessionId, session.id);
  assert.equal(store.getMention("comment:1002")?.action, "routed");
  assert.equal(store.getMention("comment:1003")?.action, "routed");
  assert.equal(store.getMention("comment:1004")?.action, "ignored");
  assert.equal(store.getMention("comment:1005")?.action, "replied");
  assert.equal(store.getMention("comment:1006")?.action, "replied");
  assert.equal(store.getMention("comment:1007")?.action, "replied");
  assert.equal(store.getMention("comment:1007")?.replyCommentId, replies()[2]?.id);

  // Nothing left loopback: every GitHub request the fake saw carried the bot's
  // token on 127.0.0.1, and the real API was never called.
  assert.equal(daemon.output().includes("api.github.com"), false, "no request left loopback");
  for (const request of fakeApi.requests) {
    assert.equal(request.authorization, `Bearer ${SENTINEL}`, `${request.method} ${request.path} carried the token`);
  }

  // ---- A daemon restart replays the whole event file: nothing happens twice ----
  const previous = daemon;
  await previous.stop();
  daemon = await startDaemonProcess({ home, args: ["--port", String(port)], env });
  t.after(() => daemon.stop());
  await waitFor(
    "the restarted daemon to replay the event file and refuse every comment it already handled",
    async () =>
      /mention:1001 .*was handled already/.test(daemon.output()) && /mention:1007 .*was handled already/.test(daemon.output())
        ? true
        : null,
    { timeoutMs: 240_000 },
  );
  // Nothing new: one Session, three replies, two human messages — and no
  // Session for the stranger or the empty Allowlist either.
  const afterRestart = await getJson(`${daemon.url}/api/sessions`, daemon.token);
  assert.equal(afterRestart.status, 200, JSON.stringify(afterRestart.body));
  assert.equal(
    (afterRestart.body as { sessions: Session[] }).sessions.length,
    1,
    "the replay after a restart started no Session",
  );
  assert.equal(replies().length, 3, "the replay after a restart posted no reply");
  assert.equal((await humanMessages(daemon, session.id, "worker")).length, 2, "and passed on no message");
  assert.equal(daemon.output().includes("api.github.com"), false, "no request left loopback after the restart");
});
