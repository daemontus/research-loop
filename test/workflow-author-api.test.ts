/**
 * The Workflow authoring API (R2), as a Workflow author meets it:
 *
 * - the guide's example (`docs/v2/workflows.md` → "A compact custom
 *   Workflow") is mirrored below and driven through the real engine with a
 *   fake host — no Podman, no HTTP — so the example in the guide is compiled
 *   and executed, not just prose;
 * - the mirror is compared with the guide's code block, so the two cannot
 *   drift apart;
 * - every name exported by `src/workflows/index.ts` is named in the guide, and
 *   every `host.<name>` the guide uses is a real `WorkflowHost` member (the
 *   guide's Effect table is the interface);
 * - the definition validator's R2 rules: a legal tool listed twice in one
 *   state, or shared by two states of the same Slot, is an authoring error;
 *   two states of *different* Slots may share a tool;
 * - `validateSubagentProposals` checks a whole proposal as the batch it is
 *   (its `{ index, batchSize }` contexts) and stops at the first refusal;
 * - `stringParam` and `stringListParam` read handoff arguments the way the
 *   built-in messages do.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";

import { DEFAULT_SESSION_LIMITS } from "../src/schema.ts";
import {
  MAX_NUDGES,
  nudgeMessage,
  runWorkflow,
  slotOverlayFor,
  stringListParam,
  stringParam,
  validateSubagentProposals,
  validateWorkflowDefinition,
  WorkflowDefinitionError,
  type ControlToolSpec,
  type Handoff,
  type PhaseRequest,
  type SkillInstallOutcome,
  type SkillProposal,
  type SlotSpec,
  type WorkflowDefinition,
  type WorkflowEngineHost,
  type WorkflowHost,
} from "../src/workflows/index.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// The example below is mirrored from `docs/v2/workflows.md` → "A compact
// custom Workflow"; the doc check further down compares the two blocks.
// <guide-example>
interface ProbeData {
  built: string | null;
  checked: string | null;
}

const tools: readonly ControlToolSpec[] = [
  {
    name: "build_done",
    label: "Build Done",
    description: "Hand the build to the checker.",
    roles: ["worker"],
    parameters: Type.Object({ note: Type.String() }),
    accepted: "The build is handed over to the checker.",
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

export const PROBE_WORKFLOW: WorkflowDefinition<ProbeData> = {
  name: "probe",
  title: "Probe: a builder builds, a checker checks.",
  slots: [
    { id: "builder", role: "worker", name: "Builder", overlay: "persistent" },
    { id: "checker", role: "orchestrator", name: "Checker", overlay: "scratch", notes: "checker" },
  ],
  controlTools: tools,
  defaultBindings: { builder: { definition: "worker" } },
  initialState: "builder_building",
  initialData: () => ({ built: null, checked: null }),
  states: {
    builder_building: {
      kind: "agent",
      slot: "builder",
      legal: ["build_done"],
      opening: ({ prompt }) => ({ purpose: "task", text: `Build this: ${prompt}` }),
      transition: async ({ data, handoff, host }) => {
        const checkpoint = await host.checkpoint("builder", { key: "build:1", label: "the build" });
        data.built = `${stringParam(handoff.params.note, "(no note)")}@${checkpoint.id}`;
        return "checker_checking";
      },
    },
    checker_checking: {
      kind: "agent",
      slot: "checker",
      legal: ["check_ok"],
      view: (data) => ({ kind: "review", checkpoint: data.built?.split("@")[1] ?? "", notes: "checker" }),
      opening: ({ prompt }) => ({ purpose: "review", text: `Check the build of: ${prompt}` }),
      transition: async ({ data, handoff, host }) => {
        await host.deleteNotes("checker");
        data.checked = stringParam(handoff.params.verdict, "(no verdict)");
        return "completed";
      },
    },
    completed: { kind: "terminal", outcome: "completed" },
    failed: { kind: "terminal", outcome: "failed" },
    aborted: { kind: "terminal", outcome: "aborted" },
  },
};
// </guide-example>

function handoff(tool: string, params: Record<string, unknown>): Handoff {
  return { tool, params, at: "2026-01-01T00:00:00.000Z" };
}

interface Recorded {
  host: WorkflowEngineHost<ProbeData>;
  phases: PhaseRequest[];
  effects: Array<{ effect: string; args: unknown[] }>;
  statuses: string[];
  logs: string[];
}

/** A fake host for the probe Workflow: scripted handoffs, recorded phases and effects. */
function fakeHost(handoffs: Record<string, Handoff>): Recorded {
  const phases: PhaseRequest[] = [];
  const effects: Array<{ effect: string; args: unknown[] }> = [];
  const statuses: string[] = [];
  const logs: string[] = [];
  let data: ProbeData = { built: null, checked: null };
  const effectsHost: WorkflowHost = {
    options: {},
    limits: DEFAULT_SESSION_LIMITS,
    log: (line) => {
      logs.push(line);
    },
    checkpoint: async (slot, options) => {
      effects.push({ effect: "checkpoint", args: [slot, options] });
      return { id: "L0001" };
    },
    integrate: async (slot) => {
      effects.push({ effect: "integrate", args: [slot] });
    },
    deleteNotes: async (name) => {
      effects.push({ effect: "deleteNotes", args: [name] });
    },
    installSkill: async (proposal): Promise<SkillInstallOutcome> => {
      effects.push({ effect: "installSkill", args: [proposal] });
      return { ok: true, name: proposal.name, description: "a skill" };
    },
    runningSubagents: () => [],
    savePlan: async () => {},
    issue: null,
    saveIssueSet: async () => {},
    epic: { graph: () => null, validateStart: () => null, bindingOf: () => null },
    skillLookup: () => ({ library: null, inSession: false }),
    validateSkillProposal: () => null,
    validateSubagentProposal: () => null,
    runSubagent: async () => {
      throw new Error("the probe Workflow spawns no Subagent");
    },
    runSubagents: async () => {
      throw new Error("the probe Workflow spawns no Subagent");
    },
    startSubagents: () => {
      throw new Error("the probe Workflow spawns no Subagent");
    },
    subagentOutcomes: () => [],
  };
  const host: WorkflowEngineHost<ProbeData> = {
    prompt: "the probe prompt",
    autoApproveFinal: false,
    subagentId: null,
    data: () => data,
    runPhase: async (request) => {
      phases.push(request);
      const found = handoffs[`${request.state}:${request.slot}:${request.round}`];
      if (found === undefined) {
        throw new Error(`the fake host has no handoff for ${request.state}:${request.slot}:${request.round}`);
      }
      return found;
    },
    setStatus: (state) => {
      statuses.push(state);
    },
    awaitFinalApproval: async () => {},
    blockForReviewRejectionLimit: () => {},
    effects: effectsHost,
    log: (line) => {
      logs.push(line);
    },
  };
  return { host, phases, effects, statuses, logs };
}

test("the authoring guide's example compiles and runs on the engine: two states, a Checkpoint, the Notes deleted", async () => {
  assert.doesNotThrow(() => validateWorkflowDefinition(PROBE_WORKFLOW));
  const recorded = fakeHost({
    "builder_building:builder:1": handoff("build_done", { note: "v1" }),
    "checker_checking:checker:1": handoff("check_ok", { verdict: "good" }),
  });
  const result = await runWorkflow(PROBE_WORKFLOW, recorded.host);
  assert.equal(result.outcome, "completed");
  assert.equal(result.state, "completed");
  assert.deepEqual(result.data, { built: "v1@L0001", checked: "good" });

  // The phases: the state, Slot, purpose, round and view the engine asked for.
  assert.deepEqual(
    recorded.phases.map((phase) => ({
      state: phase.state,
      slot: phase.slot,
      purpose: phase.purpose,
      round: phase.round,
      text: phase.text,
      view: phase.view,
    })),
    [
      {
        state: "builder_building",
        slot: "builder",
        purpose: "task",
        round: 1,
        text: "Build this: the probe prompt",
        view: null,
      },
      {
        state: "checker_checking",
        slot: "checker",
        purpose: "review",
        round: 1,
        text: "Check the build of: the probe prompt",
        view: { kind: "review", checkpoint: "L0001", notes: "checker" },
      },
    ],
  );
  // The effects, in the order the transitions called them.
  assert.deepEqual(
    recorded.effects.map((entry) => [entry.effect, ...entry.args]),
    [
      ["checkpoint", "builder", { key: "build:1", label: "the build" }],
      ["deleteNotes", "checker"],
    ],
  );
});

test("the guide's example block and this test's mirror are the same code", () => {
  const guide = fs.readFileSync(path.join(REPO_ROOT, "docs", "v2", "workflows.md"), "utf8");
  const start = guide.indexOf("## A compact custom Workflow");
  assert.ok(start >= 0, "the guide has the example section");
  const block = /```ts\n([\s\S]*?)\n```/.exec(guide.slice(start));
  assert.ok(block !== null, "the section has a TypeScript block");
  const blockText = block[1] ?? "";
  const fromInterface = blockText.slice(blockText.indexOf("interface ProbeData")).trim();
  assert.ok(fromInterface.length > 0, "the example declares ProbeData");

  const own = fs.readFileSync(fileURLToPath(import.meta.url), "utf8");
  const mirrored = /\/\/ <guide-example>\n([\s\S]*?)\n\/\/ <\/guide-example>/.exec(own);
  assert.ok(mirrored !== null, "this test carries the mirror");
  assert.equal(
    (mirrored[1] ?? "").trim(),
    fromInterface,
    "docs/v2/workflows.md's example and this test's mirror have drifted apart",
  );
});

test("every name exported by the authoring module is documented in the guide, and every host.<name> the guide uses is a WorkflowHost member", () => {
  const moduleSource = fs.readFileSync(path.join(REPO_ROOT, "src", "workflows", "index.ts"), "utf8");
  const guide = fs.readFileSync(path.join(REPO_ROOT, "docs", "v2", "workflows.md"), "utf8");

  // Every name in an `export { ... } from` / `export type { ... } from` list.
  const names: string[] = [];
  for (const match of moduleSource.matchAll(/export (?:type )?\{([\s\S]*?)\} from/g)) {
    for (const raw of (match[1] ?? "").split(",")) {
      const name = raw.trim().replace(/^type /, "").trim();
      if (name !== "") names.push(name);
    }
  }
  assert.ok(names.length >= 30, `the authoring module exports its surface (found ${names.length} names)`);
  assert.ok(names.includes("WorkflowDefinition") && names.includes("validateSubagentProposals"));
  for (const name of names) {
    assert.ok(
      new RegExp(`\\b${name}\\b`).test(guide),
      `docs/v2/workflows.md never names the export ${name} of src/workflows/index.ts`,
    );
  }

  // Every `host.<name>` in the guide is a member of the WorkflowHost the
  // engine hands a transition (the guide's Effect table is that interface).
  const members = new Set<string>(Object.keys(probeHostMembers()));
  const used = new Set<string>();
  for (const match of guide.matchAll(/\bhost\.([A-Za-z][A-Za-z0-9]*)/g)) used.add(match[1] as string);
  assert.ok(used.size >= 10, `the guide names the effects (found ${[...used].join(", ")})`);
  for (const name of used) {
    assert.ok(members.has(name), `docs/v2/workflows.md uses host.${name}, which is not a WorkflowHost member`);
  }
  // ...and each WorkflowHost member is documented in the Effects table.
  for (const name of members) {
    assert.ok(
      guide.includes(`host.${name}`),
      `the guide's Effects table does not mention host.${name}`,
    );
  }
});

/** A real WorkflowHost value: its keys are the interface's members. */
function probeHostMembers(): Record<string, unknown> {
  const host: WorkflowHost = {
    options: {},
    limits: DEFAULT_SESSION_LIMITS,
    log: () => {},
    checkpoint: async () => ({ id: "L0001" }),
    integrate: async () => {},
    deleteNotes: async () => {},
    installSkill: async (proposal: SkillProposal): Promise<SkillInstallOutcome> => ({ ok: false, error: proposal.name }),
    runningSubagents: () => [],
    savePlan: async () => {},
    issue: null,
    saveIssueSet: async () => {},
    epic: { graph: () => null, validateStart: () => null, bindingOf: () => null },
    skillLookup: () => ({ library: null, inSession: false }),
    validateSkillProposal: () => null,
    validateSubagentProposal: () => null,
    runSubagent: async () => {
      throw new Error("no Subagents");
    },
    runSubagents: async () => [],
    startSubagents: () => [],
    subagentOutcomes: () => [],
  };
  return Object.fromEntries(Object.keys(host).map((key) => [key, true]));
}

// ---------------------------------------------------------------------------
// The validator's R2 rules
// ---------------------------------------------------------------------------

function tool(name: string, roles: readonly ("worker" | "reviewer" | "orchestrator" | "planner")[]): ControlToolSpec {
  return {
    name,
    label: name,
    description: `${name} tool`,
    roles,
    parameters: Type.Object({}),
    accepted: "ok",
  };
}

/** A minimal valid Workflow the rule tests mutate. */
function smallWorkflow(
  tools: readonly ControlToolSpec[],
  states: WorkflowDefinition<null>["states"],
): WorkflowDefinition<null> {
  return {
    name: "small",
    title: "Small: a validator test Workflow.",
    slots: [
      { id: "worker", role: "worker", name: "Worker", overlay: "persistent" },
      { id: "reviewer", role: "reviewer", name: "Reviewer", overlay: "scratch" },
    ],
    controlTools: tools,
    defaultBindings: { worker: { definition: "worker" }, reviewer: { definition: "reviewer" } },
    initialState: "worker_working",
    initialData: () => null,
    states,
  };
}

const terminalStates = {
  completed: { kind: "terminal", outcome: "completed" },
  failed: { kind: "terminal", outcome: "failed" },
  aborted: { kind: "terminal", outcome: "aborted" },
} as const;

test("a legal tool listed twice in one state is an authoring error", () => {
  const duplicated = smallWorkflow([tool("go", ["worker"])], {
    worker_working: {
      kind: "agent",
      slot: "worker",
      legal: ["go", "go"],
      opening: () => ({ purpose: "task", text: "go" }),
      transition: () => "completed",
    },
    ...terminalStates,
  });
  assert.throws(() => validateWorkflowDefinition(duplicated), (error: unknown) => {
    assert.ok(error instanceof WorkflowDefinitionError);
    assert.match(error.message, /state worker_working lists "go" twice in its legal tools/);
    return true;
  });
});

test("two states of one Slot sharing a legal tool are an authoring error; two different Slots may share one", () => {
  const shared = smallWorkflow([tool("go", ["worker"]), tool("done", ["worker"])], {
    worker_working: {
      kind: "agent",
      slot: "worker",
      legal: ["go"],
      opening: () => ({ purpose: "task", text: "go" }),
      transition: () => "worker_finishing",
    },
    worker_finishing: {
      kind: "agent",
      slot: "worker",
      legal: ["done", "go"],
      opening: () => ({ purpose: "task", text: "finish" }),
      transition: () => "completed",
    },
    ...terminalStates,
  });
  assert.throws(() => validateWorkflowDefinition(shared), (error: unknown) => {
    assert.ok(error instanceof WorkflowDefinitionError);
    assert.match(error.message, /states worker_working and worker_finishing are both Slot "worker"/);
    assert.match(error.message, /both list the legal tool "go"/);
    return true;
  });

  // The same tool in states of two different Slots is fine (the control tool
  // names both Roles here): the rule is per Slot, as recovery's count is.
  const acrossSlots = smallWorkflow([tool("go", ["worker", "reviewer"]), tool("check", ["reviewer"])], {
    worker_working: {
      kind: "agent",
      slot: "worker",
      legal: ["go"],
      opening: () => ({ purpose: "task", text: "work" }),
      transition: () => "reviewer_checking",
    },
    reviewer_checking: {
      kind: "agent",
      slot: "reviewer",
      legal: ["check", "go"],
      opening: () => ({ purpose: "review", text: "check" }),
      transition: () => "completed",
    },
    ...terminalStates,
  });
  assert.doesNotThrow(() => validateWorkflowDefinition(acrossSlots));
});

// ---------------------------------------------------------------------------
// The authoring helpers
// ---------------------------------------------------------------------------

test("validateSubagentProposals checks a whole proposal as one batch and stops at the first refusal", () => {
  const seen: Array<{ child: Record<string, unknown>; index: number; batchSize: number }> = [];
  const host = {
    validateSubagentProposal: (child: Record<string, unknown>, context?: { index: number; batchSize: number }) => {
      seen.push({ child, index: context?.index ?? -1, batchSize: context?.batchSize ?? -1 });
      return child.workflow === "ghost" ? 'there is no Workflow "ghost".' : null;
    },
  } as unknown as WorkflowHost;
  const children = [
    { workflow: "one-shot", brief: "a" },
    { workflow: "ghost", brief: "b" },
    { workflow: "one-shot", brief: "c" },
  ];
  const reason = validateSubagentProposals(host, children);
  assert.equal(reason, 'there is no Workflow "ghost".');
  assert.deepEqual(
    seen.map((entry) => [entry.child.workflow, entry.index, entry.batchSize]),
    [
      ["one-shot", 0, 3],
      ["ghost", 1, 3],
    ],
    "every child is checked as part of the one proposal of 3, and the third is not reached",
  );
  assert.equal(
    validateSubagentProposals(
      { validateSubagentProposal: () => null } as unknown as WorkflowHost,
      [{ workflow: "one-shot", brief: "a" }],
    ),
    null,
  );
});

test("stringParam and stringListParam read handoff arguments defensively", () => {
  assert.equal(stringParam("  hello  ", "fallback"), "hello");
  assert.equal(stringParam("", "fallback"), "fallback");
  assert.equal(stringParam("   ", "fallback"), "fallback");
  assert.equal(stringParam(undefined, "fallback"), "fallback");
  assert.equal(stringParam(42, "fallback"), "fallback");
  assert.deepEqual(stringListParam(["a", 2, true]), ["a", "2", "true"]);
  assert.deepEqual(stringListParam("not a list"), []);
  assert.deepEqual(stringListParam(undefined), []);
});

test("the engine helpers the authoring module exports are the shipped ones", async () => {
  // nudgeMessage names the state and the legal tools; MAX_NUDGES is 3.
  const nudge = nudgeMessage("worker_working", ["submit_result", "propose_skill_install"]);
  assert.match(nudge, /worker_working/);
  assert.match(nudge, /submit_result or propose_skill_install/);
  assert.equal(MAX_NUDGES, 3);
  // slotOverlayFor honours overlayWhen only for the Slot that has one.
  const slot: SlotSpec = {
    id: "orchestrator",
    role: "orchestrator",
    name: "Orchestrator",
    overlay: "read-only",
    overlayWhen: { option: "orchestratorWrites", overlay: "persistent" },
  };
  assert.equal(slotOverlayFor(slot, { orchestratorWrites: true }), "persistent");
  assert.equal(slotOverlayFor(slot, { orchestratorWrites: false }), "read-only");
  assert.equal(slotOverlayFor(slot, undefined), "read-only");
  // A transition that names a state the Workflow does not declare fails the
  // run with the engine's error.
  const broken: WorkflowDefinition<ProbeData> = {
    ...PROBE_WORKFLOW,
    name: "broken",
    states: {
      ...PROBE_WORKFLOW.states,
      builder_building: {
        kind: "agent",
        slot: "builder",
        legal: ["build_done"],
        opening: () => ({ purpose: "task", text: "x" }),
        transition: () => "nowhere",
      },
    },
  };
  const recorded = fakeHost({ "builder_building:builder:1": handoff("build_done", { note: "n" }) });
  await assert.rejects(
    () => runWorkflow(broken, recorded.host),
    /named an unknown state "nowhere"/,
  );
});
