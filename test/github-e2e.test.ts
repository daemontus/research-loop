/**
 * Seam 1, end to end (ticket 30): a Project launch that clones with its Git
 * identity from an **HTTP remote that demands the bot's credentials**, an
 * Agent that commits as the bot, **pushes a branch through the credential
 * helper** and opens a pull request with the bundled `github` skill's recipe
 * against the **scripted fake `gh`** in the test Environment; and a Session
 * whose prompt is a GitHub issue URL, fetched from the **loopback fake GitHub
 * API**.
 *
 * Nothing here touches GitHub or any other external service:
 *
 * - the remote is a local bare repository served over `git http-backend` on
 *   the host's non-loopback address, with HTTP Basic auth (the login and the
 *   sentinel token). A request without the credentials is answered `401` and
 *   recorded, so a clone and a push that succeed are proof that git asked the
 *   credential helper and got the identity's token. (The server is bound to
 *   the host's non-loopback IPv4 because a rootless Container cannot reach the
 *   host's loopback; that address is what `host.containers.internal` resolves
 *   to. It is short-lived, needs the credentials, and closes with the test.)
 * - the GitHub REST API is a loopback fake server the daemon is pointed at
 *   with `PAT_A_MAT_GITHUB_API_URL`;
 * - `gh` inside the Container is a scripted fake on the test Environment's
 *   PATH that records every invocation.
 *
 * The sentinel token is swept afterwards: it must not be in the transcript,
 * the faux trace, any API response, the daemon log, SQLite, the fake `gh`'s
 * recording, the mail, the Environment image or any process argv — only in the
 * owner-only secrets file and the environment of the exec that needs it.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { ApiError } from "../src/schema.ts";
import {
  getJson,
  postJson,
  startDaemonProcess,
  waitFor,
  type DaemonHandle,
} from "./helpers/daemon.ts";
import {
  fakeGhDockerfile,
  gitBare,
  hostIpv4,
  makeBareRepo,
  parseGhRecording,
  startFakeGitHub,
  startGitHttpServer,
} from "./helpers/github.ts";
import { containerId, podman } from "./helpers/podman.ts";
import { sessionOf, textOf, transcriptOf, waitForStatus, writeScript } from "./helpers/session.ts";

const LOGIN = "pat-a-mat-bot";
const SENTINEL = "ghp_T30sentinelE2Etoken0123456789abcdef";
const PR_TITLE = "feat: the bot wrote this";
const PR_BODY = "Closes #42";

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

/** Every process's argv on this host, as one string: a token must never be there. */
function hostCmdlines(): string {
  let out = "";
  let entries: string[] = [];
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return "";
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      out += fs.readFileSync(`/proc/${entry}/cmdline`, "utf8").replace(/\0/g, " ");
    } catch {
      // the process ended while we looked
    }
  }
  return out;
}

/** Every API response body the Dashboard or a client could read, as one string. */
async function apiBodies(daemon: DaemonHandle): Promise<Array<{ name: string; text: string }>> {
  const paths: Array<[string, string]> = [
    ["sessions", "/api/sessions"],
    ["identities", "/api/git-identities"],
    ["projects", "/api/projects"],
    ["secrets", "/api/secrets"],
    ["notifications", "/api/notifications"],
    ["usage", "/api/usage"],
    ["storage", "/api/storage"],
    ["skills", "/api/skills"],
    ["environments", "/api/environments"],
    ["settings", "/api/settings"],
  ];
  const out: Array<{ name: string; text: string }> = [];
  for (const [name, url] of paths) {
    const response = await getJson(`${daemon.url}${url}`, daemon.token);
    assert.equal(response.status, 200, `${url}: ${JSON.stringify(response.body)}`);
    out.push({ name, text: JSON.stringify(response.body) });
  }
  return out;
}

/** Every file under `dir` that holds `value`, skipping the secrets file and the Sandbox. */
function filesHolding(dir: string, value: string, skip: (relative: string) => boolean): string[] {
  const found: string[] = [];
  const walk = (current: string): void => {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      const relative = path.relative(dir, full);
      if (skip(relative)) continue;
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        if (fs.readFileSync(full).includes(value)) found.push(relative);
      } catch {
        // a mount or a file that vanished: not ours
      }
    }
  };
  walk(dir);
  return found;
}

test("a Project launch clones, commits, pushes and opens a PR as the Git identity, and the token is redacted everywhere", async (t) => {
  const dir = tempDir(t, "pat-a-mat-github-e2e-");
  const hostIp = hostIpv4();
  if (hostIp === null) {
    t.skip("no non-loopback IPv4 address: a Container cannot reach the host's loopback for the HTTP remote");
    return;
  }
  const repo = makeBareRepo(path.join(dir, "remotes"));
  const git = await startGitHttpServer({ root: path.join(dir, "remotes"), login: LOGIN, token: SENTINEL, bindAddress: hostIp });
  t.after(() => git.close());
  const repoUrl = `${git.baseUrl}/repo.git`;
  const fakeApi = await startFakeGitHub({
    token: SENTINEL,
    issues: [{ number: 42, title: "Fix the widget", body: "The widget is broken.", labels: ["bug"], author: "octocat" }],
  });
  t.after(() => fakeApi.close());

  // The worker: block until the test has looked at its Container, then commit
  // as the bot, push through the credential helper and print the token back
  // (it must come back redacted), then run the skill's `gh pr create` recipe.
  const script = writeScript(dir, "faux.json", {
    agents: {
      worker: [
        {
          text: "Looking around the Sandbox first.",
          toolCalls: [
            {
              name: "bash",
              arguments: {
                command: `set -e
ls /skills/github
grep -m1 '^# ' /skills/github/SKILL.md
grep -c 'Never merge' /skills/github/SKILL.md
git config --get remote.origin.url
while [ ! -f /scratch/release ]; do sleep 0.2; done
echo released`,
                timeoutMs: 600_000,
              },
            },
          ],
        },
        {
          text: "Committing as the bot and pushing the branch.",
          toolCalls: [
            {
              name: "bash",
              arguments: {
                command: `set -e
git checkout -q -b feature/t30
printf 'made by the bot\\n' > bot.txt
git add bot.txt
git commit -q -m "${PR_TITLE}"
git push origin HEAD:feature/t30
printf 'token=%s\\n' "\${GH_TOKEN:-missing}"
git log -1 --format='%an <%ae>'`,
                timeoutMs: 120_000,
              },
            },
          ],
        },
        {
          text: "Opening the pull request with the recipe.",
          toolCalls: [
            {
              name: "bash",
              arguments: {
                command: `gh pr create --base main --head feature/t30 --title "${PR_TITLE}" --body "${PR_BODY}"`,
                timeoutMs: 60_000,
              },
            },
          ],
        },
        {
          text: "Submitting.",
          toolCalls: [
            {
              name: "submit_result",
              arguments: {
                summary: "pushed feature/t30 and opened a PR",
                report: "Committed bot.txt as the bot, pushed feature/t30 and opened a PR.",
                artifacts: ["bot.txt"],
              },
            },
          ],
        },
      ],
      reviewer: [
        {
          text: "Accepting.",
          toolCalls: [{ name: "accept_result", arguments: { feedback: "bot.txt is there", verification: [] } }],
        },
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
    },
  });
  t.after(() => daemon.stop());

  // The test Environment: git from the git base image, the fake `gh` on PATH,
  // embedded in an Environment Dockerfile (no network: the build is local).
  const dockerfile = fakeGhDockerfile();
  assert.equal(dockerfile.includes(SENTINEL), false, "the Environment Dockerfile holds no token");
  const environment = await postJson(`${daemon.url}/api/environments`, daemon.token, {
    id: "fake-github",
    name: "Fake GitHub",
    description: "Debian with git and a scripted fake `gh` on PATH.",
    dockerfile,
  });
  assert.equal(environment.status, 201, JSON.stringify(environment.body));
  const built = await postJson(`${daemon.url}/api/environments/fake-github/build`, daemon.token, {});
  assert.equal(built.status, 200, `the Environment build: ${String(built.body).slice(-800)}`);

  // The identity, the Project and their records.
  const identity = await postJson(`${daemon.url}/api/git-identities`, daemon.token, {
    login: LOGIN,
    token: SENTINEL,
    host: hostIp,
  });
  assert.equal(identity.status, 201, JSON.stringify(identity.body));
  assert.equal(
    (await postJson(`${daemon.url}/api/secrets`, daemon.token, { name: "PROJECT_KEY", value: "project-key-0123456789" })).status,
    201,
  );
  const project = await postJson(`${daemon.url}/api/projects`, daemon.token, {
    id: "widget",
    name: "Widget factory",
    repo: { url: repoUrl, branch: "main" },
    environment: "fake-github",
    workflow: "one-shot",
    model: "faux/m1",
    identity: LOGIN,
    secrets: ["PROJECT_KEY"],
    recipients: ["owner@example.com"],
    allowlist: ["octocat"],
  });
  assert.equal(project.status, 201, JSON.stringify(project.body));

  // Launch in the Project: the model, the Environment and the clone source all
  // come from its defaults.
  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    project: "widget",
    prompt: "Add bot.txt as the bot and open a pull request.",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  assert.equal(session.project, "widget");
  assert.equal(session.identity, "pat-a-mat-bot");
  assert.deepEqual(session.skills.map((skill) => skill.name), ["github"], "the bundled github skill is attached");
  assert.deepEqual(session.secrets, ["PROJECT_KEY", "GH_TOKEN"]);
  assert.deepEqual(session.recipients, ["owner@example.com"]);
  assert.equal(session.environment, "fake-github");

  // The clone on the host authenticated through the credential helper: the
  // HTTP remote saw an unauthenticated request (refused) and then the bot's.
  const cloneRequests = git.requests.filter((request) => request.url.includes("git-upload-pack"));
  assert.ok(
    cloneRequests.some((request) => request.auth === "none"),
    `the remote was asked without credentials first: ${JSON.stringify(git.requests)}`,
  );
  assert.ok(
    cloneRequests.some((request) => request.auth === "good"),
    `and answered once the credential helper supplied them: ${JSON.stringify(git.requests)}`,
  );

  // While the worker blocks in bash its Container is up and inspectable: the
  // Container's own configuration holds no token (a Secret is on the exec, and
  // the exec's environment is Podman's client process, not the Container's).
  const containerName = `pat-a-mat-${session.id}-worker`;
  const workerId = await waitFor(
    "the worker Container to exist",
    async () => (await containerId(containerName)) === null ? null : containerName,
    { timeoutMs: 240_000 },
  );
  const inspect = await podman(["inspect", workerId]);
  assert.equal(inspect.code, 0, inspect.stderr);
  const inspectText = inspect.stdout.toString("utf8");
  assert.ok(inspectText.includes(containerName), "the inspect output is the worker's Container");
  assert.equal(inspectText.includes(SENTINEL), false, "podman inspect holds no token (Config.Env, CreateCommand, nothing)");
  // Release the worker's bash call.
  fs.writeFileSync(path.join(daemon.home, "sessions", session.id, "agents", "worker", "scratch", "release"), "go\n");

  const finished = await waitForStatus(daemon, session.id, ["completed", "failed", "aborted"]);
  assert.equal(finished.status, "completed", `the Session completed: ${String(finished.error)}`);
  assert.equal(finished.finishedAt !== null, true);

  // ---- the branch is in the remote, committed by the bot ------------------
  assert.equal(gitBare(repo.dir, ["rev-parse", "--verify", "refs/heads/feature/t30"]).trim().length, 40);
  assert.equal(
    gitBare(repo.dir, ["log", "-1", "--format=%an <%ae>|%cn <%ce>|%s", "feature/t30"]).trim(),
    `${LOGIN} <${LOGIN}@users.noreply.github.com>|${LOGIN} <${LOGIN}@users.noreply.github.com>|${PR_TITLE}`,
    "the commit is the bot's, as author and committer",
  );
  assert.ok(
    gitBare(repo.dir, ["ls-tree", "--name-only", "feature/t30"]).includes("bot.txt"),
    "the pushed branch carries the Agent's file",
  );

  // ---- the push authenticated through the credential helper ---------------
  assert.ok(
    git.requests.some(
      (request) => request.method === "POST" && request.auth === "good" && request.url.includes("git-receive-pack"),
    ),
    `the push reached the remote with the bot's credentials: ${JSON.stringify(git.requests)}`,
  );
  assert.ok(
    git.requests.some(
      (request) => request.auth === "none" && request.url.includes("git-receive-pack"),
    ),
    "the remote was asked without credentials first (so the helper is what answered)",
  );
  assert.equal(
    git.requests.some((request) => request.auth === "bad"),
    false,
    "no request carried a wrong credential",
  );

  // ---- the fake `gh` recorded the `pr create` the recipe ran --------------
  const recording = fs.readFileSync(
    path.join(daemon.home, "sessions", session.id, "agents", "worker", "scratch", ".gh-invocations"),
    "utf8",
  );
  const invocations = parseGhRecording(recording);
  assert.equal(invocations.length, 1, `one gh call: ${recording}`);
  assert.deepEqual(invocations[0]?.argv, [
    "pr",
    "create",
    "--base",
    "main",
    "--head",
    "feature/t30",
    "--title",
    PR_TITLE,
    "--body",
    PR_BODY,
  ]);
  assert.equal(invocations[0]?.ghTokenSet, true, "gh was authenticated through the environment");
  assert.equal(invocations[0]?.cwd, "/sandbox");
  assert.equal(recording.includes(SENTINEL), false, "the recording holds no token");

  // ---- the transcript: the skill is in the Container and the token is redacted
  const entries = await transcriptOf(daemon, session.id, "worker");
  const systemPrompt = entries[0]?.role === "system" ? textOf(entries[0]) : "";
  assert.match(systemPrompt, /## Skills/);
  assert.match(systemPrompt, /- github:/, "the system prompt lists the bundled github skill");
  const outputs = entries.filter((entry) => entry.role === "toolResult").map((entry) => textOf(entry));
  const all = outputs.join("\n");
  assert.match(all, /SKILL\.md/, "the skill's files are readable inside the Container (/skills/github)");
  assert.match(all, /# Working on GitHub/, "the SKILL.md content came back from the Container");
  assert.match(all, /\n1\n/, "the skill's rule is in the Container's copy (grep counted it)");
  assert.match(all, new RegExp(repoUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "the clone's origin is the Project's repository");
  assert.match(all, /token=\[REDACTED:GH_TOKEN\]/, "the token a tool printed came back redacted");
  assert.match(all, new RegExp(`${LOGIN} <${LOGIN}@users\\.noreply\\.github\\.com>`), "git log shows the bot as the author");
  assert.match(all, /gh version 2\.0\.0|fake gh: recorded|github\.com\/example\/repo\/pull\/1/, "gh ran in the Container");

  // ---- the token is nowhere it must not be --------------------------------
  assert.equal(JSON.stringify(entries).includes(SENTINEL), false, "the transcript holds no token");
  assert.equal(fs.readFileSync(trace, "utf8").includes(SENTINEL), false, "the faux trace holds no token");
  assert.equal(daemon.output().includes(SENTINEL), false, "the daemon log holds no token");
  for (const body of await apiBodies(daemon)) {
    assert.equal(body.text.includes(SENTINEL), false, `the ${body.name} response holds no token`);
  }
  const transcriptText = JSON.stringify(
    (await getJson(`${daemon.url}/api/sessions/${session.id}/agents/worker/transcript`, daemon.token)).body,
  );
  assert.equal(transcriptText.includes(SENTINEL), false, "the transcript API holds no token");
  assert.equal(hostCmdlines().includes(SENTINEL), false, "no process argv on this host holds the token");
  if (fs.existsSync(mail)) {
    assert.equal(fs.readFileSync(mail, "utf8").includes(SENTINEL), false, "the notification mail holds no token");
  }
  // The image the Session ran in does not carry it either.
  const image = (await getJson(`${daemon.url}/api/environments/fake-github`, daemon.token)).body as { image: string };
  const grep = await podman([
    "run",
    "--rm",
    "--log-level=error",
    "--entrypoint",
    "/bin/sh",
    image.image,
    "-c",
    `grep -rl '${SENTINEL}' /usr/local/bin /etc /root 2>/dev/null | head -5`,
  ]);
  assert.equal(grep.stdout.toString("utf8").trim(), "", "the Environment image holds no token");
  // Where the token legitimately lives: the owner-only secrets file.
  const secretsFile = path.join(daemon.home, "secrets.json");
  assert.equal(fs.readFileSync(secretsFile).includes(SENTINEL), true);
  assert.equal(fs.statSync(secretsFile).mode & 0o777, 0o600);
  assert.equal(
    fs.readFileSync(path.join(daemon.home, "environments", "fake-github", "Dockerfile"), "utf8").includes(SENTINEL),
    false,
  );
  // And nowhere in the data directory outside the secrets file and the
  // Sandbox the Agent worked in (a value an Agent writes into its own Sandbox
  // stays there — ticket 09's documented residual channel; the Agent here
  // printed it, it never wrote it).
  const leakedIn = filesHolding(daemon.home, SENTINEL, (relative) => {
    if (relative === "secrets.json") return true;
    return /(^|\/)(sandbox|exports)(\/|$)/.test(relative);
  });
  assert.deepEqual(leakedIn, [], "no file under the data directory holds the token but the secrets file");
});

test("an issue URL prompt is fetched from the fake GitHub API with the bot's token, and the Session runs on it", async (t) => {
  const dir = tempDir(t, "pat-a-mat-issue-e2e-");
  const fakeApi = await startFakeGitHub({
    token: SENTINEL,
    issues: [
      {
        number: 42,
        title: "Fix the widget",
        body: "The widget is broken.\n\nIt must be mended before the release.",
        labels: ["bug", "help wanted"],
        author: "octocat",
      },
    ],
  });
  t.after(() => fakeApi.close());
  const script = writeScript(dir, "faux.json", {
    agents: {
      worker: [
        {
          text: "Submitting the issue work.",
          toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "Done.", artifacts: [] } }],
        },
      ],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "ok", verification: [] } }] }],
    },
  });
  const daemon = await startDaemonProcess({
    env: { PAT_A_MAT_FAUX_SCRIPT: script, PAT_A_MAT_GITHUB_API_URL: fakeApi.baseUrl },
  });
  t.after(() => daemon.stop());
  assert.equal(
    (await postJson(`${daemon.url}/api/git-identities`, daemon.token, { login: LOGIN, token: SENTINEL })).status,
    201,
  );
  assert.equal(
    (
      await postJson(`${daemon.url}/api/projects`, daemon.token, {
        id: "issues",
        name: "Issues",
        repo: { url: "https://github.com/example/project" },
        model: "faux/m1",
        identity: LOGIN,
      })
    ).status,
    201,
  );

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    project: "issues",
    prompt: "https://github.com/example/project/issues/42",
    source: { kind: "empty" },
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  assert.equal(fakeApi.requests.length, 1);
  assert.equal(fakeApi.requests[0]?.method, "GET");
  assert.equal(fakeApi.requests[0]?.path, "/repos/example/project/issues/42");
  assert.equal(fakeApi.requests[0]?.authorization, `Bearer ${SENTINEL}`);
  assert.ok(session.prompt.includes("Fix the widget"));
  assert.ok(session.prompt.includes("It must be mended before the release."));
  const finished = await waitForStatus(daemon, session.id, ["completed", "failed", "aborted"]);
  assert.equal(finished.status, "completed", `the Session completed: ${String(finished.error)}`);
  // The worker's first transcript entry carries the composed prompt.
  const entries = await transcriptOf(daemon, session.id, "worker");
  const promptEntry = entries.find((entry) => entry.role === "user");
  assert.ok(promptEntry !== undefined);
  assert.ok(textOf(promptEntry).includes("Work on GitHub issue #42 of example/project."));
  // This Project trusts nobody, so the issue's own words are quoted as data.
  assert.ok(textOf(promptEntry).includes("\n> Fix the widget\n"));
  assert.equal(session.issue, null, "an empty Sandbox holds no repository to open a pull request from");
  assert.ok(textOf(promptEntry).includes("Labels: bug, help wanted"));
  // The token is nowhere in the Session, the transcript or the log.
  assert.equal(JSON.stringify(entries).includes(SENTINEL), false);
  assert.equal(JSON.stringify(session).includes(SENTINEL), false);
  assert.equal(daemon.output().includes(SENTINEL), false);
  // A missing issue is a 400 before anything is created.
  const missing = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    project: "issues",
    prompt: "https://github.com/example/project/issues/404",
    source: { kind: "empty" },
    autoApproveFinal: true,
  });
  assert.equal(missing.status, 400, JSON.stringify(missing.body));
  assert.equal(((missing.body as ApiError).error.code), "issue_not_found");
  const identityOnly = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "https://github.com/example/project/issues/42",
    model: "faux/m1",
    source: { kind: "empty" },
    autoApproveFinal: true,
  });
  assert.equal(identityOnly.status, 400, JSON.stringify(identityOnly.body));
  assert.equal(((identityOnly.body as ApiError).error.code), "issue_identity_required");
  const listed = await getJson(`${daemon.url}/api/sessions`, daemon.token);
  assert.equal((listed.body as { sessions: unknown[] }).sessions.length, 1, "the two failed launches created no Session");
});
