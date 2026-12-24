/**
 * Delivering an issue as one pull request, at the engine seam with a fake
 * Factory: which Workflows end that way, in which order, and what ends it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { DEFAULT_SESSION_LIMITS, type SessionIssue } from "../src/schema.ts";
import type { Handoff } from "../src/sessions/control-tools.ts";
import { DELIVER_STATE, FINISH_ISSUE } from "../src/workflows/deliver.ts";
import { runWorkflow, type PhaseRequest, type WorkflowEngineHost } from "../src/workflows/engine.ts";
import { MULTI_TASK_DEFINITION } from "../src/workflows/multi-task.ts";
import { ONE_SHOT_DEFINITION } from "../src/workflows/one-shot.ts";
import { PLANNED_ONE_SHOT_DEFINITION } from "../src/workflows/planned-one-shot.ts";
import { BUILTIN_WORKFLOWS } from "../src/workflows/registry.ts";
import type {
  SubagentOutcome,
  SubagentRequest,
  WorkflowBinding,
  WorkflowDefinition,
  WorkflowHost,
} from "../src/workflows/types.ts";

const ISSUE: SessionIssue = {
  owner: "example",
  repo: "project",
  number: 12,
  url: "https://github.com/example/project/issues/12",
  baseBranch: "develop",
  branch: "issue/12-abc123",
};

const pull = (state: WorkflowBinding["state"]): WorkflowBinding => ({
  kind: "pr",
  owner: "example",
  repo: "project",
  number: 1,
  url: "https://github.com/example/project/pull/1",
  state,
});

interface Run {
  outcome: string;
  data: unknown;
  states: string[];
  texts: string[];
  effects: string[];
  subagents: SubagentRequest[];
  approvals: number;
}

/** Run a Workflow with one scripted handoff per phase. */
async function drive(
  workflow: unknown,
  script: Array<[tool: string, params: Record<string, unknown>]>,
  options: { issue?: SessionIssue | null; pr?: WorkflowBinding | null; outcomes?: Partial<SubagentOutcome>[] } = {},
): Promise<Run> {
  const definition = workflow as WorkflowDefinition<unknown>;
  const run: Run = { outcome: "", data: null, states: [], texts: [], effects: [], subagents: [], approvals: 0 };
  const data = definition.initialData();
  const effects: WorkflowHost = {
    epic: {
      graph: () => null,
      validateStart: () => null,
      bindingOf: (_slot, kind) => (kind === "pr" ? (options.pr ?? null) : null),
    },
    issue: options.issue === undefined ? ISSUE : options.issue,
    options: {},
    limits: DEFAULT_SESSION_LIMITS,
    log: () => {},
    checkpoint: async (slot, spec) => {
      run.effects.push(`checkpoint ${slot} ${spec.key}`);
      return { id: `L${run.effects.length}` };
    },
    integrate: async (slot) => void run.effects.push(`integrate ${slot}`),
    deleteNotes: async (name) => void run.effects.push(`deleteNotes ${name}`),
    installSkill: async () => ({ ok: false, error: "none" }),
    runningSubagents: () => [],
    savePlan: async () => {},
    saveIssueSet: async () => {},
    skillLookup: () => ({ library: null, inSession: false }),
    validateSkillProposal: () => null,
    validateSubagentProposal: () => null,
    runSubagent: async (request) => {
      run.subagents.push(request);
      return {
        id: `sa-${request.key}`,
        parent: null,
        depth: 1,
        workflow: request.workflow,
        brief: request.brief,
        tier: null,
        status: "completed",
        result: { summary: "merged", report: "pull request 1 was merged", artifacts: [] },
        verdict: "good",
        integration: "none",
        conflictPaths: [],
        conflictReport: null,
        error: null,
        pullRequest: pull("merged"),
        ...options.outcomes?.[run.subagents.length - 1],
      };
    },
    runSubagents: async () => [],
    startSubagents: () => [],
    subagentOutcomes: () => [],
  };
  const host: WorkflowEngineHost<unknown> = {
    prompt: "Add the missing test.",
    autoApproveFinal: false,
    subagentId: null,
    data: () => data,
    runPhase: async (request: PhaseRequest) => {
      run.states.push(request.state);
      run.texts.push(request.text);
      const next = script.shift();
      assert.ok(next !== undefined, `an unscripted phase: ${request.state}`);
      const [tool, params] = next;
      assert.ok(request.legal.includes(tool), `${tool} is legal in ${request.state}`);
      const state = definition.states[request.state];
      const refusal = state?.kind === "agent" ? state.validate?.(tool, params, { data, prompt: "", host: effects }) : null;
      assert.equal(refusal ?? null, null);
      return { tool, params, at: "2026-01-01T00:00:00.000Z" } satisfies Handoff;
    },
    setStatus: () => {},
    awaitFinalApproval: async () => void (run.approvals += 1),
    blockForReviewRejectionLimit: () => {},
    effects,
    log: () => {},
  };
  const result = await runWorkflow(definition, host, data);
  assert.deepEqual(script, [], "every scripted handoff was used");
  run.outcome = result.outcome;
  run.data = result.data;
  return run;
}

const submit: [string, Record<string, unknown>] = ["submit_result", { summary: "test added", report: "it passes" }];
const accept: [string, Record<string, unknown>] = ["accept_result", { feedback: "good" }];
const finish: [string, Record<string, unknown>] = [FINISH_ISSUE, { summary: "merged", report: "pull request 1 was merged" }];

test("a one-shot Session with an issue works, is reviewed, then delivers one pull request; the merge is the Final approval", async () => {
  const run = await drive(ONE_SHOT_DEFINITION, [submit, accept, finish], { pr: pull("merged") });
  assert.equal(run.outcome, "completed");
  assert.deepEqual(run.states, ["worker_working", "reviewer_reviewing", DELIVER_STATE]);
  assert.equal(run.approvals, 0, "nobody is asked again after the human merged");
  assert.match(run.texts[0]!, /git checkout -B issue\/12-abc123 origin\/develop/);
  assert.match(run.texts[0]!, /Do not push and do not open a pull request yet/);
  assert.match(run.texts[1]!, /becomes a pull request only after you accept it/);
  assert.match(run.texts[2]!, /gh pr create --base develop --head issue\/12-abc123/);
  assert.match(run.texts[2]!, /`Closes #12`/);
  assert.deepEqual(run.effects, [
    "checkpoint worker submit:1",
    "deleteNotes reviewer",
    "checkpoint worker deliver",
    "integrate worker",
  ]);
  assert.equal(ONE_SHOT_DEFINITION.result?.(run.data as never)?.summary, "merged", "the result is the delivery's");
});

test("without an issue nothing changes: the Session waits for Final approval", async () => {
  const run = await drive(ONE_SHOT_DEFINITION, [submit, accept], { issue: null });
  assert.deepEqual(run.states, ["worker_working", "reviewer_reviewing"]);
  assert.equal(run.approvals, 1);
  assert.doesNotMatch(run.texts.join("\n"), /pull request/);
  assert.deepEqual(run.effects.slice(-1), ["integrate worker"]);
});

test("accepted work that needs no pull request goes to the Operator instead", async () => {
  const run = await drive(ONE_SHOT_DEFINITION, [
    submit,
    accept,
    [FINISH_ISSUE, { summary: "answered", report: "already fixed", noPullRequest: "it is already fixed" }],
  ]);
  assert.equal(run.outcome, "completed");
  assert.equal(run.approvals, 1);
});

test("a planned one-shot Session delivers once its last task is approved", async () => {
  const run = await drive(
    PLANNED_ONE_SHOT_DEFINITION,
    [
      ["begin_plan", { title: "Plan", summary: "One task." }],
      ["add_plan_tasks", { tasks: [{ id: "t1", title: "Test", description: "Add it.", acceptanceCriteria: ["passes"] }] }],
      ["submit_plan", {}],
      ["approve_plan", { feedback: "fine" }],
      ["complete_task", { taskId: "t1", summary: "added", report: "it passes" }],
      ["approve_task", { taskId: "t1", feedback: "good" }],
      finish,
    ],
    { pr: pull("closed") },
  );
  assert.equal(run.outcome, "completed", "a pull request closed without a merge ends the Session too");
  assert.equal(run.states.at(-1), DELIVER_STATE);
  assert.equal(run.approvals, 0);
  assert.match(run.texts[0]!, /git checkout -B issue\/12-abc123 origin\/develop/);
});

test("a multi-task Session delivers through one epic-issue Subagent, because its orchestrator only reads", async () => {
  const run = await drive(MULTI_TASK_DEFINITION, [submit, accept]);
  assert.equal(run.outcome, "completed");
  assert.equal(run.approvals, 0);
  assert.equal(run.subagents.length, 1);
  assert.equal(run.subagents[0]?.workflow, "epic-issue");
  assert.deepEqual(run.subagents[0]?.issue, ISSUE);
  assert.match(run.subagents[0]?.brief ?? "", /already done/);
  assert.match(run.texts[0]!, /Neither you nor your Subagents push or open it/);
});

test("a delivery that failed goes back to the orchestrator, and the next one has a branch and a key of its own", async () => {
  const run = await drive(MULTI_TASK_DEFINITION, [submit, accept, submit, accept], {
    outcomes: [{ status: "failed", result: null, error: "the push was refused", pullRequest: null }, { pullRequest: null }],
  });
  assert.deepEqual(run.subagents.map((request) => [request.key, request.issue?.branch]), [
    ["1", "issue/12-abc123"],
    ["2", "issue/12-abc123-2"],
  ]);
  assert.match(run.texts[2]!, /the push was refused/);
  assert.equal(run.approvals, 1, "the second one opened no pull request, so the Operator decides");
});

test("every built-in Workflow but the planner delivers an issue", () => {
  assert.deepEqual(
    BUILTIN_WORKFLOWS.filter((workflow) => workflow.deliversIssue !== true).map((workflow) => workflow.name),
    ["planner"],
  );
});
