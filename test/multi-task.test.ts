/**
 * The multi-task Workflow on the generic engine (ticket 20), with a fake host:
 * the state machine, the openings, the effects it asks for, the read-only
 * views it requests, its refusals and a recovery replay. No Podman, no store.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  bindControlTools,
  newControlState,
  offeredControlTools,
  type ControlToolSeat,
  type Handoff,
} from "../src/sessions/control-tools.ts";
import type { PhaseRequest, WorkflowEngineHost } from "../src/workflows/engine.ts";
import { runWorkflow } from "../src/workflows/engine.ts";
import {
  MT_ACCEPT_RESULT,
  MT_REQUEST_RESULT_CHANGES,
  MT_SUBMIT_RESULT,
  MULTI_TASK_DEFINITION,
  PROPOSE_SUBAGENT,
  type MultiTaskData,
} from "../src/workflows/multi-task.ts";
import { START_ISSUES } from "../src/workflows/epic-start.ts";
import { BUILTIN_WORKFLOWS, WorkflowRegistry } from "../src/workflows/registry.ts";
import type {
  SkillInstallOutcome,
  SkillProposal,
  SkillProposalContext,
  SubagentOutcome,
  SubagentRequest,
  WorkflowHost,
} from "../src/workflows/types.ts";
import { DEFAULT_SESSION_LIMITS, WORKFLOW_NAMES, type SessionLimits } from "../src/schema.ts";

function handoff(tool: string, params: Record<string, unknown>): Handoff {
  return { tool, params, at: "2026-01-01T00:00:00.000Z" };
}

function outcome(overrides: Partial<SubagentOutcome> & { id: string }): SubagentOutcome {
  return {
    parent: null,
    depth: 1,
    workflow: "one-shot",
    brief: "a brief",
    tier: null,
    status: "completed",
    result: { summary: "did it", report: "the report", artifacts: [] },
    verdict: "looks good",
    integration: "applied",
    conflictPaths: [],
    conflictReport: null,
    error: null,
    pullRequest: null,
    ...overrides,
  };
}

interface Recorded {
  host: WorkflowEngineHost<MultiTaskData>;
  phases: PhaseRequest[];
  statuses: string[];
  logs: string[];
  effects: Array<{ effect: string; args: unknown[] }>;
  subagents: SubagentRequest[];
  predictions: Array<{ params: Record<string, unknown>; reason: string | null }>;
  approvals: Array<{ state: string; result: unknown }>;
}

function fakeHost(options: {
  handoffs: Record<string, Handoff>;
  outcomes?: SubagentOutcome[];
  autoApproveFinal?: boolean;
  validateSubagentProposal?: (params: Record<string, unknown>) => string | null;
  prompt?: string;
  workflowOptions?: Readonly<Record<string, boolean>>;
  /** The Session's tree limits (ticket 22); the daemon's defaults when absent. */
  limits?: Readonly<SessionLimits>;
}): Recorded {
  const phases: PhaseRequest[] = [];
  const statuses: string[] = [];
  const logs: string[] = [];
  const effects: Array<{ effect: string; args: unknown[] }> = [];
  const subagents: SubagentRequest[] = [];
  const predictions: Array<{ params: Record<string, unknown>; reason: string | null }> = [];
  const approvals: Array<{ state: string; result: unknown }> = [];
  const outcomes = [...(options.outcomes ?? [])];
  // What the fake host handed out so far: `subagentOutcomes()` is the durable
  // record of a run's finished Subagents (ticket 25).
  const handedOut: SubagentOutcome[] = [];
  const effectsHost: WorkflowHost = {
    options: options.workflowOptions ?? {},
    limits: options.limits ?? DEFAULT_SESSION_LIMITS,
    log: (line) => logs.push(line),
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
    installSkill: async (proposal: SkillProposal): Promise<SkillInstallOutcome> => {
      effects.push({ effect: "installSkill", args: [proposal] });
      return { ok: true, name: proposal.name, description: "a skill" };
    },
    runningSubagents: () => [],
    savePlan: async (plan) => {
      effects.push({ effect: "savePlan", args: [plan] });
    },
    issue: null,
    saveIssueSet: async () => {},
    epic: { graph: () => null, validateStart: () => null, bindingOf: () => null },
    skillLookup: (name): SkillProposalContext => {
      effects.push({ effect: "skillLookup", args: [name] });
      return { library: null, inSession: false };
    },
    validateSkillProposal: () => null,
    validateSubagentProposal: (params) => {
      const reason = options.validateSubagentProposal?.(params) ?? null;
      predictions.push({ params, reason });
      return reason;
    },
    runSubagent: async (request) => {
      subagents.push(request);
      effects.push({ effect: "runSubagent", args: [request] });
      const next = outcomes.shift();
      if (next === undefined) throw new Error("the fake host has no Subagent outcome left");
      handedOut.push(next);
      return next;
    },
    startSubagents: (requests) => {
      for (const request of requests) subagents.push(request);
      effects.push({ effect: "startSubagents", args: [requests] });
      return requests.map((_request, index) => `sa-${index + 1}`);
    },
    subagentOutcomes: () => handedOut,
    runSubagents: async (requests) => {
      for (const request of requests) subagents.push(request);
      effects.push({ effect: "runSubagents", args: [requests] });
      const next: SubagentOutcome[] = [];
      for (let index = 0; index < requests.length; index += 1) {
        const outcome = outcomes.shift();
        if (outcome === undefined) throw new Error("the fake host has no Subagent outcome left");
        next.push(outcome);
        handedOut.push(outcome);
      }
      return next;
    },
  };
  const host: WorkflowEngineHost<MultiTaskData> = {
    prompt: options.prompt ?? "the Session prompt",
    autoApproveFinal: options.autoApproveFinal === true,
    subagentId: null,
    blockForReviewRejectionLimit: () => {},
    data: () => data,
    runPhase: async (request) => {
      phases.push(request);
      const key = `${request.state}:${request.slot}:${request.round}`;
      const found = options.handoffs[key];
      if (found === undefined) throw new Error(`the fake host has no handoff for ${key}`);
      return found;
    },
    setStatus: (state) => {
      statuses.push(state);
    },
    awaitFinalApproval: async (state, result) => {
      approvals.push({ state, result });
    },
    log: (line) => {
      logs.push(line);
    },
    effects: effectsHost,
  };
  let data: MultiTaskData = MULTI_TASK_DEFINITION.initialData();
  return { host, phases, statuses, logs, effects, subagents, predictions, approvals };
}

const PROPOSE_1 = handoff(PROPOSE_SUBAGENT, { workflow: "one-shot", brief: "write a", tier: "cheap" });
const PROPOSE_2 = handoff(PROPOSE_SUBAGENT, { workflow: "planned-one-shot", brief: "write b" });
const SUBMIT_1 = handoff(MT_SUBMIT_RESULT, { summary: "first", report: "the first report" });
const CHANGES = handoff(MT_REQUEST_RESULT_CHANGES, { feedback: "missing tests", required: ["add a test"] });
const SUBMIT_2 = handoff(MT_SUBMIT_RESULT, { summary: "second", report: "the second report", artifacts: ["out.txt"] });
const ACCEPT = handoff(MT_ACCEPT_RESULT, { feedback: "the work is complete", verification: ["read out.txt"] });

test("the multi-task Workflow walks its state machine on the engine: proposals, a rejection, acceptance and Final approval", async () => {
  const recorded = fakeHost({
    handoffs: {
      "orchestrator_working:orchestrator:1": PROPOSE_1,
      "orchestrator_working:orchestrator:2": PROPOSE_2,
      "orchestrator_working:orchestrator:3": SUBMIT_1,
      "reviewer_reviewing:reviewer:1": CHANGES,
      "orchestrator_working:orchestrator:4": SUBMIT_2,
      "reviewer_reviewing:reviewer:2": ACCEPT,
    },
    outcomes: [
      outcome({ id: "sa-1", tier: "cheap", verdict: "good one" }),
      outcome({ id: "sa-2", workflow: "planned-one-shot", integration: "conflict", conflictPaths: ["a.txt", "b.txt"] }),
    ],
  });
  const result = await runWorkflow(MULTI_TASK_DEFINITION, recorded.host);
  assert.equal(result.outcome, "completed");
  assert.equal(result.state, "completed");

  // The phases: the orchestrator four times (task, two Subagent outcomes, the
  // reviewer's changes) and the reviewer twice (a rejection and an accept).
  assert.deepEqual(
    recorded.phases.map((phase) => `${phase.state}:${phase.slot}:${phase.round}:${phase.purpose}`),
    [
      "orchestrator_working:orchestrator:1:task",
      "orchestrator_working:orchestrator:2:subagent-result",
      "orchestrator_working:orchestrator:3:subagent-result",
      "reviewer_reviewing:reviewer:1:review",
      "orchestrator_working:orchestrator:4:changes-requested",
      "reviewer_reviewing:reviewer:2:review",
    ],
  );
  // The orchestrator acts in its Slot's read-only view (the state names no
  // view of its own); the reviewer asks for a fresh read-only view.
  for (const phase of recorded.phases) {
    if (phase.slot === "orchestrator") assert.equal(phase.view, null);
    else assert.deepEqual(phase.view, { kind: "read-only" });
  }
  // The openings carry the prompt, each child's report and verdict, and the
  // reviewer's required changes — never a Subagent's internal text.
  assert.match(recorded.phases[0]?.text ?? "", /propose_subagent/);
  assert.match(recorded.phases[1]?.text ?? "", /## Subagent sa-1 is over \(completed\)/);
  assert.match(recorded.phases[1]?.text ?? "", /Verdict of its reviewer: good one/);
  assert.match(recorded.phases[2]?.text ?? "", /Integration: conflict/);
  assert.match(recorded.phases[2]?.text ?? "", /a\.txt, b\.txt/);
  assert.match(recorded.phases[3]?.text ?? "", /The orchestrator's submission \(round 1\)/);
  assert.match(recorded.phases[4]?.text ?? "", /add a test/);
  assert.match(recorded.phases[5]?.text ?? "", /The orchestrator's submission \(round 2\)/);
  assert.match(recorded.phases[5]?.text ?? "", /Verdict of its reviewer: good one/);

  // The Subagents were asked for with the accepted handoff's ordinal as key.
  assert.deepEqual(recorded.subagents, [
    { key: "1", workflow: "one-shot", brief: "write a", tier: "cheap" },
    { key: "2", workflow: "planned-one-shot", brief: "write b" },
  ]);
  // The only effect the Workflow itself asks for on acceptance is deleting
  // its own reviewer's Notes: Subagents integrate their own Checkpoints.
  assert.deepEqual(recorded.effects, [
    { effect: "runSubagent", args: [recorded.subagents[0]] },
    { effect: "runSubagent", args: [recorded.subagents[1]] },
    { effect: "deleteNotes", args: ["reviewer"] },
  ]);
  // It waited for Final approval with the accepted (second) submission as its
  // result and the reviewer's verdict.
  assert.equal(recorded.approvals.length, 1);
  assert.equal(recorded.approvals[0]?.state, "awaiting_final_approval");
  assert.deepEqual(recorded.approvals[0]?.result, {
    summary: "second",
    report: "the second report",
    artifacts: ["out.txt"],
  });
  assert.deepEqual(result.data.outcomes.map((entry) => entry.id), ["sa-1", "sa-2"]);
  assert.equal(MULTI_TASK_DEFINITION.result?.(result.data)?.summary, "second");
  assert.equal(MULTI_TASK_DEFINITION.verdict?.(result.data), "the work is complete");
});

test("a replay of the multi-task run asks for the same Subagents with the same keys and rebuilds the same data", async () => {
  const handoffs = {
    "orchestrator_working:orchestrator:1": PROPOSE_1,
    "orchestrator_working:orchestrator:2": SUBMIT_1,
    "reviewer_reviewing:reviewer:1": ACCEPT,
  };
  const outcomes = [outcome({ id: "sa-1", tier: "cheap" }), outcome({ id: "sa-1", tier: "cheap" })];
  const first = fakeHost({ handoffs, outcomes: [outcomes[0] as SubagentOutcome], autoApproveFinal: true });
  const one = await runWorkflow(MULTI_TASK_DEFINITION, first.host);
  const second = fakeHost({ handoffs, outcomes: [outcomes[1] as SubagentOutcome], autoApproveFinal: true });
  const two = await runWorkflow(MULTI_TASK_DEFINITION, second.host);
  assert.equal(one.outcome, "completed");
  assert.equal(two.outcome, "completed");
  assert.deepEqual(second.subagents, first.subagents);
  assert.deepEqual(
    second.phases.map((phase) => `${phase.state}:${phase.slot}:${phase.round}:${phase.purpose}`),
    first.phases.map((phase) => `${phase.state}:${phase.slot}:${phase.round}:${phase.purpose}`),
  );
  assert.equal(MULTI_TASK_DEFINITION.verdict?.(two.data), MULTI_TASK_DEFINITION.verdict?.(one.data));
  assert.deepEqual(
    second.effects.filter((effect) => effect.effect !== "runSubagent"),
    first.effects.filter((effect) => effect.effect !== "runSubagent"),
  );
});

/** The orchestrator's seat in a Session with no epic and no Git identity. */
const ORCHESTRATOR_SEAT: ControlToolSeat = { role: "orchestrator", has: { epic: false, issue: false, "git-identity": false } };

test("an orchestrator's illegal and refused control tool calls change nothing and get a Correction", async () => {
  const state = newControlState();
  const reasons: string[] = [];
  let stillRunning: string[] = [];
  const tools = bindControlTools(offeredControlTools(MULTI_TASK_DEFINITION.controlTools, ORCHESTRATOR_SEAT), {
    slot: "orchestrator",
    state,
    toolCallsInCurrentTurn: () => 1,
    onIllegal: ({ reason }) => reasons.push(reason),
    validateTool: (tool, params) => {
      const agentState = MULTI_TASK_DEFINITION.states[state.status];
      if (agentState === undefined || agentState.kind !== "agent" || agentState.validate === undefined) return null;
      return agentState.validate(tool, params, {
        data: MULTI_TASK_DEFINITION.initialData(),
        prompt: "p",
        host: {
          options: {},
          limits: DEFAULT_SESSION_LIMITS,
          log: () => {},
          checkpoint: async () => ({ id: "L1" }),
          integrate: async () => {},
          deleteNotes: async () => {},
          installSkill: async () => ({ ok: true, name: "", description: "" }),
          runningSubagents: () => stillRunning,
          savePlan: async () => {},
          issue: null,
          saveIssueSet: async () => {},
          epic: { graph: () => null, validateStart: () => null, bindingOf: () => null },
          skillLookup: () => ({ library: null, inSession: false }),
          validateSkillProposal: () => null,
          validateSubagentProposal: (params) =>
            typeof params.workflow === "string" && params.workflow === "ghost"
              ? "there is no Workflow \"ghost\"."
              : typeof params.brief !== "string" || params.brief.trim() === ""
                ? "say what the Subagent should do in `brief`."
                : null,
          runSubagent: async () => outcome({ id: "sa-1" }),
          runSubagents: async () => [outcome({ id: "sa-1" })],
          startSubagents: () => [],
          subagentOutcomes: () => [],
        },
      });
    },
  });
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  state.status = "orchestrator_working";
  state.activeSlot = "orchestrator";
  state.legal = [PROPOSE_SUBAGENT, MT_SUBMIT_RESULT];
  const call = async (name: string, params: Record<string, unknown>) => {
    state.handoff = null;
    const result = (await byName.get(name)?.execute?.("call_1", params, undefined)) as {
      content: Array<{ text?: string }>;
      isError?: boolean;
      terminate?: boolean;
    };
    return result;
  };

  // The state's own validator refuses a blank brief: a Correction, no handoff.
  const blank = await call(PROPOSE_SUBAGENT, { workflow: "one-shot", brief: "   " });
  assert.equal(blank.isError, true);
  assert.match(blank.content[0]?.text ?? "", /^Correction: say what the Subagent should do in `brief`\. Nothing changed/);
  assert.equal(state.handoff, null, "a refused call is not a handoff");

  // An unknown Workflow comes back from the Factory's validator the same way.
  const ghost = await call(PROPOSE_SUBAGENT, { workflow: "ghost", brief: "x" });
  assert.equal(ghost.isError, true);
  assert.match(ghost.content[0]?.text ?? "", /^Correction: there is no Workflow "ghost"\. Nothing changed/);
  assert.equal(state.handoff, null);

  // submit_result needs a summary and a report.
  const empty = await call(MT_SUBMIT_RESULT, { summary: " ", report: "r" });
  assert.equal(empty.isError, true);
  assert.match(empty.content[0]?.text ?? "", /^Correction: give a one-line summary in `summary`\./);
  const emptyReport = await call(MT_SUBMIT_RESULT, { summary: "s", report: " " });
  assert.equal(emptyReport.isError, true);
  assert.match(emptyReport.content[0]?.text ?? "", /^Correction: say what was done and verified in `report`\./);

  // Nor is a result accepted while a Subagent is running.
  stillRunning = ["sa-1", "sa-2"];
  const tooEarly = await call(MT_SUBMIT_RESULT, { summary: "s", report: "r" });
  assert.equal(tooEarly.isError, true);
  assert.match(tooEarly.content[0]?.text ?? "", /^Correction: sa-1, sa-2 are still running/);
  assert.equal(state.handoff, null);
  stillRunning = [];

  // The reviewer's tools are not the orchestrator's to call, and neither is
  // start_issues in a Session without an epic.
  assert.deepEqual([...byName.keys()], [PROPOSE_SUBAGENT, MT_SUBMIT_RESULT]);
  const inEpic = offeredControlTools(MULTI_TASK_DEFINITION.controlTools, {
    ...ORCHESTRATOR_SEAT,
    has: { epic: true, issue: false, "git-identity": true },
  });
  assert.deepEqual(inEpic.map((tool) => tool.name), [PROPOSE_SUBAGENT, START_ISSUES, MT_SUBMIT_RESULT]);

  // A legal call hands over and ends the turn.
  const legal = await call(PROPOSE_SUBAGENT, { workflow: "one-shot", brief: "do it" });
  assert.notEqual(legal.isError, true);
  assert.equal(legal.terminate, true);
  const accepted = state.handoff as Handoff | null;
  assert.equal(accepted?.tool, PROPOSE_SUBAGENT);
  assert.deepEqual(accepted?.params, { workflow: "one-shot", brief: "do it" });
});

test("the multi-task Workflow is registered with its read-only orchestrator Slot and its reviewer", () => {
  assert.ok(WORKFLOW_NAMES.includes("multi-task"));
  assert.ok(BUILTIN_WORKFLOWS.some((workflow) => workflow.name === "multi-task"));
  const registry = new WorkflowRegistry();
  assert.ok(registry.names().includes("multi-task"));
  const info = registry.list().find((workflow) => workflow.name === "multi-task");
  assert.deepEqual(info?.slots, [
    { id: "orchestrator", role: "orchestrator", name: "Orchestrator" },
    { id: "reviewer", role: "reviewer", name: "Reviewer" },
  ]);
  assert.deepEqual(info?.defaultBindings, { orchestrator: "orchestrator", reviewer: "reviewer" });
  const orchestrator = MULTI_TASK_DEFINITION.slots.find((slot) => slot.id === "orchestrator");
  assert.equal(orchestrator?.overlay, "read-only");
  const reviewer = MULTI_TASK_DEFINITION.slots.find((slot) => slot.id === "reviewer");
  assert.equal(reviewer?.notes, "reviewer");
  const legal = Object.values(MULTI_TASK_DEFINITION.states)
    .filter((state) => state.kind === "agent")
    .map((state) => `${state.slot}:${state.legal.join(",")}`);
  assert.deepEqual(legal, [
    // Ticket 33: the epic run's `start_issues` is a control tool of the
    // orchestrator's state beside `propose_subagent` and `submit_result`.
    `orchestrator:${PROPOSE_SUBAGENT},${START_ISSUES},${MT_SUBMIT_RESULT}`,
    `reviewer:${MT_ACCEPT_RESULT},${MT_REQUEST_RESULT_CHANGES}`,
  ]);
});
