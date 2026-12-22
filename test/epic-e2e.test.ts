/**
 * Ticket 33, seam 1 end to end: **running an epic** against the fake GitHub,
 * with a real daemon, real rootless Podman sandboxes and the faux Provider.
 *
 * The story: three open issues — **A** (#1), **B** (#2, blocked by A) and
 * **C** (#3) — are read from the loopback fake GitHub API at launch (their
 * `blocked_by` edges included). The epic's orchestrator starts A and C in one
 * `start_issues` call, so they run **in parallel**; each opens exactly one pull
 * request and stays bound to it. The human merges A's pull request (the test
 * merges it into the bare remote and delivers the `merged` event on the fake
 * `EventSource`); only then does B start — with no worker turn, no Container,
 * no branch and no pull request before that moment — and B's branch is cut from
 * the **updated main**, so A's commit is an ancestor of it. B and C's pull
 * requests are left open and unmerged for the human, and nothing in the run
 * ever merges anything.
 *
 * Everything is fake but the Factory and Podman: the git remote is a local
 * bare repository behind `git http-backend` on the host's non-loopback IPv4
 * (a rootless Container cannot reach the host's loopback), the REST API is
 * `startFakeGitHub` on `127.0.0.1`, `gh` is the scripted fake in the test
 * Environment, and GitHub events come from the file-backed fake `EventSource`
 * (`PAT_A_MAT_EVENT_SOURCE=fake:<jsonl>`). Nothing contacts GitHub.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { EVENT_SOURCE_ENV } from "../src/github/fake-event-source.ts";
import type { GitHubEvent } from "../src/github/event-source.ts";
import type { Binding, Session, Subagent, TranscriptEntry } from "../src/schema.ts";
import { getJson, postJson, startDaemonProcess, waitFor, type DaemonHandle } from "./helpers/daemon.ts";
import {
  GH_RECORDING_NAME,
  fakeGhDockerfile,
  gitBare,
  gitIn,
  hostIpv4,
  makeBareRepo,
  parseGhRecording,
  startFakeGitHub,
  startGitHttpServer,
  type GhInvocation,
} from "./helpers/github.ts";
import { containersWithLabel } from "./helpers/podman.ts";
import { sessionOf, textOf, traceSpans, maxInFlight, writeScript } from "./helpers/session.ts";

const LOGIN = "pat-a-mat-bot";
const SENTINEL = "ghp_T33epicE2Etoken0123456789abcdefghij";
const OWNER = "example";
const REPO = "repo";
const prUrl = (number: number): string => `https://github.com/${OWNER}/${REPO}/pull/${number}`;

/** A bash command that blocks until the test writes `/scratch/release` in the Agent's scratch space. */
const WAIT_FOR_RELEASE =
  "i=0; while [ ! -f /scratch/release ]; do i=$((i + 1)); sleep 0.2; done; echo released-after-$i";

/** Release an issue worker waiting in {@link WAIT_FOR_RELEASE} (agent key `sa-1.worker`, ...). */
function releaseWorker(daemon: { home: string }, sessionId: string, agentKey: string): void {
  const file = path.join(daemon.home, "sessions", sessionId, "agents", agentKey, "scratch", "release");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "go\n");
}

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

/** Every `gh` invocation one Agent's Container recorded (`<scratch>/.gh-invocations` on the host). */
function ghInvocations(daemon: { home: string }, sessionId: string, agentKey: string): GhInvocation[] {
  const file = path.join(daemon.home, "sessions", sessionId, "agents", agentKey, "scratch", GH_RECORDING_NAME);
  if (!fs.existsSync(file)) return [];
  return parseGhRecording(fs.readFileSync(file, "utf8"));
}

async function transcriptOf(daemon: DaemonHandle, sessionId: string, slot: string): Promise<TranscriptEntry[]> {
  const response = await getJson(
    `${daemon.url}/api/sessions/${sessionId}/agents/${slot}/transcript?limit=500`,
    daemon.token,
  );
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return (response.body as { entries: TranscriptEntry[] }).entries;
}

async function bindingsOf(daemon: DaemonHandle, sessionId: string): Promise<Binding[]> {
  const response = await getJson(`${daemon.url}/api/bindings?sessionId=${sessionId}`, daemon.token);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return (response.body as { bindings: Binding[] }).bindings;
}

async function sessionNow(daemon: DaemonHandle, sessionId: string): Promise<Session> {
  const response = await getJson(`${daemon.url}/api/sessions/${sessionId}`, daemon.token);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return sessionOf(response.body);
}

/** True when `ancestor` is an ancestor of `descendant` in the bare repository. */
function isAncestor(bareDir: string, ancestor: string, descendant: string): boolean {
  const result = spawnSync("git", ["--git-dir=" + bareDir, "merge-base", "--is-ancestor", ancestor, descendant], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: process.env.HOME, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  assert.ok(result.status === 0 || result.status === 1, `git merge-base --is-ancestor failed: ${result.stderr}`);
  return result.status === 0;
}

/**
 * The test's "human merge" of one pull request: merge its branch into `main` in
 * the bare repository — a separate clone, a merge commit, a push to `main`,
 * with the test's own git identity — and return the merge commit. This is the
 * **only** thing that ever moves `main` in this test: the Factory has no merge
 * path at all.
 */
function humanMerge(bareDir: string, parent: string, branch: string, pullNumber: number): string {
  const work = fs.mkdtempSync(path.join(parent, "human-merge-"));
  try {
    gitIn(parent, ["clone", "--quiet", bareDir, work]);
    gitIn(work, ["fetch", "--quiet", "origin", `${branch}:merge-src`]);
    gitIn(work, ["checkout", "--quiet", "main"]);
    gitIn(work, [
      "merge",
      "--quiet",
      "--no-ff",
      "merge-src",
      "-m",
      `Merge pull request #${pullNumber} from ${LOGIN}/${branch}`,
    ]);
    gitIn(work, ["push", "--quiet", "origin", "main"]);
    return gitIn(work, ["rev-parse", "HEAD"]).trim();
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

test("an epic's A and C run in parallel and open pull requests; B starts only after A is merged and branches from the new main; every pull request is left for the human", async (t) => {
  const dir = tempDir(t, "pat-a-mat-epic-e2e-");
  const hostIp = hostIpv4();
  if (hostIp === null) {
    t.skip("no non-loopback IPv4 address: a Container cannot reach the host's loopback for the HTTP remote");
    return;
  }
  const repo = makeBareRepo(path.join(dir, "remotes"));
  const initialMain = repo.commit;
  const git = await startGitHttpServer({
    root: path.join(dir, "remotes"),
    login: LOGIN,
    token: SENTINEL,
    bindAddress: hostIp,
  });
  t.after(() => git.close());
  const repoUrl = `${git.baseUrl}/repo.git`;
  // The loopback fake GitHub API: the epic's three open issues (B's `blocked_by`
  // edge to A) and the three pull requests the fake `gh` will name.
  const fakeApi = await startFakeGitHub({
    token: SENTINEL,
    issues: [
      { number: 1, title: "Store the commits in a table", body: "Put every commit in a table.", owner: OWNER, repo: REPO, labels: ["epic", "epic/m3-github"] },
      { number: 2, title: "Show the commits", body: "List the commits with their dates.", owner: OWNER, repo: REPO, labels: ["epic", "epic/m3-github"], blockedBy: [1] },
      { number: 3, title: "Prune old entries", body: "Drop entries older than a year.", owner: OWNER, repo: REPO, labels: ["epic", "epic/m3-github"] },
    ],
    pulls: [
      { number: 1, title: "Store the commits in a table", state: "open", merged: false, owner: OWNER, repo: REPO },
      { number: 2, title: "Show the commits", state: "open", merged: false, owner: OWNER, repo: REPO },
      { number: 3, title: "Prune old entries", state: "open", merged: false, owner: OWNER, repo: REPO },
    ],
  });
  t.after(() => fakeApi.close());
  const eventsFile = path.join(dir, "events.jsonl");

  // The three issue branches. A and C work independently from the main as it
  // is; B fetches and cuts its branch from `origin/main` once A was merged.
  const commitOn = (number: number, file: string, content: string, message: string): string =>
    [
      "set -e",
      "git fetch -q origin",
      `git checkout -q -B issue/${number} origin/main`,
      `printf '%s\\n' ${JSON.stringify(content)} > ${file}`,
      `git add ${file}`,
      `git commit -q -m ${JSON.stringify(message)}`,
      `echo "COMMIT $(git rev-parse HEAD)"`,
    ].join("\n");
  const openPull = (number: number, title: string, body: string): string =>
    [
      "set -e",
      `git push -q -u origin issue/${number} 2>&1 | tail -n 2`,
      `gh pr create --base main --head issue/${number} --title ${JSON.stringify(title)} --body ${JSON.stringify(body)}`,
      `echo "BRANCH $(git rev-parse --abbrev-ref HEAD)"`,
    ].join("\n");

  const script = writeScript(dir, "faux.json", {
    agents: {
      orchestrator: [
        // One call: A (#1) and C (#3) together, in the background.
        { toolCalls: [{ name: "start_issues", arguments: { issues: [1, 3], wait: false } }] },
        { toolCalls: [{ name: "wait", arguments: { for: ["child_finished"] } }] },
        // Woken when a Subagent finishes: that is A's pull request being merged.
        { toolCalls: [{ name: "start_issues", arguments: { issues: [2], wait: false } }] },
        { toolCalls: [{ name: "wait", arguments: { for: ["child_finished"] } }] },
        {
          toolCalls: [
            {
              name: "submit_result",
              arguments: { summary: "The epic's issues are pull requests for the human to merge", report: "Reported." },
            },
          ],
        },
      ],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "ok", verification: [] } }] }],
      "sa-1.worker": [
        // The slow first turn and the blocking bash hold A's worker live until
        // the test has seen both Containers (R3: `podman ps` can be slow).
        {
          text: "Starting on issue #1.",
          delayMs: 8000,
          toolCalls: [{ name: "bash", arguments: { command: WAIT_FOR_RELEASE, timeoutMs: 600_000 } }],
        },
        {
          text: "Committing the change on issue/1.",
          toolCalls: [
            {
              name: "bash",
              arguments: {
                command: commitOn(1, "store.txt", "commits are stored in a table", "Store the commits in a table"),
                timeoutMs: 120_000,
              },
            },
          ],
        },
        {
          toolCalls: [
            {
              name: "submit_result",
              arguments: {
                summary: "Commits are stored in a table",
                report: "store.txt on branch issue/1.",
                artifacts: ["store.txt"],
              },
            },
          ],
        },
        {
          text: "Opening the pull request for issue #1.",
          toolCalls: [
            {
              name: "bash",
              arguments: {
                command: openPull(1, "Store the commits in a table", "Closes #1"),
                timeoutMs: 120_000,
              },
            },
          ],
        },
        { toolCalls: [{ name: "watch", arguments: { github: "pr", ref: prUrl(1) } }] },
        { text: "Waiting for the human to merge pull request #1.", toolCalls: [{ name: "wait", arguments: { for: ["github_state"] } }] },
        {
          text: "Pull request #1 was merged.",
          toolCalls: [
            {
              name: "finish_issue",
              arguments: {
                summary: "Commits are stored in a table",
                report: `Pull request ${prUrl(1)} (issue #1) was merged.`,
              },
            },
          ],
        },
      ],
      "sa-1.reviewer": [
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "issue #1 is done", verification: ["read store.txt"] } }] },
      ],
      "sa-2.worker": [
        {
          text: "Starting on issue #3.",
          delayMs: 8000,
          toolCalls: [{ name: "bash", arguments: { command: WAIT_FOR_RELEASE, timeoutMs: 600_000 } }],
        },
        {
          text: "Committing the change on issue/3.",
          toolCalls: [
            {
              name: "bash",
              arguments: {
                command: commitOn(3, "prune.txt", "old entries are pruned", "Prune old entries"),
                timeoutMs: 120_000,
              },
            },
          ],
        },
        {
          toolCalls: [
            {
              name: "submit_result",
              arguments: {
                summary: "Old entries are pruned",
                report: "prune.txt on branch issue/3.",
                artifacts: ["prune.txt"],
              },
            },
          ],
        },
        {
          text: "Opening the pull request for issue #3.",
          toolCalls: [
            {
              name: "bash",
              arguments: { command: openPull(3, "Prune old entries", "Closes #3"), timeoutMs: 120_000 },
            },
          ],
        },
        { toolCalls: [{ name: "watch", arguments: { github: "pr", ref: prUrl(3) } }] },
        { text: "Waiting for the human to merge pull request #3.", toolCalls: [{ name: "wait", arguments: { for: ["github_state"] } }] },
        {
          text: "Pull request #3 was merged.",
          toolCalls: [
            {
              name: "finish_issue",
              arguments: { summary: "Old entries are pruned", report: `Pull request ${prUrl(3)} was merged.` },
            },
          ],
        },
      ],
      "sa-2.reviewer": [
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "issue #3 is done", verification: ["read prune.txt"] } }] },
      ],
      "sa-3.worker": [
        // B: branch from the updated main. `cat store.txt` only works if A's
        // merged work is in `origin/main`, so a wrong branch fails loudly.
        {
          text: "Branches from the updated main for issue #2.",
          toolCalls: [
            {
              name: "bash",
              arguments: {
                command: [
                  "set -e",
                  "git fetch -q origin",
                  "git checkout -q -B issue/2 origin/main",
                  'echo "MAIN $(git rev-parse origin/main)"',
                  "cat store.txt",
                  `printf '%s\\n' ${JSON.stringify("commits are listed with their dates")} > show.txt`,
                  "git add show.txt",
                  'git commit -q -m "Show the commits"',
                  'echo "COMMIT $(git rev-parse HEAD)"',
                ].join("\n"),
                timeoutMs: 120_000,
              },
            },
          ],
        },
        {
          toolCalls: [
            {
              name: "submit_result",
              arguments: {
                summary: "Commits are shown with their dates",
                report: "show.txt on branch issue/2, cut from the merged main.",
                artifacts: ["show.txt"],
              },
            },
          ],
        },
        {
          text: "Opening the pull request for issue #2.",
          toolCalls: [
            {
              name: "bash",
              arguments: { command: openPull(2, "Show the commits", "Closes #2"), timeoutMs: 120_000 },
            },
          ],
        },
        { toolCalls: [{ name: "watch", arguments: { github: "pr", ref: prUrl(2) } }] },
        { text: "Waiting for the human to merge pull request #2.", toolCalls: [{ name: "wait", arguments: { for: ["github_state"] } }] },
        {
          text: "Pull request #2 was merged.",
          toolCalls: [
            {
              name: "finish_issue",
              arguments: { summary: "Commits are shown", report: `Pull request ${prUrl(2)} was merged.` },
            },
          ],
        },
      ],
      "sa-3.reviewer": [
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "issue #2 is done", verification: ["read show.txt"] } }] },
      ],
    },
  });
  const trace = path.join(dir, "faux-trace.jsonl");
  const mail = path.join(dir, "mail.jsonl");
  const daemon = await startDaemonProcess({
    env: {
      PAT_A_MAT_FAUX_SCRIPT: script,
      PAT_A_MAT_FAUX_TRACE: trace,
      PAT_A_MAT_GITHUB_API_URL: fakeApi.baseUrl,
      PAT_A_MAT_MAIL_TRANSPORT: `jsonl:${mail}`,
      [EVENT_SOURCE_ENV]: `fake:${eventsFile}`,
    },
  });
  t.after(() => daemon.stop());
  const token = daemon.token;
  const api = (route: string): string => `${daemon.url}${route}`;

  // The test Environment (git from the git base image, the scripted fake `gh`).
  const environment = await postJson(api("/api/environments"), token, {
    id: "fake-github",
    name: "Fake GitHub",
    description: "Debian with git and a scripted fake `gh` on PATH.",
    dockerfile: fakeGhDockerfile(),
  });
  assert.equal(environment.status, 201, JSON.stringify(environment.body));
  const built = await postJson(api("/api/environments/fake-github/build"), token, {});
  assert.equal(built.status, 200, `the Environment build: ${String(built.body).slice(-800)}`);
  // The identity's host is the remote's host, so the credential helper answers.
  const identity = await postJson(api("/api/git-identities"), token, {
    login: LOGIN,
    token: SENTINEL,
    host: hostIp,
  });
  assert.equal(identity.status, 201, JSON.stringify(identity.body));
  const project = await postJson(api("/api/projects"), token, {
    id: "widget",
    name: "Widget factory",
    // The repository the epic's issues live in (a GitHub URL: owner/repo are
    // read from it). The Sandbox is cloned from the local HTTP remote instead.
    repo: { url: `https://github.com/${OWNER}/${REPO}`, branch: "main" },
    environment: "fake-github",
    workflow: "multi-task",
    model: "faux/m1",
    identity: LOGIN,
    recipients: ["owner@example.com"],
    allowlist: ["octocat"],
  });
  assert.equal(project.status, 201, JSON.stringify(project.body));

  // Launch on the epic label: the Factory reads the epic from the fake GitHub API.
  const launched = await postJson(api("/api/sessions"), token, {
    project: "widget",
    workflow: "multi-task",
    epic: "m3-github",
    prompt: "Run the m3-github epic.",
    source: { kind: "clone", url: repoUrl, branch: "main" },
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  assert.equal(session.epic?.slug, "m3-github");
  assert.equal(session.epic?.label, "epic/m3-github");
  assert.deepEqual(
    session.epic?.issues.map((issue) => `${issue.number}:${issue.blockedBy.join(",")}`),
    ["1:", "2:1", "3:"],
    "the epic's three open issues and B's blocked_by edge to A, read at launch",
  );
  // The graph came from the fake API, through the client's listIssues and
  // listBlockedBy — once each, with the bot's token.
  assert.deepEqual(
    fakeApi.requests.map((request) => `${request.method} ${request.path}${""}`).slice(0, 4),
    [
      `GET /repos/${OWNER}/${REPO}/issues`,
      `GET /repos/${OWNER}/${REPO}/issues/1/dependencies/blocked_by`,
      `GET /repos/${OWNER}/${REPO}/issues/2/dependencies/blocked_by`,
      `GET /repos/${OWNER}/${REPO}/issues/3/dependencies/blocked_by`,
    ],
  );
  assert.match(fakeApi.queries[0] ?? "", /labels=epic%2Fm3-github/);
  assert.equal(fakeApi.requests[0]?.authorization, `Bearer ${SENTINEL}`);

  // ---- A and C run in parallel ---------------------------------------------
  // Both issue workers exist at the same moment and both of their Containers
  // are up in ONE `podman ps`: each worker is blocked in a bash call on
  // `/scratch/release`, so the window lasts until this test releases them (R3:
  // `podman ps` takes 0.1–16 s on a loaded host). A terminal Session or a
  // failed child fails at once: nothing but this test can release them.
  const label = `pat-a-mat.session=${session.id}`;
  const deadline = Date.now() + 300_000;
  let bothLive = false;
  let containers: string[] = [];
  let lastSeen = "";
  for (;;) {
    const current = await sessionNow(daemon, session.id);
    const live = current.subagents.filter(
      (entry) => entry.status !== "completed" && entry.status !== "failed" && entry.status !== "aborted",
    );
    const names = await containersWithLabel(label);
    const bothContainers =
      names.some((name) => name.endsWith("-sa-1.worker")) && names.some((name) => name.endsWith("-sa-2.worker"));
    lastSeen =
      `status ${current.status}; subagents ` +
      `${current.subagents.map((entry) => `${entry.id}:${entry.status}`).join(", ") || "none"}; ` +
      `containers ${names.join(", ") || "none"}`;
    if (live.length === 2 && bothContainers) {
      bothLive = true;
      containers = names;
      break;
    }
    if (
      current.status === "completed" ||
      current.status === "failed" ||
      current.status === "aborted" ||
      current.subagents.some((entry) => entry.status === "failed")
    ) {
      throw new Error(
        `the Session ended before both issue workers were seen live with their Containers (${lastSeen})\n${daemon.output()}`,
      );
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out after 300 s waiting for both issue workers and their Containers (${lastSeen})\n${daemon.output()}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(bothLive, true, "A's and C's Subagents were running before either finished");
  assert.ok(
    containers.some((name) => name.endsWith("-sa-1.worker")) && containers.some((name) => name.endsWith("-sa-2.worker")),
    `both issue workers' Containers exist at once: ${containers.join(", ")}`,
  );
  // At that moment only A and C exist: B has no Subagent at all.
  const during = await sessionNow(daemon, session.id);
  assert.deepEqual(
    during.subagents.map((entry) => `${entry.id}:${entry.workflow}`),
    ["sa-1:epic-issue", "sa-2:epic-issue"],
    "only A and C were started: B has no Subagent before A's pull request is merged",
  );
  assert.equal(
    fs.existsSync(path.join(daemon.home, "sessions", session.id, "agents", "sa-3.worker")),
    false,
    "B has no agent directory, so no worker turn and no Container",
  );
  // Release both workers: they commit, submit, open their pull requests and wait.
  releaseWorker(daemon, session.id, "sa-1.worker");
  releaseWorker(daemon, session.id, "sa-2.worker");

  // Each of A and C bound itself to its issue at start, then to its pull
  // request once it opened one.
  const prBindings = await waitFor(
    "A's and C's pull request Bindings",
    async () => {
      const bindings = await bindingsOf(daemon, session.id);
      const pulls = bindings.filter((binding) => binding.kind === "pr");
      return pulls.length === 2 ? pulls : null;
    },
    { timeoutMs: 300_000, intervalMs: 250 },
  );
  assert.deepEqual(
    prBindings.map((binding) => `${binding.number}:${binding.agent}:${binding.state}`).sort(),
    ["1:sa-1.worker:open", "3:sa-2.worker:open"],
    "A opened pull request #1 and C opened pull request #3; both are open and bound to their worker",
  );
  const issueBindings = (await bindingsOf(daemon, session.id)).filter((binding) => binding.kind === "issue");
  assert.deepEqual(
    issueBindings.map((binding) => `${binding.number}:${binding.agent}`).sort(),
    ["1:sa-1.worker", "3:sa-2.worker"],
    "each issue worker is bound to its issue; B (#2) has no worker",
  );
  // Both workers are parked in `wait` for their pull request's state.
  await waitFor(
    "A's and C's workers to wait for their pull requests",
    async () => {
      const current = await sessionNow(daemon, session.id);
      const waiting = current.subagents.filter((entry) => entry.status === "issue_pull_request");
      return waiting.length === 2 ? waiting : null;
    },
    { timeoutMs: 300_000, intervalMs: 250 },
  );

  // Two model requests of the two workers were in flight at the same instant.
  const workerSpans = traceSpans(trace).filter((span) => span.slot === "sa-1.worker" || span.slot === "sa-2.worker");
  assert.ok(workerSpans.length >= 4, `both workers made model requests (${workerSpans.length})`);
  assert.ok(
    maxInFlight(workerSpans) >= 2,
    `A's and C's worker requests overlapped (max in flight ${maxInFlight(workerSpans)})`,
  );

  // ---- nothing of B yet -----------------------------------------------------
  // The evidence that B has not started, taken BEFORE the merged event exists:
  // no branch, no pull request, no Subagent, no Binding, no container.
  const branches = gitBare(repo.dir, ["branch", "--format=%(refname:short)"]).trim().split("\n").sort();
  assert.deepEqual(branches, ["issue/1", "issue/3", "main"], "only A's and C's branches exist on the remote");
  assert.equal(
    gitBare(repo.dir, ["log", "--format=%s", "main"]).trim().split("\n").join("|"),
    "Initial commit",
    "main has not moved: nothing merged A's or C's pull request",
  );
  assert.equal(
    ghInvocations(daemon, session.id, "sa-1.worker").filter((entry) => entry.argv[0] === "pr").length,
    1,
    "A's worker ran exactly one `gh pr` command: one pull request per issue",
  );
  assert.deepEqual(
    ghInvocations(daemon, session.id, "sa-1.worker")
      .filter((entry) => entry.argv[0] === "pr" && entry.argv[1] === "create")
      .map((entry) => entry.out),
    [prUrl(1)],
    "the fake gh printed pull request #1 for `--head issue/1`",
  );
  assert.deepEqual(
    ghInvocations(daemon, session.id, "sa-2.worker")
      .filter((entry) => entry.argv[0] === "pr" && entry.argv[1] === "create")
      .map((entry) => entry.out),
    [prUrl(3)],
    "the fake gh printed pull request #3 for `--head issue/3`",
  );
  assert.equal(
    fs.existsSync(path.join(daemon.home, "sessions", session.id, "agents", "sa-3.worker")),
    false,
    "B still has no agent directory",
  );
  assert.equal(
    fakeApi.requests.some((request) => request.path.endsWith("/pulls/2")),
    false,
    "no pull request #2 was ever read: B has not opened one",
  );
  assert.equal(
    (await bindingsOf(daemon, session.id)).some((binding) => binding.number === 2),
    false,
    "no Binding names issue #2 or pull request #2",
  );

  // ---- the human merges A's pull request ------------------------------------
  const aCommit = gitBare(repo.dir, ["rev-parse", "issue/1"]).trim();
  const cCommit = gitBare(repo.dir, ["rev-parse", "issue/3"]).trim();
  assert.notEqual(aCommit, initialMain, "A's branch holds its own commit");
  const mergeCommit = humanMerge(repo.dir, dir, "issue/1", 1);
  assert.equal(gitBare(repo.dir, ["rev-parse", "main"]).trim(), mergeCommit, "the human merge moved main");
  assert.equal(isAncestor(repo.dir, aCommit, "main"), true, "A's commit is on main now");
  assert.equal(isAncestor(repo.dir, cCommit, "main"), false, "C's commit is not on main: its pull request is open");
  // The fake API agrees the pull request is merged, and the fake EventSource
  // delivers the `merged` event for A's pull request Binding.
  const pullOne = fakeApi.pulls.get(`${OWNER}/${REPO}#1`);
  assert.ok(pullOne !== undefined);
  pullOne.merged = true;
  pullOne.state = "closed";
  pullOne.mergedAt = new Date().toISOString();
  const bindingOfA = prBindings.find((binding) => binding.number === 1 && binding.kind === "pr");
  assert.ok(bindingOfA !== undefined);
  emitEvent(eventsFile, {
    kind: "merged",
    id: "merged",
    bindingId: bindingOfA.id,
    sessionId: session.id,
    agent: "sa-1.worker",
    owner: OWNER,
    repo: REPO,
    number: 1,
    url: prUrl(1),
    actor: null,
    body: null,
    reviewState: null,
    ciStatus: null,
    ciConclusion: null,
    at: new Date().toISOString(),
  });

  // ---- B starts only now ----------------------------------------------------
  const aSubagent = await waitFor(
    "A's Subagent to finish after its pull request was merged",
    async () => {
      const current = await sessionNow(daemon, session.id);
      const child = current.subagents.find((entry) => entry.id === "sa-1");
      return child !== undefined && child.status === "completed" ? child : null;
    },
    { timeoutMs: 300_000, intervalMs: 250 },
  );
  assert.equal(aSubagent.workflow, "epic-issue");
  assert.equal(aSubagent.result?.summary, "Commits are stored in a table");
  assert.equal(aSubagent.verdict, "issue #1 is done");
  assert.equal(aSubagent.integration, "none", "an issue worker delivers a pull request, not a Sandbox Layer");

  // B's Subagent is bound to issue #2, and its worker opens pull request #2.
  const bBinding = await waitFor(
    "B's Subagent to be bound to issue #2",
    async () => {
      const bindings = await bindingsOf(daemon, session.id);
      return bindings.find((binding) => binding.kind === "issue" && binding.number === 2) ?? null;
    },
    { timeoutMs: 300_000, intervalMs: 250 },
  );
  assert.equal(bBinding.agent, "sa-3.worker", "B's issue worker is the third Subagent");
  await waitFor(
    "B's pull request #2",
    async () => {
      const bindings = await bindingsOf(daemon, session.id);
      return bindings.find((binding) => binding.kind === "pr" && binding.number === 2) ?? null;
    },
    { timeoutMs: 300_000, intervalMs: 250 },
  );
  assert.deepEqual(
    ghInvocations(daemon, session.id, "sa-3.worker")
      .filter((entry) => entry.argv[0] === "pr" && entry.argv[1] === "create")
      .map((entry) => entry.out),
    [prUrl(2)],
    "the fake gh printed pull request #2 for `--head issue/2`",
  );

  // ---- B's branch is cut from the new main ----------------------------------
  const bCommit = gitBare(repo.dir, ["rev-parse", "issue/2"]).trim();
  assert.equal(
    isAncestor(repo.dir, aCommit, "issue/2"),
    true,
    "A's merged commit is an ancestor of B's branch: B branched from the updated main",
  );
  assert.equal(
    isAncestor(repo.dir, mergeCommit, "issue/2"),
    true,
    "the merge commit on main is an ancestor of B's branch",
  );
  assert.equal(
    isAncestor(repo.dir, cCommit, "issue/2"),
    false,
    "C's unmerged commit is not in B's branch: B branched from main, not from a sibling's work",
  );
  assert.equal(
    gitBare(repo.dir, ["show", "issue/2:store.txt"]).trim(),
    "commits are stored in a table",
    "A's file is in B's branch, as the commit it was merged as",
  );
  assert.notEqual(bCommit, aCommit);
  // B's worker saw the merged main before it changed anything: the tool result
  // of its first bash call carries A's file and main's commit.
  const bTranscript = await transcriptOf(daemon, session.id, "sa-3.worker");
  const firstOpening = bTranscript.find((entry) => entry.role === "user" && entry.purpose === "issue-task");
  assert.ok(firstOpening !== undefined, "B's worker was opened with the issue's brief");
  assert.match(textOf(firstOpening), /## Epic `epic\/m3-github` — issue #2 of example\/repo/);
  assert.match(textOf(firstOpening), /`git fetch origin && git checkout -B issue\/2 origin\/main`/);
  const bBashResult = bTranscript.find(
    (entry) => entry.role === "toolResult" && textOf(entry).includes("commits are stored in a table"),
  );
  assert.ok(bBashResult !== undefined, "B's worker read A's merged file from its branch");
  assert.match(textOf(bBashResult), new RegExp(`MAIN ${mergeCommit}`), "B's origin/main is the merge commit");
  assert.match(textOf(bBashResult), new RegExp(`COMMIT ${bCommit}`), "B committed on branch issue/2");

  // ---- every pull request is left for the human ------------------------------
  const finalBindings = await bindingsOf(daemon, session.id);
  assert.deepEqual(
    finalBindings.map((binding) => `${binding.kind}#${binding.number}:${binding.agent}:${binding.state}`).sort(),
    [
      "issue#1:sa-1.worker:open",
      "issue#2:sa-3.worker:open",
      "issue#3:sa-2.worker:open",
      "pr#1:sa-1.worker:merged",
      "pr#2:sa-3.worker:open",
      "pr#3:sa-2.worker:open",
    ],
    "A's pull request was merged by the human; B's and C's are open and bound, waiting for the human",
  );
  assert.equal(
    gitBare(repo.dir, ["rev-parse", "main"]).trim(),
    mergeCommit,
    "main moved exactly once, by the test's own human merge of A: nothing else ever merged",
  );
  assert.deepEqual(
    gitBare(repo.dir, ["log", "--format=%s", "main"]).trim().split("\n"),
    ["Merge pull request #1 from pat-a-mat-bot/issue/1", "Store the commits in a table", "Initial commit"],
    "main holds the merge of A's pull request and nothing of B's or C's yet",
  );
  assert.deepEqual(
    gitBare(repo.dir, ["branch", "--format=%(refname:short)"]).trim().split("\n").sort(),
    ["issue/1", "issue/2", "issue/3", "main"],
    "A's, B's and C's branches are all on the remote, left for the human",
  );
  const finalSession = await sessionNow(daemon, session.id);
  assert.equal(finalSession.status, "orchestrator_working", "the epic is still running: B and C wait for their merges");
  assert.deepEqual(
    finalSession.subagents.map((subagent: Subagent) => `${subagent.id}:${subagent.status}`),
    ["sa-1:completed", "sa-2:issue_pull_request", "sa-3:issue_pull_request"],
    "A's Subagent is over; B's and C's stay bound to their open pull requests",
  );

  // ---- nothing ever merges automatically -------------------------------------
  // Every request the fake GitHub API saw was a read: no merge call, no write.
  assert.deepEqual(
    [...new Set(fakeApi.requests.map((request) => request.method))],
    ["GET"],
    `the Factory only read from GitHub: ${fakeApi.requests.map((request) => `${request.method} ${request.path}`).join(", ").slice(0, 600)}`,
  );
  assert.equal(
    fakeApi.requests.some((request) => /merge/i.test(request.path)),
    false,
    "no request named a merge",
  );
  // No `gh` invocation of any Agent merged anything, and none ran a write `gh api` call.
  for (const agentKey of ["sa-1.worker", "sa-2.worker", "sa-3.worker"]) {
    const invocations = ghInvocations(daemon, session.id, agentKey);
    assert.ok(invocations.length >= 1, `${agentKey} ran gh`);
    for (const invocation of invocations) {
      const argv = invocation.argv.join(" ");
      if (argv.startsWith("pr create")) continue;
      assert.equal(/merge/i.test(argv), false, `${agentKey} ran a merge command: ${argv}`);
    }
  }
  // The daemon's own log never says the Factory merged anything, and it says the
  // Binding finished because GitHub's `merged` event arrived.
  const output = daemon.output();
  assert.match(output, /the Binding \S+ to https:\/\/github\.com\/example\/repo\/pull\/1 is finished \(merged\)/);
  assert.match(output, /github merged merged on https:\/\/github\.com\/example\/repo\/pull\/1 for the sa-1\.worker/);
  assert.equal(
    /the Factory merged|merged pull request #?\d+ (itself|automatically)/i.test(output),
    false,
    "the Factory never claims to merge anything",
  );
  // The notifications name the pull requests; no email carries the token.
  await waitFor(
    "the pull request notifications to be stored",
    async () => {
      const response = await getJson(api(`/api/notifications?sessionId=${session.id}`), token);
      const list = (response.body as { notifications: Array<{ kind: string; message: string }> }).notifications;
      return list.some((notification) => notification.kind === "pr_ready") ? list : null;
    },
    { timeoutMs: 120_000, intervalMs: 250 },
  );
  if (fs.existsSync(mail)) {
    assert.equal(fs.readFileSync(mail, "utf8").includes(SENTINEL), false, "no email carries the token");
  }

  // ---- the Session is the Operator's to stop ---------------------------------
  // The pull requests are left for the human to merge, so the epic has not
  // submitted anything; the test stops it the way the Operator would.
  const aborted = await postJson(api(`/api/sessions/${session.id}/abort`), token, {});
  assert.equal(aborted.status, 200, JSON.stringify(aborted.body));
  const stopped = sessionOf(aborted.body);
  assert.equal(stopped.status, "aborted");
  assert.deepEqual(
    (await bindingsOf(daemon, session.id)).map((binding) => `${binding.kind}#${binding.number}:${binding.state}`).sort(),
    [
      "issue#1:open",
      "issue#2:open",
      "issue#3:open",
      "pr#1:merged",
      "pr#2:open",
      "pr#3:open",
    ],
    "stopping the Session leaves the open pull requests and their Bindings as they were",
  );
  assert.equal(
    gitBare(repo.dir, ["rev-parse", "main"]).trim(),
    mergeCommit,
    "main is still where the human left it",
  );
});
