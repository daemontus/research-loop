/**
 * Ticket 33's unit seam: the epic's issue graph and the two GitHub API reads it
 * is built from.
 *
 * - `parseEpicLabel` reads a launch's `epic` (a slug or a whole `epic/<slug>`
 *   label) and refuses anything else by name;
 * - `buildEpic` turns the epic's open issues and their GitHub `blocked_by`
 *   edges into the graph the orchestrator works from: a **closed** blocker is
 *   satisfied and dropped, an **open blocker of the epic** is a dependency, an
 *   **open blocker from outside the epic** can never be satisfied by this run,
 *   and a **cycle** (a self-block, or a chain that comes back) is marked so no
 *   Subagent waits for it forever. `epicWaves` says what starts when;
 * - `GitHubApiClient.listIssues` and `listBlockedBy` are exercised against the
 *   **loopback fake GitHub API** (`startFakeGitHub`) — no socket leaves
 *   loopback and nothing contacts GitHub: the label and state filters, the
 *   bearer token, the 404, and the rule that a **pull request** the issues
 *   endpoint answers is not an issue;
 * - the scripted fake `gh` numbers a pull request from the `--head` branch it
 *   was given (`issue/7` → `…/pull/7`, `feature/t30` → `…/pull/1`), which is
 *   how three issue workers in three Containers get three pull requests
 *   without sharing a counter.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { buildEpic, canNeverStart, epicIssueOf, epicLabelOf, epicWaves, parseEpicLabel } from "../src/epic/graph.ts";
import { GitHubApiClient, GitHubApiError, parseGitHubRepo, type GitHubIssue } from "../src/github/api.ts";
import { FAKE_GH_SCRIPT, parseGhRecording, startFakeGitHub } from "./helpers/github.ts";

const TOKEN = "ghp_T33unitToken0123456789abcdefghij";

function issue(number: number, overrides: Partial<GitHubIssue> = {}): GitHubIssue {
  return {
    owner: "example",
    repo: "project",
    number,
    title: `Issue ${number}`,
    body: `The body of issue ${number}.`,
    state: "open",
    author: "octocat",
    labels: ["epic", "epic/m3-github"],
    url: `https://github.com/example/project/issues/${number}`,
    ...overrides,
  };
}

test("an epic is named by its slug or its whole label, and nothing else", () => {
  assert.deepEqual(parseEpicLabel("m3-github"), { ok: true, slug: "m3-github", label: "epic/m3-github" });
  assert.deepEqual(parseEpicLabel("  epic/m3-github  "), { ok: true, slug: "m3-github", label: "epic/m3-github" });
  assert.equal(epicLabelOf("m3-github"), "epic/m3-github");

  for (const bad of ["", "   ", "M3", "epic/", "epic/M3", "epic/a/b", "with space", "epic/" + "x".repeat(40), "-leading"]) {
    const parsed = parseEpicLabel(bad);
    assert.equal(parsed.ok, false, `${JSON.stringify(bad)} is not an epic`);
  }
  const reason = parseEpicLabel("epic/M3");
  assert.equal(reason.ok, false);
  assert.match(reason.ok ? "" : reason.reason, /lowercase letters, digits and dashes/);
});

test("the epic graph: open blockers of the epic are dependencies, closed ones are satisfied, outside ones can never start", () => {
  const issues = [issue(1), issue(2), issue(3), issue(4), issue(5)];
  const blockers = new Map<number, GitHubIssue[]>([
    [1, []],
    // 2 is blocked by 1 (part of the epic and open) and by 9 (closed: satisfied).
    [2, [issue(1), issue(9, { state: "closed", labels: ["bug"], title: "An old issue" })]],
    [3, []],
    // 4 is blocked by 8: open, and not part of this epic.
    [4, [issue(8, { labels: ["bug"], title: "Outside the epic" })]],
    [5, [issue(5)]],
  ]);
  const epic = buildEpic("m3-github", { owner: "example", repo: "project" }, issues, blockers);
  assert.equal(epic.label, "epic/m3-github");
  assert.equal(epic.owner, "example");
  assert.equal(epic.repo, "project");
  assert.deepEqual(
    epic.issues.map((entry) => ({
      number: entry.number,
      blockedBy: entry.blockedBy,
      externalBlockers: entry.externalBlockers,
      inCycle: entry.inCycle,
    })),
    [
      { number: 1, blockedBy: [], externalBlockers: [], inCycle: false },
      { number: 2, blockedBy: [1], externalBlockers: [], inCycle: false },
      { number: 3, blockedBy: [], externalBlockers: [], inCycle: false },
      { number: 4, blockedBy: [], externalBlockers: [8], inCycle: false },
      { number: 5, blockedBy: [5], externalBlockers: [], inCycle: true },
    ],
  );
  // The issue's own words travel with the graph: they become its Subagent's brief.
  assert.equal(epicIssueOf(epic, 2)?.title, "Issue 2");
  assert.equal(epicIssueOf(epic, 2)?.body, "The body of issue 2.");
  assert.equal(epicIssueOf(epic, 99), null);

  // What starts when, and what never starts.
  assert.deepEqual(
    epicWaves(epic).map((wave) => wave.map((entry) => entry.number)),
    [[1, 3], [2]],
    "the first wave starts now; #2 starts once #1's pull request is merged",
  );
  assert.deepEqual(
    epic.issues.filter(canNeverStart).map((entry) => entry.number),
    [4, 5],
    "#4 is blocked from outside the epic, #5 waits on itself",
  );
});

test("a dependency cycle marks every issue that waits on it, and a closed issue's blockers do not make a cycle", () => {
  const issues = [issue(1), issue(2), issue(3), issue(4)];
  const blockers = new Map<number, GitHubIssue[]>([
    [1, [issue(3)]],
    [2, [issue(1)]],
    [3, [issue(2)]],
    [4, []],
  ]);
  const epic = buildEpic("cycle", { owner: "example", repo: "project" }, issues, blockers);
  // #1 → #3 → #2 → #1: all three sit in the cycle, and nothing about them can start.
  assert.deepEqual(
    epic.issues.map((entry) => `${entry.number}:${entry.inCycle}`),
    ["1:true", "2:true", "3:true", "4:false"],
  );
  assert.deepEqual(epicWaves(epic).map((wave) => wave.map((entry) => entry.number)), [[4]]);

  // An issue downstream of a cycle waits on it: it can never start either.
  const downstream = buildEpic("downstream", { owner: "example", repo: "project" }, issues, new Map([
    [1, [issue(3)]],
    [2, [issue(1)]],
    [3, [issue(2)]],
    [4, [issue(2)]],
  ]));
  assert.equal(downstream.issues.find((entry) => entry.number === 4)?.inCycle, true);
  assert.deepEqual(epicWaves(downstream), []);
});

test("listIssues and listBlockedBy read the loopback fake GitHub API with the bearer token, and never a pull request as an issue", async (t) => {
  const api = await startFakeGitHub({
    token: TOKEN,
    issues: [
      { number: 1, title: "Store the commits", body: "Put them in a table.", labels: ["epic", "epic/m3-github"] },
      { number: 2, title: "Show the commits", labels: ["epic", "epic/m3-github"], blockedBy: [1] },
      { number: 3, title: "Prune old entries", labels: ["epic", "epic/m3-github"] },
      { number: 4, title: "Closed already", state: "closed", labels: ["epic", "epic/m3-github"] },
      { number: 5, title: "Another epic", labels: ["epic", "epic/other"] },
    ],
    // The issues endpoint answers pull requests too: the client leaves them out.
    pulls: [{ number: 6, title: "A pull request, not an issue", state: "open" }],
  });
  t.after(() => api.close());
  const client = new GitHubApiClient({ baseUrl: api.baseUrl });

  const listed = await client.listIssues("example", "project", {
    labels: ["epic/m3-github"],
    state: "open",
    token: TOKEN,
  });
  assert.deepEqual(
    listed.map((entry) => `${entry.number}:${entry.title}`),
    ["1:Store the commits", "2:Show the commits", "3:Prune old entries"],
    "only the open issues of the label: not the closed one, not the other epic's, not the pull request",
  );
  assert.equal(listed[0]?.url, "https://github.com/example/project/issues/1");
  assert.deepEqual(listed[0]?.labels, ["epic", "epic/m3-github"]);
  assert.equal(listed[0]?.state, "open");
  assert.equal(listed[0]?.author, "octocat");
  // The request: the label and state as query parameters, the token as a bearer header.
  assert.deepEqual(
    api.requests.map((request) => `${request.method} ${request.path}`),
    ["GET /repos/example/project/issues"],
  );
  assert.match(api.queries[0] ?? "", /labels=epic%2Fm3-github/);
  assert.match(api.queries[0] ?? "", /state=open/);
  assert.equal(api.requests[0]?.authorization, `Bearer ${TOKEN}`);

  // The blockers of #2: issue #1 itself, as GitHub answers it.
  const blockers = await client.listBlockedBy("example", "project", 2, { token: TOKEN });
  assert.deepEqual(blockers.map((entry) => `${entry.number}:${entry.state}`), ["1:open"]);
  assert.equal(api.requests[1]?.path, "/repos/example/project/issues/2/dependencies/blocked_by");
  const none = await client.listBlockedBy("example", "project", 1, { token: TOKEN });
  assert.deepEqual(none, [], "#1 has no blockers");
  // A missing issue is a GitHubApiError with the status, not an empty list.
  await assert.rejects(() => client.listBlockedBy("example", "project", 404, { token: TOKEN }), (error: unknown) => {
    assert.ok(error instanceof GitHubApiError);
    assert.equal(error.status, 404);
    return true;
  });
  // The fake demands the token: without it, a 401.
  await assert.rejects(() => client.listIssues("example", "project", { labels: ["epic/m3-github"] }), (error: unknown) => {
    assert.ok(error instanceof GitHubApiError);
    assert.equal(error.status, 401);
    return true;
  });
});

test("a Project's repository URL names the owner and repo an epic is read from, and a non-GitHub URL does not", () => {
  assert.deepEqual(parseGitHubRepo("https://github.com/example/project"), { owner: "example", repo: "project" });
  assert.deepEqual(parseGitHubRepo("https://github.com/example/project.git"), { owner: "example", repo: "project" });
  for (const other of ["http://host.containers.internal:4123/repo.git", "/local/repo", "https://gitlab.com/a/b", ""]) {
    assert.equal(parseGitHubRepo(other), null, `${JSON.stringify(other)} is not a GitHub repository URL`);
  }
});

test("the fake gh numbers a pull request from the --head branch it was given", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-fake-gh-pr-"));
  try {
    const script = path.join(dir, "gh");
    fs.writeFileSync(script, FAKE_GH_SCRIPT, { mode: 0o755 });
    const recording = path.join(dir, "recording");
    const run = (args: string[]): string => {
      const result = spawnSync(script, args, {
        encoding: "utf8",
        env: { PATH: process.env.PATH, GH_FAKE_RECORD: recording, HOME: dir },
      });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    assert.equal(
      run(["pr", "create", "--base", "main", "--head", "issue/7", "--title", "t", "--body", "b"]),
      "https://github.com/example/repo/pull/7",
    );
    assert.equal(
      run(["pr", "create", "--base", "main", "--head", "issue/2", "--title", "t"]),
      "https://github.com/example/repo/pull/2",
    );
    // A branch that ends in no number keeps the old answer: pull request 1.
    assert.equal(
      run(["pr", "create", "--base", "main", "--head", "feature/t30", "--title", "t"]),
      "https://github.com/example/repo/pull/1",
    );
    // The recording says what was printed, so the host side can read the number back.
    const invocations = parseGhRecording(fs.readFileSync(recording, "utf8"));
    assert.deepEqual(
      invocations.map((entry) => entry.out),
      [
        "https://github.com/example/repo/pull/7",
        "https://github.com/example/repo/pull/2",
        "https://github.com/example/repo/pull/1",
      ],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
