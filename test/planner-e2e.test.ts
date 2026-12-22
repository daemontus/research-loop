/**
 * The planner Workflow end to end (ticket 32), with the **scripted fake `gh`**:
 * a real daemon, a real rootless Podman Container, the ticket-30 fake-`gh`
 * Environment image, a Project whose Workflow is `planner` and whose
 * repository is a local bare repository behind a git HTTP remote, and the
 * loopback fake GitHub REST API (which must never be called — everything the
 * planner creates goes through `gh`).
 *
 * What it proves, from the fake `gh`'s own **recording** (not from the Agent's
 * prose):
 *
 * - the planner submits an issue set, the reviewer sends it back once, the
 *   planner restarts it at version 2 and the reviewer approves version 2;
 * - **nothing is created before the approval**: while the planner's creation
 *   phase blocks in `bash` — after the changes round and after the approval —
 *   the fake `gh` has recorded no invocation at all, and the fake GitHub API
 *   has seen no request;
 * - then the issues are created **in dependency order** (i1, i2, i3, each
 *   `gh issue create` following the issues that block it), each with the epic
 *   labels and its own labels, its body from the Factory's own recipe, and the
 *   dependent issues are linked to their blockers with GitHub's native
 *   dependencies call — `POST /repos/<o>/<r>/issues/<n>/dependencies/blocked_by`
 *   naming the blocker's **issue id**, which is what the blocker's create call
 *   returned the number of;
 * - `Session.issueSet` records the created issue numbers, and the Session
 *   completes.
 *
 * Nothing here touches GitHub.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { IssueSet, IssueSetIssue, Session } from "../src/schema.ts";
import { createIssueCommand, epicLabelsFor, recipeSteps } from "../src/workflows/issue-set.ts";
import {
  ADD_ISSUES,
  APPROVE_ISSUE_SET,
  BEGIN_ISSUE_SET,
  ISSUES_CREATED,
  PLANNER_WORKFLOW,
  REQUEST_ISSUE_CHANGES,
  SUBMIT_ISSUE_SET,
} from "../src/workflows/planner.ts";
import { getJson, postJson, startDaemonProcess, waitFor, type DaemonHandle } from "./helpers/daemon.ts";
import { fakeGhDockerfile, hostIpv4, makeBareRepo, parseGhRecording, startFakeGitHub, startGitHttpServer } from "./helpers/github.ts";
import { containerId } from "./helpers/podman.ts";
import { sessionOf, textOf, transcriptOf, waitForStatus, writeScript } from "./helpers/session.ts";

const LOGIN = "pat-a-mat-bot";
const SENTINEL = "ghp_T32plannerE2Etoken0123456789abcdef";
const EPIC = { epic: "m3-github", title: "M3: GitHub", summary: "The layering: store, Checkpoints, Integration." };

const I1 = {
  id: "i1",
  title: "Add the layered store",
  description: "Build the Layer store the rest of the epic stands on.",
  acceptanceCriteria: ["a Layer is written once and never changed", "the store reports the stack of Layers"],
  labels: ["store"],
};
const I2 = {
  id: "i2",
  title: "Freeze a Checkpoint from an Overlay",
  description: "Turn an Overlay's upper directory into a Checkpoint Layer.",
  acceptanceCriteria: ["a Checkpoint is a delta Layer"],
  labels: ["store"],
  dependsOn: ["i1"],
};
const I3 = {
  id: "i3",
  title: "Integrate a Checkpoint fast-forward",
  description: "Append a Checkpoint to the top of the Sandbox stack when nothing it changed has moved.",
  acceptanceCriteria: ["an overlapping change is a Conflict"],
  dependsOn: ["i2"],
};

/** The issue set the reviewer approves in this test (version 2, with the four fields the Workflow saves). */
function approvedSet(): IssueSet {
  const issueOf = (issue: typeof I1 | typeof I2 | typeof I3): IssueSetIssue => {
    const source = issue as { id: string; title: string; description: string; acceptanceCriteria: string[]; labels?: string[]; dependsOn?: string[] };
    return {
      id: source.id,
      title: source.title,
      description: source.description,
      acceptanceCriteria: source.acceptanceCriteria,
      labels: source.labels ?? [],
      dependsOn: source.dependsOn ?? [],
      created: null,
    };
  };
  return {
    version: 2,
    status: "approved",
    epic: EPIC.epic,
    title: EPIC.title,
    summary: EPIC.summary,
    issues: [issueOf(I1), issueOf(I2), issueOf(I3)],
  };
}

/**
 * The creation phase's `bash` command: exactly the recipe the planner is
 * given — the labels once, then each issue in dependency order with
 * `gh issue create` (whose printed URL carries the number), then each
 * dependent linked to its blocker through the dependencies API with the
 * blocker's issue id read from `--jq .id`.
 */
function creationScript(set: IssueSet): string {
  const steps = recipeSteps(set);
  const lines: string[] = [
    "set -e",
    'repo=$(gh repo view --json nameWithOwner --jq .nameWithOwner)',
    ...epicLabelsFor(set.epic).map((label) => `gh label create '${label}' --force --repo "$repo"`),
  ];
  for (const step of steps) {
    lines.push(`url${step.position}=$(`, createIssueCommand(set, step), ")");
    lines.push(`n${step.position}=${"${"}url${step.position}##*/}`);
    for (const blocker of step.blockers) {
      lines.push(`id${blocker.position}=$(gh api "repos/$repo/issues/$n${blocker.position}" --jq .id)`);
      lines.push(
        `gh api "repos/$repo/issues/$n${step.position}/dependencies/blocked_by" -X POST -F issue_id="$id${blocker.position}"`,
      );
    }
  }
  lines.push('echo "created issues: $n1 $n2 $n3"');
  return lines.join("\n");
}

/** The labels an `issue create` invocation passed, in order. */
function labelsOf(argv: readonly string[]): string[] {
  const labels: string[] = [];
  for (let index = 0; index < argv.length - 1; index += 1) {
    if (argv[index] === "--label") labels.push(argv[index + 1] as string);
  }
  return labels;
}

/** The value of a flag in an invocation's argv, or null. */
function flagOf(argv: readonly string[], flag: string): string | null {
  for (let index = 0; index < argv.length - 1; index += 1) {
    if (argv[index] === flag) return argv[index + 1] as string;
  }
  return null;
}

async function expectNoLeak(daemon: DaemonHandle, session: Session, recording: string): Promise<void> {
  const entries = await transcriptOf(daemon, session.id, "planner");
  const reviewerEntries = await transcriptOf(daemon, session.id, "reviewer");
  assert.equal(JSON.stringify(entries).includes(SENTINEL), false, "the planner transcript holds no token");
  assert.equal(JSON.stringify(reviewerEntries).includes(SENTINEL), false, "the reviewer transcript holds no token");
  assert.equal(recording.includes(SENTINEL), false, "the fake gh's recording holds no token");
  assert.equal(daemon.output().includes(SENTINEL), false, "the daemon log holds no token");
  assert.equal(JSON.stringify(session).includes(SENTINEL), false, "the Session record holds no token");
}

test("the approved issue set is created on GitHub in dependency order through the fake gh, and nothing before the approval", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-planner-e2e-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const hostIp = hostIpv4();
  if (hostIp === null) {
    t.skip("no non-loopback IPv4 address: a Container cannot reach the host's loopback for the HTTP remote");
    return;
  }
  makeBareRepo(path.join(dir, "remotes"));
  const git = await startGitHttpServer({
    root: path.join(dir, "remotes"),
    login: LOGIN,
    token: SENTINEL,
    bindAddress: hostIp,
  });
  t.after(() => git.close());
  const repoUrl = `${git.baseUrl}/repo.git`;
  // The loopback fake GitHub REST API: the planner must never call it — its
  // issues are created with `gh` inside the Container (the recording is the
  // proof of what was created).
  const fakeApi = await startFakeGitHub({ token: SENTINEL });
  t.after(() => fakeApi.close());

  const set = approvedSet();
  const script = writeScript(dir, "faux.json", {
    agents: {
      planner: [
        { text: "Planning.", toolCalls: [{ name: BEGIN_ISSUE_SET, arguments: EPIC }] },
        { toolCalls: [{ name: ADD_ISSUES, arguments: { issues: [I1] } }] },
        { toolCalls: [{ name: ADD_ISSUES, arguments: { issues: [I2] } }] },
        { toolCalls: [{ name: SUBMIT_ISSUE_SET, arguments: { note: "two slices of the store" } }] },
        // After the reviewer's changes round: the set starts over at version 2.
        { toolCalls: [{ name: BEGIN_ISSUE_SET, arguments: EPIC }] },
        { toolCalls: [{ name: ADD_ISSUES, arguments: { issues: [I1, I2, I3] } }] },
        { toolCalls: [{ name: SUBMIT_ISSUE_SET, arguments: {} }] },
        // The creation phase: read the repository, then block until the test
        // has looked at the recording (nothing may be there yet).
        {
          text: "Looking at the repository before creating anything.",
          toolCalls: [
            {
              name: "bash",
              arguments: {
                command: `set -e
git -C /sandbox remote get-url origin
head -n 1 /sandbox/README.md
while [ ! -f /scratch/release ]; do sleep 0.2; done
echo released`,
                timeoutMs: 600_000,
              },
            },
          ],
        },
        { text: "Creating the approved issues in dependency order.", toolCalls: [{ name: "bash", arguments: { command: creationScript(set), timeoutMs: 120_000 } }] },
        {
          text: "Reporting the created issues.",
          toolCalls: [
            {
              name: ISSUES_CREATED,
              arguments: {
                issues: [
                  { id: "i1", number: 1 },
                  { id: "i2", number: 2 },
                  { id: "i3", number: 3 },
                ],
                note: "created in dependency order",
              },
            },
          ],
        },
      ],
      reviewer: [
        {
          text: "Not yet.",
          toolCalls: [
            {
              name: REQUEST_ISSUE_CHANGES,
              arguments: {
                feedback: "nothing integrates a Checkpoint yet",
                required: ["add an issue for integrating a Checkpoint fast-forward"],
              },
            },
          ],
        },
        {
          text: "Approving version 2.",
          toolCalls: [
            { name: APPROVE_ISSUE_SET, arguments: { version: 2, feedback: "the slices land one by one" } },
          ],
        },
      ],
    },
  });
  const mail = path.join(dir, "mail.jsonl");
  const daemon = await startDaemonProcess({
    env: { PAT_A_MAT_FAUX_SCRIPT: script, PAT_A_MAT_GITHUB_API_URL: fakeApi.baseUrl, PAT_A_MAT_MAIL_TRANSPORT: `jsonl:${mail}` },
  });
  t.after(() => daemon.stop());

  // The test Environment: git from the git base image and the fake `gh` on PATH.
  const environment = await postJson(`${daemon.url}/api/environments`, daemon.token, {
    id: "fake-github",
    name: "Fake GitHub",
    description: "Debian with git and a scripted fake `gh` on PATH.",
    dockerfile: fakeGhDockerfile(),
  });
  assert.equal(environment.status, 201, JSON.stringify(environment.body));
  const built = await postJson(`${daemon.url}/api/environments/fake-github/build`, daemon.token, {});
  assert.equal(built.status, 200, `the Environment build: ${String(built.body).slice(-800)}`);

  const identity = await postJson(`${daemon.url}/api/git-identities`, daemon.token, {
    login: LOGIN,
    token: SENTINEL,
    host: hostIp,
  });
  assert.equal(identity.status, 201, JSON.stringify(identity.body));
  // A Project whose Workflow is the planner (ticket 32): accepted and launched.
  const project = await postJson(`${daemon.url}/api/projects`, daemon.token, {
    id: "planner-project",
    name: "Planner project",
    repo: { url: repoUrl, branch: "main" },
    environment: "fake-github",
    workflow: PLANNER_WORKFLOW,
    model: "faux/m1",
    identity: LOGIN,
    recipients: ["owner@example.com"],
  });
  assert.equal(project.status, 201, JSON.stringify(project.body));
  assert.equal((project.body as { workflow: string }).workflow, PLANNER_WORKFLOW);

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    project: "planner-project",
    prompt: "Turn this goal into GitHub issues: build the layered Sandbox store (M3).",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  assert.equal(session.workflow, PLANNER_WORKFLOW);
  assert.equal(session.issueSet, null, "a fresh planner Session has no issue set yet");
  assert.deepEqual(
    session.bindings.map((binding) => `${binding.slot}:${binding.role}:${binding.definition}`),
    ["planner:planner:planner", "reviewer:reviewer:reviewer"],
  );
  assert.ok(session.secrets.includes("GH_TOKEN"), "the identity's token is granted to the planner");

  // The clone authenticated through the credential helper (ticket 30): the
  // Sandbox the planner reads is the Project's repository.
  const cloneRequests = git.requests.filter((request) => request.url.includes("git-upload-pack"));
  assert.ok(cloneRequests.some((request) => request.auth === "good"), `the clone authenticated: ${JSON.stringify(git.requests)}`);

  // ---- nothing is created before the reviewer's approval -------------------
  // The planner's creation phase starts with a blocking `bash` call, so the
  // test can look at the fake `gh`'s recording while the Session is parked
  // between the approval and the first GitHub call — after the changes round
  // and after the approval both.
  const recordingPath = path.join(daemon.home, "sessions", session.id, "agents", "planner", "scratch", ".gh-invocations");
  const plannerContainer = `pat-a-mat-${session.id}-planner`;
  const found = await waitFor(
    "the planner's Container to start in the creation phase",
    async () => ((await containerId(plannerContainer)) === null ? null : plannerContainer),
    { timeoutMs: 240_000 },
  );
  assert.equal(found, plannerContainer);
  const sessionRow = (await getJson(`${daemon.url}/api/sessions/${session.id}`, daemon.token)).body as Session;
  assert.equal(sessionRow.status, "planner_creating");
  assert.equal(sessionRow.issueSet?.status, "approved", "the issue set stands approved, and nothing of it exists yet");
  assert.equal(sessionRow.issueSet?.version, 2);
  assert.deepEqual(
    sessionRow.issueSet?.issues.map((issue) => `${issue.id}:${issue.created?.number ?? "-"}`),
    ["i1:-", "i2:-", "i3:-"],
    "no issue has a number while the creation phase has not created anything",
  );
  assert.equal(fs.existsSync(recordingPath), false, "the fake `gh` has not been called at all before the first create");
  assert.equal(fakeApi.requests.length, 0, "the GitHub REST API has not been called either");
  // Release the planner's blocking call.
  fs.writeFileSync(path.join(daemon.home, "sessions", session.id, "agents", "planner", "scratch", "release"), "go\n");

  const finished = await waitForStatus(daemon, session.id, ["completed", "failed", "aborted"]);
  assert.equal(finished.status, "completed", `the Session completed: ${String(finished.error)}`);

  // ---- the recording: what was created, in what order ----------------------
  const recording = fs.readFileSync(recordingPath, "utf8");
  const invocations = parseGhRecording(recording);
  for (const invocation of invocations) {
    assert.equal(invocation.ghTokenSet, true, `gh was authenticated through the environment: ${invocation.argv.join(" ")}`);
    assert.equal(invocation.cwd, "/sandbox", "gh ran in the Sandbox checkout");
  }
  const creates = invocations.filter((entry) => entry.argv[0] === "issue" && entry.argv[1] === "create");
  assert.equal(creates.length, 3, `three issues were created: ${recording}`);
  // The issues were created in dependency order: the blocker first.
  assert.deepEqual(
    creates.map((entry) => flagOf(entry.argv, "--title")),
    [I1.title, I2.title, I3.title],
    "the issues were created in dependency order (i1, then i2 which i1 blocks, then i3 which i2 blocks)",
  );
  // ...each one carrying the epic labels and its own.
  assert.deepEqual(creates.map((entry) => labelsOf(entry.argv)), [
    ["epic", "epic/m3-github", "store"],
    ["epic", "epic/m3-github", "store"],
    ["epic", "epic/m3-github"],
  ]);
  // ...with the body the recipe wrote: the description, the acceptance
  // criteria as a checklist, and the epic.
  for (const [index, entry] of creates.entries()) {
    const issue = set.issues[index] as IssueSetIssue;
    const body = entry.stdinBody ?? "";
    assert.ok(body.includes(issue.description), `the body of ${issue.id} carries its description: ${body}`);
    for (const criterion of issue.acceptanceCriteria) {
      assert.ok(body.includes(`- [ ] ${criterion}`), `the body of ${issue.id} carries its criterion "${criterion}": ${body}`);
    }
    assert.ok(body.includes("Epic: `epic/m3-github` — M3: GitHub"), `the body of ${issue.id} names the epic: ${body}`);
    assert.equal(entry.out, `https://github.com/example/project/issues/${index + 1}`, "the create call printed the new issue's URL");
  }
  // The epic's labels were made sure of before the first issue.
  const labelCreates = invocations.filter((entry) => entry.argv[0] === "label" && entry.argv[1] === "create");
  assert.deepEqual(
    labelCreates.map((entry) => entry.argv[2]),
    ["epic", "epic/m3-github"],
  );
  assert.ok(
    invocations.indexOf(labelCreates[1] as (typeof invocations)[number]) < invocations.indexOf(creates[0] as (typeof invocations)[number]),
    "the labels exist before the issues that carry them",
  );

  // ---- the dependency edges: the blocker exists, and its id is the real one
  const edges = invocations.filter((entry) => entry.argv[0] === "api" && (entry.argv[1] ?? "").includes("/dependencies/blocked_by"));
  assert.equal(edges.length, 2, `two dependency edges: ${recording}`);
  // The blocker's issue id is read from the issue its create call made.
  const idReads = invocations.filter((entry) => entry.argv[0] === "api" && /\/issues\/\d+$/.test(entry.argv[1] ?? ""));
  assert.deepEqual(
    idReads.map((entry) => `${entry.argv[1]}=${entry.out}`),
    ["repos/example/project/issues/1=100001", "repos/example/project/issues/2=100002"],
    "the blocker's id came from `gh api repos/<o>/<r>/issues/<number> --jq .id`",
  );
  // The edge for i2 names i1's id (issue 1, created first); the edge for i3
  // names i2's id (issue 2).
  assert.deepEqual(
    edges.map((entry) => `${entry.argv[1]} ${flagOf(entry.argv, "-F")}`),
    [
      "repos/example/project/issues/2/dependencies/blocked_by issue_id=100001",
      "repos/example/project/issues/3/dependencies/blocked_by issue_id=100002",
    ],
  );
  // For each edge: the blocker's create came before the dependent's create,
  // and the dependent's create came before its edge.
  const order = (predicate: (argv: string[]) => boolean): number =>
    invocations.findIndex((entry) => predicate(entry.argv));
  assert.ok(order((argv) => argv[0] === "issue" && argv[1] === "create" && flagOf(argv, "--title") === I1.title) <
    order((argv) => argv[0] === "issue" && argv[1] === "create" && flagOf(argv, "--title") === I2.title));
  assert.ok(order((argv) => argv[0] === "issue" && argv[1] === "create" && flagOf(argv, "--title") === I2.title) <
    order((argv) => argv[0] === "issue" && argv[1] === "create" && flagOf(argv, "--title") === I3.title));
  assert.ok(order((argv) => argv[0] === "issue" && argv[1] === "create" && flagOf(argv, "--title") === I2.title) <
    order((argv) => (argv[1] ?? "").endsWith("/issues/2/dependencies/blocked_by")));
  assert.ok(order((argv) => argv[0] === "issue" && argv[1] === "create" && flagOf(argv, "--title") === I3.title) <
    order((argv) => (argv[1] ?? "").endsWith("/issues/3/dependencies/blocked_by")));

  // ---- the Session's record: the created issue numbers ---------------------
  const created = sessionOf((await getJson(`${daemon.url}/api/sessions/${session.id}`, daemon.token)).body);
  assert.equal(created.issueSet?.status, "created");
  assert.equal(created.issueSet?.version, 2);
  assert.equal(created.issueSet?.epic, "m3-github");
  assert.deepEqual(
    created.issueSet?.issues.map((issue) => `${issue.id}:#${issue.created?.number}`),
    ["i1:#1", "i2:#2", "i3:#3"],
  );
  assert.deepEqual(created.issueSet?.issues[1]?.dependsOn, ["i1"]);

  // ---- the transcripts: the repository reached the planner, and the recipe is in the creation opening ----
  const plannerEntries = await transcriptOf(daemon, session.id, "planner");
  const outputs = plannerEntries.filter((entry) => entry.role === "toolResult").map(textOf).join("\n");
  assert.match(outputs, new RegExp(repoUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "the planner read the Project's repository");
  assert.match(outputs, /# pat-a-mat test repository/, "and its README");
  assert.match(outputs, /released/);
  assert.match(outputs, /created issues: 1 2 3/, "the creation script ran in the Container");
  const openings = plannerEntries.filter((entry) => entry.role === "user");
  const creation = openings.find((entry) => entry.purpose === "issue-creation");
  assert.ok(creation !== undefined, "the creation opening is in the transcript");
  const recipe = textOf(creation);
  const steps = recipeSteps(set);
  assert.ok(
    recipe.includes(createIssueCommand(set, steps[0] as (typeof steps)[number])),
    "the creation opening carries the exact `gh issue create` command the planner ran",
  );
  assert.match(recipe, /dependencies\/blocked_by/);
  assert.match(recipe, /--jq \.id/);
  assert.ok(
    openings.filter((entry) => entry.purpose === "issues").length >= 6,
    "the planner was asked for the issue set in chunks, after a changes round, before any creation",
  );
  // Nothing in the planner's transcript mentions GitHub before the approval:
  // the instruction to create the issues is the creation opening itself.
  const beforeCreation = plannerEntries.slice(0, plannerEntries.indexOf(creation)).map(textOf).join("\n");
  assert.equal(beforeCreation.includes("dependencies/blocked_by"), false, "no creation recipe was given before the approval");
  assert.match(beforeCreation, /Nothing is created on GitHub until the reviewer approves it/);
  const reviewerOpenings = (await transcriptOf(daemon, session.id, "reviewer")).filter((entry) => entry.role === "user");
  assert.deepEqual(reviewerOpenings.map((entry) => entry.purpose), ["issue-review", "issue-review"]);
  assert.match(textOf(reviewerOpenings[0] as (typeof reviewerOpenings)[number]), /Nothing has been created on GitHub yet/);

  // ---- nothing contacted GitHub, and the token is nowhere it must not be ---
  assert.equal(fakeApi.requests.length, 0, "the GitHub REST API was never called: everything went through the fake `gh`");
  await expectNoLeak(daemon, created, recording);
});
