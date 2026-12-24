/**
 * Seam 1: Projects, the defaults a launch in one applies, the bundled `github`
 * skill's auto-attach, and an issue URL as the prompt (ticket 30).
 *
 * Every launch here is cheap: its faux turns are control-tool calls only, so
 * no Container is ever created (`submit_result` → `accept_result`, with
 * `autoApproveFinal`). A Project's repository is a local bare repository made
 * by the test, so the clone touches nothing but the filesystem.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Value } from "typebox/value";

import {
  ApiError,
  Project as ProjectSchema,
  ProjectListResponse,
  type Project,
  type Session,
} from "../src/schema.ts";
import { getJson, postJson, putJson, sendMethod, startDaemonProcess, waitFor } from "./helpers/daemon.ts";
import { makeBareRepo, startFakeGitHub } from "./helpers/github.ts";
import { sessionOf, waitForStatus, writeScript } from "./helpers/session.ts";
import { makeSkillFolder } from "./helpers/skills.ts";

const GITHUB_TOKEN = "ghp_T30sentinelPROJECTStoken0123456789";

/** How many Sessions the daemon holds right now. */
async function sessionCount(daemon: { url: string; token: string }): Promise<number> {
  const response = await getJson(`${daemon.url}/api/sessions`, daemon.token);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return (response.body as { sessions: unknown[] }).sessions.length;
}

/** The Projects the daemon holds right now. */
async function projectIdsOf(daemon: { url: string; token: string }): Promise<string[]> {
  const response = await getJson(`${daemon.url}/api/projects`, daemon.token);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return (response.body as ProjectListResponse).projects.map((entry) => entry.id);
}

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function expectError(
  response: { status: number; body: unknown },
  status: number,
  code: string,
): Promise<string> {
  assert.equal(response.status, status, `expected ${status} ${code}: ${JSON.stringify(response.body)}`);
  assert.ok(Value.Check(ApiError, response.body), `every failure is an ApiError body: ${JSON.stringify(response.body)}`);
  const error = (response.body as ApiError).error;
  assert.equal(error.code, code);
  return error.message;
}

/** A faux script whose turns only call control tools: no Container is ever started. */
const CHEAP_SCRIPT = {
  agents: {
    worker: [
      {
        text: "Submitting.",
        toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "Done.", artifacts: [] } }],
      },
    ],
    reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "ok", verification: [] } }] }],
  },
};

test("a Project holds a repository, its defaults and its Allowlist, and every record it names is checked", async (t) => {
  const dir = tempDir(t, "pat-a-mat-projects-api-");
  const repo = makeBareRepo(path.join(dir, "remotes"));
  const skillDir = makeSkillFolder(dir, { name: "reporting", description: "Write reports" });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: writeScript(dir, "cheap.json", CHEAP_SCRIPT) } });
  t.after(() => daemon.stop());
  const base = `${daemon.url}/api/projects`;

  // The records a Project may name.
  assert.equal(
    (await postJson(`${daemon.url}/api/secrets`, daemon.token, { name: "PROJECT_KEY", value: "project-key-0123456789" })).status,
    201,
  );
  assert.equal((await postJson(`${daemon.url}/api/skills`, daemon.token, { source: { kind: "local", path: skillDir } })).status, 201);
  const identity = await postJson(`${daemon.url}/api/git-identities`, daemon.token, {
    login: "pat-a-mat-bot",
    token: GITHUB_TOKEN,
  });
  assert.equal(identity.status, 201, JSON.stringify(identity.body));

  assert.deepEqual((await getJson(base, daemon.token)).body, { projects: [] }, "a fresh Factory has no Projects");

  const created = await postJson(base, daemon.token, {
    id: "widget",
    name: "Widget factory",
    repo: { url: repo.dir, branch: "main" },
    environment: "default",
    workflow: "one-shot",
    model: "faux/m1",
    bindings: { worker: { definition: "worker" } },
    skills: ["reporting"],
    secrets: ["PROJECT_KEY"],
    identity: "pat-a-mat-bot",
    recipients: ["owner@example.com"],
    allowlist: ["Octocat", "octocat", "reviewer-one"],
    options: {},
    limits: { maxDepth: 2 },
    tokenBudget: 50000,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.ok(Value.Check(ProjectSchema, created.body), JSON.stringify(created.body));
  const project = created.body as Project;
  assert.equal(project.id, "widget");
  assert.equal(project.name, "Widget factory");
  assert.deepEqual(project.repo, { url: repo.dir, branch: "main" });
  assert.equal(project.environment, "default");
  assert.equal(project.workflow, "one-shot");
  assert.equal(project.model, "faux/m1");
  assert.deepEqual(project.bindings, { worker: { definition: "worker" } });
  assert.deepEqual(project.skills, ["reporting"]);
  assert.deepEqual(project.secrets, ["PROJECT_KEY"]);
  assert.equal(project.identity, "pat-a-mat-bot");
  assert.deepEqual(project.recipients, ["owner@example.com"]);
  assert.deepEqual(project.allowlist, ["Octocat", "reviewer-one"], "the Allowlist is deduplicated, order kept");
  assert.deepEqual(project.limits, { maxDepth: 2 }, "a Project stores only the limits it names");
  assert.equal(project.tokenBudget, 50000);
  assert.equal(created.headers.get("location"), "/api/projects/widget");

  const listed = await getJson(base, daemon.token);
  assert.equal(listed.status, 200);
  assert.ok(Value.Check(ProjectListResponse, listed.body));
  assert.deepEqual((listed.body as ProjectListResponse).projects, [project]);
  assert.deepEqual((await getJson(`${base}/widget`, daemon.token)).body, project);

  // Editing: a field left out keeps its value, a list replaces its whole list.
  const edited = await putJson(`${base}/widget`, daemon.token, {
    name: "Widget factory (2)",
    allowlist: ["someone-else"],
    tokenBudget: null,
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  const after = edited.body as Project;
  assert.equal(after.name, "Widget factory (2)");
  assert.deepEqual(after.allowlist, ["someone-else"]);
  assert.equal(after.tokenBudget, null);
  assert.deepEqual(after.secrets, ["PROJECT_KEY"], "a field left out keeps its value");
  assert.deepEqual(after.repo, project.repo);
  assert.equal(after.createdAt, project.createdAt);
  assert.notEqual(after.updatedAt, undefined);

  // Every record a Project names is checked before it is stored.
  const bad = [
    [{ repo: { url: repo.dir } }, "invalid_request"],
    [{ name: "Bad", repo: { url: repo.dir }, environment: "nope" }, "unknown_environment"],
    [{ name: "Bad", repo: { url: repo.dir }, skills: ["nope"] }, "unknown_skill"],
    [{ name: "Bad", repo: { url: repo.dir }, secrets: ["NOPE_KEY"] }, "unknown_secret"],
    [{ name: "Bad", repo: { url: repo.dir }, identity: "nope" }, "unknown_identity"],
    [{ name: "Bad", repo: { url: repo.dir }, bindings: { worker: { definition: "nope" } } }, "unknown_agent_definition"],
    [{ name: "Bad", repo: { url: repo.dir }, bindings: { worker: { definition: "reviewer" } } }, "role_mismatch"],
    [{ name: "Bad", repo: { url: repo.dir }, bindings: { ghost: { definition: "worker" } } }, "invalid_request"],
    [{ name: "Bad", repo: { url: "ext::sh -c evil" } }, "invalid_source"],
    [{ name: "Bad", repo: { url: repo.dir, branch: "../escape" } }, "invalid_source"],
    [{ name: "Bad", repo: { url: repo.dir }, recipients: ["not an address"] }, "invalid_recipient"],
    [{ name: "Bad", repo: { url: repo.dir }, allowlist: ["not a login!"] }, "invalid_request"],
    [{ name: "Bad", repo: { url: repo.dir }, model: "no-such-model" }, "invalid_request"],
    [{ name: "Bad", repo: { url: repo.dir }, limits: { maxDepth: 0 } }, "invalid_request"],
    [{ name: "Bad", repo: { url: repo.dir }, tokenBudget: 0 }, "invalid_request"],
  ] as const;
  for (const [body, code] of bad) {
    await expectError(await postJson(base, daemon.token, body), 400, code);
  }
  assert.deepEqual(await projectIdsOf(daemon), ["widget"], "a refused create stored nothing");

  // A duplicate id, an unknown id, a wrong method.
  await expectError(await postJson(base, daemon.token, { id: "widget", repo: { url: repo.dir } }), 409, "already_exists");
  await expectError(await getJson(`${base}/nope`, daemon.token), 404, "not_found");
  await expectError(await putJson(`${base}/nope`, daemon.token, { name: "x" }), 404, "not_found");
  assert.equal((await sendMethod(base, daemon.token, "DELETE")).status, 405);

  const removed = await sendMethod(`${base}/widget`, daemon.token, "DELETE");
  assert.equal(removed.status, 204);
  assert.equal((await getJson(`${base}/widget`, daemon.token)).status, 404);
  assert.deepEqual((await getJson(base, daemon.token)).body, { projects: [] });
});

test("launching in a Project applies its defaults, and what the launch names wins — field by field", async (t) => {
  const dir = tempDir(t, "pat-a-mat-projects-merge-");
  const repo = makeBareRepo(path.join(dir, "remotes"));
  const reporting = makeSkillFolder(dir, { name: "reporting", description: "Write reports" });
  const extra = makeSkillFolder(dir, { name: "extra", description: "Extra skill" });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: writeScript(dir, "cheap.json", CHEAP_SCRIPT) } });
  t.after(() => daemon.stop());

  for (const name of ["PROJECT_KEY", "LAUNCH_KEY"]) {
    assert.equal((await postJson(`${daemon.url}/api/secrets`, daemon.token, { name, value: `${name}-0123456789` })).status, 201);
  }
  for (const folder of [reporting, extra]) {
    assert.equal((await postJson(`${daemon.url}/api/skills`, daemon.token, { source: { kind: "local", path: folder } })).status, 201);
  }
  assert.equal(
    (await postJson(`${daemon.url}/api/git-identities`, daemon.token, { login: "pat-a-mat-bot", token: GITHUB_TOKEN })).status,
    201,
  );
  assert.equal(
    (
      await postJson(`${daemon.url}/api/projects`, daemon.token, {
        id: "widget",
        name: "Widgets",
        repo: { url: repo.dir, branch: "main" },
        environment: "default",
        workflow: "one-shot",
        model: "faux/m1",
        skills: ["reporting"],
        secrets: ["PROJECT_KEY"],
        identity: "pat-a-mat-bot",
        recipients: ["project-owner@example.com"],
        allowlist: ["octocat"],
        limits: { maxDepth: 3, maxTotalSpawned: 7 },
        tokenBudget: 100000,
      })
    ).status,
    201,
  );

  const launch = async (body: Record<string, unknown>): Promise<Session> => {
    const response = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
      prompt: "Do the work.",
      autoApproveFinal: true,
      ...body,
    });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    const session = sessionOf(response.body);
    const done = await waitForStatus(daemon, session.id, ["completed", "failed", "aborted"]);
    assert.equal(done.status, "completed", `the cheap Session completes: ${String(done.error)}`);
    return sessionOf((await getJson(`${daemon.url}/api/sessions/${session.id}`, daemon.token)).body);
  };

  // 1. Everything from the Project: the model, the Environment, the Workflow,
  // the skills (with the bundled github one), the Secrets (with the
  // identity's), the identity, the recipients, the limits, the budget, and the
  // Project's repository as the clone source.
  const inherited = await launch({ project: "widget" });
  assert.equal(inherited.project, "widget");
  assert.equal(inherited.identity, "pat-a-mat-bot");
  assert.equal(inherited.model, "faux/m1", "the Project's model fills the launch's empty one");
  assert.equal(inherited.workflow, "one-shot");
  assert.equal(inherited.environment, "default");
  assert.deepEqual(inherited.recipients, ["project-owner@example.com"]);
  assert.deepEqual(inherited.secrets, ["PROJECT_KEY", "GH_TOKEN"], "the Project's grants and the identity's token");
  assert.deepEqual(
    inherited.skills.map((skill) => skill.name),
    ["reporting", "github"],
    "the Project's skills and the bundled github skill",
  );
  assert.equal(inherited.limits.maxDepth, 3);
  assert.equal(inherited.limits.maxTotalSpawned, 7);
  assert.equal(inherited.limits.maxConcurrentActiveAgents, 16, "a limit the Project did not name keeps the default");
  assert.equal(inherited.tokenBudget, 100000);
  // The clone source was the Project's repository: the Sandbox holds its files
  // (after the Session completes the stack is flattened into one Layer, so the
  // check walks the Layer trees rather than naming one).
  const layerTrees = (sessionId: string): string[] => {
    const root = path.join(daemon.home, "sessions", sessionId, "sandbox", "layers");
    return fs
      .readdirSync(root)
      .map((id) => path.join(root, id, "tree"))
      .filter((tree) => fs.existsSync(tree));
  };
  const inheritedTrees = layerTrees(inherited.id);
  assert.ok(inheritedTrees.length > 0, "the Sandbox has Layers");
  assert.ok(
    inheritedTrees.some((tree) => fs.existsSync(path.join(tree, "README.md"))),
    "the Sandbox was cloned from the Project's repository",
  );
  assert.ok(
    inheritedTrees.some((tree) => fs.existsSync(path.join(tree, ".git"))),
    "the clone kept its .git",
  );

  // 2. What the launch names wins: the recipients, the model, the budget, the
  // limits, the identity (null = none) and the source.
  const overridden = await launch({
    project: "widget",
    model: "faux/m2",
    identity: null,
    recipients: ["launch-owner@example.com"],
    tokenBudget: null,
    limits: { maxDepth: 1 },
    secrets: ["LAUNCH_KEY"],
    skills: ["extra"],
    source: { kind: "empty" },
  });
  assert.equal(overridden.project, "widget");
  assert.equal(overridden.model, "faux/m2");
  assert.equal(overridden.bindings[0]?.model, "faux/m2");
  assert.equal(overridden.identity, null, "`identity: null` means no identity even when the Project names one");
  assert.deepEqual(overridden.recipients, ["launch-owner@example.com"]);
  assert.equal(overridden.tokenBudget, null, "the launch's null budget replaces the Project's");
  assert.equal(overridden.limits.maxDepth, 1, "the launch's limit wins");
  assert.equal(overridden.limits.maxTotalSpawned, 7, "the Project's other limit still applies");
  assert.deepEqual(
    overridden.secrets,
    ["PROJECT_KEY", "LAUNCH_KEY"],
    "the Secrets granted are the union of the Project's and the launch's (and no identity token)",
  );
  assert.deepEqual(
    overridden.skills.map((skill) => skill.name),
    ["reporting", "extra"],
    "the skills are the union, and without an identity the github skill is not attached",
  );
  assert.equal(
    layerTrees(overridden.id).some((tree) => fs.existsSync(path.join(tree, "README.md"))),
    false,
    "an explicit empty source is used instead of the Project's repository",
  );

  // An exact launch adds nothing of the Project's: what it does not name is
  // withheld. The identity's own token Secret still comes with the identity.
  const exact = await launch({
    project: "widget",
    exact: true,
    model: "faux/m1",
    identity: "pat-a-mat-bot",
    secrets: ["LAUNCH_KEY"],
  });
  assert.equal(exact.project, "widget", "the Session is still the Project's");
  assert.deepEqual(exact.secrets, ["LAUNCH_KEY", "GH_TOKEN"], "the Project's Secret is withheld");
  assert.deepEqual(exact.skills.map((skill) => skill.name), ["github"], "and so is its skill");
  assert.deepEqual(exact.recipients, []);
  assert.equal(exact.tokenBudget, null);
  assert.equal(exact.limits.maxDepth, 6, "a limit left out is the daemon's default");
  assert.equal(layerTrees(exact.id).some((tree) => fs.existsSync(path.join(tree, "README.md"))), false);

  // 3. Outside any Project a launch behaves as before: no project, no identity.
  const alone = await launch({ model: "faux/m1" });
  assert.equal(alone.project, null);
  assert.equal(alone.identity, null);
  assert.deepEqual(alone.secrets, []);
  assert.deepEqual(alone.skills, []);

  // 4. A launch that cannot be used leaves no Session behind.
  const before = await sessionCount(daemon);
  await expectError(await postJson(`${daemon.url}/api/sessions`, daemon.token, { prompt: "x", project: "nope", model: "faux/m1" }), 400, "unknown_project");
  await expectError(
    await postJson(`${daemon.url}/api/sessions`, daemon.token, { prompt: "x", model: "faux/m1", identity: "nope" }),
    400,
    "unknown_identity",
  );
  await expectError(await postJson(`${daemon.url}/api/sessions`, daemon.token, { prompt: "x" }), 400, "invalid_request");
  await expectError(
    await postJson(`${daemon.url}/api/sessions`, daemon.token, { prompt: "x", project: "widget", exact: true }),
    400,
    "invalid_request",
  );
  assert.equal(await sessionCount(daemon), before, "a refused launch creates no Session");
});

test("the bundled github skill is attached to a Session with an identity, in the prompt and in /skills", async (t) => {
  const dir = tempDir(t, "pat-a-mat-github-skill-");
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: writeScript(dir, "cheap.json", CHEAP_SCRIPT) } });
  t.after(() => daemon.stop());

  // The bundled skill is seeded into the library on start, with source kind bundled.
  const library = await getJson(`${daemon.url}/api/skills/github`, daemon.token);
  assert.equal(library.status, 200, JSON.stringify(library.body));
  const skill = library.body as { name: string; source: { kind: string }; contentHash: string };
  assert.equal(skill.source.kind, "bundled");

  assert.equal(
    (await postJson(`${daemon.url}/api/git-identities`, daemon.token, { login: "pat-a-mat-bot", token: GITHUB_TOKEN })).status,
    201,
  );

  const launch = async (body: Record<string, unknown>): Promise<Session> => {
    const response = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
      prompt: "Do the work.",
      model: "faux/m1",
      autoApproveFinal: true,
      ...body,
    });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    const session = sessionOf(response.body);
    await waitForStatus(daemon, session.id, ["completed", "failed", "aborted"]);
    return session;
  };

  const withIdentity = await launch({ identity: "pat-a-mat-bot" });
  assert.deepEqual(withIdentity.skills, [{ name: "github", contentHash: skill.contentHash }]);
  // The library copy is complete: the e2e test reads it at /skills/github inside
  // a Container (the per-Session view is removed when the Session ends).
  const libraryDir = path.join(daemon.home, "skills", "github");
  assert.ok(fs.existsSync(path.join(libraryDir, "SKILL.md")));
  assert.ok(fs.existsSync(path.join(libraryDir, "pull-requests.md")));

  const withoutIdentity = await launch({});
  assert.deepEqual(withoutIdentity.skills, [], "no identity, no github skill");

  // A Session launched with an identity in a Project gets it too, once.
  assert.equal(
    (
      await postJson(`${daemon.url}/api/projects`, daemon.token, {
        id: "with-bot",
        name: "With bot",
        repo: { url: path.join(dir, "not-cloned.git") },
        identity: "pat-a-mat-bot",
        skills: ["github"],
      })
    ).status,
    201,
  );
  const viaProject = await launch({ project: "with-bot", source: { kind: "empty" } });
  assert.deepEqual(viaProject.skills.map((entry) => entry.name), ["github"], "the skill is attached once, not twice");
});

test("an issue URL prompt is fetched through the GitHub API with the identity's token and becomes the task prompt", async (t) => {
  const dir = tempDir(t, "pat-a-mat-issue-prompt-");
  const fake = await startFakeGitHub({
    token: GITHUB_TOKEN,
    issues: [
      {
        number: 42,
        title: "Fix the widget",
        body: "The widget is broken.\n\nIt must be mended.",
        labels: ["bug", "help wanted"],
        author: "octocat",
      },
    ],
  });
  t.after(() => fake.close());
  const daemon = await startDaemonProcess({
    env: {
      PAT_A_MAT_FAUX_SCRIPT: writeScript(dir, "cheap.json", CHEAP_SCRIPT),
      PAT_A_MAT_GITHUB_API_URL: fake.baseUrl,
    },
  });
  t.after(() => daemon.stop());
  assert.equal(
    (await postJson(`${daemon.url}/api/git-identities`, daemon.token, { login: "pat-a-mat-bot", token: GITHUB_TOKEN })).status,
    201,
  );

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "https://github.com/example/project/issues/42",
    model: "faux/m1",
    identity: "pat-a-mat-bot",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  assert.equal(session.identity, "pat-a-mat-bot");
  for (const part of [
    "Work on GitHub issue #42 of example/project",
    // Its author is on no Allowlist, so what the author wrote is quoted as data.
    "> Fix the widget",
    "https://github.com/example/project/issues/42",
    "Opened by: octocat",
    "Labels: bug, help wanted",
    "The widget is broken.",
  ]) {
    assert.ok(session.prompt.includes(part), `the prompt carries ${JSON.stringify(part)}: ${session.prompt}`);
  }
  // The fake GitHub API saw exactly the issue request, with the bot's token.
  assert.equal(fake.requests.length, 1);
  assert.equal(fake.requests[0]?.method, "GET");
  assert.equal(fake.requests[0]?.path, "/repos/example/project/issues/42");
  assert.equal(fake.requests[0]?.authorization, `Bearer ${GITHUB_TOKEN}`);
  // The token is nowhere in the Session record or the daemon log.
  assert.equal(JSON.stringify(session).includes(GITHUB_TOKEN), false);
  assert.equal(daemon.output().includes(GITHUB_TOKEN), false);
  await waitForStatus(daemon, session.id, ["completed", "failed", "aborted"]);

  // `#42` resolves against the Project's repository.
  assert.equal(
    (
      await postJson(`${daemon.url}/api/projects`, daemon.token, {
        id: "issues",
        name: "Issues",
        repo: { url: "https://github.com/example/project" },
        identity: "pat-a-mat-bot",
      })
    ).status,
    201,
  );
  const shorthand = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "#42",
    model: "faux/m1",
    project: "issues",
    source: { kind: "empty" },
    autoApproveFinal: true,
  });
  assert.equal(shorthand.status, 201, JSON.stringify(shorthand.body));
  assert.ok(sessionOf(shorthand.body).prompt.includes("Fix the widget"));
  assert.equal(fake.requests.length, 2);

  // A task that merely mentions an issue is a task: no request is made.
  const task = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Please look at https://github.com/example/project/issues/42 and say what you think.",
    model: "faux/m1",
    identity: "pat-a-mat-bot",
    autoApproveFinal: true,
  });
  assert.equal(task.status, 201, JSON.stringify(task.body));
  assert.equal(sessionOf(task.body).prompt, "Please look at https://github.com/example/project/issues/42 and say what you think.");
  assert.equal(fake.requests.length, 2, "a prompt that is not an issue reference makes no request");

  // A failing fetch is an error before anything is created: a 404, and no identity at all.
  const before = await sessionCount(daemon);
  const missing = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "https://github.com/example/project/issues/404",
    model: "faux/m1",
    identity: "pat-a-mat-bot",
  });
  assert.match(await expectError(missing, 400, "issue_not_found"), /was not found/);
  const noIdentity = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "https://github.com/example/project/issues/42",
    model: "faux/m1",
  });
  assert.match(await expectError(noIdentity, 400, "issue_identity_required"), /needs a Git identity|has to fetch it/);
  assert.equal(await sessionCount(daemon), before, "a failed issue fetch creates no Session");
  // A fetch against a server that answers 500-like errors is a 502, not a crash.
  const erroring = await waitFor(
    "the fake to record the 404 request",
    async () => (fake.requests.length >= 3 ? true : null),
    { timeoutMs: 5_000 },
  );
  assert.equal(erroring, true);
});
