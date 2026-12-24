/**
 * Ticket 33 at the Factory seam, without Podman: an **epic run** — the
 * multi-task Workflow launched on an epic label — end to end in-process.
 *
 * The Factory runs with a **fake ContainerRuntime** (every scripted turn calls
 * control tools only), the loopback fake GitHub API (`startFakeGitHub`) for the
 * epic's issues and the pull requests the workers watch, and a **fake
 * `EventSource`** the test pushes `merged` / `closed` events into. No Container
 * starts, no git runs, and nothing contacts GitHub.
 *
 * What is proven here:
 *
 * - a launch on an epic reads the epic's open issues and their `blocked_by`
 *   graph through the GitHub API client, and stores it on `Session.epic`;
 * - the launch is refused, before anything exists, for a malformed epic, an
 *   epic on any Workflow but multi-task, a Project without a GitHub repository,
 *   no Git identity, a label with no open issue (`epic_not_found`) and a
 *   GitHub API failure (`github_api_error`);
 * - the orchestrator starts A and C in parallel with `start_issues`, each
 *   Subagent bound to its issue; **B is refused** with a `Correction:` that
 *   names its blocker while A's pull request is open — and accepted once the
 *   `merged` event for A's pull request arrived;
 * - an issue gets **one Subagent**: starting an issue that already has one is
 *   refused;
 * - a worker may not call `finish_issue` while its pull request is still open;
 * - a blocker whose pull request was **closed without merging** leaves its
 *   dependent issue refused by name, and the orchestrator reports it;
 * - the Session completes after every issue's pull request was merged and the
 *   orchestrator submitted its result;
 * - **nothing in the code path merges**: no `GitHubApiClient` method merges,
 *   no source file calls a merge endpoint or `gh pr merge`, and the words the
 *   Agents read say the human merges.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type { ContainerRuntime } from "../src/container/types.ts";
import { FactoryStore } from "../src/daemon/store.ts";
import { FactoryError } from "../src/errors.ts";
import { FakeEventSource, githubEvent } from "../src/github/fake-event-source.ts";
import { GitHubApiClient } from "../src/github/api.ts";
import { FAUX_SCRIPT_ENV, FAUX_TRACE_ENV } from "../src/models/faux.ts";
import { Factory } from "../src/sessions/manager.ts";
import type { Binding, Session, Subagent, TranscriptEntry } from "../src/schema.ts";
import { removeTestHome, waitFor } from "./helpers/daemon.ts";
import { startFakeGitHub, type FakeGitHub } from "./helpers/github.ts";
import { writeScript } from "./helpers/session.ts";

const TOKEN = "ghp_T33epicFactoryToken0123456789abcdefg";
const LOGIN = "pat-a-mat-bot";
const REPO = "https://github.com/example/project";
const prUrl = (number: number): string => `${REPO}/pull/${number}`;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** A Container runtime that never starts a Container: every turn calls control tools only. */
const fakeRuntime: ContainerRuntime = {
  name: "fake",
  ensureEnvironment: async () => ({ tag: "localhost/pat-a-mat/env:fake", hash: "fake", built: true }),
  buildImage: async (request) => ({
    tag: request.tag,
    hash: request.hash,
    built: true,
    imageId: "sha256:fake",
    log: "fake build\n",
  }),
  imageExists: async () => true,
  create: () => {
    throw new Error("the epic tests only call control tools and wait: no Container may start");
  },
  removeSessionContainers: async () => [],
};

function transcriptLines(home: string, sessionId: string, agentKey: string): TranscriptEntry[] {
  const file = path.join(home, "sessions", sessionId, "agents", agentKey, "transcript.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as TranscriptEntry);
}

function textOf(entry: TranscriptEntry): string {
  const message = entry.message as { content?: unknown };
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return (message.content as Array<{ type?: string; text?: string }>)
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join("\n");
}

function isError(entry: TranscriptEntry): boolean {
  return (messageOf(entry).isError as boolean | undefined) === true;
}

function messageOf(entry: TranscriptEntry): Record<string, unknown> {
  return entry.message as unknown as Record<string, unknown>;
}

const accepted = (summary: string, report: string) => ({
  toolCalls: [{ name: "submit_result", arguments: { summary, report } }],
});
const reviewerAccepts = (tool = "accept_result") => ({
  toolCalls: [{ name: tool, arguments: { feedback: "the work is what the issue asked for", verification: ["read it"] } }],
});
const finish = (summary: string, report: string) => ({
  toolCalls: [{ name: "finish_issue", arguments: { summary, report } }],
});
const watchPr = (number: number) => ({
  toolCalls: [{ name: "watch", arguments: { github: "pr", ref: prUrl(number) } }],
});
const waitForChild = { toolCalls: [{ name: "wait", arguments: { for: ["child_finished"] } }] };
const waitForMerge = { toolCalls: [{ name: "wait", arguments: { for: ["github_state"] } }] };

interface Harness {
  dir: string;
  home: string;
  store: FactoryStore;
  logs: string[];
  factory: Factory;
  api: FakeGitHub;
  events: FakeEventSource;
  env: NodeJS.ProcessEnv;
  /** Write a faux script for the next launch and launch an epic Session. */
  launchEpic: (options: {
    script: Record<string, unknown[]>;
    epic?: string;
    extra?: Record<string, unknown>;
  }) => Promise<Session>;
  bindings: (sessionId: string) => Binding[];
  transcripts: (sessionId: string) => Record<string, TranscriptEntry[]>;
}

async function harness(
  t: { after: (fn: () => Promise<void> | void) => void },
  options: {
    issues?: Array<{ number: number; title: string; labels?: string[]; state?: string; blockedBy?: number[] }>;
    pulls?: number[];
    repoUrl?: string;
  } = {},
): Promise<Harness> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-epic-factory-"));
  const home = path.join(dir, "home");
  const store = new FactoryStore(path.join(home, "factory.db"));
  const trace = path.join(dir, "trace.jsonl");
  const api = await startFakeGitHub({
    token: TOKEN,
    issues: options.issues ?? [
      { number: 1, title: "Store the commits", labels: ["epic", "epic/m3-github"] },
      { number: 2, title: "Show the commits", labels: ["epic", "epic/m3-github"], blockedBy: [1] },
      { number: 3, title: "Prune old entries", labels: ["epic", "epic/m3-github"] },
      { number: 4, title: "Another epic's issue", labels: ["epic", "epic/other"] },
    ],
    pulls: (options.pulls ?? [1, 2, 3]).map((number) => ({
      number,
      title: `Pull request ${number}`,
      state: "open",
      merged: false,
      draft: false,
    })),
  });
  const events = new FakeEventSource();
  const logs: string[] = [];
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env[FAUX_SCRIPT_ENV];
  delete env[FAUX_TRACE_ENV];
  const factory = new Factory({
    home,
    store,
    env,
    containers: fakeRuntime,
    githubApiUrl: api.baseUrl,
    eventSource: events,
    log: (line: string) => logs.push(line),
  });
  factory.providers.ensureBuiltinProviders();
  t.after(async () => {
    await factory.close();
    await api.close();
    store.close();
    removeTestHome(home);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  factory.gitIdentities.create({ id: "bot", login: LOGIN, token: TOKEN });
  factory.projects.create({
    id: "widget",
    name: "Widget factory",
    repo: { url: options.repoUrl ?? REPO },
    environment: "default",
    workflow: "multi-task",
    model: "faux/m1",
    identity: "bot",
    secrets: [],
    recipients: ["owner@example.com"],
    allowlist: ["octocat"],
  });
  let launches = 0;
  return {
    dir,
    home,
    store,
    logs,
    factory,
    api,
    events,
    env,
    bindings: (sessionId: string) => factory.bindings(sessionId),
    transcripts: (sessionId: string) => {
      const agentsDir = path.join(home, "sessions", sessionId, "agents");
      const out: Record<string, TranscriptEntry[]> = {};
      for (const key of fs.existsSync(agentsDir) ? fs.readdirSync(agentsDir) : []) {
        out[key] = transcriptLines(home, sessionId, key);
      }
      return out;
    },
    launchEpic: async ({ script, epic, extra = {} }): Promise<Session> => {
      launches += 1;
      const file = writeScript(dir, `faux-${String(launches)}.json`, { agents: script });
      env[FAUX_SCRIPT_ENV] = file;
      env[FAUX_TRACE_ENV] = trace;
      return await factory.launch({
        project: "widget",
        prompt: "Run the epic.",
        workflow: "multi-task",
        autoApproveFinal: true,
        source: { kind: "empty" },
        ...(epic === undefined ? {} : { epic }),
        ...extra,
      });
    },
  };
}

/** Poll until a Session's Subagent is in a state. */
async function waitForSubagent(
  h: Harness,
  sessionId: string,
  id: string,
  predicate: (subagent: Subagent) => boolean,
  what: string,
  timeoutMs = 120_000,
): Promise<Subagent> {
  return await waitFor(
    what,
    async () => {
      const session = h.factory.getSession(sessionId);
      const subagent = session.subagents.find((entry) => entry.id === id);
      return subagent !== undefined && predicate(subagent) ? subagent : null;
    },
    { timeoutMs },
  );
}

/** Wait until an Agent's transcript holds an accepted `wait` result (it is parked on the bus). */
async function waitForWaiting(h: Harness, sessionId: string, agentKey: string, timeoutMs = 120_000): Promise<void> {
  await waitFor(
    `the ${agentKey} to wait`,
    async () => {
      const agent = h.store.getAgent(sessionId, agentKey);
      return agent?.status === "waiting" ? true : null;
    },
    { timeoutMs },
  );
}

test("an epic run starts one Subagent per issue, refuses a blocked issue until its blocker's pull request is merged, and completes", async (t) => {
  const h = await harness(t);
  const session = await h.launchEpic({
    epic: "m3-github",
    script: {
      orchestrator: [
        // One call: A and C together, in the background.
        { toolCalls: [{ name: "start_issues", arguments: { issues: [1, 3], wait: false } }] },
        // B is blocked by A: refused while A's pull request is open.
        { toolCalls: [{ name: "start_issues", arguments: { issues: [2], wait: false } }] },
        // Then wait for a Subagent to finish.
        waitForChild,
        // A's pull request was merged: B may start now.
        { toolCalls: [{ name: "start_issues", arguments: { issues: [2], wait: false } }] },
        // One Subagent per issue: starting A again is refused even now.
        { toolCalls: [{ name: "start_issues", arguments: { issues: [1], wait: false } }] },
        waitForChild,
        waitForChild,
        {
          toolCalls: [
            {
              name: "submit_result",
              arguments: {
                summary: "The epic's three issues are on GitHub as three pull requests",
                report: "A (#1) and C (#3) started in parallel, B (#2) after A's pull request was merged.",
              },
            },
          ],
        },
      ],
      reviewer: [reviewerAccepts()],
      "sa-1.worker": [
        accepted("Store the commits", "Store the commits on the issue's branch."),
        watchPr(1),
        // The pull request is still open: finishing now is refused.
        finish("Store the commits", "Premature: the pull request is not merged yet."),
        waitForMerge,
        finish("Store the commits merged", `Pull request ${prUrl(1)} was merged.`),
      ],
      "sa-1.reviewer": [reviewerAccepts()],
      "sa-2.worker": [
        accepted("Prune old entries", "Prune old entries on the issue's branch."),
        watchPr(3),
        waitForMerge,
        finish("Prune old entries merged", `Pull request ${prUrl(3)} was merged.`),
      ],
      "sa-2.reviewer": [reviewerAccepts()],
      "sa-3.worker": [
        accepted("Show the commits", "Show the commits on a branch cut from the merged main."),
        watchPr(2),
        waitForMerge,
        finish("Show the commits merged", `Pull request ${prUrl(2)} was merged.`),
      ],
      "sa-3.reviewer": [reviewerAccepts()],
    },
  });

  // The epic was read at launch and is on the Session: its issues and their edges.
  assert.equal(session.epic?.label, "epic/m3-github");
  assert.equal(session.epic?.owner, "example");
  assert.equal(session.epic?.repo, "project");
  assert.deepEqual(
    session.epic?.issues.map((issue) => `${issue.number}:${issue.blockedBy.join(",")}`),
    ["1:", "2:1", "3:"],
    "the epic's open issues: not the other epic's #4, not a closed one",
  );
  assert.deepEqual(
    h.api.requests.map((request) => `${request.method} ${request.path}`),
    [
      "GET /repos/example/project/issues",
      "GET /repos/example/project/issues/1/dependencies/blocked_by",
      "GET /repos/example/project/issues/2/dependencies/blocked_by",
      "GET /repos/example/project/issues/3/dependencies/blocked_by",
    ],
    "the epic was read from the API at launch: the label's open issues, then each issue's blockers",
  );
  assert.match(h.api.queries[0] ?? "", /labels=epic%2Fm3-github/);

  // A and C start together: two Subagents, each bound to its issue.
  await waitFor(
    "the issue workers of A and C to be bound to their issues",
    async () => {
      const issueBindings = h.bindings(session.id).filter((binding) => binding.kind === "issue");
      return issueBindings.length === 2 ? issueBindings : null;
    },
    { timeoutMs: 120_000 },
  );
  const issueBindings = h.bindings(session.id).filter((binding) => binding.kind === "issue");
  assert.deepEqual(
    issueBindings.map((binding) => `${binding.number}:${binding.agent}:${binding.state}`).sort(),
    ["1:sa-1.worker:open", "3:sa-2.worker:open"],
    "one Subagent per issue, each bound to its issue; B has no Subagent yet",
  );
  assert.equal(h.factory.getSession(session.id).subagents.length, 2, "only A and C were started");

  // Each child's worker bound itself to its pull request and waits for the merge.
  await waitFor(
    "A's and C's pull request Bindings",
    async () => {
      const prBindings = h.bindings(session.id).filter((binding) => binding.kind === "pr");
      return prBindings.length === 2 ? prBindings : null;
    },
    { timeoutMs: 120_000 },
  );
  await waitForWaiting(h, session.id, "sa-1.worker");
  await waitForWaiting(h, session.id, "sa-2.worker");

  // The orchestrator's attempts:
  //  - `start_issues { issues: [2] }` was refused while A's pull request is open;
  //  - `finish_issue` in A's worker was refused while its pull request is open.
  const orchestrator = h.transcripts(session.id)["orchestrator"] ?? [];
  const blockedStart = orchestrator.find(
    (entry) => entry.role === "toolResult" && entry.purpose === undefined && isError(entry) && textOf(entry).includes("start_issues"),
  );
  assert.ok(
    blockedStart !== undefined,
    `the orchestrator's start of B was refused: ${JSON.stringify(orchestrator.filter((entry) => entry.role === "toolResult").map(textOf))}`,
  );
  assert.match(textOf(blockedStart as TranscriptEntry), /^Correction: issue #2 is blocked by #1/);
  // At that instant #1's Subagent has just started in the background: it may not
  // have opened its pull request yet, so the Correction says its pull request is
  // not merged yet either way.
  assert.match(textOf(blockedStart as TranscriptEntry), /pull request is not merged yet/);
  const workerA = h.transcripts(session.id)["sa-1.worker"] ?? [];
  const earlyFinish = workerA.find(
    (entry) => entry.role === "toolResult" && isError(entry) && textOf(entry).includes("still open"),
  );
  assert.ok(earlyFinish !== undefined, "A's worker was told its pull request is still open");
  assert.match(textOf(earlyFinish as TranscriptEntry), /^Correction: the pull request https:\/\/github\.com\/example\/project\/pull\/1 is still open/);

  // Nothing has been merged: the human merges A's pull request.
  const bindingOfA = h.bindings(session.id).find((binding) => binding.agent === "sa-1.worker" && binding.kind === "pr");
  assert.ok(bindingOfA !== undefined);
  h.events.emit(
    githubEvent({
      kind: "merged",
      id: "merged",
      bindingId: bindingOfA.id,
      sessionId: session.id,
      agent: "sa-1.worker",
      url: prUrl(1),
    }),
  );
  await waitForSubagent(h, session.id, "sa-1", (subagent) => subagent.status === "completed", "A's Subagent to finish");
  assert.equal(h.bindings(session.id).find((binding) => binding.id === bindingOfA.id)?.state, "merged");

  // B starts now, bound to its issue, and only now: one Subagent per issue.
  await waitFor(
    "B's Subagent to be bound to issue #2",
    async () => {
      const binding = h.bindings(session.id).find((entry) => entry.kind === "issue" && entry.number === 2);
      return binding !== undefined ? binding : null;
    },
    { timeoutMs: 120_000 },
  );
  const bBinding = h.bindings(session.id).find((entry) => entry.kind === "issue" && entry.number === 2);
  assert.equal(bBinding?.agent, "sa-3.worker");
  // The orchestrator was told that a second start of A is refused.
  const secondStart = (h.transcripts(session.id)["orchestrator"] ?? []).find(
    (entry) => entry.role === "toolResult" && isError(entry) && textOf(entry).includes("already has its Subagent"),
  );
  assert.ok(secondStart !== undefined, "one Subagent per issue: starting A again is refused");
  assert.match(textOf(secondStart as TranscriptEntry), /^Correction: issue #1 already has its Subagent \(sa-1\)/);

  // B's worker and C's worker finish when their pull requests are merged.
  await waitFor(
    "B's and C's pull request Bindings",
    async () => {
      const prBindings = h.bindings(session.id).filter((binding) => binding.kind === "pr" && binding.state === "open");
      return prBindings.length === 2 ? prBindings : null;
    },
    { timeoutMs: 120_000 },
  );
  for (const number of [3, 2]) {
    const binding = h.bindings(session.id).find((entry) => entry.kind === "pr" && entry.number === number);
    assert.ok(binding !== undefined, `pull request ${String(number)} was bound`);
    h.events.emit(
      githubEvent({
        kind: "merged",
        id: "merged",
        bindingId: binding.id,
        sessionId: session.id,
        agent: binding.agent,
        url: prUrl(number),
      }),
    );
  }
  const done = await waitFor(
    "the epic Session to complete",
    async () => {
      const current = h.factory.getSession(session.id);
      return ["completed", "failed", "aborted"].includes(current.status) ? current : null;
    },
    { timeoutMs: 120_000 },
  );
  assert.equal(done.status, "completed", `the Session failed: ${String(done.error)}\n${h.logs.join("\n")}`);

  // Three Subagents, one per issue, each completed with its own reviewer's verdict.
  assert.deepEqual(
    done.subagents.map((subagent) => `${subagent.id}:${subagent.workflow}:${subagent.status}:${subagent.integration}`),
    [
      "sa-1:epic-issue:completed:none",
      "sa-2:epic-issue:completed:none",
      "sa-3:epic-issue:completed:none",
    ],
  );
  assert.equal(done.subagents[0]?.result?.summary, "Store the commits merged");
  assert.equal(done.subagents[2]?.result?.summary, "Show the commits merged");
  assert.equal(done.subagents[0]?.verdict, "the work is what the issue asked for");
  // Every Binding is finished, and one Agent held two Bindings (its issue and its pull request).
  assert.deepEqual(
    h.bindings(session.id).map((binding) => `${binding.kind}#${binding.number}:${binding.agent}:${binding.state}`).sort(),
    [
      "issue#1:sa-1.worker:open",
      "issue#2:sa-3.worker:open",
      "issue#3:sa-2.worker:open",
      "pr#1:sa-1.worker:merged",
      "pr#2:sa-3.worker:merged",
      "pr#3:sa-2.worker:merged",
    ],
    "one Binding per kind per Agent: the issue worker holds its issue and its pull request",
  );
  // The orchestrator's epic instructions and the worker's brief name the whole road.
  const firstOpening = textOf(orchestrator[1] as TranscriptEntry);
  assert.match(firstOpening, /## The epic `epic\/m3-github` \(example\/project\)/);
  assert.match(firstOpening, /- #2 — Show the commits — blocked by #1/);
  assert.match(firstOpening, /They can start in this order, one wave after another: #1 and #3, then #2\./);
  assert.match(firstOpening, /nothing merges automatically|Nothing merges automatically/i);
  const openingB = (purpose: string): string =>
    textOf(
      (h.transcripts(session.id)["sa-3.worker"] ?? []).find(
        (entry) => entry.role === "user" && entry.purpose === purpose,
      ) as TranscriptEntry,
    );
  const briefB = openingB("issue-task");
  assert.match(briefB, /## Epic `epic\/m3-github` — issue #2 of example\/project/);
  assert.match(briefB, /`git fetch origin && git checkout -B issue\/2 origin\/main`/);
  assert.match(briefB, /Never merge a pull request: the human does/);
  assert.match(openingB("issue-pull-request"), /finish_issue/);
});

test("a blocker whose pull request was closed without merging leaves its dependent issue refused, and the orchestrator reports it", async (t) => {
  const h = await harness(t, {
    issues: [
      { number: 1, title: "Store the commits", labels: ["epic/m3-github"] },
      { number: 2, title: "Show the commits", labels: ["epic/m3-github"], blockedBy: [1] },
    ],
  });
  const session = await h.launchEpic({
    epic: "epic/m3-github",
    script: {
      orchestrator: [
        { toolCalls: [{ name: "start_issues", arguments: { issues: [1] } }] },
        { toolCalls: [{ name: "start_issues", arguments: { issues: [2] } }] },
        {
          toolCalls: [
            {
              name: "submit_result",
              arguments: {
                summary: "A's pull request was closed without merging, so B could not start",
                report: "Issue #1's pull request was closed unmerged; issue #2 is blocked by #1 and was not started.",
              },
            },
          ],
        },
      ],
      reviewer: [reviewerAccepts()],
      "sa-1.worker": [
        accepted("Store the commits", "Store the commits."),
        watchPr(1),
        waitForMerge,
        finish("Store the commits closed", `Pull request ${prUrl(1)} was closed without being merged.`),
      ],
      "sa-1.reviewer": [reviewerAccepts()],
    },
  });
  // The orchestrator called `start_issues` for #1 and waited (wait: true, the default).
  await waitFor(
    "A's pull request Binding",
    async () => h.bindings(session.id).find((binding) => binding.kind === "pr" && binding.number === 1) ?? null,
    { timeoutMs: 120_000 },
  );
  const binding = h.bindings(session.id).find((entry) => entry.kind === "pr" && entry.number === 1);
  assert.ok(binding !== undefined);
  await waitForWaiting(h, session.id, "sa-1.worker");
  h.events.emit(
    githubEvent({
      kind: "closed",
      id: "closed",
      bindingId: binding.id,
      sessionId: session.id,
      agent: "sa-1.worker",
      url: prUrl(1),
    }),
  );
  const done = await waitFor(
    "the epic Session to complete",
    async () => {
      const current = h.factory.getSession(session.id);
      return ["completed", "failed", "aborted"].includes(current.status) ? current : null;
    },
    { timeoutMs: 120_000 },
  );
  assert.equal(done.status, "completed", `the Session failed: ${String(done.error)}\n${h.logs.join("\n")}`);
  assert.equal(done.subagents.length, 1, "B was never started: it has no Subagent");
  assert.equal(done.subagents[0]?.status, "completed");
  assert.equal(h.bindings(session.id).find((entry) => entry.id === binding.id)?.state, "closed");
  const orchestrator = h.transcripts(session.id)["orchestrator"] ?? [];
  const refusal = orchestrator.find(
    (entry) => entry.role === "toolResult" && isError(entry) && textOf(entry).includes("closed without being merged"),
  );
  assert.ok(refusal !== undefined, "the orchestrator was told why B cannot start");
  assert.match(
    textOf(refusal as TranscriptEntry),
    /^Correction: issue #2 is blocked by #1, whose pull request https:\/\/github\.com\/example\/project\/pull\/1 was closed without being merged/,
  );
});

test("an issue that can never start (a cycle, an outside blocker) is refused by name, and the other issues still run", async (t) => {
  const h = await harness(t, {
    issues: [
      { number: 1, title: "Store the commits", labels: ["epic/edge"] },
      // #2 and #3 block each other: neither can ever start.
      { number: 2, title: "Blocked by 3", labels: ["epic/edge"], blockedBy: [3] },
      { number: 3, title: "Blocked by 2", labels: ["epic/edge"], blockedBy: [2] },
      // #5 is blocked by #9, an open issue outside the epic.
      { number: 5, title: "Blocked from outside", labels: ["epic/edge"], blockedBy: [9] },
      { number: 9, title: "Outside the epic", labels: ["bug"] },
    ],
  });
  const session = await h.launchEpic({
    epic: "edge",
    script: {
      orchestrator: [
        { toolCalls: [{ name: "start_issues", arguments: { issues: [2] } }] },
        { toolCalls: [{ name: "start_issues", arguments: { issues: [5] } }] },
        { toolCalls: [{ name: "start_issues", arguments: { issues: [1] } }] },
        {
          toolCalls: [
            {
              name: "submit_result",
              arguments: { summary: "One issue landed; two can never start", report: "Reported #2, #3 and #5." },
            },
          ],
        },
      ],
      reviewer: [reviewerAccepts()],
      "sa-1.worker": [
        accepted("Store the commits", "Store the commits."),
        watchPr(1),
        waitForMerge,
        finish("Store the commits merged", `Pull request ${prUrl(1)} was merged.`),
      ],
      "sa-1.reviewer": [reviewerAccepts()],
    },
  });
  assert.deepEqual(
    session.epic?.issues.map(
      (issue) => `${issue.number}:cycle=${String(issue.inCycle)}:outside=${issue.externalBlockers.join(",")}`,
    ),
    ["1:cycle=false:outside=", "2:cycle=true:outside=", "3:cycle=true:outside=", "5:cycle=false:outside=9"],
  );
  await waitFor(
    "A's pull request Binding",
    async () => h.bindings(session.id).find((binding) => binding.kind === "pr" && binding.number === 1) ?? null,
    { timeoutMs: 120_000 },
  );
  const binding = h.bindings(session.id).find((entry) => entry.kind === "pr" && entry.number === 1);
  assert.ok(binding !== undefined);
  // The blocking `start_issues { issues: [1] }` call waits for A's pull request.
  h.events.emit(
    githubEvent({
      kind: "merged",
      id: "merged",
      bindingId: binding.id,
      sessionId: session.id,
      agent: "sa-1.worker",
      url: prUrl(1),
    }),
  );
  const done = await waitFor(
    "the epic Session to complete",
    async () => {
      const current = h.factory.getSession(session.id);
      return ["completed", "failed", "aborted"].includes(current.status) ? current : null;
    },
    { timeoutMs: 120_000 },
  );
  assert.equal(done.status, "completed", `the Session failed: ${String(done.error)}\n${h.logs.join("\n")}`);
  const refusals = (h.transcripts(session.id)["orchestrator"] ?? [])
    .filter((entry) => entry.role === "toolResult" && isError(entry))
    .map(textOf);
  assert.ok(
    refusals.some((text) => /^Correction: issue #2 waits on itself through a dependency cycle/.test(text)),
    `the cycle was refused by name: ${JSON.stringify(refusals)}`,
  );
  assert.ok(
    refusals.some((text) => /^Correction: issue #5 is blocked by #9, which is an open issue that is not part of this epic/.test(text)),
    `the outside blocker was refused by name: ${JSON.stringify(refusals)}`,
  );
  // The orchestrator's opening listed the issues that can never start.
  const opening = textOf((h.transcripts(session.id)["orchestrator"] ?? [])[1] as TranscriptEntry);
  assert.match(opening, /Issues that can never start in this run: #2, #3, #5\./);
});

test("a blocker whose pull request is still open is refused by name, and so is a result handed over while an issue worker still waits", async (t) => {
  const h = await harness(t, {
    issues: [
      { number: 1, title: "Store the commits", labels: ["epic/m3-github"] },
      { number: 2, title: "Show the commits", labels: ["epic/m3-github"], blockedBy: [1] },
    ],
  });
  const session = await h.launchEpic({
    epic: "m3-github",
    script: {
      orchestrator: [
        { toolCalls: [{ name: "start_issues", arguments: { issues: [1], wait: false } }] },
        // Waiting for a Subagent, and for the Operator: the message wakes it.
        { toolCalls: [{ name: "wait", arguments: { for: ["child_finished", "human_message"] } }] },
        // Woken by the Operator's message while #1's pull request is still open.
        { toolCalls: [{ name: "start_issues", arguments: { issues: [2] } }] },
        {
          toolCalls: [
            {
              name: "submit_result",
              arguments: {
                summary: "A's pull request is open for the human; B waits for its merge",
                report: "Issue #1's pull request is on GitHub for the Operator to merge. Issue #2 is blocked by #1 " +
                  "and was not started.",
              },
            },
          ],
        },
        // Refused: #1's worker is still running. Its outcome ends this wait.
        { toolCalls: [{ name: "wait", arguments: { for: ["child_finished"] } }] },
        {
          toolCalls: [
            { name: "submit_result", arguments: { summary: "A was merged", report: "Issue #1 was merged; #2 can start in a new run." } },
          ],
        },
      ],
      reviewer: [reviewerAccepts()],
      "sa-1.worker": [
        accepted("Store the commits", "Store the commits."),
        watchPr(1),
        waitForMerge,
        finish("Store the commits merged", `Pull request ${prUrl(1)} was merged.`),
      ],
      "sa-1.reviewer": [reviewerAccepts()],
    },
  });
  const binding = await waitFor(
    "A's pull request Binding",
    async () => h.bindings(session.id).find((entry) => entry.kind === "pr" && entry.number === 1) ?? null,
    { timeoutMs: 120_000 },
  );
  assert.equal(binding.state, "open");
  await waitForWaiting(h, session.id, "sa-1.worker");
  await waitForWaiting(h, session.id, "orchestrator");

  // The Operator asks the orchestrator whether #2 can go; the pull request is
  // still open, so the Factory refuses it.
  h.factory.sendHumanMessage(session.id, "orchestrator", "Can issue #2 start now?");
  const early = await waitFor(
    "the early result to be refused",
    async () =>
      (h.transcripts(session.id)["orchestrator"] ?? []).find(
        (entry) => entry.role === "toolResult" && isError(entry) && /^Correction: sa-1 is still running/.test(textOf(entry)),
      ) ?? null,
    { timeoutMs: 120_000 },
  );
  assert.match(textOf(early), /wait \{ "for": \["child_finished"\] \}/);
  assert.equal(h.factory.getSession(session.id).status, "orchestrator_working", "nothing was handed over");
  assert.equal(h.bindings(session.id).find((entry) => entry.id === binding.id)?.state, "open");
  h.events.emit(
    githubEvent({
      kind: "merged",
      id: "merged",
      bindingId: binding.id,
      sessionId: session.id,
      agent: "sa-1.worker",
      url: prUrl(1),
    }),
  );
  const done = await waitFor(
    "the epic Session to complete",
    async () => {
      const current = h.factory.getSession(session.id);
      return ["completed", "failed", "aborted"].includes(current.status) ? current : null;
    },
    { timeoutMs: 120_000 },
  );
  assert.equal(done.status, "completed", `the Session failed: ${String(done.error)}\n${h.logs.join("\n")}`);
  const refusals = (h.transcripts(session.id)["orchestrator"] ?? [])
    .filter((entry) => entry.role === "toolResult" && isError(entry))
    .map(textOf);
  assert.ok(
    refusals.some((text) => /is still open\. The human merges pull requests — the Factory never does/.test(text)),
    `the still-open blocker was refused by name: ${JSON.stringify(refusals)}`,
  );
  assert.deepEqual(
    done.subagents.map((subagent) => `${subagent.id}:${subagent.status}`),
    ["sa-1:completed"],
    "no issue worker was stopped half-way",
  );
  assert.deepEqual(
    h.api.requests.filter((request) => request.method !== "GET"),
    [],
    "the Factory sent GitHub nothing but reads: it never merged anything",
  );
});

test("an issue another Session's Agent is bound to is refused by name: at most one Agent per issue", async (t) => {
  const h = await harness(t, {
    issues: [
      { number: 1, title: "Store the commits", labels: ["epic/m3-github"] },
      { number: 2, title: "Show the commits", labels: ["epic/m3-github"] },
    ],
  });
  // Another Session (a one-shot one) whose worker took issue #2 first and still works on it.
  const other = writeScript(h.dir, "faux-other.json", {
    agents: {
      worker: [
        { toolCalls: [{ name: "wait", arguments: { for: ["human_message"] } }] },
        { toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "done" } }] },
      ],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "ok", verification: [] } }] }],
    },
  });
  h.env[FAUX_SCRIPT_ENV] = other;
  const otherSession = await h.factory.launch({
    project: "widget",
    prompt: "Work on issue 2.",
    model: "faux/m1",
    workflow: "one-shot",
    autoApproveFinal: true,
    source: { kind: "empty" },
  });
  await waitForWaiting(h, otherSession.id, "worker", 60_000);
  const bound = await h.factory.createBinding(otherSession.id, "worker", {
    github: "issue",
    ref: "https://github.com/example/project/issues/2",
  });
  assert.equal(bound.binding.kind, "issue");

  // The epic run may not start issue #2: its Binding belongs to the other Session.
  const session = await h.launchEpic({
    epic: "m3-github",
    script: {
      orchestrator: [
        { toolCalls: [{ name: "start_issues", arguments: { issues: [2] } }] },
        {
          toolCalls: [
            {
              name: "submit_result",
              arguments: { summary: "Issue #2 is another Session's", report: "Reported #2 as bound elsewhere." },
            },
          ],
        },
      ],
      reviewer: [reviewerAccepts()],
    },
  });
  const done = await waitFor(
    "the epic Session to complete",
    async () => {
      const current = h.factory.getSession(session.id);
      return ["completed", "failed", "aborted"].includes(current.status) ? current : null;
    },
    { timeoutMs: 60_000 },
  );
  assert.equal(done.status, "completed", `the Session failed: ${String(done.error)}\n${h.logs.join("\n")}`);
  assert.deepEqual(done.subagents, [], "no issue worker was started: issue #2 is bound elsewhere");
  const refusals = (h.transcripts(session.id)["orchestrator"] ?? [])
    .filter((entry) => entry.role === "toolResult" && isError(entry))
    .map(textOf);
  assert.ok(
    refusals.some(
      (text) =>
        /^Correction: issue #2 already has a Binding: Session ses_[0-9a-f]+, Agent worker is responsible for it/.test(text),
    ),
    `the other Session's Binding was named: ${JSON.stringify(refusals)}`,
  );
});

test("an epic launch is refused before anything exists: a bad epic, another Workflow, no GitHub repository, no identity, an empty label, a failing API", async (t) => {
  const h = await harness(t, { issues: [], pulls: [] });
  // No issue carries the label.
  await assert.rejects(
    () => h.launchEpic({ epic: "m3-github", script: { orchestrator: [], reviewer: [] } }),
    (error: unknown) => {
      assert.ok(error instanceof FactoryError);
      assert.equal(error.status, 400);
      assert.equal(error.code, "epic_not_found");
      assert.match(error.message, /no open issue of example\/project carries the label "epic\/m3-github"/);
      return true;
    },
  );
  assert.deepEqual(h.factory.listSessions(), [], "no Session was created");
  assert.equal(fs.existsSync(path.join(h.home, "sessions")), false, "no Sandbox directory was created");

  await assert.rejects(
    () => h.launchEpic({ epic: "epic/M3", script: { orchestrator: [], reviewer: [] } }),
    (error: unknown) => {
      assert.ok(error instanceof FactoryError);
      assert.equal(error.status, 400);
      assert.equal(error.code, "invalid_request");
      assert.match(error.message, /lowercase letters, digits and dashes/);
      return true;
    },
  );
  await assert.rejects(
    () =>
      h.launchEpic({
        epic: "m3-github",
        script: { orchestrator: [], reviewer: [] },
        extra: { workflow: "one-shot" },
      }),
    (error: unknown) => {
      assert.ok(error instanceof FactoryError);
      assert.equal(error.code, "invalid_request");
      assert.match(error.message, /`epic` runs an epic with the multi-task Workflow/);
      return true;
    },
  );
  // A Git identity is needed to read the issues: `identity: null` says "none".
  await assert.rejects(
    () =>
      h.launchEpic({
        epic: "m3-github",
        script: { orchestrator: [], reviewer: [] },
        extra: { identity: null },
      }),
    (error: unknown) => {
      assert.ok(error instanceof FactoryError);
      assert.equal(error.status, 400);
      assert.equal(error.code, "identity_required");
      assert.match(error.message, /reads the epic's issues from GitHub as the Session's Git identity/);
      return true;
    },
  );
  assert.deepEqual(h.factory.listSessions(), [], "none of the refused launches created a Session");
});

test("an epic launch needs a Project whose repository is a GitHub URL, and a GitHub API failure is a 502", async (t) => {
  // The Project's repository is a local HTTP remote: no owner/repo to read an epic from.
  const local = await harness(t, { repoUrl: "http://127.0.0.1:1/repo.git", pulls: [1] });
  await assert.rejects(
    () => local.launchEpic({ epic: "m3-github", script: { orchestrator: [], reviewer: [] } }),
    (error: unknown) => {
      assert.ok(error instanceof FactoryError);
      assert.equal(error.status, 400);
      assert.equal(error.code, "invalid_request");
      assert.match(error.message, /must be launched in a Project whose repository is a GitHub URL/);
      return true;
    },
  );
  assert.deepEqual(local.factory.listSessions(), []);

  // The API answers 404 for the repository's issues: a 502, not an empty epic.
  const failing = await harness(t, {
    issues: [{ number: 1, title: "Store the commits", labels: ["epic/m3-github"] }],
    pulls: [],
  });
  // Point the daemon's client at a token the fake refuses: every request is a 401.
  failing.factory.gitIdentities.update("bot", { token: "ghp_wrongToken0000000000000000000000000000" });
  await assert.rejects(
    () => failing.launchEpic({ epic: "m3-github", script: { orchestrator: [], reviewer: [] } }),
    (error: unknown) => {
      assert.ok(error instanceof FactoryError);
      assert.equal(error.status, 502);
      assert.equal(error.code, "github_api_error");
      assert.match(error.message, /the GitHub API answered 401 while reading the epic/);
      return true;
    },
  );
  assert.deepEqual(failing.factory.listSessions(), []);
  // The token never appears in the error.
  assert.equal(
    failing.logs.join("\n").includes("ghp_wrongToken0000000000000000000000000000"),
    false,
    "the identity's token is never logged",
  );
});

test("nothing in the code path merges a pull request: no client method, no merge endpoint, no gh pr merge, and the Agents are told the human merges", () => {
  // 1. The GitHub API client has no method that merges.
  const client = new GitHubApiClient({ baseUrl: "http://127.0.0.1:1" });
  const methods = new Set<string>();
  for (let prototype = Object.getPrototypeOf(client); prototype !== null; prototype = Object.getPrototypeOf(prototype)) {
    for (const name of Object.getOwnPropertyNames(prototype)) {
      if (name === "constructor") continue;
      methods.add(name);
    }
  }
  assert.ok(methods.has("getPull") && methods.has("listIssues"), "the client's reads are there");
  assert.deepEqual(
    [...methods].filter((name) => /merge/i.test(name)),
    [],
    "no method of the GitHub API client merges anything",
  );

  // 2. No source file calls a merge endpoint or the gh merge command.
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|md)$/.test(entry.name)) files.push(full);
    }
  };
  walk(path.join(REPO_ROOT, "src"));
  assert.ok(files.length > 50, `the scan read the source tree (${files.length} files)`);
  const offenders: string[] = [];
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    // The bundled skills *forbid* `gh pr merge` in words ("Do not run `gh pr
    // merge`"): code may not name it at all, and no file of any kind may call a
    // merge endpoint.
    const patterns = file.endsWith(".ts")
      ? [/gh pr merge/, /\/pulls\/[^\s"'`]*\/merge/, /\/merge["'`]/]
      : [/\/pulls\/[^\s"'`]*\/merge/, /\/merge["'`]/];
    for (const pattern of patterns) {
      if (pattern.test(text)) offenders.push(`${path.relative(REPO_ROOT, file)}: ${String(pattern)}`);
    }
  }
  assert.deepEqual(offenders, [], "no source file, prompt or skill calls a merge endpoint or `gh pr merge`");

  // 3. The words the Agents read say who merges: the epic's opening, the issue
  // worker's brief and the bundled github skill.
  const epicStart = fs.readFileSync(path.join(REPO_ROOT, "src", "workflows", "epic-start.ts"), "utf8");
  assert.match(epicStart, /Nothing merges automatically/i);
  assert.match(epicStart, /agents never merge a pull request/i);
  const epicIssue = fs.readFileSync(path.join(REPO_ROOT, "src", "workflows", "epic-issue.ts"), "utf8");
  assert.match(epicIssue, /Agents never merge a pull request/i);
  const skill = fs.readFileSync(
    path.join(REPO_ROOT, "src", "skills", "bundled", "github", "running-an-epic.md"),
    "utf8",
  );
  assert.match(skill, /## Agents never merge/);
  // And the Factory's own records: a merged Binding is only ever set by a
  // GitHub event (`BindingService`), never by the Factory merging something.
  const manager = fs.readFileSync(path.join(REPO_ROOT, "src", "sessions", "manager.ts"), "utf8");
  const bindings = fs.readFileSync(path.join(REPO_ROOT, "src", "github", "bindings.ts"), "utf8");
  const mergeWrites = [...(manager + bindings).matchAll(/updateBinding\([^)]*state:\s*"merged"/g)];
  assert.equal(mergeWrites.length, 0, "no code path sets a Binding to merged by itself: a GitHub event does");
  assert.match(
    bindings,
    /event\.kind === "merged"[^{]*\{\s*this\.#store\.updateBinding\(binding\.id, \{ state: event\.kind \}\)/,
    "the merged state comes from the EventSource's merged event",
  );
});

test("an issue worker whose Binding cannot be made fails, and its outcome wakes the orchestrator", async (t) => {
  const h = await harness(t);
  // GitHub answers 500 for issue #3 alone: the epic's graph is read at launch
  // through the list and the blockers endpoints, so this failure is the
  // Subagent's own Binding read — and a background batch must not swallow it
  // and leave the orchestrator waiting for a Subagent that never started.
  h.api.errors.set("GET /repos/example/project/issues/3", 500);
  const session = await h.launchEpic({
    epic: "m3-github",
    script: {
      orchestrator: [
        { toolCalls: [{ name: "start_issues", arguments: { issues: [1, 3], wait: false } }] },
        waitForChild,
        waitForChild,
        {
          toolCalls: [
            {
              name: "submit_result",
              arguments: {
                summary: "A's work was merged; C's issue could not be started",
                report: "Issue #1 ran and its pull request was merged. Issue #3 could not be bound and its Subagent failed.",
              },
            },
          ],
        },
      ],
      reviewer: [reviewerAccepts()],
      "sa-1.worker": [
        accepted("Store the commits", "Store the commits on the issue's branch."),
        watchPr(1),
        waitForMerge,
        finish("Store the commits merged", `Pull request ${prUrl(1)} was merged.`),
      ],
      "sa-1.reviewer": [reviewerAccepts()],
    },
  });
  const failed = await waitForSubagent(
    h,
    session.id,
    "sa-2",
    (subagent) => subagent.status === "failed",
    "the Subagent of issue #3 to fail",
    30_000,
  );
  assert.match(
    failed.error ?? "",
    /^the Subagent sa-2 could not be bound to the issue https:\/\/github\.com\/example\/project\/issues\/3: /,
  );
  assert.match(failed.error ?? "", /the GitHub API answered 500/);
  assert.equal(
    h.bindings(session.id).some((binding) => binding.kind === "issue" && binding.number === 3),
    false,
    "no issue Binding was stored for issue #3",
  );
  assert.equal(
    h.bindings(session.id).some((binding) => binding.agent === "sa-2.worker"),
    false,
    "and no pull request Binding either",
  );
  // The orchestrator was told, as a `child_finished` wake, long before A's
  // pull request was merged: it does not sleep on a Subagent that never ran.
  const wake = await waitFor(
    "the orchestrator to be woken with sa-2's failed outcome",
    async () => {
      const entries = h.transcripts(session.id)["orchestrator"] ?? [];
      return (
        entries.find(
          (entry) =>
            entry.role === "user" &&
            entry.purpose === "wait-wake" &&
            textOf(entry).includes("Subagent sa-2 finished (failed)"),
        ) ?? null
      );
    },
    { timeoutMs: 30_000 },
  );
  assert.match(wake === null ? "" : textOf(wake), /Why it did not complete: the Subagent sa-2 could not be bound to the issue/);

  // A's worker bound its own pull request and waits; the human merges it.
  const prA = await waitFor(
    "sa-1's pull request Binding",
    async () => h.bindings(session.id).find((binding) => binding.kind === "pr" && binding.agent === "sa-1.worker") ?? null,
    { timeoutMs: 30_000 },
  );
  await waitForWaiting(h, session.id, "sa-1.worker", 30_000);
  h.events.emit(
    githubEvent({
      kind: "merged",
      id: "merged",
      bindingId: prA.id,
      sessionId: session.id,
      agent: "sa-1.worker",
      url: prUrl(1),
    }),
  );
  const done = await waitFor(
    "the epic Session to complete",
    async () => {
      const current = h.factory.getSession(session.id);
      return ["completed", "failed", "aborted"].includes(current.status) ? current : null;
    },
    { timeoutMs: 30_000 },
  );
  assert.equal(done.status, "completed", `the Session failed: ${String(done.error)}\n${h.logs.join("\n")}`);
  assert.deepEqual(
    done.subagents.map((subagent) => `${subagent.id}:${subagent.status}`),
    ["sa-1:completed", "sa-2:failed"],
    "one Subagent per issue: A completed, C's failed with the Binding reason",
  );
});
