/**
 * The generic Workflow engine (ticket 18), without Podman or HTTP:
 *
 * - a small Workflow that is not the one-shot (a builder with the worker Role
 *   and a checker with the orchestrator Role, three states, a custom effect)
 *   is driven through `runWorkflow` with a fake host: the phases, their
 *   openings and their rounds, the transitions, the effects and the terminal
 *   state;
 * - a recovery replay of the same Workflow rebuilds the same data and reports
 *   the same phase requests (the host answers phases from the transcript in
 *   production);
 * - the one-shot Workflow, driven the same way, walks its full state machine:
 *   submit, review, changes requested, resubmit, accept, Final approval and
 *   completion; the skill-proposal flow; auto-approval;
 * - the control-tool binder refuses every illegal move with a `Correction:`
 *   tool result — wrong Role, wrong state, not the Slot's turn, a control tool
 *   alongside other tools, a second control tool in one turn, a state's own
 *   validation — and changes nothing;
 * - the registry validates definitions (authoring errors throw) and agrees
 *   with the API schema's `WorkflowName` union.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Type } from "typebox";

import { DEFAULT_SESSION_LIMITS, WORKFLOW_NAMES } from "../src/schema.ts";
import { bindControlTools, newControlState, type ControlToolSpec, type Handoff } from "../src/sessions/control-tools.ts";
import {
  nudgeMessage,
  runWorkflow,
  validateWorkflowDefinition,
  WorkflowDefinitionError,
  type PhaseRequest,
  type WorkflowEngineHost,
} from "../src/workflows/engine.ts";
import {
  ACCEPT_RESULT,
  APPROVE_SKILL_INSTALL,
  ONE_SHOT_CONTROL_TOOLS,
  ONE_SHOT_DEFINITION,
  PROPOSE_SKILL_INSTALL,
  REJECT_SKILL_INSTALL,
  REQUEST_RESULT_CHANGES,
  SUBMIT_RESULT,
} from "../src/workflows/one-shot.ts";
import { BUILTIN_WORKFLOWS, WorkflowRegistry } from "../src/workflows/registry.ts";
import type { SkillInstallOutcome, SkillProposal, WorkflowDefinition } from "../src/workflows/types.ts";

const PROBE_TOOLS: readonly ControlToolSpec[] = [
  {
    name: "build_done",
    label: "Build Done",
    description: "Hand the build to the checker.",
    roles: ["worker"],
    parameters: Type.Object({ note: Type.String() }),
    accepted: "The build is handed over.",
  },
  {
    name: "check_ok",
    label: "Check Ok",
    description: "Accept the build.",
    roles: ["orchestrator"],
    parameters: Type.Object({ verdict: Type.String() }),
    accepted: "The build is accepted.",
  },
];

interface ProbeData {
  steps: string[];
  checkpointId: string | null;
  installed: string | null;
}

/** A Workflow that is deliberately not the one-shot: two Roles, three states, a custom effect. */
const probeWorkflow: WorkflowDefinition<ProbeData> = {
  name: "probe",
  title: "Probe: a builder builds, a checker checks.",
  slots: [
    { id: "builder", role: "worker", name: "Builder", overlay: "persistent" },
    { id: "checker", role: "orchestrator", name: "Checker", overlay: "scratch", notes: "checker" },
  ],
  controlTools: PROBE_TOOLS,
  defaultBindings: { builder: { definition: "worker" } },
  initialState: "builder_building",
  initialData: () => ({ steps: [], checkpointId: null, installed: null }),
  states: {
    builder_building: {
      kind: "agent",
      slot: "builder",
      legal: ["build_done"],
      opening: ({ prompt, visit }) => ({ purpose: "task", text: `Build it (visit ${visit}): ${prompt}` }),
      transition: async ({ data, handoff, host }) => {
        const checkpoint = await host.checkpoint("builder", { key: `build:${data.steps.length + 1}`, label: "build" });
        data.checkpointId = checkpoint.id;
        data.steps.push(`built:${String(handoff.params.note)}`);
        host.log(`checkpointed ${checkpoint.id}`);
        return "checker_checking";
      },
    },
    checker_checking: {
      kind: "agent",
      slot: "checker",
      legal: ["check_ok"],
      view: (data) => ({ kind: "review", checkpoint: data.checkpointId as string, notes: "checker" }),
      opening: ({ data, prompt }) => ({ purpose: "review", text: `Check ${data.checkpointId}: ${prompt}` }),
      transition: async ({ data, handoff, host }) => {
        // A custom effect of this Workflow: install a skill the checker named.
        const outcome = await host.installSkill({ name: "probe-skill", reason: "the checker asked" });
        data.installed = outcome.ok ? outcome.name : null;
        await host.deleteNotes("checker");
        data.steps.push(`checked:${String(handoff.params.verdict)}`);
        return "completed";
      },
    },
    completed: {
      kind: "terminal",
      outcome: "completed",
      log: ({ data }) => `probe done: ${data.steps.join(",")}`,
    },
    failed: { kind: "terminal", outcome: "failed" },
    aborted: { kind: "terminal", outcome: "aborted" },
  },
};

interface RecordedHost {
  host: WorkflowEngineHost<unknown>;
  phases: PhaseRequest[];
  statuses: string[];
  logs: string[];
  effects: Array<{ effect: string; args: unknown[] }>;
  finalApprovals: Array<{ state: string; result: unknown }>;
}

/** A fake host: scripted handoffs per (state, slot, round), and every effect recorded. */
function fakeHost(options: {
  handoffs: Record<string, Handoff>;
  prompt?: string;
  autoApproveFinal?: boolean;
  installSkill?: (proposal: SkillProposal) => SkillInstallOutcome;
}): RecordedHost {
  const phases: PhaseRequest[] = [];
  const statuses: string[] = [];
  const logs: string[] = [];
  const effects: Array<{ effect: string; args: unknown[] }> = [];
  const finalApprovals: Array<{ state: string; result: unknown }> = [];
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
      limits: DEFAULT_SESSION_LIMITS,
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
      installSkill: async (proposal) => {
        effects.push({ effect: "installSkill", args: [proposal] });
        return options.installSkill?.(proposal) ?? { ok: true, name: proposal.name, description: "a skill" };
      },
      savePlan: async (plan) => {
        effects.push({ effect: "savePlan", args: [plan] });
      },
      saveIssueSet: async () => {},
      epic: { graph: () => null, validateStart: () => null, bindingOf: () => null },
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
    },
  };
  return { host, phases, statuses, logs, effects, finalApprovals };
}

function handoff(tool: string, params: Record<string, unknown>): Handoff {
  return { tool, params, at: "2026-01-01T00:00:00.000Z" };
}

test("the engine drives a Workflow that is not the one-shot: phases, openings, effects and its own terminal state", async () => {
  const recorded = fakeHost({
    prompt: "make it work",
    handoffs: {
      "builder_building:builder:1": handoff("build_done", { note: "v1" }),
      "checker_checking:checker:1": handoff("check_ok", { verdict: "good" }),
    },
  });
  const result = await runWorkflow(probeWorkflow as WorkflowDefinition<unknown>, recorded.host);
  assert.equal(result.outcome, "completed");
  assert.equal(result.state, "completed");
  assert.equal(result.log, "probe done: built:v1,checked:good");

  // Two phases: the builder's then the checker's, each with its state, Slot,
  // legal tools, opening message and Round.
  assert.deepEqual(
    recorded.phases.map((phase) => ({
      state: phase.state,
      slot: phase.slot,
      legal: [...phase.legal],
      purpose: phase.purpose,
      round: phase.round,
      text: phase.text,
      view: phase.view,
    })),
    [
      {
        state: "builder_building",
        slot: "builder",
        legal: ["build_done"],
        purpose: "task",
        round: 1,
        text: "Build it (visit 1): make it work",
        view: null,
      },
      {
        state: "checker_checking",
        slot: "checker",
        legal: ["check_ok"],
        purpose: "review",
        round: 1,
        text: "Check L0001: make it work",
        view: { kind: "review", checkpoint: "L0001", notes: "checker" },
      },
    ],
  );

  // The effects: the checkpoint (keyed, so a replay reuses it), the custom
  // skill install and the Notes deletion — in the order the transitions ran.
  assert.deepEqual(
    recorded.effects.map((entry) => [entry.effect, ...entry.args]),
    [
      ["checkpoint", "builder", { key: "build:1", label: "build" }],
      ["installSkill", { name: "probe-skill", reason: "the checker asked" }],
      ["deleteNotes", "checker"],
    ],
  );
  assert.deepEqual(recorded.logs, ["checkpointed L0001"]);
  assert.deepEqual(recorded.statuses, [], "an Agent state's status is written by the phase host, not the loop");
  assert.equal(recorded.finalApprovals.length, 0, "the probe has no final-approval state");
});

test("a recovery replay of the Workflow asks for the same phases and rebuilds the same data", async () => {
  const handoffs = {
    "builder_building:builder:1": handoff("build_done", { note: "v1" }),
    "checker_checking:checker:1": handoff("check_ok", { verdict: "good" }),
  };
  const first = fakeHost({ handoffs });
  const before = await runWorkflow(probeWorkflow as WorkflowDefinition<unknown>, first.host);
  // The restart: a fresh host that answers every phase from the transcript it
  // already holds (the same handoffs) replays the same transitions.
  const second = fakeHost({ handoffs });
  const after = await runWorkflow(probeWorkflow as WorkflowDefinition<unknown>, second.host);
  assert.deepEqual(after.data, before.data, "the data is rebuilt from the transitions, not stored");
  assert.deepEqual(
    second.phases.map((phase) => `${phase.state}:${phase.slot}:${phase.round}`),
    first.phases.map((phase) => `${phase.state}:${phase.slot}:${phase.round}`),
  );
  assert.deepEqual(
    second.effects,
    first.effects,
    "the replay calls the same idempotent effects (keyed checkpoint, installed skill, deleted Notes)",
  );
});

test("the one-shot Workflow walks its whole state machine on the engine: submit, changes, resubmit, accept, Final approval", async () => {
  const recorded = fakeHost({
    prompt: "write notes.txt",
    handoffs: {
      "worker_working:worker:1": handoff(SUBMIT_RESULT, { summary: "first try", report: "r1" }),
      "reviewer_reviewing:reviewer:1": handoff(REQUEST_RESULT_CHANGES, { feedback: "needs a second line", required: ["a second line"] }),
      "worker_working:worker:2": handoff(SUBMIT_RESULT, { summary: "second try", report: "r2", artifacts: ["notes.txt"] }),
      "reviewer_reviewing:reviewer:2": handoff(ACCEPT_RESULT, { feedback: "good" }),
    },
    installSkill: () => {
      throw new Error("no skill is proposed in this flow");
    },
  });
  const result = await runWorkflow(ONE_SHOT_DEFINITION as WorkflowDefinition<unknown>, recorded.host);
  assert.equal(result.outcome, "completed");
  assert.equal(result.log, "completed");

  assert.deepEqual(
    recorded.phases.map((phase) => ({
      state: phase.state,
      slot: phase.slot,
      purpose: phase.purpose,
      round: phase.round,
      legal: [...phase.legal],
      view: phase.view,
    })),
    [
      {
        state: "worker_working",
        slot: "worker",
        purpose: "task",
        round: 1,
        legal: [SUBMIT_RESULT, PROPOSE_SKILL_INSTALL],
        view: null,
      },
      {
        state: "reviewer_reviewing",
        slot: "reviewer",
        purpose: "review",
        round: 1,
        legal: [ACCEPT_RESULT, REQUEST_RESULT_CHANGES],
        view: { kind: "review", checkpoint: "L0001", notes: "reviewer" },
      },
      {
        state: "worker_working",
        slot: "worker",
        purpose: "changes-requested",
        round: 2,
        legal: [SUBMIT_RESULT, PROPOSE_SKILL_INSTALL],
        view: null,
      },
      {
        state: "reviewer_reviewing",
        slot: "reviewer",
        purpose: "review",
        round: 2,
        legal: [ACCEPT_RESULT, REQUEST_RESULT_CHANGES],
        view: { kind: "review", checkpoint: "L0001", notes: "reviewer" },
      },
    ],
  );
  assert.match(recorded.phases[0]?.text ?? "", /## Task\nwrite notes\.txt/);
  assert.match(recorded.phases[1]?.text ?? "", /The worker's submission \(round 1\)/);
  assert.match(recorded.phases[2]?.text ?? "", /The reviewer requested changes to your result\./);
  assert.match(recorded.phases[2]?.text ?? "", /- a second line/);
  assert.match(recorded.phases[3]?.text ?? "", /The worker's submission \(round 2\)/);
  assert.match(recorded.phases[3]?.text ?? "", /notes\.txt/);

  // Two submissions froze two keyed Checkpoints; acceptance deleted the Notes
  // and integrated the worker's Overlay.
  assert.deepEqual(
    recorded.effects.map((entry) => [entry.effect, ...entry.args]),
    [
      ["checkpoint", "worker", { key: "submit:1", label: "worker round 1" }],
      ["checkpoint", "worker", { key: "submit:2", label: "worker round 2" }],
      ["deleteNotes", "reviewer"],
      ["integrate", "worker"],
    ],
  );
  assert.deepEqual(recorded.statuses, ["awaiting_final_approval"]);
  assert.deepEqual(recorded.logs, ["awaiting Final approval"]);
  assert.deepEqual(recorded.finalApprovals, [
    { state: "awaiting_final_approval", result: { summary: "second try", report: "r2", artifacts: ["notes.txt"] } },
  ]);
  const data = result.data as { submits: number; checkpointId: string | null };
  assert.equal(data.submits, 2);
  assert.equal(data.checkpointId, "L0001");
});

test("the one-shot Workflow finishes straight away when Final approval is auto-approved", async () => {
  const recorded = fakeHost({
    prompt: "quick",
    autoApproveFinal: true,
    handoffs: {
      "worker_working:worker:1": handoff(SUBMIT_RESULT, { summary: "s", report: "r" }),
      "reviewer_reviewing:reviewer:1": handoff(ACCEPT_RESULT, { feedback: "ok" }),
    },
  });
  const result = await runWorkflow(ONE_SHOT_DEFINITION as WorkflowDefinition<unknown>, recorded.host);
  assert.equal(result.outcome, "completed");
  assert.equal(result.log, "completed (Final approval auto-approved by the launch flag)");
  assert.deepEqual(recorded.statuses, [], "no Final approval wait");
  assert.equal(recorded.finalApprovals.length, 0);
});

test("the one-shot skill proposal flow: propose, reviewer decides, the worker is told the outcome", async () => {
  const recorded = fakeHost({
    prompt: "needs a skill",
    handoffs: {
      "worker_working:worker:1": handoff(PROPOSE_SKILL_INSTALL, { name: "alpha", reason: "the task needs it" }),
      "reviewer_skill_review:reviewer:1": handoff(APPROVE_SKILL_INSTALL, {}),
      "worker_working:worker:2": handoff(SUBMIT_RESULT, { summary: "used alpha", report: "r" }),
      "reviewer_reviewing:reviewer:1": handoff(ACCEPT_RESULT, { feedback: "ok" }),
    },
    installSkill: () => ({ ok: true, name: "alpha", description: "Does alpha." }),
  });
  const result = await runWorkflow(ONE_SHOT_DEFINITION as WorkflowDefinition<unknown>, recorded.host);
  assert.equal(result.outcome, "completed");
  assert.deepEqual(
    recorded.phases.map((phase) => `${phase.state}:${phase.slot}:${phase.round}:${phase.purpose}`),
    [
      "worker_working:worker:1:task",
      "reviewer_skill_review:reviewer:1:skill-review",
      `worker_working:worker:2:skill-approved`,
      "reviewer_reviewing:reviewer:1:review",
    ],
  );
  assert.deepEqual(recorded.phases[1]?.view, { kind: "scratch", id: "skillreview", label: "skill review" });
  assert.match(recorded.phases[1]?.text ?? "", /- Skill: alpha/);
  assert.match(recorded.phases[2]?.text ?? "", /The reviewer approved installing the skill alpha/);
  assert.match(recorded.phases[2]?.text ?? "", /Does alpha\./);
  assert.deepEqual(
    recorded.logs,
    ["the reviewer approved installing the skill alpha; it is in the Session's /skills view", "awaiting Final approval"],
  );
  // Only the submission checkpointed; the skill review did not, and the
  // proposal was looked up before the reviewer's decision message was built.
  assert.deepEqual(
    recorded.effects.map((entry) => entry.effect),
    ["skillLookup", "installSkill", "checkpoint", "deleteNotes", "integrate"],
  );
});

test("the control-tool binder refuses every illegal move with a Correction: tool result and changes nothing", async () => {
  const illegal: Array<{ tool: string; reason: string }> = [];
  const state = newControlState();
  state.status = "worker_working";
  state.activeSlot = "builder";
  state.legal = ["build_done"];
  let callsInTurn = 1;
  let validated: Array<{ tool: string; params: Record<string, unknown> }> = [];
  const tools = bindControlTools(PROBE_TOOLS, {
    slot: "builder",
    role: "worker",
    state,
    toolCallsInCurrentTurn: () => callsInTurn,
    onIllegal: (detail) => illegal.push(detail),
    validateTool: (tool, params) => {
      validated.push({ tool, params });
      return tool === "build_done" && params.note === "bad" ? "the note is not allowed to be bad." : null;
    },
  });
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const invoke = async (name: string, params: Record<string, unknown>) => {
    const tool = byName.get(name);
    assert.ok(tool !== undefined, `the binder offers ${name}`);
    return (await tool.execute("call_1", params)) as { content: Array<{ type: string; text?: string }>; isError?: boolean; terminate?: boolean };
  };
  const textOfResult = (result: { content: Array<{ type: string; text?: string }> }): string =>
    result.content.map((block) => block.text ?? "").join("");

  // Wrong Role: the orchestrator's tool, called by the builder (a worker).
  const wrongRole = await invoke("check_ok", { verdict: "x" });
  assert.equal(wrongRole.isError, true);
  assert.match(textOfResult(wrongRole), /^Correction: /);
  assert.match(textOfResult(wrongRole), /check_ok belongs to the orchestrator Role; you are the worker \(Slot builder\)\./);
  assert.match(textOfResult(wrongRole), /Nothing changed, and the Session has not moved on\./);
  assert.match(textOfResult(wrongRole), /Legal control tools for you now: build_done\./);

  // Wrong state: a tool the builder has, but it is not legal in this state.
  state.status = "checker_checking";
  state.activeSlot = "builder";
  state.legal = ["check_ok"];
  const wrongState = await invoke("build_done", { note: "x" });
  assert.match(textOfResult(wrongState), /^Correction: build_done is not a legal control tool in the state checker_checking\./);
  assert.match(textOfResult(wrongState), /Legal control tools for you now: check_ok\./);

  // Not the Slot's turn: the checker is acting.
  state.status = "worker_working";
  state.legal = ["build_done"];
  state.activeSlot = "checker";
  const notYourTurn = await invoke("build_done", { note: "x" });
  assert.match(textOfResult(notYourTurn), /^Correction: it is not the builder's turn \(checker is working\)\./);

  // A control tool alongside other tools in one turn.
  state.activeSlot = "builder";
  callsInTurn = 2;
  const mixed = await invoke("build_done", { note: "x" });
  assert.match(
    textOfResult(mixed),
    /^Correction: a control tool must be the only tool call in its turn, and this turn calls 2 tools\./,
  );
  callsInTurn = 1;

  // The state's own validation: refused with the same Correction, nothing changed.
  const refused = await invoke("build_done", { note: "bad" });
  assert.match(textOfResult(refused), /^Correction: the note is not allowed to be bad\./);
  assert.equal(state.handoff, null, "an illegal move records no handoff");

  // A legal call hands over, ends the turn, and a second call in the same turn is refused.
  const accepted = await invoke("build_done", { note: "good" });
  assert.equal(accepted.isError, undefined);
  assert.equal(accepted.terminate, true);
  assert.equal(textOfResult(accepted), "The build is handed over.");
  const recorded = state.handoff as Handoff | null;
  assert.deepEqual(recorded?.tool, "build_done");
  assert.deepEqual(recorded?.params, { note: "good" });
  assert.equal(typeof recorded?.at, "string");
  const twice = await invoke("build_done", { note: "good" });
  assert.equal(twice.isError, true);
  assert.match(textOfResult(twice), /^Correction: you already called build_done in this turn; a turn takes one control tool call\./);
  assert.equal(illegal.length, 6, "every illegal move was reported to the callback");
  assert.ok(validated.length > 0, "the state's validation ran");
});

test("every control tool in a turn that calls more than one tool is refused with a Correction and changes nothing", async () => {
  // Two worker control tools the state allows: a parallel turn can call both
  // (or the same one twice) at once, and every call must be refused.
  const TWO_TOOLS: readonly ControlToolSpec[] = [
    ...PROBE_TOOLS,
    {
      name: "build_abandon",
      label: "Build Abandon",
      description: "Give the build up.",
      roles: ["worker"],
      parameters: Type.Object({}),
      accepted: "The build is abandoned.",
    },
  ];
  const illegal: Array<{ tool: string; reason: string }> = [];
  let callsInTurn = 2;
  const state = newControlState();
  state.status = "worker_working";
  state.activeSlot = "builder";
  state.legal = ["build_done", "build_abandon"];
  const tools = bindControlTools(TWO_TOOLS, {
    slot: "builder",
    role: "worker",
    state,
    toolCallsInCurrentTurn: () => callsInTurn,
    onIllegal: (detail) => illegal.push(detail),
  });
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const invoke = async (name: string, params: Record<string, unknown>) => {
    const tool = byName.get(name);
    assert.ok(tool !== undefined, `the binder offers ${name}`);
    return (await tool.execute("call_1", params)) as { content: Array<{ type: string; text?: string }>; isError?: boolean; terminate?: boolean };
  };
  const textOfResult = (result: { content: Array<{ type: string; text?: string }> }): string =>
    result.content.map((block) => block.text ?? "").join("");
  const only = /^Correction: a control tool must be the only tool call in its turn, and this turn calls 2 tools\. Nothing changed, and the Session has not moved on\./;

  // Two different control tools, started together as a parallel turn does.
  const [first, second] = await Promise.all([invoke("build_done", { note: "x" }), invoke("build_abandon", {})]);
  for (const result of [first, second]) {
    assert.equal(result.isError, true);
    assert.equal(result.terminate, undefined, "a refused control tool never ends the turn");
    assert.match(textOfResult(result), only);
  }
  const afterTwo: Handoff | null = state.handoff;
  assert.equal(afterTwo, null, "neither control tool was accepted");

  // The same control tool twice in one turn.
  const [repeatA, repeatB] = await Promise.all([invoke("build_done", { note: "a" }), invoke("build_done", { note: "b" })]);
  for (const result of [repeatA, repeatB]) {
    assert.equal(result.isError, true);
    assert.match(textOfResult(result), only);
  }
  const afterRepeat: Handoff | null = state.handoff;
  assert.equal(afterRepeat, null, "a repeated control tool is accepted by neither call");

  // A lone control tool in its turn still works, and only that one.
  callsInTurn = 1;
  const lone = await invoke("build_abandon", {});
  assert.equal(lone.isError, undefined);
  assert.equal(lone.terminate, true);
  assert.equal(textOfResult(lone), "The build is abandoned.");
  const loneHandoff: Handoff | null = state.handoff;
  assert.equal(loneHandoff?.tool, "build_abandon");
  assert.equal(illegal.length, 4, "the four refused calls were reported");
});

test("the nudge names the state and the legal control tools", () => {
  assert.equal(
    nudgeMessage("worker_working", [SUBMIT_RESULT, PROPOSE_SKILL_INSTALL]),
    "You ended your turn without calling a control tool, so nothing was handed over and the Session has not moved " +
      "on (state: worker_working). If your work is not finished, carry on with your tools. If it is finished, call " +
      "submit_result or propose_skill_install, as the only tool call in its turn. If you are waiting for " +
      "something, call `wait`.",
  );
});

test("an authoring error in a Workflow definition throws when the registry is built", () => {
  assert.doesNotThrow(() => validateWorkflowDefinition(probeWorkflow));
  const broken: WorkflowDefinition<ProbeData> = {
    ...probeWorkflow,
    states: {
      ...probeWorkflow.states,
      builder_building: { ...(probeWorkflow.states.builder_building as object), slot: "nobody" } as never,
    },
  };
  assert.throws(() => validateWorkflowDefinition(broken), (error: unknown) => {
    assert.ok(error instanceof WorkflowDefinitionError);
    assert.match(error.message, /unknown Slot "nobody"/);
    return true;
  });
  const wrongRole: WorkflowDefinition<ProbeData> = {
    ...probeWorkflow,
    states: {
      ...probeWorkflow.states,
      builder_building: {
        ...(probeWorkflow.states.builder_building as object),
        legal: ["check_ok"],
      } as never,
    },
  };
  assert.throws(() => validateWorkflowDefinition(wrongRole), /the worker Role of Slot builder does not have/);
  const noCompleted: WorkflowDefinition<ProbeData> = {
    ...probeWorkflow,
    states: { ...probeWorkflow.states, completed: { kind: "terminal", outcome: "failed" } },
  };
  assert.throws(() => validateWorkflowDefinition(noCompleted), /has no `completed` terminal state/);
  assert.throws(
    () => new WorkflowRegistry([{ ...probeWorkflow, name: "one-shot" }]),
    /two Workflows are registered as "one-shot"/,
  );
});

test("the registry holds the built-in Workflows and agrees with the API schema's WorkflowName union", () => {
  const registry = new WorkflowRegistry();
  assert.deepEqual(registry.names(), [...WORKFLOW_NAMES]);
  assert.deepEqual(
    BUILTIN_WORKFLOWS.map((workflow) => workflow.name),
    [...WORKFLOW_NAMES],
  );
  assert.equal(registry.get("one-shot"), ONE_SHOT_DEFINITION);
  assert.equal(registry.get("no-such-workflow"), null);
  const listed = registry.list();
  const oneShot = listed.find((workflow) => workflow.name === "one-shot");
  assert.ok(oneShot !== undefined);
  assert.deepEqual(oneShot.slots, [
    { id: "worker", role: "worker", name: "Worker" },
    { id: "reviewer", role: "reviewer", name: "Reviewer" },
  ]);
  assert.deepEqual(oneShot.defaultBindings, { worker: "worker", reviewer: "reviewer" });

  // Extra Workflows registered by a test are listed beside the built-ins.
  const withProbe = new WorkflowRegistry([probeWorkflow]);
  assert.ok(withProbe.names().includes("probe"));
  assert.equal(withProbe.get("probe"), probeWorkflow);
});

test("ONE_SHOT_CONTROL_TOOLS declares the six control tools with their Roles", () => {
  assert.deepEqual(
    ONE_SHOT_CONTROL_TOOLS.map((tool) => [tool.name, [...tool.roles]]),
    [
      [SUBMIT_RESULT, ["worker"]],
      [REQUEST_RESULT_CHANGES, ["reviewer"]],
      [ACCEPT_RESULT, ["reviewer"]],
      [PROPOSE_SKILL_INSTALL, ["worker"]],
      [APPROVE_SKILL_INSTALL, ["reviewer"]],
      [REJECT_SKILL_INSTALL, ["reviewer"]],
    ],
  );
});
