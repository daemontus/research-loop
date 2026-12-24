/**
 * Ticket 33's Workflow seam: the `epic-issue` Workflow on the generic engine
 * with a **fake host**, and the messages and parsing of an epic run — no
 * Podman, no HTTP, no Factory.
 *
 * What is proven here:
 *
 * - `epic-issue` is a valid definition (the authoring check), and its state
 *   machine walks: submit → the reviewer's Review view of the Checkpoint →
 *   accept → the pull request phase → `finish_issue` → completed, with the
 *   opening purposes recovery matches;
 * - `request_result_changes` sends the worker back with a
 *   `changes-requested` opening and a second Checkpoint key;
 * - **`finish_issue` is refused while the pull request's Binding is open** (and
 *   when there is none), through `host.epic.bindingOf`: the call is a
 *   `Correction:` and no transition runs;
 * - the Workflow's own review-round guard applies only when the Session set no
 *   `maxReviewRejections` (ticket 22's rule);
 * - `start_issues`'s parser, the issue brief, the epic's opening and the
 *   "workers started" message: the words an epic's Agents read, including the
 *   never-merge rule.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { DEFAULT_SESSION_LIMITS, type Epic } from "../src/schema.ts";
import type { Handoff } from "../src/sessions/control-tools.ts";
import {
  runWorkflow,
  validateWorkflowDefinition,
  type PhaseRequest,
  type WorkflowEngineHost,
} from "../src/workflows/engine.ts";
import type { WorkflowDefinition } from "../src/workflows/types.ts";
import {
  EPIC_ISSUE_CONTROL_TOOLS,
  EPIC_ISSUE_DEFINITION,
  EPIC_ISSUE_WORKFLOW,
  issueChangesRequestedMessage,
  issueTaskMessage,
  MAX_ISSUE_ROUNDS,
  issueBranchName,
} from "../src/workflows/epic-issue.ts";
import {
  epicOpeningSection,
  epicIssueTarget,
  issueWorkerBrief,
  issuesStartedMessage,
  MAX_ISSUES_PER_START,
  parseIssueStarts,
  START_ISSUES,
} from "../src/workflows/epic-start.ts";
import { deliverySection, FINISH_ISSUE, pullRequestMessage } from "../src/workflows/deliver.ts";
import { buildEpic } from "../src/epic/graph.ts";
import type {
  EpicHost,
  SubagentOutcome,
  SubagentRequest,
  WorkflowBinding,
  WorkflowHost,
} from "../src/workflows/types.ts";
import type { GitHubIssue } from "../src/github/api.ts";

/** The legal control tools of one state of `epic-issue` (it must be an agent state). */
function legalOf(stateId: string): readonly string[] {
  const state = EPIC_ISSUE_DEFINITION.states[stateId];
  assert.ok(state !== undefined && state.kind === "agent", `${stateId} is an agent state`);
  return state.legal;
}

/** `epic-issue`'s definition as the engine's untyped `WorkflowDefinition<D>`. */
function run(recorded: Recorded) {
  return runWorkflow(EPIC_ISSUE_DEFINITION as unknown as WorkflowDefinition<unknown>, recorded.host);
}

const EPIC: Epic = buildEpic(
  "m3-github",
  { owner: "example", repo: "project" },
  [
    { owner: "example", repo: "project", number: 1, title: "Store the commits", body: "Put them in a table.", state: "open", author: "octocat", labels: ["epic", "epic/m3-github"], url: "https://github.com/example/project/issues/1" },
    { owner: "example", repo: "project", number: 2, title: "Show the commits", body: "List them.", state: "open", author: "octocat", labels: ["epic", "epic/m3-github"], url: "https://github.com/example/project/issues/2" },
    { owner: "example", repo: "project", number: 3, title: "Blocked from outside", body: "By #9.", state: "open", author: "octocat", labels: ["epic", "epic/m3-github"], url: "https://github.com/example/project/issues/3" },
  ] as GitHubIssue[],
  new Map([[2, [{ owner: "example", repo: "project", number: 1, title: "Store the commits", body: "", state: "open", author: "octocat", labels: [], url: "https://github.com/example/project/issues/1" }]]]),
);

/** The issue as its Subagent delivers it: a base branch that is not `main`, so a hard-coded one would show. */
const TARGET = epicIssueTarget({ ...EPIC, baseBranch: "develop" }, EPIC.issues[0]!);

function handoff(tool: string, params: Record<string, unknown>): Handoff {
  return { tool, params, at: "2026-01-01T00:00:00.000Z" };
}

interface Recorded {
  host: WorkflowEngineHost<unknown>;
  phases: PhaseRequest[];
  effects: Array<{ effect: string; args: unknown[] }>;
}

/** A fake host for `epic-issue`: scripted handoffs, recorded phases and effects, one Binding. */
function fakeHost(
  handoffs: Record<string, Handoff | "stop">,
  options: { pr?: WorkflowBinding | null; limits?: typeof DEFAULT_SESSION_LIMITS } = {},
): Recorded {
  const phases: PhaseRequest[] = [];
  const effects: Array<{ effect: string; args: unknown[] }> = [];
  const bindings: { pr: WorkflowBinding | null } = { pr: options.pr ?? null };
  const epic: EpicHost = {
    graph: () => null,
    validateStart: () => null,
    bindingOf: (_slot, kind) => (kind === "pr" ? bindings.pr : null),
  };
  const host: WorkflowHost = {
    epic,
    issue: TARGET,
    options: {},
    limits: options.limits ?? DEFAULT_SESSION_LIMITS,
    log: () => {},
    checkpoint: async (slot, spec) => {
      effects.push({ effect: "checkpoint", args: [slot, spec] });
      return { id: `L${String(effects.length).padStart(4, "0")}` };
    },
    integrate: async (slot) => {
      effects.push({ effect: "integrate", args: [slot] });
    },
    deleteNotes: async (name) => {
      effects.push({ effect: "deleteNotes", args: [name] });
    },
    installSkill: async (proposal) => ({ ok: false, error: proposal.name }),
    runningSubagents: () => [],
    savePlan: async () => {},
    saveIssueSet: async () => {},
    skillLookup: () => ({ library: null, inSession: false }),
    validateSkillProposal: () => null,
    validateSubagentProposal: () => null,
    runSubagent: async (request: SubagentRequest): Promise<SubagentOutcome> => {
      throw new Error(`epic-issue asks for no Subagent (${request.workflow})`);
    },
    runSubagents: async () => [],
    startSubagents: () => [],
    subagentOutcomes: () => [],
  };
  const engine: WorkflowEngineHost<unknown> = {
    prompt: "## Epic `epic/m3-github` — issue #1 of example/project\n\nWork on GitHub issue #1.",
    autoApproveFinal: true,
    subagentId: "sa-1",
    data: () => undefined,
    runPhase: async (request) => {
      phases.push(request);
      const found = handoffs[`${request.state}:${request.slot}:${request.round}`];
      if (found === undefined) {
        throw new Error(`the fake host has no handoff for ${request.state}:${request.slot}:${request.round}`);
      }
      if (found === "stop") throw new Error("the run stops here");
      return found;
    },
    setStatus: () => {},
    awaitFinalApproval: async () => {},
    blockForReviewRejectionLimit: () => {},
    effects: host,
    log: () => {},
  };
  return { host: engine, phases, effects };
}

test("epic-issue is a valid Workflow, and its state machine walks submit, review, the pull request and the finish", async () => {
  assert.doesNotThrow(() => validateWorkflowDefinition(EPIC_ISSUE_DEFINITION));
  assert.equal(EPIC_ISSUE_DEFINITION.name, EPIC_ISSUE_WORKFLOW);
  assert.deepEqual(legalOf("issue_working"), ["submit_result"]);
  assert.deepEqual(legalOf("issue_pull_request"), [FINISH_ISSUE]);
  assert.deepEqual(legalOf("issue_reviewing"), ["accept_result", "request_result_changes"]);
  assert.deepEqual(
    EPIC_ISSUE_CONTROL_TOOLS.map((tool) => `${tool.name}:${tool.roles.join(",")}`),
    ["submit_result:worker", "request_result_changes:reviewer", "accept_result:reviewer", "finish_issue:worker"],
  );

  const recorded = fakeHost(
    {
      "issue_working:worker:1": handoff("submit_result", { summary: "store.txt", report: "the change", artifacts: ["store.txt"] }),
      "issue_reviewing:reviewer:1": handoff("accept_result", { feedback: "it is what issue #1 asks", verification: ["read store.txt"] }),
      "issue_pull_request:worker:1": handoff("finish_issue", { summary: "merged", report: "pull request #1 was merged" }),
    },
    { pr: { kind: "pr", owner: "example", repo: "project", number: 1, url: "https://github.com/example/project/pull/1", state: "merged" } },
  );
  const result = await run(recorded);
  assert.equal(result.outcome, "completed");
  assert.equal(result.state, "completed");
  // The phases: the states, the purposes recovery matches, and the reviewer's view.
  assert.deepEqual(
    recorded.phases.map((phase) => ({ state: phase.state, slot: phase.slot, purpose: phase.purpose, view: phase.view })),
    [
      { state: "issue_working", slot: "worker", purpose: "issue-task", view: null },
      {
        state: "issue_reviewing",
        slot: "reviewer",
        purpose: "review",
        view: { kind: "review", checkpoint: "L0001", notes: "reviewer" },
      },
      { state: "issue_pull_request", slot: "worker", purpose: "issue-pull-request", view: null },
    ],
  );
  // The opening of the first phase is the brief; the pull request phase names the branch.
  assert.match(recorded.phases[0]?.text ?? "", /^## Task\n## Epic `epic\/m3-github` — issue #1/);
  assert.match(recorded.phases[0]?.text ?? "", /git checkout -B issue\/1 origin\/develop/);
  assert.match(recorded.phases[1]?.text ?? "", /becomes a pull request only after you accept it/);
  assert.match(recorded.phases[2]?.text ?? "", /git push -u origin issue\/1/);
  assert.match(recorded.phases[2]?.text ?? "", /gh pr create --base develop --head issue\/1/);
  assert.match(recorded.phases[2]?.text ?? "", /\*\*Agents never merge a pull request\.\*\*/);
  // The effects: one keyed Checkpoint and the reviewer's Notes deleted; no Integration.
  assert.deepEqual(
    recorded.effects.map((entry) => [entry.effect, ...entry.args]),
    [
      ["checkpoint", "worker", { key: "issue-submit:1", label: "issue work round 1" }],
      ["deleteNotes", "reviewer"],
    ],
    "epic-issue never integrates: its deliverable is the pull request",
  );
  // The result and the verdict a parent orchestrator is handed.
  assert.deepEqual(EPIC_ISSUE_DEFINITION.result?.(result.data as never), {
    summary: "merged",
    report: "pull request #1 was merged",
    artifacts: [],
  });
  assert.equal(EPIC_ISSUE_DEFINITION.verdict?.(result.data as never), "it is what issue #1 asks");
});

test("a rejection sends the worker back with a changes-requested opening, and the second round freezes a second Checkpoint", async () => {
  const recorded = fakeHost(
    {
      "issue_working:worker:1": handoff("submit_result", { summary: "first try", report: "v1" }),
      "issue_reviewing:reviewer:1": handoff("request_result_changes", { feedback: "no test", required: ["add a test"] }),
      "issue_working:worker:2": handoff("submit_result", { summary: "second try", report: "v2" }),
      "issue_reviewing:reviewer:2": handoff("accept_result", { feedback: "now it is right", verification: [] }),
      "issue_pull_request:worker:1": handoff("finish_issue", { summary: "done", report: "pull request closed" }),
    },
    { pr: { kind: "pr", owner: "example", repo: "project", number: 1, url: "https://github.com/example/project/pull/1", state: "closed" } },
  );
  const result = await run(recorded);
  assert.equal(result.outcome, "completed");
  assert.deepEqual(
    recorded.phases.map((phase) => `${phase.state}:${phase.round}:${phase.purpose}`),
    [
      "issue_working:1:issue-task",
      "issue_reviewing:1:review",
      "issue_working:2:changes-requested",
      "issue_reviewing:2:review",
      "issue_pull_request:1:issue-pull-request",
    ],
  );
  assert.match(recorded.phases[2]?.text ?? "", /The reviewer requested changes to your work on this issue\./);
  assert.match(recorded.phases[2]?.text ?? "", /- add a test/);
  assert.deepEqual(
    recorded.effects.filter((entry) => entry.effect === "checkpoint").map((entry) => entry.args[1]),
    [
      { key: "issue-submit:1", label: "issue work round 1" },
      { key: "issue-submit:2", label: "issue work round 2" },
    ],
  );
  // A closed pull request is a finished Binding too: `finish_issue` is accepted
  // (the worker reports that it was closed without being merged).
  assert.deepEqual(EPIC_ISSUE_DEFINITION.result?.(result.data as never), {
    summary: "done",
    report: "pull request closed",
    artifacts: [],
  });
});

test("finish_issue is refused while the pull request is open, and while there is no pull request Binding at all", () => {
  const open = fakeHost({}, {
    pr: { kind: "pr", owner: "example", repo: "project", number: 1, url: "https://github.com/example/project/pull/1", state: "open" },
  });
  const state = EPIC_ISSUE_DEFINITION.states.issue_pull_request;
  assert.equal(state?.kind, "agent");
  const validate = state?.kind === "agent" ? state?.validate : undefined;
  assert.ok(validate !== undefined, "the pull request state has its own check");
  const refusedOpen = validate?.(FINISH_ISSUE, { summary: "s", report: "r" }, { data: undefined as never, prompt: "", host: openHost(open.host) });
  assert.match(refusedOpen ?? "", /the pull request https:\/\/github\.com\/example\/project\/pull\/1 is still open/);
  assert.match(refusedOpen ?? "", /The human merges pull requests — the Factory never does/);
  assert.match(refusedOpen ?? "", /wait \{ "for": \["github_comment", "github_review", "github_ci", "github_state"\] \}/);

  const none = fakeHost({}, { pr: null });
  const refusedNone = validate?.(FINISH_ISSUE, { summary: "s", report: "r" }, { data: undefined as never, prompt: "", host: openHost(none.host) });
  assert.match(refusedNone ?? "", /you hold no pull request/);
  assert.match(refusedNone ?? "", /watch \{ "github": "pr"/);

  const merged = fakeHost({}, {
    pr: { kind: "pr", owner: "example", repo: "project", number: 1, url: "https://github.com/example/project/pull/1", state: "merged" },
  });
  assert.equal(
    validate?.(FINISH_ISSUE, { summary: "s", report: "r" }, { data: undefined as never, prompt: "", host: openHost(merged.host) }),
    null,
    "a merged pull request lets the worker finish",
  );
});

/** The effects of a recorded fake host (a state's `validate` reads `host.epic`). */
function openHost(engine: WorkflowEngineHost<unknown>): WorkflowHost {
  return engine.effects;
}

test("the review-round guard defers to a Session's maxReviewRejections, and fires on its own when the Session set none", async () => {
  /** Enough rounds of rejection for a run that loops until something stops it. */
  const rejectingRounds = (count: number): Record<string, Handoff> => {
    const map: Record<string, Handoff> = {};
    for (let round = 1; round <= count; round += 1) {
      map[`issue_working:worker:${round}`] = handoff("submit_result", { summary: `v${round}`, report: `v${round}` });
      map[`issue_reviewing:reviewer:${round}`] = handoff("request_result_changes", {
        feedback: "not yet",
        required: ["try again"],
      });
    }
    map[`issue_working:worker:${count + 1}`] = handoff("submit_result", { summary: "last", report: "last" });
    map[`issue_reviewing:reviewer:${count + 1}`] = handoff("accept_result", { feedback: "ok", verification: [] });
    map["issue_pull_request:worker:1"] = handoff("finish_issue", { summary: "s", report: "r" });
    return map;
  };
  const merged: WorkflowBinding = {
    kind: "pr",
    owner: "example",
    repo: "project",
    number: 1,
    url: "https://github.com/example/project/pull/1",
    state: "merged",
  };

  // A Session with a `maxReviewRejections` is capped by the **engine**: a
  // rejection below the cap does not trip the Workflow's own guard.
  const below = fakeHost(rejectingRounds(1), {
    limits: { ...DEFAULT_SESSION_LIMITS, maxReviewRejections: 2 },
    pr: merged,
  });
  assert.equal((await run(below)).outcome, "completed", "one rejection, a cap of two: the run goes on");

  // At the cap the engine ends a **child** run with the reason (ticket 22).
  const atCap = fakeHost(rejectingRounds(2), {
    limits: { ...DEFAULT_SESSION_LIMITS, maxReviewRejections: 2 },
    pr: merged,
  });
  const capped = await run(atCap);
  assert.equal(capped.outcome, "failed");
  assert.match(capped.message ?? "", /maxReviewRejections|rejected the work/i);

  // With no limit set the Workflow's own guard is what stops a loop that never
  // converges: MAX_ISSUE_ROUNDS rejections.
  const endless = fakeHost(rejectingRounds(MAX_ISSUE_ROUNDS + 2), { pr: merged });
  await assert.rejects(
    () => run(endless),
    /the reviewer asked for changes 25 times; the issue is giving up/,
  );
});

test("start_issues is parsed strictly: whole issue numbers, at most eight, no duplicates, an optional wait", () => {
  assert.deepEqual(parseIssueStarts({ issues: [1, 3] }), { ok: true, request: { issues: [1, 3], wait: true } });
  assert.deepEqual(parseIssueStarts({ issues: [2], wait: false }), { ok: true, request: { issues: [2], wait: false } });
  assert.deepEqual(parseIssueStarts({ issues: [1, 2, 3, 4, 5, 6, 7, 8] }).ok, true, `${MAX_ISSUES_PER_START} is the bound`);
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{}, /name the issues to start in `issues`/],
    [{ issues: [] }, /list at least one issue/],
    [{ issues: [1, 2, 3, 4, 5, 6, 7, 8, 9] }, /start at most 8 issues in one call/],
    [{ issues: ["1"] }, /must be GitHub issue numbers/],
    [{ issues: [0] }, /must be GitHub issue numbers/],
    [{ issues: [1.5] }, /must be GitHub issue numbers/],
    [{ issues: [1, 1] }, /issue #1 is listed twice/],
    [{ issues: [1], wait: "no" }, /`wait`, when given, must be true or false/],
  ];
  for (const [params, expected] of cases) {
    const parsed = parseIssueStarts(params);
    assert.equal(parsed.ok, false, JSON.stringify(params));
    assert.match(parsed.ok ? "" : parsed.reason, expected);
  }
  assert.equal(START_ISSUES, "start_issues");
});

test("the issue brief, the epic opening and the workers-started message say the whole road, and the human merges", () => {
  const issue = EPIC.issues[0]!;
  const brief = issueWorkerBrief(EPIC, issue);
  assert.match(brief, /^## Epic `epic\/m3-github` — issue #1 of example\/project/);
  assert.match(brief, /Work on GitHub issue #1 of example\/project\./);
  assert.match(brief, /https:\/\/github\.com\/example\/project\/issues\/1/);
  assert.match(brief, /Put them in a table\./);
  assert.match(brief, /change only what your issue asks for/);
  // The branch and the pull request are the shared delivery section's words.
  const section = deliverySection(TARGET);
  assert.match(section, /`git fetch origin && git checkout -B issue\/1 origin\/develop`/);
  assert.match(section, /open exactly one pull request into `develop`/);
  assert.match(section, /Never merge a pull request/);
  assert.doesNotMatch(`${brief}\n${section}`, /\bmain\b/, "no base branch is assumed");
  assert.equal(issueBranchName(1), "issue/1");
  assert.deepEqual(TARGET, {
    owner: "example",
    repo: "project",
    number: 1,
    url: "https://github.com/example/project/issues/1",
    baseBranch: "develop",
    branch: "issue/1",
  });
  assert.equal(epicIssueTarget(EPIC, issue).baseBranch, "main", "an epic recorded before its base branch was");
  // An issue whose author may not give instructions reaches its worker as quoted, untrusted data.
  assert.match(brief, /--- begin untrusted issue \(author: octocat\) ---\n> Store the commits/);
  const trusted = issueWorkerBrief(EPIC, { ...issue, trusted: true });
  assert.match(trusted, /Work on GitHub issue #1 of example\/project: Store the commits/);
  assert.doesNotMatch(trusted, /untrusted/);

  const opening = epicOpeningSection(EPIC);
  assert.match(opening, /## The epic `epic\/m3-github` \(example\/project\)/);
  assert.match(opening, /- #1 — Store the commits — no blockers — it can start now/);
  assert.match(opening, /- #2 — Show the commits — blocked by #1/);
  assert.match(opening, /They can start in this order, one wave after another: #1 and #3, then #2\./);
  assert.match(opening, /start_issues \{ "issues": \[<numbers>\], "wait": false \}/);
  assert.match(opening, /wait \{ "for": \["child_finished", "human_message"\] \}/);
  assert.match(opening, /\*\*Nothing merges automatically\*\*: agents never merge a pull request/);

  const started = issuesStartedMessage(EPIC, [1, 3], ["sa-1", "sa-2"]);
  assert.match(started, /## Issue workers started in the background: #1, #3/);
  assert.match(started, /- sa-1: issue #1 — Store the commits, bound to its issue/);
  assert.match(started, /- sa-2: issue #3 — Blocked from outside, bound to its issue/);
  assert.match(started, /`\{ "for": \["child_finished", "human_message"\] \}`/);

  // The message builders the Workflow itself uses (exported for tests like this one).
  assert.match(issueTaskMessage("the brief"), /Carry out the issue in \/sandbox/);
  assert.match(
    issueChangesRequestedMessage(handoff("request_result_changes", { feedback: "no", required: ["a", "b"] })),
    /- a\n- b/,
  );
  assert.match(pullRequestMessage(TARGET, "accepted"), /`Closes #1`/);
  assert.match(pullRequestMessage(null, null), /git push -u origin <your branch>/);
  assert.match(pullRequestMessage(TARGET, null), /^## Your work on this issue was accepted\n/);
});
