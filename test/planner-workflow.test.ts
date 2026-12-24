/**
 * The planner Workflow (ticket 32), without Podman or HTTP: its state machine
 * driven through `runWorkflow` with a fake host.
 *
 * - the happy path: an issue set in chunks (`begin_issue_set`, two `add_issues`
 *   calls, `submit_issue_set`), the reviewer sending it back once, the set
 *   restarted at version 2, the reviewer's approval of version 2, the creation
 *   phase's `issues_created`, and completion through the Final-approval state;
 * - **nothing is handed to GitHub before the approval**: the Workflow has no
 *   effect other than `saveIssueSet`, and the approval is the only transition
 *   into the creation state — a changes round leaves the set `changes_requested`
 *   and creates nothing;
 * - every refusal (a chunk before `begin_issue_set`, `submit_issue_set` with no
 *   issues, a duplicate id, a blank title/description/criterion, an unknown
 *   `dependsOn`, a self-dependency, a direct and an indirect cycle, the
 *   `MAX_ISSUES` boundary, an approval of another version, a creation report
 *   that leaves an issue out) is a reason, so it becomes a `Correction:` and
 *   changes nothing;
 * - the creation opening: the issues in **dependency order** and the exact `gh`
 *   commands, including how a blocker's issue id is read;
 * - a recovery replay: the same phases, the same issue set, the same effects;
 * - the registry and the definition validator.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DEFAULT_SESSION_LIMITS,
  WORKFLOW_NAMES,
  type IssueSet,
  type IssueSetIssue,
} from "../src/schema.ts";
import type { Handoff } from "../src/sessions/control-tools.ts";
import type { PhaseRequest, WorkflowEngineHost } from "../src/workflows/engine.ts";
import { runWorkflow, validateWorkflowDefinition } from "../src/workflows/engine.ts";
import {
  checkNewIssues,
  createIssueCommand,
  dependencyOrder,
  EPIC_LABEL,
  epicLabelsFor,
  labelsOf,
  MAX_ISSUES,
  newIssueSet,
  recipeSteps,
  renderIssueBody,
  renderIssueSet,
} from "../src/workflows/issue-set.ts";
import {
  ADD_ISSUES,
  APPROVE_ISSUE_SET,
  BEGIN_ISSUE_SET,
  ISSUES_CREATED,
  MAX_ISSUE_ROUNDS,
  PLANNER_CONTROL_TOOLS,
  PLANNER_DEFINITION,
  PLANNER_WORKFLOW,
  REQUEST_ISSUE_CHANGES,
  SUBMIT_ISSUE_SET,
  issueCreationMessage,
  issueSetTaskMessage,
  type PlannerData,
} from "../src/workflows/planner.ts";
import { BUILTIN_WORKFLOWS, WorkflowRegistry } from "../src/workflows/registry.ts";
import type { AgentState, SkillProposal, WorkflowDefinition, WorkflowHost } from "../src/workflows/types.ts";

const I1 = {
  id: "i1",
  title: "Add the layered store",
  description: "Build the Layer store the rest of the epic stands on.",
  acceptanceCriteria: ["a Layer is written once and never changed", "the store reports its stack"],
  labels: ["store"],
};
const I2 = {
  id: "i2",
  title: "Freeze a Checkpoint from an Overlay",
  description: "Turn an Overlay's upper directory into a Checkpoint Layer.",
  acceptanceCriteria: ["a Checkpoint is a delta Layer", "whiteouts are recorded"],
  labels: ["store"],
  dependsOn: ["i1"],
};
const I3 = {
  id: "i3",
  title: "Integrate a Checkpoint fast-forward",
  description: "Append a Checkpoint to the top of the Sandbox stack when nothing it changed has moved.",
  acceptanceCriteria: ["an overlapping change is a Conflict", "an applied Checkpoint is the new top Layer"],
  dependsOn: ["i2"],
};

interface Recorded {
  host: WorkflowEngineHost<unknown>;
  phases: PhaseRequest[];
  statuses: string[];
  logs: string[];
  effects: Array<{ effect: string; args: unknown[] }>;
  finalApprovals: Array<{ state: string; result: unknown }>;
  issueSets: Array<IssueSet | null>;
}

/** A fake host: scripted handoffs per (state, slot, round), and every effect recorded. */
function fakeHost(options: {
  handoffs: Record<string, Handoff>;
  prompt?: string;
  autoApproveFinal?: boolean;
  maxReviewRejections?: number | null;
}): Recorded {
  const phases: PhaseRequest[] = [];
  const statuses: string[] = [];
  const logs: string[] = [];
  const effects: Array<{ effect: string; args: unknown[] }> = [];
  const finalApprovals: Array<{ state: string; result: unknown }> = [];
  const issueSets: Array<IssueSet | null> = [];
  const host: WorkflowEngineHost<unknown> = {
    prompt: options.prompt ?? "the prompt",
    autoApproveFinal: options.autoApproveFinal === true,
    subagentId: null,
    blockForReviewRejectionLimit: () => {},
    data: () => null,
    runPhase: async (request) => {
      phases.push(request);
      const key = `${request.state}:${request.slot}:${request.round}`;
      const handoff = options.handoffs[key];
      if (handoff === undefined) throw new Error(`the fake host has no handoff for ${key}`);
      return handoff;
    },
    setStatus: (state) => {
      statuses.push(state);
    },
    awaitFinalApproval: async (state, result) => {
      finalApprovals.push({ state, result });
    },
    log: (line) => {
      logs.push(line);
    },
    effects: {
      options: {},
      limits:
        options.maxReviewRejections === undefined
          ? DEFAULT_SESSION_LIMITS
          : { ...DEFAULT_SESSION_LIMITS, maxReviewRejections: options.maxReviewRejections },
      log: (line) => {
        logs.push(line);
      },
      checkpoint: async (slot, checkpointOptions) => {
        effects.push({ effect: "checkpoint", args: [slot, checkpointOptions] });
        return { id: "L0001" };
      },
      integrate: async (slot) => {
        effects.push({ effect: "integrate", args: [slot] });
      },
      deleteNotes: async (name) => {
        effects.push({ effect: "deleteNotes", args: [name] });
      },
      installSkill: async (proposal: SkillProposal) => {
        effects.push({ effect: "installSkill", args: [proposal] });
        return { ok: true, name: proposal.name, description: "a skill" };
      },
      skillLookup: (name) => {
        effects.push({ effect: "skillLookup", args: [name] });
        return { library: null, inSession: false };
      },
      validateSkillProposal: () => null,
      validateSubagentProposal: () => null,
      runSubagents: async () => {
        throw new Error("the planner Workflow spawns no Subagents");
      },
      startSubagents: () => {
        throw new Error("the planner Workflow spawns no Subagents");
      },
      subagentOutcomes: () => [],
      runSubagent: async () => {
        throw new Error("the planner Workflow spawns no Subagents");
      },
      runningSubagents: () => [],
      savePlan: async (plan) => {
        effects.push({ effect: "savePlan", args: [plan] });
      },
      issue: null,
      saveIssueSet: async (issueSet) => {
        effects.push({ effect: "saveIssueSet", args: [issueSet === null ? null : issueSet.status] });
        // A snapshot: the Workflow mutates its own data as it goes.
        issueSets.push(issueSet === null ? null : (JSON.parse(JSON.stringify(issueSet)) as IssueSet));
      },
      epic: { graph: () => null, validateStart: () => null, bindingOf: () => null },
    },
  };
  return { host, phases, statuses, logs, effects, finalApprovals, issueSets };
}

function handoff(tool: string, params: Record<string, unknown>): Handoff {
  return { tool, params, at: "2026-01-01T00:00:00.000Z" };
}

/** The handoffs of the whole happy path: two drafts, one changes round, the approval, the creation. */
function happyPathHandoffs(): Record<string, Handoff> {
  return {
    "planner_planning:planner:1": handoff(BEGIN_ISSUE_SET, {
      epic: "m3-github",
      title: "M3: GitHub",
      summary: "Layers, Checkpoints and Integration, then the planner.",
    }),
    "planner_planning:planner:2": handoff(ADD_ISSUES, { issues: [I1] }),
    "planner_planning:planner:3": handoff(ADD_ISSUES, { issues: [I2] }),
    "planner_planning:planner:4": handoff(SUBMIT_ISSUE_SET, { note: "two slices of the store" }),
    "reviewer_issue_review:reviewer:1": handoff(REQUEST_ISSUE_CHANGES, {
      feedback: "i2 needs an issue after it: nothing integrates a Checkpoint yet",
      required: ["add an issue for integrating a Checkpoint fast-forward"],
    }),
    "planner_planning:planner:5": handoff(BEGIN_ISSUE_SET, {
      epic: "m3-github",
      title: "M3: GitHub",
      summary: "Layers, Checkpoints and Integration, then the planner.",
    }),
    "planner_planning:planner:6": handoff(ADD_ISSUES, { issues: [I1, I2, I3] }),
    "planner_planning:planner:7": handoff(SUBMIT_ISSUE_SET, {}),
    "reviewer_issue_review:reviewer:2": handoff(APPROVE_ISSUE_SET, { version: 2, feedback: "the slices land one by one" }),
    "planner_creating:planner:1": handoff(ISSUES_CREATED, {
      issues: [
        { id: "i1", number: 1 },
        { id: "i2", number: 2 },
        { id: "i3", number: 3 },
      ],
      note: "created in dependency order",
    }),
  };
}

test("the planner Workflow: an issue set in chunks, a changes round, the approval, then the creation", async () => {
  const recorded = fakeHost({ prompt: "turn M3 into GitHub issues", handoffs: happyPathHandoffs() });
  const result = await runWorkflow(PLANNER_DEFINITION as WorkflowDefinition<unknown>, recorded.host);
  assert.equal(result.outcome, "completed");
  assert.equal(result.state, "completed");

  // Every visit of the state machine, with its Slot, purpose and round.
  assert.deepEqual(
    recorded.phases.map((phase) => `${phase.state}:${phase.slot}:${phase.purpose}:${phase.round}`),
    [
      "planner_planning:planner:issues:1",
      "planner_planning:planner:issues:2",
      "planner_planning:planner:issues:3",
      "planner_planning:planner:issues:4",
      "reviewer_issue_review:reviewer:issue-review:1",
      "planner_planning:planner:issues:5",
      "planner_planning:planner:issues:6",
      "planner_planning:planner:issues:7",
      "reviewer_issue_review:reviewer:issue-review:2",
      "planner_creating:planner:issue-creation:1",
    ],
  );
  // The planner's states act in its read-only view (no view request: the Slot
  // itself is read-only); the reviewer reads the set in a throw-away view.
  assert.deepEqual(
    recorded.phases.map((phase) => phase.view),
    [
      null,
      null,
      null,
      null,
      { kind: "scratch", id: "issuereview", label: "issue set review" },
      null,
      null,
      null,
      { kind: "scratch", id: "issuereview", label: "issue set review" },
      null,
    ],
  );
  assert.deepEqual(
    recorded.phases.map((phase) => phase.legal.length),
    [3, 3, 3, 3, 2, 3, 3, 3, 2, 1],
  );

  // The openings: the first states tracer-bullet slices and the approval gate;
  // the reviewer reads the set in dependency order; the creation opening
  // carries the recipe.
  assert.match(recorded.phases[0]?.text ?? "", /^## Task\nturn M3 into GitHub issues/);
  assert.match(recorded.phases[0]?.text ?? "", /One issue is one tracer-bullet slice/);
  assert.match(recorded.phases[0]?.text ?? "", /Nothing is created on GitHub until the reviewer approves it/);
  assert.match(recorded.phases[1]?.text ?? "", /### Issue set: M3: GitHub — version 1, draft/);
  assert.match(recorded.phases[1]?.text ?? "", /Epic labels: `epic`, `epic\/m3-github`/);
  assert.match(recorded.phases[1]?.text ?? "", /No issues yet/);
  assert.match(recorded.phases[2]?.text ?? "", /#### i1 — Add the layered store/);
  assert.match(recorded.phases[2]?.text ?? "", /Blocked by: \(nothing\)/);
  assert.match(recorded.phases[3]?.text ?? "", /Blocked by: i1/);
  assert.match(recorded.phases[4]?.text ?? "", /## The issue set \(round 1\)/);
  assert.match(recorded.phases[4]?.text ?? "", /Nothing has been created on GitHub yet/);
  assert.match(recorded.phases[5]?.text ?? "", /The reviewer requested changes to your issue set/);
  assert.match(recorded.phases[5]?.text ?? "", /Nothing was created on GitHub/);
  assert.match(recorded.phases[5]?.text ?? "", /- add an issue for integrating a Checkpoint fast-forward/);
  assert.match(recorded.phases[8]?.text ?? "", /#### i3 — Integrate a Checkpoint fast-forward/);
  assert.match(recorded.phases[8]?.text ?? "", /Blocked by: i2/);
  assert.match(recorded.phases[9]?.text ?? "", /The reviewer approved issue set version 2: 3 issue\(s\)/);
  assert.match(recorded.phases[9]?.text ?? "", /### 1 of 3 — i1: Add the layered store/);
  assert.match(recorded.phases[9]?.text ?? "", /### 3 of 3 — i3: Integrate a Checkpoint fast-forward/);
  assert.ok(
    (recorded.phases[9]?.text ?? "").indexOf("### 2 of 3 — i2") < (recorded.phases[9]?.text ?? "").indexOf("### 3 of 3 — i3"),
    "the creation recipe lists the issues in dependency order",
  );

  // The effects, in order: only the issue set is ever saved — there is no
  // GitHub effect at all, and the creation state is the only place a `gh`
  // command is asked for.
  assert.deepEqual(
    recorded.effects.map((entry) => [entry.effect, ...entry.args]),
    [
      ["saveIssueSet", "draft"],
      ["saveIssueSet", "draft"],
      ["saveIssueSet", "draft"],
      ["saveIssueSet", "in_review"],
      ["saveIssueSet", "changes_requested"],
      ["saveIssueSet", "draft"],
      ["saveIssueSet", "draft"],
      ["saveIssueSet", "in_review"],
      ["saveIssueSet", "approved"],
      ["saveIssueSet", "created"],
    ],
  );

  // The issue set the Workflow ended with, and the last one it saved.
  const data = result.data as PlannerData;
  assert.equal(data.issueSet?.status, "created");
  assert.equal(data.issueSet?.version, 2);
  assert.deepEqual(
    data.issueSet?.issues.map((issue) => `${issue.id}:${issue.created?.number}`),
    ["i1:1", "i2:2", "i3:3"],
  );
  assert.deepEqual(recorded.issueSets.at(-1), data.issueSet);

  // The Final approval carries the creation report, and the Session completed
  // only after the Operator approved it.
  assert.deepEqual(recorded.statuses, ["awaiting_final_approval"]);
  assert.deepEqual(recorded.finalApprovals, [
    {
      state: "awaiting_final_approval",
      result: {
        summary: 'created 3 issue(s) for the epic "M3: GitHub"',
        report:
          "created in dependency order\n\n- #1 Add the layered store\n- #2 Freeze a Checkpoint from an Overlay\n" +
          "- #3 Integrate a Checkpoint fast-forward",
        artifacts: [],
      },
    },
  ]);
  assert.equal(data.creation?.tool, ISSUES_CREATED);
});

test("nothing is created before the reviewer approves: a changes round leaves the set unapproved and the creation phase is never entered", async () => {
  // Only the planning and the first review: the reviewer sends the set back
  // and the fake host has no handoff left, so the run stops there.
  const recorded = fakeHost({
    handoffs: {
      "planner_planning:planner:1": handoff(BEGIN_ISSUE_SET, { epic: "m3", title: "M3", summary: "s" }),
      "planner_planning:planner:2": handoff(ADD_ISSUES, { issues: [I1] }),
      "planner_planning:planner:3": handoff(SUBMIT_ISSUE_SET, {}),
      "reviewer_issue_review:reviewer:1": handoff(REQUEST_ISSUE_CHANGES, { feedback: "no", required: ["more"] }),
    },
  });
  await assert.rejects(
    () => runWorkflow(PLANNER_DEFINITION as WorkflowDefinition<unknown>, recorded.host),
    /the fake host has no handoff for planner_planning:planner:4/,
  );
  // The state machine never asked for a creation phase, and the set was never
  // approved: no issue, label or dependency call exists in this Workflow.
  assert.equal(
    recorded.phases.some((phase) => phase.state === "planner_creating"),
    false,
    "the creation phase is only entered after the reviewer's approval",
  );
  assert.deepEqual(
    recorded.issueSets.map((set) => set?.status),
    ["draft", "draft", "in_review", "changes_requested"],
  );
  assert.equal(
    recorded.effects.some((entry) => entry.effect !== "saveIssueSet"),
    false,
    "the planner Workflow's only effect is saving the issue set",
  );
  const tools = PLANNER_CONTROL_TOOLS.map((tool) => tool.name);
  assert.deepEqual(tools, [
    BEGIN_ISSUE_SET,
    ADD_ISSUES,
    SUBMIT_ISSUE_SET,
    APPROVE_ISSUE_SET,
    REQUEST_ISSUE_CHANGES,
    ISSUES_CREATED,
  ]);
  assert.equal(
    PLANNER_CONTROL_TOOLS.filter((tool) => tool.reviewRejection === true).map((tool) => tool.name).join(","),
    REQUEST_ISSUE_CHANGES,
    "only the reviewer's request for changes is a review rejection (ticket 22)",
  );
});

test("the planner Workflow completes at once when Final approval is auto-approved", async () => {
  const recorded = fakeHost({ autoApproveFinal: true, handoffs: happyPathHandoffs() });
  const result = await runWorkflow(PLANNER_DEFINITION as WorkflowDefinition<unknown>, recorded.host);
  assert.equal(result.outcome, "completed");
  assert.equal(result.log, "completed (Final approval auto-approved by the launch flag)");
  assert.deepEqual(recorded.statuses, [], "no Final approval wait");
  assert.equal(recorded.finalApprovals.length, 0);
});

test("a recovery replay walks the same phases and rebuilds the same issue set", async () => {
  // The JSON-safe prompt: the replay's error message doubles as the prompt in
  // the fake host, so no backslashes end up in it.
  const first = fakeHost({ handoffs: happyPathHandoffs() });
  const one = await runWorkflow(PLANNER_DEFINITION as WorkflowDefinition<unknown>, first.host);
  const second = fakeHost({ handoffs: happyPathHandoffs() });
  const two = await runWorkflow(PLANNER_DEFINITION as WorkflowDefinition<unknown>, second.host);
  assert.deepEqual(two.data, one.data);
  assert.deepEqual(
    second.phases.map((phase) => `${phase.state}:${phase.round}:${phase.purpose}`),
    first.phases.map((phase) => `${phase.state}:${phase.round}:${phase.purpose}`),
  );
  assert.deepEqual(second.effects, first.effects, "the replay repeats the same saves");
  assert.deepEqual(
    second.issueSets.map((set) => JSON.stringify(set)),
    first.issueSets.map((set) => JSON.stringify(set)),
    "every issue set the replay saved is the one the first run saved",
  );
});

test("too many changes rounds fail the Session instead of looping forever", async () => {
  const handoffs: Record<string, Handoff> = {
    "planner_planning:planner:1": handoff(BEGIN_ISSUE_SET, { epic: "m3", title: "M3", summary: "s" }),
    "planner_planning:planner:2": handoff(ADD_ISSUES, { issues: [I1] }),
    "planner_planning:planner:3": handoff(SUBMIT_ISSUE_SET, {}),
  };
  let round = 4;
  for (let review = 1; review <= MAX_ISSUE_ROUNDS + 1; review += 1) {
    handoffs[`reviewer_issue_review:reviewer:${review}`] = handoff(REQUEST_ISSUE_CHANGES, {
      feedback: "again",
      required: ["do it again"],
    });
    handoffs[`planner_planning:planner:${round}`] = handoff(SUBMIT_ISSUE_SET, {});
    round += 1;
  }
  const recorded = fakeHost({ handoffs });
  await assert.rejects(
    () => runWorkflow(PLANNER_DEFINITION as WorkflowDefinition<unknown>, recorded.host),
    new RegExp(`the reviewer asked for issue set changes ${MAX_ISSUE_ROUNDS} times; the Session is giving up`),
  );
  assert.equal(recorded.phases.some((phase) => phase.state === "planner_creating"), false, "nothing was created");
});

test("the Workflow's own round guard defers to a Session's maxReviewRejections limit (ticket 22)", async () => {
  // With a limit of 1 the engine blocks the Session at the first rejection;
  // the fake host's blockForReviewRejectionLimit is a no-op, so the run goes
  // on. The guard must not throw at MAX_ISSUE_ROUNDS + 1.
  const handoffs: Record<string, Handoff> = {
    "planner_planning:planner:1": handoff(BEGIN_ISSUE_SET, { epic: "m3", title: "M3", summary: "s" }),
    "planner_planning:planner:2": handoff(ADD_ISSUES, { issues: [I1] }),
    "planner_planning:planner:3": handoff(SUBMIT_ISSUE_SET, {}),
  };
  let round = 4;
  const last = MAX_ISSUE_ROUNDS + 2;
  for (let review = 1; review <= last; review += 1) {
    handoffs[`reviewer_issue_review:reviewer:${review}`] =
      review === last
        ? handoff(APPROVE_ISSUE_SET, { version: 1, feedback: "done" })
        : handoff(REQUEST_ISSUE_CHANGES, { feedback: "again", required: ["again"] });
    handoffs[`planner_planning:planner:${round}`] = handoff(SUBMIT_ISSUE_SET, {});
    round += 1;
  }
  handoffs[`planner_creating:planner:1`] = handoff(ISSUES_CREATED, { issues: [{ id: "i1", number: 7 }] });
  const recorded = fakeHost({ handoffs, autoApproveFinal: true, maxReviewRejections: 100 });
  const result = await runWorkflow(PLANNER_DEFINITION as WorkflowDefinition<unknown>, recorded.host);
  assert.equal(result.outcome, "completed");
  assert.equal((result.data as PlannerData).issueSet?.issues[0]?.created?.number, 7);
});

// ---------------------------------------------------------------------------
// The state's own validation: the reasons that become `Correction:` results
// ---------------------------------------------------------------------------

type AgentStateOf = AgentState<PlannerData>;

function stateOf(id: string): AgentStateOf {
  const state = PLANNER_DEFINITION.states[id];
  assert.ok(state !== undefined && state.kind === "agent", `${id} is an agent state`);
  return state as AgentStateOf;
}

const hostOf = fakeHost({ handoffs: {} });

/** The state's own check of one control tool call. */
function check(stateId: string, tool: string, params: Record<string, unknown>, data: PlannerData): string | null {
  const state = stateOf(stateId);
  assert.equal(typeof state.validate, "function");
  return (state.validate as NonNullable<AgentStateOf["validate"]>)(tool, params, {
    data,
    prompt: "the prompt",
    host: hostOf.host.effects as WorkflowHost,
  });
}

function dataWith(issueSet: IssueSet | null, rest: Partial<PlannerData> = {}): PlannerData {
  return {
    ...(PLANNER_DEFINITION.initialData() as PlannerData),
    issueSet,
    ...rest,
  };
}

function setOf(issues: IssueSet["issues"], status: IssueSet["status"] = "draft", version = 1): IssueSet {
  return {
    version,
    status,
    epic: "m3-github",
    title: "M3: GitHub",
    summary: "The GitHub milestone.",
    issues,
  };
}

function issue(overrides: Partial<IssueSetIssue> = {}): IssueSetIssue {
  return {
    id: "i1",
    title: "Add the layered store",
    description: "Build the Layer store.",
    acceptanceCriteria: ["a Layer is written once"],
    labels: [],
    dependsOn: [],
    created: null,
    ...overrides,
  };
}

test("the issue-set phase refuses illegal chunk moves with a reason, and changes nothing", () => {
  // add_issues and submit_issue_set before begin_issue_set.
  assert.equal(
    check("planner_planning", ADD_ISSUES, { issues: [issue()] }, dataWith(null)),
    "there is no issue set yet: call begin_issue_set before add_issues.",
  );
  assert.equal(
    check("planner_planning", SUBMIT_ISSUE_SET, {}, dataWith(null)),
    "there is no issue set yet: call begin_issue_set before submit_issue_set.",
  );
  // submit_issue_set with no issues.
  assert.equal(
    check("planner_planning", SUBMIT_ISSUE_SET, {}, dataWith(setOf([]))),
    "the issue set has no issues yet: add at least one with add_issues before submit_issue_set.",
  );
  // A chunk while the set is with the reviewer, or after the approval.
  assert.equal(
    check("planner_planning", ADD_ISSUES, { issues: [issue()] }, dataWith(setOf([], "in_review"))),
    "the issue set was submitted and is with the reviewer: you cannot add issues to it until the reviewer answers.",
  );
  assert.match(
    check("planner_planning", BEGIN_ISSUE_SET, { epic: "m3", title: "M3", summary: "s" }, dataWith(setOf([], "approved"))) ?? "",
    /the issue set is approved: it cannot be started over/,
  );
  assert.match(
    check("planner_planning", ADD_ISSUES, { issues: [issue()] }, dataWith(setOf([], "approved"))) ?? "",
    /the issue set is approved: its issues are created in the creation phase/,
  );
  // begin_issue_set's own arguments.
  assert.match(
    check("planner_planning", BEGIN_ISSUE_SET, { epic: "", title: "M3", summary: "s" }, dataWith(null)) ?? "",
    /begin_issue_set needs the epic's short name/,
  );
  assert.match(
    check("planner_planning", BEGIN_ISSUE_SET, { epic: "M3 GitHub", title: "M3", summary: "s" }, dataWith(null)) ?? "",
    /it is lowercase letters, digits and dashes/,
  );
  assert.match(
    check("planner_planning", BEGIN_ISSUE_SET, { epic: "m3", title: " ", summary: "s" }, dataWith(null)) ?? "",
    /begin_issue_set needs a title/,
  );
  assert.match(
    check("planner_planning", BEGIN_ISSUE_SET, { epic: "m3", title: "M3", summary: "" }, dataWith(null)) ?? "",
    /begin_issue_set needs a summary/,
  );
  // A legal chunk is accepted.
  assert.equal(
    check("planner_planning", ADD_ISSUES, { issues: [issue()] }, dataWith(setOf([]))),
    null,
  );
});

test("the issue-set rules: a duplicate id, a blank field, an unknown dependency, a self-dependency, a cycle and the size limit are all refused", () => {
  const one = setOf([issue({ labels: ["store"] })]);
  // No issues at all.
  assert.equal(checkNewIssues(one, [], ADD_ISSUES).ok, false);
  assert.match(
    (checkNewIssues(one, [], ADD_ISSUES) as { reason: string }).reason,
    /add_issues needs at least one issue in `issues`/,
  );
  // A duplicate id: against the set and inside the chunk.
  assert.match(
    (checkNewIssues(one, [issue()], ADD_ISSUES) as { reason: string }).reason,
    /the issue set already has an issue with the id "i1": issue ids must be unique in a set\./,
  );
  assert.match(
    (checkNewIssues(one, [issue({ id: "i2" }), issue({ id: "i2" })], ADD_ISSUES) as { reason: string }).reason,
    /add_issues names the issue id "i2" twice/,
  );
  // A missing id, an unusable id, a blank title, description and criterion.
  assert.match(
    (checkNewIssues(one, [issue({ id: "" })], ADD_ISSUES) as { reason: string }).reason,
    /add_issues's issue 1 has no id/,
  );
  assert.match(
    (checkNewIssues(one, [issue({ id: "no spaces" })], ADD_ISSUES) as { reason: string }).reason,
    /an issue id is letters, digits, dashes and underscores/,
  );
  assert.match(
    (checkNewIssues(one, [issue({ id: "i2", title: " " })], ADD_ISSUES) as { reason: string }).reason,
    /issue "i2" has no title/,
  );
  assert.match(
    (checkNewIssues(one, [issue({ id: "i2", description: "" })], ADD_ISSUES) as { reason: string }).reason,
    /issue "i2" has no description/,
  );
  assert.match(
    (checkNewIssues(one, [issue({ id: "i2", acceptanceCriteria: [] })], ADD_ISSUES) as { reason: string }).reason,
    /issue "i2" has no acceptance criteria/,
  );
  assert.match(
    (checkNewIssues(one, [issue({ id: "i2", acceptanceCriteria: ["ok", " "] })], ADD_ISSUES) as { reason: string }).reason,
    /acceptance criterion 2 of issue "i2" is empty/,
  );
  // Labels that are not labels.
  assert.match(
    (checkNewIssues(one, [issue({ id: "i2", labels: ["-bad"] })], ADD_ISSUES) as { reason: string }).reason,
    /issue "i2" has the label "-bad"/,
  );
  // An unknown dependency, and a dependency on itself.
  assert.match(
    (checkNewIssues(one, [issue({ id: "i2", dependsOn: ["i9"] })], ADD_ISSUES) as { reason: string }).reason,
    /issue "i2" is blocked by "i9", which is not an issue of the set/,
  );
  assert.match(
    (checkNewIssues(one, [issue({ id: "i2", dependsOn: ["i2"] })], ADD_ISSUES) as { reason: string }).reason,
    /issue "i2" depends on itself/,
  );
  // A direct cycle inside one chunk, and an indirect one across a chunk and the set.
  const direct = checkNewIssues(one, [
    issue({ id: "i2", dependsOn: ["i3"] }),
    issue({ id: "i3", dependsOn: ["i2"] }),
  ], ADD_ISSUES);
  assert.equal(direct.ok, false);
  assert.match((direct as { reason: string }).reason, /impossible to create in dependency order/);
  assert.match((direct as { reason: string }).reason, /issues "i2", "i3" are blocked by each other \(i2 is blocked by i3 is blocked by i2\)/);
  // A chain across the set and the chunk is not a cycle: i2 is blocked by i3,
  // which is blocked by i1, which the set already holds.
  const chain = checkNewIssues(one, [
    issue({ id: "i2", dependsOn: ["i3"] }),
    issue({ id: "i3", dependsOn: ["i1"] }),
  ], ADD_ISSUES);
  if (!chain.ok) throw new Error(`the chain should be accepted, not refused: ${chain.reason}`);
  const chainIssues: IssueSetIssue[] = [
    ...(one.issues as IssueSetIssue[]),
    ...chain.issues.map((added) => ({ ...added, created: null })),
  ];
  const chainOrder = dependencyOrder(chainIssues);
  assert.equal(chainOrder.ok, true);
  assert.deepEqual(
    (chainOrder as { order: IssueSetIssue[] }).order.map((entry) => entry.id),
    ["i1", "i3", "i2"],
  );
  // An indirect cycle: the set's own issue waits for the issue this chunk would
  // add, and the new issue waits for it.
  const cyc = setOf([issue({ id: "i1", dependsOn: ["i3"] })]);
  const across = checkNewIssues(cyc, [issue({ id: "i3", dependsOn: ["i1"] })], ADD_ISSUES);
  assert.equal(across.ok, false);
  assert.match((across as { reason: string }).reason, /issues "i1", "i3" are blocked by each other \(i1 is blocked by i3 is blocked by i1\)/);

  // The size limit: MAX_ISSUES issues, and one more.
  const many = Array.from({ length: MAX_ISSUES }, (_, index) => `x${index + 1}`);
  const full = setOf(many.map((id) => issue({ id })));
  assert.match(
    (checkNewIssues(full, [issue({ id: "one-more" })], ADD_ISSUES) as { reason: string }).reason,
    new RegExp(`an issue set holds at most ${MAX_ISSUES} issues, and this would make it ${MAX_ISSUES + 1}`),
  );
  const almost = setOf(many.slice(0, MAX_ISSUES - 1).map((id) => issue({ id })));
  assert.equal(checkNewIssues(almost, [issue({ id: "one-more" })], ADD_ISSUES).ok, true, "the last one fits");
});

test("dependencyOrder puts every blocker before the issues it blocks, keeps the planner's order otherwise, and names a cycle", () => {
  // Added in the order i3, i2, i1 — created in the order i1, i2, i3.
  const issues = [
    issue({ id: "i3", dependsOn: ["i2"] }),
    issue({ id: "i2", dependsOn: ["i1"] }),
    issue({ id: "i1" }),
  ];
  const ordered = dependencyOrder(issues);
  assert.equal(ordered.ok, true);
  assert.deepEqual(
    (ordered as { order: IssueSetIssue[] }).order.map((entry) => entry.id),
    ["i1", "i2", "i3"],
  );
  // Independent issues keep the order they were added in.
  const flat = dependencyOrder(["a", "b", "c"].map((id) => issue({ id })));
  assert.deepEqual(
    (flat as { order: IssueSetIssue[] }).order.map((entry) => entry.id),
    ["a", "b", "c"],
  );
  // A blocker that was added later still comes first.
  const later = dependencyOrder([issue({ id: "a", dependsOn: ["z"] }), issue({ id: "z" })]);
  assert.deepEqual(
    (later as { order: IssueSetIssue[] }).order.map((entry) => entry.id),
    ["z", "a"],
  );
  const cycle = dependencyOrder([
    issue({ id: "a", dependsOn: ["b"] }),
    issue({ id: "b", dependsOn: ["c"] }),
    issue({ id: "c", dependsOn: ["a"] }),
  ]);
  assert.equal(cycle.ok, false);
  assert.match((cycle as { reason: string }).reason, /are blocked by each other/);
  assert.match((cycle as { reason: string }).reason, /issues "a", "b", "c" are blocked by each other \(a is blocked by b is blocked by c is blocked by a\)/);
});

test("the reviewer's verdicts: the version it approves must be the one that stands", () => {
  const inReview = dataWith(setOf([issue()], "in_review", 2));
  assert.equal(
    check("reviewer_issue_review", APPROVE_ISSUE_SET, { version: 2, feedback: "good" }, inReview),
    null,
  );
  assert.equal(
    check("reviewer_issue_review", APPROVE_ISSUE_SET, { version: 1, feedback: "good" }, inReview),
    "the issue set is version 2, and you named version 1: approve the version you read, or ask for changes with " +
      "request_issue_changes.",
  );
  assert.match(
    check("reviewer_issue_review", APPROVE_ISSUE_SET, { version: "2", feedback: "good" }, inReview) ?? "",
    /approve_issue_set needs the version of the issue set you approve \(it is version 2\)/,
  );
  assert.match(
    check("reviewer_issue_review", APPROVE_ISSUE_SET, { version: 2, feedback: " " }, inReview) ?? "",
    /approve_issue_set needs feedback/,
  );
  assert.match(
    check("reviewer_issue_review", REQUEST_ISSUE_CHANGES, { feedback: "no", required: [] }, inReview) ?? "",
    /request_issue_changes needs at least one required change/,
  );
  assert.match(
    check("reviewer_issue_review", APPROVE_ISSUE_SET, { version: 1, feedback: "good" }, dataWith(setOf([], "draft"))) ?? "",
    /the issue set is not waiting for your decision \(it is draft\)/,
  );
  assert.equal(
    check("reviewer_issue_review", APPROVE_ISSUE_SET, { version: 1, feedback: "good" }, dataWith(null)),
    "there is no issue set to review: the planner has not submitted one.",
  );
});

test("the creation phase refuses a report that leaves an issue out, names an unknown one, or comes before an approval", () => {
  const issues = [issue({ id: "i1" }), issue({ id: "i2", dependsOn: ["i1"] })];
  const approved = dataWith(setOf(issues, "approved", 2), { approvedVersion: 2 });
  assert.equal(
    check("planner_creating", ISSUES_CREATED, { issues: [{ id: "i1", number: 1 }, { id: "i2", number: 2 }] }, approved),
    null,
  );
  assert.equal(
    check(
      "planner_creating",
      ISSUES_CREATED,
      { issues: [{ id: "i1", number: 1 }] },
      approved,
    ),
    'issues_created does not name the issue "i2": report the number of every issue of the approved set (i1, i2).',
  );
  assert.match(
    check("planner_creating", ISSUES_CREATED, { issues: [{ id: "i1", number: 1 }, { id: "i9", number: 2 }] }, approved) ?? "",
    /there is no issue "i9" in the issue set: it has i1, i2\./,
  );
  assert.match(
    check(
      "planner_creating",
      ISSUES_CREATED,
      { issues: [{ id: "i1", number: 1 }, { id: "i2", number: 0 }] },
      approved,
    ) ?? "",
    /issue "i2" has no number: give the number GitHub gave it/,
  );
  assert.match(
    check(
      "planner_creating",
      ISSUES_CREATED,
      { issues: [{ id: "i1", number: 1 }, { id: "i1", number: 2 }] },
      approved,
    ) ?? "",
    /issues_created names the issue "i1" twice/,
  );
  // A set that was sent back is not approved: nothing may be created.
  assert.equal(
    check(
      "planner_creating",
      ISSUES_CREATED,
      { issues: [{ id: "i1", number: 1 }, { id: "i2", number: 2 }] },
      dataWith(setOf(issues, "changes_requested", 2), { approvedVersion: 2 }),
    ),
    "there is no approved issue set: nothing is created on GitHub until the reviewer approves the version that stands.",
  );
  assert.match(
    check(
      "planner_creating",
      ISSUES_CREATED,
      { issues: [{ id: "i1", number: 1 }, { id: "i2", number: 2 }] },
      dataWith(setOf(issues, "approved", 3), { approvedVersion: 2 }),
    ) ?? "",
    /there is no approved issue set/,
  );
});

// ---------------------------------------------------------------------------
// The issue set's model and the creation recipe
// ---------------------------------------------------------------------------

test("the epic label scheme, the issue body and the creation commands are pinned", () => {
  assert.deepEqual(epicLabelsFor("m3-github"), [EPIC_LABEL, "epic/m3-github"]);
  const set = setOf(
    [issue({ id: "i1", labels: ["store"] }), issue({ id: "i2", labels: ["store", "epic"], dependsOn: ["i1"] })],
    "approved",
    2,
  );
  assert.deepEqual(labelsOf(set, set.issues[1] as IssueSetIssue), ["epic", "epic/m3-github", "store"]);

  // The reviewer's Markdown: the set, its labels, each issue in dependency
  // order with its criteria and the issues that block it.
  const rendered = renderIssueSet(set);
  assert.match(rendered, /^### Issue set: M3: GitHub — version 2, approved/);
  assert.match(rendered, /Epic labels: `epic`, `epic\/m3-github`/);
  assert.match(rendered, /#### i1 — Add the layered store\nLabels: epic, epic\/m3-github, store/);
  assert.match(rendered, /Acceptance criteria:\n- a Layer is written once/);
  assert.ok(rendered.indexOf("#### i1") < rendered.indexOf("#### i2"), "the blocker is listed first");

  // The GitHub body: the description, the criteria as a checklist, the
  // blockers by title and the epic.
  assert.equal(
    renderIssueBody(set, set.issues[1] as IssueSetIssue),
    [
      "Build the Layer store.",
      "",
      "## Acceptance criteria",
      "",
      "- [ ] a Layer is written once",
      "",
      "## Blocked by",
      "",
      "- Add the layered store",
      "",
      "---",
      "",
      "Epic: `epic/m3-github` — M3: GitHub",
    ].join("\n"),
  );

  // The recipe: the labels of the issue, the body in a here-document, and the
  // number taken from the URL `gh issue create` prints.
  const steps = recipeSteps(set);
  assert.deepEqual(
    steps.map((step) => `${step.position}:${step.issue.id}:${step.blockers.map((b) => b.position).join(",")}`),
    ["1:i1:", "2:i2:1"],
  );
  const created = createIssueCommand(set, steps[0] as (typeof steps)[number]);
  assert.match(created, /^gh issue create --repo "\$repo" \\\n {2}--title 'Add the layered store' --label 'epic' --label 'epic\/m3-github' --label 'store' \\\n {2}--body-file - <<'PAT_A_MAT_ISSUE_BODY'/);
  assert.ok(created.endsWith("\nPAT_A_MAT_ISSUE_BODY"), "the here-document is closed");

  // The creation opening: dependency order, the epic labels, the blocker's
  // issue id and the report the planner ends with.
  const message = issueCreationMessage(set);
  assert.match(message, /The reviewer approved issue set version 2: 2 issue\(s\) for the epic "M3: GitHub"/);
  assert.match(message, /Nothing has been created on GitHub yet/);
  assert.match(message, /repo=\$\(gh repo view --json nameWithOwner --jq \.nameWithOwner\)/);
  assert.match(message, /gh label create 'epic' --force --repo "\$repo"/);
  assert.match(message, /gh label create 'epic\/m3-github' --force --repo "\$repo"/);
  assert.match(message, /gh api "repos\/\$repo\/issues\/<number of #1 i1>" --jq \.id/);
  assert.match(
    message,
    /gh api "repos\/\$repo\/issues\/<number of #2 i2>\/dependencies\/blocked_by" \\\n {2}-X POST -F issue_id="\$blocker"/,
  );
  assert.match(message, /Call issues_created with each issue's id and the number GitHub gave it/);
  assert.match(message, /"id": "i1"[\s\S]*"number": 1/);
  assert.ok(message.indexOf("### 1 of 2 — i1") < message.indexOf("### 2 of 2 — i2"), "dependency order");

  // The task message names the doctrine and the gate.
  const task = issueSetTaskMessage("the goal");
  assert.match(task, /^## Task\nthe goal/);
  assert.match(task, /tracer-bullet slice/);
  assert.match(task, /Nothing is created on GitHub until the reviewer approves it/);
});

test("the planner Workflow is registered, and the definition validator accepts it", () => {
  assert.doesNotThrow(() => validateWorkflowDefinition(PLANNER_DEFINITION));
  assert.ok(WORKFLOW_NAMES.includes(PLANNER_WORKFLOW));
  assert.ok(BUILTIN_WORKFLOWS.some((workflow) => workflow.name === PLANNER_WORKFLOW));
  const registry = new WorkflowRegistry();
  assert.ok(registry.names().includes(PLANNER_WORKFLOW));
  const info = registry.list().find((workflow) => workflow.name === PLANNER_WORKFLOW);
  assert.deepEqual(info?.slots, [
    { id: "planner", role: "planner", name: "Planner" },
    { id: "reviewer", role: "reviewer", name: "Reviewer" },
  ]);
  assert.deepEqual(info?.defaultBindings, { planner: "planner", reviewer: "reviewer" });
  // A Workflow whose `completed` state is not called `completed` is refused.
  const states: Record<string, unknown> = {};
  for (const [id, state] of Object.entries(PLANNER_DEFINITION.states)) {
    if (id !== "completed") states[id] = state;
  }
  states.finished = { kind: "terminal", outcome: "completed" };
  const misnamed = { ...PLANNER_DEFINITION, states } as unknown as WorkflowDefinition<PlannerData>;
  assert.throws(() => validateWorkflowDefinition(misnamed), /must be called `completed`/);
  // A new issue set starts empty and a draft.
  assert.deepEqual(newIssueSet("m3", "M3", "the milestone", 3), {
    version: 3,
    status: "draft",
    epic: "m3",
    title: "M3",
    summary: "the milestone",
    issues: [],
  });
});
