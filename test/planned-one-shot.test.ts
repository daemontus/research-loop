/**
 * The planned one-shot Workflow (ticket 19), without Podman or HTTP: the state
 * machine on the generic engine, driven through `runWorkflow` with a fake host.
 *
 * - a Plan submitted in three chunks (`begin_plan`, two `add_plan_tasks`
 *   calls, `submit_plan`), the reviewer's approval, two tasks completed with
 *   the reviewer approving each, one approved Plan amendment, and completion
 *   through the Final-approval state;
 * - the plan review's request-changes loop, a rejected amendment (the Plan is
 *   unchanged) and the auto-approved Final approval;
 * - every chunk refusal (a task before `begin_plan`, `submit_plan` with no
 *   tasks, `add_plan_tasks` after `submit_plan`, duplicate ids, malformed
 *   tasks, and the `MAX_PLAN_TASKS` boundary), every completion refusal
 *   (out of order, unknown, done, removed) and every amendment refusal
 *   (a finished task, an unknown task, a duplicate id, a modification that
 *   changes nothing);
 * - a recovery replay: the same phases, the same Plan, the same effects;
 * - the control-tool binder's corrections in the planned states;
 * - `renderPlan`'s Markdown, pinned;
 * - the registry and the definition validator (`completed` must be
 *   `completed`).
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Plan } from "../src/schema.ts";
import { bindControlTools, newControlState, offeredControlTools, type Handoff } from "../src/sessions/control-tools.ts";
import {
  nudgeMessage,
  runWorkflow,
  validateWorkflowDefinition,
  WorkflowDefinitionError,
  type PhaseRequest,
  type ReviewRejectionBlock,
  type WorkflowEngineHost,
} from "../src/workflows/engine.ts";
import {
  ADD_PLAN_TASKS,
  APPROVE_AMENDMENT,
  APPROVE_PLAN,
  APPROVE_TASK,
  BEGIN_PLAN,
  COMPLETE_TASK,
  PLANNED_ONE_SHOT_CONTROL_TOOLS,
  PLANNED_ONE_SHOT_DEFINITION,
  PLANNED_ONE_SHOT_WORKFLOW,
  PROPOSE_PLAN_AMENDMENT,
  REJECT_AMENDMENT,
  REQUEST_PLAN_CHANGES,
  REQUEST_TASK_CHANGES,
  SUBMIT_PLAN,
  type PlanAmendment,
  type PlannedOneShotData,
} from "../src/workflows/planned-one-shot.ts";
import {
  applyAmendment,
  MAX_PLAN_TASKS,
  renderPlan,
  type PlanOperation,
} from "../src/workflows/plan.ts";
import { BUILTIN_WORKFLOWS, WorkflowRegistry } from "../src/workflows/registry.ts";
import { DEFAULT_SESSION_LIMITS, WORKFLOW_NAMES } from "../src/schema.ts";
import type { AgentState, SkillProposal, WorkflowDefinition, WorkflowHost } from "../src/workflows/types.ts";

const T1 = {
  id: "t1",
  title: "Write notes.txt",
  description: "Create /sandbox/notes.txt with a first line.",
  acceptanceCriteria: ["notes.txt exists in /sandbox", "it starts with `line one`"],
};
const T2 = {
  id: "t2",
  title: "Extend notes.txt",
  description: "Append a second line to notes.txt.",
  acceptanceCriteria: ["notes.txt has a second line `line two`"],
};

interface Recorded {
  host: WorkflowEngineHost<unknown>;
  phases: PhaseRequest[];
  statuses: string[];
  logs: string[];
  effects: Array<{ effect: string; args: unknown[] }>;
  finalApprovals: Array<{ state: string; result: unknown }>;
  plans: Array<Plan | null>;
  blocks: ReviewRejectionBlock[];
}

/** A fake host: scripted handoffs per (state, slot, round), and every effect recorded. */
function fakeHost(options: {
  handoffs: Record<string, Handoff>;
  prompt?: string;
  autoApproveFinal?: boolean;
}): Recorded {
  const phases: PhaseRequest[] = [];
  const statuses: string[] = [];
  const logs: string[] = [];
  const effects: Array<{ effect: string; args: unknown[] }> = [];
  const finalApprovals: Array<{ state: string; result: unknown }> = [];
  const plans: Array<Plan | null> = [];
  const blocks: ReviewRejectionBlock[] = [];
  let checkpoints = 0;
  const host: WorkflowEngineHost<unknown> = {
    prompt: options.prompt ?? "the prompt",
    autoApproveFinal: options.autoApproveFinal === true,
    subagentId: null,
    blockForReviewRejectionLimit: (detail) => {
      blocks.push(detail);
    },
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
      limits: DEFAULT_SESSION_LIMITS,
      log: (line) => {
        logs.push(line);
      },
      checkpoint: async (slot, checkpointOptions) => {
        effects.push({ effect: "checkpoint", args: [slot, checkpointOptions] });
        checkpoints += 1;
        return { id: `L${String(checkpoints).padStart(4, "0")}` };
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
      validateSkillProposal: (params) => {
        effects.push({ effect: "validateSkillProposal", args: [params] });
        return null;
      },
      validateSubagentProposal: () => null,
      runSubagents: async () => {
        throw new Error("this test's fake host has no Subagents");
      },
      startSubagents: () => {
        throw new Error("this test's fake host has no Subagents");
      },
      subagentOutcomes: () => [],
      runSubagent: async () => {
        throw new Error("this test's fake host has no Subagents");
      },
      runningSubagents: () => [],
      savePlan: async (plan) => {
        effects.push({ effect: "savePlan", args: [plan === null ? null : plan.status] });
        // A snapshot: the Workflow mutates its own data as it goes.
        plans.push(plan === null ? null : (JSON.parse(JSON.stringify(plan)) as Plan));
      },
      issue: null,
      saveIssueSet: async () => {},
      epic: { graph: () => null, validateStart: () => null, bindingOf: () => null },
    },
  };
  return { host, phases, statuses, logs, effects, finalApprovals, plans, blocks };
}

function handoff(tool: string, params: Record<string, unknown>): Handoff {
  return { tool, params, at: "2026-01-01T00:00:00.000Z" };
}

/** The handoffs of the whole happy path: three chunks, approval, two tasks, one amendment. */
function happyPathHandoffs(): Record<string, Handoff> {
  return {
    "worker_planning:worker:1": handoff(BEGIN_PLAN, { title: "Ship the notes", summary: "Write notes, then extend them." }),
    "worker_planning:worker:2": handoff(ADD_PLAN_TASKS, { tasks: [T1] }),
    "worker_planning:worker:3": handoff(ADD_PLAN_TASKS, { tasks: [T2] }),
    "worker_planning:worker:4": handoff(SUBMIT_PLAN, { note: "two tasks" }),
    "reviewer_plan_review:reviewer:1": handoff(APPROVE_PLAN, { feedback: "the Plan is clear" }),
    "worker_task:worker:1": handoff(COMPLETE_TASK, {
      taskId: "t1",
      summary: "Created notes.txt",
      report: "Wrote /sandbox/notes.txt.",
      artifacts: ["notes.txt"],
    }),
    "reviewer_task_review:reviewer:1": handoff(APPROVE_TASK, {
      taskId: "t1",
      feedback: "line one is there",
      verification: ["read notes.txt"],
    }),
    "worker_task:worker:2": handoff(PROPOSE_PLAN_AMENDMENT, {
      reason: "the second line needs a check",
      operations: [
        {
          op: "modify",
          taskId: "t2",
          description: "Append a second line and check the file's two lines.",
          acceptanceCriteria: ["notes.txt has a second line `line two`", "the file has two lines"],
        },
      ],
    }),
    "reviewer_amendment_review:reviewer:1": handoff(APPROVE_AMENDMENT, { note: "good idea" }),
    "worker_task:worker:3": handoff(COMPLETE_TASK, {
      taskId: "t2",
      summary: "Extended notes.txt",
      report: "Appended line two and checked the file.",
      artifacts: ["notes.txt"],
    }),
    "reviewer_task_review:reviewer:2": handoff(APPROVE_TASK, { taskId: "t2", feedback: "both lines are there" }),
  };
}

test("the planned one-shot Workflow: a Plan in three chunks, approval, two tasks, one amendment, completion", async () => {
  const recorded = fakeHost({ prompt: "write and extend notes.txt", handoffs: happyPathHandoffs() });
  const result = await runWorkflow(PLANNED_ONE_SHOT_DEFINITION as WorkflowDefinition<unknown>, recorded.host);
  assert.equal(result.outcome, "completed");
  assert.equal(result.state, "completed");
  assert.equal(result.log, "completed");

  // Every visit of the state machine, with its Slot, its purpose, its round
  // and the view it acted in.
  assert.deepEqual(
    recorded.phases.map((phase) => `${phase.state}:${phase.slot}:${phase.purpose}:${phase.round}`),
    [
      "worker_planning:worker:plan:1",
      "worker_planning:worker:plan:2",
      "worker_planning:worker:plan:3",
      "worker_planning:worker:plan:4",
      "reviewer_plan_review:reviewer:plan-review:1",
      "worker_task:worker:task:1",
      "reviewer_task_review:reviewer:task-review:1",
      "worker_task:worker:task:2",
      "reviewer_amendment_review:reviewer:amendment-review:1",
      "worker_task:worker:task:3",
      "reviewer_task_review:reviewer:task-review:2",
    ],
  );
  assert.deepEqual(
    recorded.phases.map((phase) => phase.legal.length),
    [3, 3, 3, 3, 2, 2, 2, 2, 2, 2, 2],
  );
  // The worker's Plan phase and its task phase act in its persistent Overlay
  // (no view request); the Plan review and the amendment review are throw-away
  // views; every task review is a fresh Review view on that task's Checkpoint
  // beside the reviewer's Notes.
  assert.deepEqual(
    recorded.phases.map((phase) => phase.view),
    [
      null,
      null,
      null,
      null,
      { kind: "scratch", id: "planreview", label: "plan review" },
      null,
      { kind: "review", checkpoint: "L0001", notes: "reviewer" },
      null,
      { kind: "scratch", id: "amendmentreview", label: "amendment review" },
      null,
      { kind: "review", checkpoint: "L0002", notes: "reviewer" },
    ],
  );

  // The openings: the first asks for a Plan; the second and third show the
  // Plan so far; the reviewer gets the Plan as Markdown.
  assert.match(recorded.phases[0]?.text ?? "", /^## Task\nwrite and extend notes\.txt/);
  assert.match(recorded.phases[0]?.text ?? "", /Call begin_plan/);
  assert.match(recorded.phases[1]?.text ?? "", /The Plan so far:/);
  assert.match(recorded.phases[1]?.text ?? "", /### Plan: Ship the notes \(version 1, draft\)/);
  assert.match(recorded.phases[1]?.text ?? "", /No tasks yet\./);
  assert.match(recorded.phases[2]?.text ?? "", /1\. t1 — Write notes\.txt \[pending\]/);
  assert.match(recorded.phases[3]?.text ?? "", /2\. t2 — Extend notes\.txt \[pending\]/);
  assert.match(recorded.phases[3]?.text ?? "", /Add more tasks with add_plan_tasks, or finish with submit_plan/);
  assert.match(recorded.phases[4]?.text ?? "", /## The Plan \(round 1\)/);
  assert.match(recorded.phases[5]?.text ?? "", /The reviewer approved your Plan\./);
  assert.match(recorded.phases[5]?.text ?? "", /## Task t1 — Write notes\.txt/);
  assert.match(recorded.phases[6]?.text ?? "", /## Task under review: t1 — Write notes\.txt \(round 1\)/);
  assert.match(recorded.phases[6]?.text ?? "", /- Summary: Created notes\.txt/);
  assert.match(recorded.phases[6]?.text ?? "", /- Artifacts: notes\.txt/);
  assert.match(recorded.phases[7]?.text ?? "", /You are on the next task of the Plan\./);
  assert.match(recorded.phases[7]?.text ?? "", /## Task t2 — Extend notes\.txt/);
  assert.match(recorded.phases[8]?.text ?? "", /## A Plan amendment \(round 1\)/);
  assert.match(recorded.phases[8]?.text ?? "", /- Why: the second line needs a check/);
  assert.match(recorded.phases[8]?.text ?? "", /- modify t2: description → Append a second line and check the file's two lines\./);
  assert.match(recorded.phases[8]?.text ?? "", /## The Plan if you approve/);
  assert.match(recorded.phases[9]?.text ?? "", /The reviewer approved your Plan amendment: the second line needs a check\./);
  assert.match(recorded.phases[9]?.text ?? "", /### Plan: Ship the notes \(version 2, approved\)/);
  assert.match(recorded.phases[10]?.text ?? "", /## Task under review: t2 — Extend notes\.txt \(round 1\)/, "the round is the task's own round");
  assert.match(recorded.phases[10]?.text ?? "", /- the file has two lines/, "the amended acceptance criteria are reviewed");

  // The effects, in order: two keyed Checkpoints (one per completion), then at
  // the end the Notes go and the worker's Overlay is integrated fast-forward.
  assert.deepEqual(
    recorded.effects.map((entry) => [entry.effect, ...entry.args]),
    [
      ["savePlan", "draft"],
      ["savePlan", "draft"],
      ["savePlan", "draft"],
      ["savePlan", "in_review"],
      ["savePlan", "approved"],
      ["checkpoint", "worker", { key: "task:1:t1", label: "task t1 round 1" }],
      ["savePlan", "approved"],
      ["savePlan", "approved"],
      ["checkpoint", "worker", { key: "task:2:t2", label: "task t2 round 2" }],
      ["savePlan", "approved"],
      ["deleteNotes", "reviewer"],
      ["integrate", "worker"],
    ],
  );

  // The Final-approval state waits, with the last approved task's submission
  // as the accepted result.
  assert.deepEqual(recorded.statuses, ["awaiting_final_approval"]);
  assert.deepEqual(recorded.finalApprovals, [
    {
      state: "awaiting_final_approval",
      result: {
        summary: "Extended notes.txt",
        report: "Appended line two and checked the file.",
        artifacts: ["notes.txt"],
      },
    },
  ]);
  assert.deepEqual(recorded.logs, [
    "the worker began a Plan: Ship the notes",
    "the worker added or replaced 1 task(s) of the Plan (now 1: t1)",
    "the worker added or replaced 1 task(s) of the Plan (now 2: t1, t2)",
    "the worker submitted the Plan (2 tasks)",
    "the reviewer approved the Plan (2 tasks: t1, t2; the worker starts on t1)",
    "the worker completed task t1; froze Checkpoint L0001",
    "the reviewer approved task t1; the worker moves on to t2",
    "the worker proposed a Plan amendment: the second line needs a check (modify t2: description → Append a second " +
      "line and check the file's two lines.; acceptance criteria → notes.txt has a second line `line two`; the file " +
      "has two lines)",
    "the reviewer approved the Plan amendment (modify t2: description → Append a second line and check the file's " +
      "two lines.; acceptance criteria → notes.txt has a second line `line two`; the file has two lines); the Plan " +
      "is now version 2, the worker is on t2",
    "the worker completed task t2; froze Checkpoint L0002",
    "the reviewer approved task t2",
    "awaiting Final approval",
  ]);

  // The Plan the Workflow ended with: approved, version 2, one task done, the
  // other done after the amendment changed it.
  const data = result.data as PlannedOneShotData;
  assert.deepEqual(data.plan, {
    version: 2,
    status: "approved",
    title: "Ship the notes",
    summary: "Write notes, then extend them.",
    tasks: [
      { ...T1, status: "done" },
      {
        id: "t2",
        title: "Extend notes.txt",
        description: "Append a second line and check the file's two lines.",
        acceptanceCriteria: ["notes.txt has a second line `line two`", "the file has two lines"],
        status: "done",
      },
    ],
  });
  // The Session's Plan was saved on the way: the last save is the final Plan.
  assert.deepEqual(recorded.plans.at(-1), data.plan);
});

test("the planned one-shot Workflow completes at once when Final approval is auto-approved", async () => {
  const recorded = fakeHost({ autoApproveFinal: true, handoffs: happyPathHandoffs() });
  const result = await runWorkflow(PLANNED_ONE_SHOT_DEFINITION as WorkflowDefinition<unknown>, recorded.host);
  assert.equal(result.outcome, "completed");
  assert.equal(result.log, "completed (Final approval auto-approved by the launch flag)");
  assert.deepEqual(recorded.statuses, [], "no Final approval wait");
  assert.equal(recorded.finalApprovals.length, 0);
});

test("the plan review's request-changes loop: the Plan stays editable and the worker submits it again", async () => {
  const recorded = fakeHost({
    handoffs: {
      "worker_planning:worker:1": handoff(BEGIN_PLAN, { title: "Ship the notes", summary: "One task." }),
      "worker_planning:worker:2": handoff(ADD_PLAN_TASKS, { tasks: [T1] }),
      "worker_planning:worker:3": handoff(SUBMIT_PLAN, {}),
      "reviewer_plan_review:reviewer:1": handoff(REQUEST_PLAN_CHANGES, {
        feedback: "the notes must be extended too",
        required: ["add a task that appends a second line"],
      }),
      "worker_planning:worker:4": handoff(ADD_PLAN_TASKS, { tasks: [T2] }),
      "worker_planning:worker:5": handoff(SUBMIT_PLAN, {}),
      "reviewer_plan_review:reviewer:2": handoff(APPROVE_PLAN, { feedback: "now it covers the work" }),
      "worker_task:worker:1": handoff(COMPLETE_TASK, { taskId: "t1", summary: "s1", report: "r1" }),
      "reviewer_task_review:reviewer:1": handoff(APPROVE_TASK, { taskId: "t1", feedback: "ok" }),
      "worker_task:worker:2": handoff(COMPLETE_TASK, { taskId: "t2", summary: "s2", report: "r2" }),
      "reviewer_task_review:reviewer:2": handoff(APPROVE_TASK, { taskId: "t2", feedback: "ok" }),
    },
  });
  const result = await runWorkflow(PLANNED_ONE_SHOT_DEFINITION as WorkflowDefinition<unknown>, recorded.host);
  assert.equal(result.outcome, "completed");
  assert.deepEqual(
    recorded.phases.map((phase) => `${phase.state}:${phase.round}`),
    [
      "worker_planning:1",
      "worker_planning:2",
      "worker_planning:3",
      "reviewer_plan_review:1",
      "worker_planning:4",
      "worker_planning:5",
      "reviewer_plan_review:2",
      "worker_task:1",
      "reviewer_task_review:1",
      "worker_task:2",
      "reviewer_task_review:2",
    ],
  );
  // The message after a request for changes carries the feedback, the required
  // changes and the Plan as it stands.
  const revision = recorded.phases[4]?.text ?? "";
  assert.match(revision, /The reviewer requested changes to your Plan\./);
  assert.match(revision, /## Feedback\nthe notes must be extended too/);
  assert.match(revision, /## Required changes\n- add a task that appends a second line/);
  assert.match(revision, /### Plan: Ship the notes \(version 1, changes requested\)/);
  // The second review round says so, and the Plan was saved as
  // `changes_requested` then `in_review` again.
  assert.match(recorded.phases[6]?.text ?? "", /## The Plan \(round 2\)/);
  assert.deepEqual(
    recorded.plans.map((plan) => plan?.status),
    ["draft", "draft", "in_review", "changes_requested", "changes_requested", "in_review", "approved", "approved", "approved"],
  );
  const data = result.data as PlannedOneShotData;
  assert.deepEqual(
    data.plan?.tasks.map((task) => `${task.id}:${task.status}`),
    ["t1:done", "t2:done"],
  );
});

test("a rejected Plan amendment leaves the Plan unchanged, and the worker carries on", async () => {
  const recorded = fakeHost({
    handoffs: {
      "worker_planning:worker:1": handoff(BEGIN_PLAN, { title: "Ship the notes", summary: "Two tasks." }),
      "worker_planning:worker:2": handoff(ADD_PLAN_TASKS, { tasks: [T1, T2] }),
      "worker_planning:worker:3": handoff(SUBMIT_PLAN, {}),
      "reviewer_plan_review:reviewer:1": handoff(APPROVE_PLAN, { feedback: "fine" }),
      "worker_task:worker:1": handoff(PROPOSE_PLAN_AMENDMENT, {
        reason: "drop the second task",
        operations: [{ op: "remove", taskId: "t2" }],
      }),
      "reviewer_amendment_review:reviewer:1": handoff(REJECT_AMENDMENT, { reason: "both tasks are needed" }),
      "worker_task:worker:2": handoff(COMPLETE_TASK, { taskId: "t1", summary: "s1", report: "r1" }),
      "reviewer_task_review:reviewer:1": handoff(APPROVE_TASK, { taskId: "t1", feedback: "ok" }),
      "worker_task:worker:3": handoff(COMPLETE_TASK, { taskId: "t2", summary: "s2", report: "r2" }),
      "reviewer_task_review:reviewer:2": handoff(APPROVE_TASK, { taskId: "t2", feedback: "ok" }),
    },
  });
  const result = await runWorkflow(PLANNED_ONE_SHOT_DEFINITION as WorkflowDefinition<unknown>, recorded.host);
  assert.equal(result.outcome, "completed");
  const data = result.data as PlannedOneShotData;
  assert.equal(data.plan?.version, 1, "a rejected amendment does not change the Plan's version");
  assert.deepEqual(
    data.plan?.tasks.map((task) => `${task.id}:${task.status}`),
    ["t1:done", "t2:done"],
  );
  // The worker was told why, and the task it was on was unchanged.
  const afterRejection = recorded.phases[6]?.text ?? "";
  assert.match(afterRejection, /The reviewer rejected your Plan amendment: both tasks are needed\. The Plan is unchanged\./);
  assert.match(afterRejection, /## Task t1 — Write notes\.txt/);
});

test("the reviewer's request for changes on a task gives the worker another round on the same task", async () => {
  const recorded = fakeHost({
    handoffs: {
      "worker_planning:worker:1": handoff(BEGIN_PLAN, { title: "Ship the notes", summary: "One task." }),
      "worker_planning:worker:2": handoff(ADD_PLAN_TASKS, { tasks: [T1] }),
      "worker_planning:worker:3": handoff(SUBMIT_PLAN, {}),
      "reviewer_plan_review:reviewer:1": handoff(APPROVE_PLAN, { feedback: "fine" }),
      "worker_task:worker:1": handoff(COMPLETE_TASK, { taskId: "t1", summary: "s1", report: "r1" }),
      "reviewer_task_review:reviewer:1": handoff(REQUEST_TASK_CHANGES, {
        taskId: "t1",
        feedback: "the first line is wrong",
        required: ["start the file with `line one`"],
      }),
      "worker_task:worker:2": handoff(COMPLETE_TASK, { taskId: "t1", summary: "s2", report: "r2" }),
      "reviewer_task_review:reviewer:2": handoff(APPROVE_TASK, { taskId: "t1", feedback: "ok" }),
    },
  });
  const result = await runWorkflow(PLANNED_ONE_SHOT_DEFINITION as WorkflowDefinition<unknown>, recorded.host);
  assert.equal(result.outcome, "completed");
  assert.match(recorded.phases[6]?.text ?? "", /The reviewer requested changes to task t1\./);
  assert.match(recorded.phases[6]?.text ?? "", /## Required changes\n- start the file with `line one`/);
  assert.match(recorded.phases[6]?.text ?? "", /## Task t1 — Write notes\.txt/);
  // Two completions of the same task froze two keyed Checkpoints.
  assert.deepEqual(
    recorded.effects.filter((entry) => entry.effect === "checkpoint").map((entry) => entry.args[1]),
    [
      { key: "task:1:t1", label: "task t1 round 1" },
      { key: "task:2:t1", label: "task t1 round 2" },
    ],
  );
});

test("review rejections are counted per reviewed item, and start again when it is approved", async () => {
  const handoffs: Record<string, Handoff> = {
    "worker_planning:worker:1": handoff(BEGIN_PLAN, { title: "Ship", summary: "Two tasks." }),
    "worker_planning:worker:2": handoff(ADD_PLAN_TASKS, { tasks: [T1, T2] }),
  };
  const required = ["again"];
  let planning = 3;
  const planReview = (round: number, verdict: Handoff): void => {
    handoffs[`worker_planning:worker:${planning}`] = handoff(SUBMIT_PLAN, {});
    planning += 1;
    handoffs[`reviewer_plan_review:reviewer:${round}`] = verdict;
  };
  for (let round = 1; round <= 4; round += 1) planReview(round, handoff(REQUEST_PLAN_CHANGES, { feedback: "no", required }));
  planReview(5, handoff(APPROVE_PLAN, { feedback: "fine" }));
  let work = 0;
  let review = 0;
  const complete = (taskId: string, approved: boolean): void => {
    work += 1;
    review += 1;
    handoffs[`worker_task:worker:${work}`] = handoff(COMPLETE_TASK, { taskId, summary: "s", report: "r" });
    handoffs[`reviewer_task_review:reviewer:${review}`] = approved
      ? handoff(APPROVE_TASK, { taskId, feedback: "ok" })
      : handoff(REQUEST_TASK_CHANGES, { taskId, feedback: "no", required });
  };
  for (let round = 1; round <= 4; round += 1) complete("t1", false);
  complete("t1", true);
  // Five amendments, all turned down, each worded differently.
  for (let round = 1; round <= 5; round += 1) {
    work += 1;
    handoffs[`worker_task:worker:${work}`] = handoff(PROPOSE_PLAN_AMENDMENT, {
      reason: `reason ${round}`,
      operations: [{ op: "modify", taskId: "t2", title: `Title ${round}` }],
    });
    handoffs[`reviewer_amendment_review:reviewer:${round}`] = handoff(REJECT_AMENDMENT, { reason: "no" });
  }
  for (let round = 1; round <= 6; round += 1) complete("t2", false);
  complete("t2", true);

  const recorded = fakeHost({ handoffs, autoApproveFinal: true });
  const result = await runWorkflow(PLANNED_ONE_SHOT_DEFINITION as WorkflowDefinition<unknown>, recorded.host);
  assert.equal(result.outcome, "completed", "the Session's own run goes on once the Operator resumes it");
  // 4 on the Plan and 4 on t1 block nothing; the default limit is 5 per item.
  assert.deepEqual(recorded.blocks, [
    { item: "the Plan amendment during task t2", rejections: 5, total: 13, limit: 5, tool: REJECT_AMENDMENT },
    { item: "task t2", rejections: 5, total: 18, limit: 5, tool: REQUEST_TASK_CHANGES },
    { item: "task t2", rejections: 6, total: 19, limit: 5, tool: REQUEST_TASK_CHANGES },
  ]);
});

test("a task of a Plan sent back is replaced where it stands, without starting the Plan over", async () => {
  const handoffs: Record<string, Handoff> = {
    "worker_planning:worker:1": handoff(BEGIN_PLAN, { title: "Ship", summary: "Two tasks." }),
    "worker_planning:worker:2": handoff(ADD_PLAN_TASKS, { tasks: [T1, T2] }),
    "worker_planning:worker:3": handoff(SUBMIT_PLAN, {}),
    "reviewer_plan_review:reviewer:1": handoff(REQUEST_PLAN_CHANGES, { feedback: "vague", required: ["say more in t1"] }),
    "worker_planning:worker:4": handoff(ADD_PLAN_TASKS, {
      tasks: [{ ...T1, title: "Say more" }, { ...T2, id: "t3" }],
    }),
  };
  const recorded = fakeHost({ handoffs });
  await assert.rejects(runWorkflow(PLANNED_ONE_SHOT_DEFINITION as WorkflowDefinition<unknown>, recorded.host), /no handoff/);
  const plan = recorded.plans.at(-1);
  assert.deepEqual(plan?.tasks.map((task) => `${task.id} ${task.title} ${task.status}`), [
    "t1 Say more pending",
    `t2 ${T2.title} pending`,
    `t3 ${T2.title} pending`,
  ]);
});

test("a recovery replay asks for the same phases and rebuilds the same Plan", async () => {
  const handoffs = happyPathHandoffs();
  const first = fakeHost({ handoffs });
  const before = await runWorkflow(PLANNED_ONE_SHOT_DEFINITION as WorkflowDefinition<unknown>, first.host);
  // The restart: a fresh host answering every phase from the transcript it
  // already holds replays the same transitions.
  const second = fakeHost({ handoffs });
  const after = await runWorkflow(PLANNED_ONE_SHOT_DEFINITION as WorkflowDefinition<unknown>, second.host);
  assert.deepEqual(after.data, before.data, "the Plan is rebuilt from the transitions, not stored");
  assert.deepEqual(
    second.phases.map((phase) => `${phase.state}:${phase.slot}:${phase.round}`),
    first.phases.map((phase) => `${phase.state}:${phase.slot}:${phase.round}`),
  );
  assert.deepEqual(second.effects, first.effects, "the replay repeats the same idempotent effects");
  assert.deepEqual(
    second.plans.map((plan) => JSON.stringify(plan)),
    first.plans.map((plan) => JSON.stringify(plan)),
    "every Plan the replay saved is the one the first run saved",
  );
});

// ---------------------------------------------------------------------------
// The state's own validation: the reasons that become `Correction:` results
// ---------------------------------------------------------------------------

type AgentStateOf = AgentState<PlannedOneShotData>;

function stateOf(id: string): AgentStateOf {
  const state = PLANNED_ONE_SHOT_DEFINITION.states[id];
  assert.ok(state !== undefined && state.kind === "agent", `${id} is an agent state`);
  return state as AgentStateOf;
}

const hostOf = fakeHost({ handoffs: {} });

/** The state's own check of one control tool call. */
function check(stateId: string, tool: string, params: Record<string, unknown>, data: PlannedOneShotData): string | null {
  const state = stateOf(stateId);
  assert.equal(typeof state.validate, "function");
  return (state.validate as NonNullable<AgentStateOf["validate"]>)(tool, params, {
    data,
    prompt: "the prompt",
    host: hostOf.host.effects as WorkflowHost,
  });
}

function dataWith(plan: Plan | null): PlannedOneShotData {
  return {
    ...(PLANNED_ONE_SHOT_DEFINITION.initialData() as PlannedOneShotData),
    plan,
  };
}

function planOf(tasks: Array<{ id: string; status: Plan["tasks"][number]["status"] }>, status: Plan["status"] = "draft"): Plan {
  return {
    version: 1,
    status,
    title: "Ship the notes",
    summary: "Write notes, then extend them.",
    tasks: tasks.map((task, index) => ({
      id: task.id,
      title: task.id === "t1" ? T1.title : `Task ${task.id}`,
      description: `Description of ${task.id} (${index + 1}).`,
      acceptanceCriteria: [`${task.id} is done`],
      status: task.status,
    })),
  };
}

test("the Plan phase refuses illegal chunk moves with a reason, and changes nothing", () => {
  // add_plan_tasks before begin_plan.
  assert.equal(
    check("worker_planning", ADD_PLAN_TASKS, { tasks: [T1] }, dataWith(null)),
    "there is no Plan yet: call begin_plan before add_plan_tasks.",
  );
  // submit_plan before begin_plan.
  assert.equal(
    check("worker_planning", SUBMIT_PLAN, {}, dataWith(null)),
    "there is no Plan yet: call begin_plan before submit_plan.",
  );
  // submit_plan with an empty Plan.
  assert.equal(
    check("worker_planning", SUBMIT_PLAN, {}, dataWith(planOf([]))),
    "the Plan has no tasks yet: add at least one with add_plan_tasks before submit_plan.",
  );
  // add_plan_tasks after submit_plan, and a second submit_plan.
  const inReview = dataWith(planOf([{ id: "t1", status: "pending" }], "in_review"));
  assert.equal(
    check("worker_planning", ADD_PLAN_TASKS, { tasks: [T2] }, inReview),
    "the Plan was submitted and is with the reviewer: you cannot add tasks to it until the reviewer answers.",
  );
  assert.equal(
    check("worker_planning", SUBMIT_PLAN, {}, inReview),
    "the Plan was already submitted and is with the reviewer.",
  );
  // An approved Plan cannot be begun again.
  assert.equal(
    check("worker_planning", BEGIN_PLAN, { title: "x", summary: "y" }, dataWith(planOf([{ id: "t1", status: "done" }], "approved"))),
    "the Plan is approved: change it with propose_plan_amendment instead of begin_plan.",
  );

  // begin_plan's own fields.
  const draft = dataWith(planOf([]));
  assert.equal(check("worker_planning", BEGIN_PLAN, { title: "  ", summary: "s" }, draft), "begin_plan needs a title: one line saying what the Plan is for.");
  assert.equal(check("worker_planning", BEGIN_PLAN, { title: "t", summary: "" }, draft), "begin_plan needs a summary: a few lines saying what the Plan does.");
  assert.equal(check("worker_planning", BEGIN_PLAN, { title: "x".repeat(201), summary: "s" }, draft), "begin_plan has a title longer than 200 characters.");
  assert.equal(check("worker_planning", BEGIN_PLAN, { title: "Ship", summary: "Two tasks." }, draft), null);
});

test("a chunk of tasks is checked: ids, fields, duplicates and the task limit", () => {
  const draft = dataWith(planOf([{ id: "t1", status: "pending" }]));
  // No tasks at all.
  assert.equal(check("worker_planning", ADD_PLAN_TASKS, { tasks: [] }, draft), "add_plan_tasks needs at least one task.");
  // The id of a task of the Plan replaces it, which never outgrows the Plan;
  // the same id twice in one chunk is refused.
  const full = dataWith(planOf(Array.from({ length: 20 }, (_, index) => ({ id: `x${index}`, status: "pending" as const }))));
  assert.equal(check("worker_planning", ADD_PLAN_TASKS, { tasks: [{ ...T2, id: "x3" }] }, full), null);
  assert.equal(
    check("worker_planning", ADD_PLAN_TASKS, { tasks: [T2, { ...T2, title: "again" }] }, draft),
    'add_plan_tasks names the task id "t2" twice: task ids must be unique in a Plan.',
  );
  // Malformed tasks.
  assert.match(
    check("worker_planning", ADD_PLAN_TASKS, { tasks: [{ ...T2, id: "" }] }, draft) ?? "",
    /^task 1 has no id: give every task an id of letters, digits, dashes and underscores/,
  );
  assert.match(
    check("worker_planning", ADD_PLAN_TASKS, { tasks: [{ ...T2, id: "not an id" }] }, draft) ?? "",
    /^task "not an id" has an unusable id/,
  );
  assert.match(
    check("worker_planning", ADD_PLAN_TASKS, { tasks: [{ ...T2, id: "a".repeat(33) }] }, draft) ?? "",
    /^task "a{33}" has an unusable id/,
  );
  assert.equal(
    check("worker_planning", ADD_PLAN_TASKS, { tasks: [{ ...T2, title: " " }] }, draft),
    'task "t2" has no title: give it one line saying what the task is.',
  );
  assert.equal(
    check("worker_planning", ADD_PLAN_TASKS, { tasks: [{ ...T2, description: "" }] }, draft),
    'task "t2" has no description: say what the worker must do.',
  );
  assert.equal(
    check("worker_planning", ADD_PLAN_TASKS, { tasks: [{ ...T2, acceptanceCriteria: [] }] }, draft),
    'task "t2" has no acceptance criteria: give at least one line saying what must be true when the task is done.',
  );
  assert.equal(
    check("worker_planning", ADD_PLAN_TASKS, { tasks: [{ ...T2, acceptanceCriteria: ["ok", " "] }] }, draft),
    'task "t2" has an empty acceptance criterion.',
  );
  assert.match(
    check("worker_planning", ADD_PLAN_TASKS, { tasks: [{ ...T2, title: "x".repeat(201) }] }, draft) ?? "",
    /^task "t2" has a title longer than 200 characters\.$/,
  );
  // The limit: 20 tasks that are not done, counted across chunks; the 21st is
  // refused with the number it would make.
  const nineteen = Array.from({ length: MAX_PLAN_TASKS - 1 }, (_, index) => ({
    id: `x${index + 1}`,
    title: `Task ${index + 1}`,
    description: "Do the thing.",
    acceptanceCriteria: ["it is done"],
  }));
  const plan19 = dataWith(planOf(nineteen.map((task) => ({ id: task.id, status: "pending" as const }))));
  assert.equal(check("worker_planning", ADD_PLAN_TASKS, { tasks: [T2] }, plan19), null, "19 + 1 is fine");
  assert.equal(
    check("worker_planning", ADD_PLAN_TASKS, { tasks: [T2, { ...T2, id: "t3" }] }, plan19),
    `a Plan may hold at most ${MAX_PLAN_TASKS} tasks that are not done, and this would make it 21: finish a task first, or leave it out of the Plan.`,
  );
  // A done or removed task does not count towards the limit.
  const planWithDone = dataWith(planOf([{ id: "t1", status: "done" }, { id: "gone", status: "removed" }], "approved"));
  assert.equal(check("worker_planning", ADD_PLAN_TASKS, { tasks: [T2] }, planWithDone), null);
  // A valid chunk.
  assert.equal(check("worker_planning", ADD_PLAN_TASKS, { tasks: [T2] }, draft), null);
});

test("the Plan review's verdicts need a Plan in review and a real verdict", () => {
  const inReview = dataWith(planOf([{ id: "t1", status: "pending" }], "in_review"));
  assert.equal(check("reviewer_plan_review", APPROVE_PLAN, { feedback: "clear enough" }, inReview), null);
  assert.equal(check("reviewer_plan_review", APPROVE_PLAN, { feedback: " " }, inReview), "approve_plan needs feedback: say why the Plan is approved.");
  assert.equal(
    check("reviewer_plan_review", REQUEST_PLAN_CHANGES, { feedback: "no", required: ["add a task"] }, inReview),
    null,
  );
  assert.equal(
    check("reviewer_plan_review", REQUEST_PLAN_CHANGES, { feedback: "", required: ["add a task"] }, inReview),
    "request_plan_changes needs feedback: say what is wrong with the Plan.",
  );
  assert.equal(
    check("reviewer_plan_review", REQUEST_PLAN_CHANGES, { feedback: "no", required: [] }, inReview),
    "request_plan_changes needs at least one required change.",
  );
  assert.equal(
    check("reviewer_plan_review", APPROVE_PLAN, { feedback: "ok" }, dataWith(planOf([{ id: "t1", status: "pending" }], "draft"))),
    "the Plan is not waiting for your decision (it is draft).",
  );
  assert.equal(
    check("reviewer_plan_review", APPROVE_PLAN, { feedback: "ok" }, dataWith(null)),
    "there is no Plan to review: the worker has not submitted one.",
  );
});

test("completing a task out of order is refused, and only the task the worker is on may be completed", () => {
  const plan = planOf(
    [
      { id: "t1", status: "in_progress" },
      { id: "t2", status: "pending" },
      { id: "t3", status: "removed" },
    ],
    "approved",
  );
  const data = dataWith(plan);
  const complete = (taskId: string): string | null => check("worker_task", COMPLETE_TASK, { taskId }, data);
  // Out of order: t2 is pending and t1 is not done.
  assert.equal(
    complete("t2"),
    'task "t2" is not the task you are on: the Plan\'s tasks are carried out in order, and task "t1" is not done yet.',
  );
  assert.equal(complete(""), "complete_task needs the id of the task you are on.");
  assert.equal(complete("t9"), 'there is no task "t9" in the Plan.');
  assert.equal(complete("t3"), 'task "t3" was removed from the Plan.');
  assert.equal(complete("t1"), null, "the task the worker is on may be completed");

  // A done task cannot be completed again.
  const afterT1 = dataWith(planOf([{ id: "t1", status: "done" }, { id: "t2", status: "in_progress" }], "approved"));
  assert.equal(
    check("worker_task", COMPLETE_TASK, { taskId: "t1" }, afterT1),
    'task "t1" is already done.',
  );
  assert.equal(check("worker_task", COMPLETE_TASK, { taskId: "t2" }, afterT1), null);
});

test("a Plan amendment is checked: a finished task can never be changed, and the operations must make sense", () => {
  const data = dataWith(
    planOf(
      [
        { id: "t1", status: "done" },
        { id: "t2", status: "in_progress" },
        { id: "t3", status: "pending" },
        { id: "t4", status: "removed" },
      ],
      "approved",
    ),
  );
  const amend = (params: Record<string, unknown>): string | null =>
    check("worker_task", PROPOSE_PLAN_AMENDMENT, params, data);
  // A finished task: modify or remove, both refused.
  assert.equal(
    amend({ reason: "it needs another check", operations: [{ op: "modify", taskId: "t1", title: "New title" }] }),
    'task "t1" is done: a Plan amendment may not change or remove a finished task.',
  );
  assert.equal(
    amend({ reason: "drop it", operations: [{ op: "remove", taskId: "t1" }] }),
    'task "t1" is done: a Plan amendment may not change or remove a finished task.',
  );
  // A task that is not done may be modified or removed; a new task may be added.
  assert.equal(amend({ reason: "clearer", operations: [{ op: "modify", taskId: "t2", title: "Clearer title" }] }), null);
  assert.equal(
    amend({
      reason: "clearer",
      operations: [{ op: "modify", taskId: "t3", description: "Do it another way.", acceptanceCriteria: ["it works"] }],
    }),
    null,
  );
  assert.equal(amend({ reason: "not needed", operations: [{ op: "remove", taskId: "t3" }] }), null);
  assert.equal(amend({ reason: "one more", operations: [{ op: "add", ...T2, taskId: "t5" }] }), null);
  // Refusals.
  assert.equal(amend({ reason: " ", operations: [{ op: "remove", taskId: "t3" }] }), "propose_plan_amendment needs a reason: say why the Plan should change.");
  assert.equal(amend({ reason: "x", operations: [] }), "propose_plan_amendment needs at least one operation: add, remove or modify a task.");
  assert.equal(amend({ reason: "x", operations: [{ op: "remove" }] }), "operation 1 (remove) has no taskId: name the task it is about.");
  assert.equal(
    amend({ reason: "x", operations: [{ op: "remove", taskId: "t3" }, { op: "modify", taskId: "t3", title: "y" }] }),
    'the amendment names the task "t3" twice: give one operation per task.',
  );
  assert.equal(
    amend({ reason: "x", operations: [{ op: "add", ...T2, taskId: "t2" }] }),
    'the Plan already has a task with the id "t2": an added task needs a new id.',
  );
  assert.equal(
    amend({ reason: "x", operations: [{ op: "remove", taskId: "t9" }] }),
    'there is no task "t9" in the Plan.',
  );
  assert.equal(
    amend({ reason: "x", operations: [{ op: "remove", taskId: "t4" }] }),
    'task "t4" was already removed from the Plan.',
  );
  assert.equal(
    amend({ reason: "x", operations: [{ op: "modify", taskId: "t2" }] }),
    'modifying task "t2" changes nothing: give a title, a description or acceptance criteria (or remove it instead).',
  );
  assert.equal(
    amend({ reason: "x", operations: [{ op: "add", taskId: "t5", title: "No criteria", description: "d", acceptanceCriteria: [] }] }),
    'task "t5" has no acceptance criteria: give at least one line saying what must be true when the task is done.',
  );
  // The task limit counts the tasks an amendment adds.
  const many = Array.from({ length: MAX_PLAN_TASKS - 2 }, (_, index) => `x${index + 1}`);
  const crowded = dataWith(
    planOf([...many.map((id) => ({ id, status: "pending" as const })), { id: "t2", status: "in_progress" }], "approved"),
  );
  assert.equal(
    check("worker_task", PROPOSE_PLAN_AMENDMENT, {
      reason: "x",
      operations: [
        { op: "add", taskId: "n1", title: "a", description: "b", acceptanceCriteria: ["c"] },
        { op: "add", taskId: "n2", title: "a", description: "b", acceptanceCriteria: ["c"] },
      ],
    }, crowded),
    `a Plan may hold at most ${MAX_PLAN_TASKS} tasks that are not done, and this would make it 21: finish a task first, or leave it out of the amendment.`,
  );
  // An amendment is only legal once the Plan is approved.
  const draftData = dataWith(planOf([{ id: "t1", status: "pending" }], "draft"));
  assert.equal(
    check("worker_task", PROPOSE_PLAN_AMENDMENT, { reason: "x", operations: [{ op: "remove", taskId: "t1" }] }, draftData),
    "the Plan is not approved yet, so it cannot be amended.",
  );
});

test("the reviewer's verdicts on a task must name the task under review", () => {
  const data: PlannedOneShotData = { ...dataWith(planOf([{ id: "t1", status: "in_progress" }, { id: "t2", status: "pending" }], "approved")), reviewingTaskId: "t1" };
  const review = (tool: string, params: Record<string, unknown>): string | null =>
    check("reviewer_task_review", tool, params, data);
  assert.equal(review(APPROVE_TASK, { taskId: "t1", feedback: "ok" }), null);
  assert.equal(review(REQUEST_TASK_CHANGES, { taskId: "t1", feedback: "no", required: ["fix it"] }), null);
  assert.equal(review(APPROVE_TASK, { taskId: "t2", feedback: "ok" }), 'task "t2" is not the task under review: task "t1" is.');
  assert.equal(review(APPROVE_TASK, { taskId: "", feedback: "ok" }), 'approve_task needs the id of the task under review ("t1").');
  assert.equal(review(APPROVE_TASK, { taskId: "t1", feedback: " " }), "approve_task needs feedback: say why.");
  assert.equal(review(REQUEST_TASK_CHANGES, { taskId: "t1", feedback: "no", required: [] }), "request_task_changes needs at least one required change.");
  assert.equal(
    check("reviewer_task_review", APPROVE_TASK, { taskId: "t1", feedback: "ok" }, dataWith(planOf([{ id: "t1", status: "in_progress" }], "approved"))),
    "no task is under review.",
  );
});

test("the reviewer's verdict on an amendment: approve freely, reject with a reason", () => {
  const amendment: PlanAmendment = { reason: "one more", operations: [{ op: "add", ...T2, taskId: "t5" }] };
  const data: PlannedOneShotData = { ...dataWith(planOf([{ id: "t1", status: "in_progress" }], "approved")), amendment };
  assert.equal(check("reviewer_amendment_review", APPROVE_AMENDMENT, {}, data), null);
  assert.equal(check("reviewer_amendment_review", REJECT_AMENDMENT, { reason: "not needed" }, data), null);
  assert.equal(check("reviewer_amendment_review", REJECT_AMENDMENT, { reason: " " }, data), "reject_amendment needs a reason: say why the amendment is rejected.");
  assert.equal(
    check("reviewer_amendment_review", APPROVE_AMENDMENT, {}, dataWith(planOf([{ id: "t1", status: "in_progress" }], "approved"))),
    "there is no Plan amendment to decide.",
  );
});

test("applyAmendment applies add, remove and modify in order and bumps the Plan's version", () => {
  const plan = planOf([{ id: "t1", status: "done" }, { id: "t2", status: "in_progress" }], "approved");
  const operations: PlanOperation[] = [
    { op: "add", taskId: "t3", title: "Third", description: "Do the third thing.", acceptanceCriteria: ["it is done"] },
    { op: "modify", taskId: "t2", title: "Second, clearer" },
    { op: "remove", taskId: "t2" },
  ];
  const amended = applyAmendment(plan, operations);
  assert.equal(amended.version, 2);
  assert.deepEqual(
    amended.tasks.map((task) => `${task.id}:${task.title}:${task.status}`),
    ["t1:Write notes.txt:done", "t2:Second, clearer:removed", "t3:Third:pending"],
  );
  assert.equal(plan.version, 1, "the Plan it was applied to is not mutated");
  assert.deepEqual(plan.tasks.map((task) => task.status), ["done", "in_progress"]);
});

test("renderPlan renders a Plan as Markdown, and its output is pinned", () => {
  const plan: Plan = {
    version: 2,
    status: "approved",
    title: "Ship the notes",
    summary: "Write notes, then extend them.",
    tasks: [
      { ...T1, status: "done" },
      {
        id: "t2",
        title: "Extend notes.txt",
        description: "Append a second line.\nThen check the file.",
        acceptanceCriteria: ["notes.txt has a second line `line two`"],
        status: "in_progress",
      },
      { id: "t3", title: "Old task", description: "Not needed.", acceptanceCriteria: ["it was dropped"], status: "removed" },
    ],
  };
  assert.equal(
    renderPlan(plan),
    [
      "### Plan: Ship the notes (version 2, approved)",
      "",
      "Write notes, then extend them.",
      "",
      "1. t1 — Write notes.txt [done]",
      "   Description: Create /sandbox/notes.txt with a first line.",
      "   Acceptance criteria:",
      "   - notes.txt exists in /sandbox",
      "   - it starts with `line one`",
      "2. t2 — Extend notes.txt [in progress]",
      "   Description: Append a second line.",
      "     Then check the file.",
      "   Acceptance criteria:",
      "   - notes.txt has a second line `line two`",
      "3. t3 — Old task [removed]",
      "   Description: Not needed.",
      "   Acceptance criteria:",
      "   - it was dropped",
    ].join("\n"),
  );
  // An empty Plan still renders, and so does one with no title or summary.
  assert.equal(
    renderPlan({ version: 1, status: "draft", title: "", summary: "", tasks: [] }),
    "### Plan: (untitled) (version 1, draft)\n\n(no summary given)\n\nNo tasks yet.",
  );
});

test("the control-tool binder refuses illegal moves in the planned one-shot states and changes nothing", async () => {
  const illegal: Array<{ tool: string; reason: string }> = [];
  const state = newControlState();
  const data = dataWith(
    planOf([{ id: "t1", status: "done" }, { id: "t2", status: "in_progress" }, { id: "t3", status: "pending" }], "approved"),
  );
  let callsInTurn = 1;
  const tools = bindControlTools(offeredControlTools(PLANNED_ONE_SHOT_CONTROL_TOOLS, { role: "worker", has: { epic: false, issue: false, "git-identity": false } }), {
    slot: "worker",
    state,
    toolCallsInCurrentTurn: () => callsInTurn,
    onIllegal: (detail) => illegal.push(detail),
    validateTool: (tool, params) => {
      if (tool === COMPLETE_TASK || tool === PROPOSE_PLAN_AMENDMENT) return validateWorker(tool, params, data);
      if (tool === ADD_PLAN_TASKS) return validatePlanningOf(tool, params, data);
      return null;
    },
  });
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const invoke = async (name: string, params: Record<string, unknown>) => {
    const tool = byName.get(name);
    assert.ok(tool !== undefined, `the binder offers ${name}`);
    return (await tool.execute("call_1", params)) as {
      content: Array<{ type: string; text?: string }>;
      isError?: boolean;
      terminate?: boolean;
    };
  };
  const textOf = (result: { content: Array<{ type: string; text?: string }> }): string =>
    result.content.map((block) => block.text ?? "").join("");

  // The reviewer's tools are not offered to the worker at all.
  assert.equal(byName.has(APPROVE_PLAN), false);
  assert.equal(byName.has(REQUEST_TASK_CHANGES), false);

  // The worker's state is the Plan phase: completing a task is not legal in it.
  state.status = "worker_planning";
  state.activeSlot = "worker";
  state.legal = [BEGIN_PLAN, ADD_PLAN_TASKS, SUBMIT_PLAN];
  const tooEarly = await invoke(COMPLETE_TASK, { task: "t1", report: "done" });
  assert.equal(tooEarly.isError, true);
  assert.match(textOf(tooEarly), /^Correction: complete_task is not a legal control tool in the state worker_planning\./);
  assert.match(textOf(tooEarly), /Legal control tools for you now: begin_plan, add_plan_tasks, submit_plan\./);

  // add_plan_tasks after submit_plan: the Session is in the reviewer's state,
  // so it is not the worker's turn at all.
  state.status = "reviewer_plan_review";
  state.activeSlot = "reviewer";
  state.legal = [APPROVE_PLAN, REQUEST_PLAN_CHANGES];
  const lateChunk = await invoke(ADD_PLAN_TASKS, { tasks: [T2] });
  assert.equal(lateChunk.isError, true);
  assert.match(textOf(lateChunk), /^Correction: it is not the worker's turn \(reviewer is working\)\./);
  assert.match(textOf(lateChunk), /Legal control tools for you now: approve_plan, request_plan_changes\./);
  // And a tool of the worker's that is not legal in the state it is in.
  state.status = "worker_task";
  state.activeSlot = "worker";
  state.legal = [COMPLETE_TASK, PROPOSE_PLAN_AMENDMENT];
  const wrongState = await invoke(ADD_PLAN_TASKS, { tasks: [T2] });
  assert.match(
    textOf(wrongState),
    /^Correction: add_plan_tasks is not a legal control tool in the state worker_task\./,
  );

  // The state's own validation: completing a task out of order is refused with
  // the same Correction, and nothing changes.
  state.status = "worker_task";
  state.activeSlot = "worker";
  state.legal = [COMPLETE_TASK, PROPOSE_PLAN_AMENDMENT];
  const outOfOrder = await invoke(COMPLETE_TASK, { taskId: "t3", summary: "s", report: "r" });
  assert.equal(outOfOrder.isError, true);
  assert.match(
    textOf(outOfOrder),
    /^Correction: task "t3" is not the task you are on: the Plan's tasks are carried out in order, and task "t2" is not done yet\. Nothing changed, and the Session has not moved on\./,
  );
  assert.equal(state.handoff, null, "an out-of-order completion records no handoff");

  // A task that is already done cannot be completed again.
  const again = await invoke(COMPLETE_TASK, { taskId: "t1", summary: "s", report: "r" });
  assert.match(textOf(again), /^Correction: task "t1" is already done\./);

  // Amending a finished task is refused the same way.
  const finished = await invoke(PROPOSE_PLAN_AMENDMENT, {
    reason: "change t1",
    operations: [{ op: "modify", taskId: "t1", title: "x" }],
  });
  assert.equal(finished.isError, true);
  assert.match(textOf(finished), /^Correction: task "t1" is done: a Plan amendment may not change or remove a finished task\./);
  assert.equal(state.handoff, null, "a refused amendment records no handoff");

  // A control tool alongside another tool in the turn is refused too.
  callsInTurn = 2;
  const mixed = await invoke(COMPLETE_TASK, { taskId: "t2", summary: "s", report: "r" });
  assert.match(textOf(mixed), /^Correction: a control tool must be the only tool call in its turn, and this turn calls 2 tools\./);
  callsInTurn = 1;

  // The legal call hands over and ends the turn.
  const accepted = await invoke(COMPLETE_TASK, { taskId: "t2", summary: "s", report: "r" });
  assert.equal(accepted.isError, undefined);
  assert.equal(accepted.terminate, true);
  assert.equal(textOf(accepted), "Your task is handed to the reviewer. End your turn and wait for its verdict.");
  const recorded = state.handoff as Handoff | null;
  assert.equal(recorded?.tool, COMPLETE_TASK);
  assert.equal(illegal.length, 7, "every illegal move was reported");
});

/** `worker_task`'s check, without the state object. */
function validateWorker(tool: string, params: Record<string, unknown>, data: PlannedOneShotData): string | null {
  return check("worker_task", tool, params, data);
}

/** `worker_planning`'s check, without the state object. */
function validatePlanningOf(tool: string, params: Record<string, unknown>, data: PlannedOneShotData): string | null {
  return check("worker_planning", tool, params, data);
}

test("the nudge names the planned one-shot state and its legal control tools", () => {
  assert.equal(
    nudgeMessage("worker_planning", [BEGIN_PLAN, ADD_PLAN_TASKS, SUBMIT_PLAN]),
    "You ended your turn without calling a control tool, so nothing was handed over and the Session has not moved " +
      "on (state: worker_planning). If your work is not finished, carry on with your tools. If it is finished, call " +
      "begin_plan or add_plan_tasks or submit_plan, as the only tool call in its turn. If you are waiting for " +
      "something, call `wait`.",
  );
});

test("the planned one-shot Workflow is registered, its Slots are the one-shot's, and the schema knows its name", () => {
  const registry = new WorkflowRegistry();
  assert.deepEqual(registry.names(), [...WORKFLOW_NAMES]);
  assert.deepEqual(
    BUILTIN_WORKFLOWS.map((workflow) => workflow.name),
    [...WORKFLOW_NAMES],
  );
  assert.equal(registry.get(PLANNED_ONE_SHOT_WORKFLOW), PLANNED_ONE_SHOT_DEFINITION);
  const listed = registry.list().find((workflow) => workflow.name === PLANNED_ONE_SHOT_WORKFLOW);
  assert.ok(listed !== undefined);
  assert.deepEqual(listed.slots, [
    { id: "worker", role: "worker", name: "Worker" },
    { id: "reviewer", role: "reviewer", name: "Reviewer" },
  ]);
  assert.deepEqual(listed.defaultBindings, { worker: "worker", reviewer: "reviewer" });

  // Every control tool has a Role and a declared parameter schema; the
  // Worker's and the reviewer's tools are disjoint.
  assert.deepEqual(
    PLANNED_ONE_SHOT_CONTROL_TOOLS.map((tool) => [tool.name, [...tool.roles]]),
    [
      [BEGIN_PLAN, ["worker"]],
      [ADD_PLAN_TASKS, ["worker"]],
      [SUBMIT_PLAN, ["worker"]],
      [APPROVE_PLAN, ["reviewer"]],
      [REQUEST_PLAN_CHANGES, ["reviewer"]],
      [COMPLETE_TASK, ["worker"]],
      [APPROVE_TASK, ["reviewer"]],
      [REQUEST_TASK_CHANGES, ["reviewer"]],
      [PROPOSE_PLAN_AMENDMENT, ["worker"]],
      [APPROVE_AMENDMENT, ["reviewer"]],
      [REJECT_AMENDMENT, ["reviewer"]],
      ["finish_issue", ["worker"]],
    ],
  );
});

test("a Workflow whose completed terminal state is not called `completed` is an authoring error", () => {
  assert.doesNotThrow(() => validateWorkflowDefinition(PLANNED_ONE_SHOT_DEFINITION));
  const misnamed: WorkflowDefinition<PlannedOneShotData> = {
    ...PLANNED_ONE_SHOT_DEFINITION,
    states: {
      ...PLANNED_ONE_SHOT_DEFINITION.states,
      completed: { kind: "terminal", outcome: "failed" },
      all_done: { kind: "terminal", outcome: "completed" },
    },
  };
  assert.throws(() => validateWorkflowDefinition(misnamed), (error: unknown) => {
    assert.ok(error instanceof WorkflowDefinitionError);
    assert.match(error.message, /terminal state "all_done" with the outcome completed/);
    assert.match(error.message, /must be called `completed`/);
    return true;
  });
});
