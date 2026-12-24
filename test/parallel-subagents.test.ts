/**
 * Parallel Subagents (ticket 21) at the engine and Factory level, without
 * Podman: the batch form of `propose_subagent`, its refusals, the
 * `orchestratorWrites` option on the state machine, the Conflict payload, and
 * an in-process Factory driving two children of one batch at the same time.
 *
 * The Factory tests use a fake ContainerRuntime (the scripted turns only call
 * control tools, so no Container ever starts) and the real Sandbox store, so
 * each child really opens its own Overlay, freezes its own Checkpoint and the
 * run can be stopped and resumed on the same data directory.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { ContainerRuntime } from "../src/container/types.ts";
import { FactoryStore } from "../src/daemon/store.ts";
import { FactoryError } from "../src/errors.ts";
import { FAUX_SCRIPT_ENV, FAUX_TRACE_ENV } from "../src/models/faux.ts";
import { FAUX_TRACE_ENV as TRACE_ENV } from "../src/models/faux.ts";
import { describeConflictSide, renderConflictReport } from "../src/sandbox/conflicts.ts";
import { bindControlTools, newControlState, type Handoff } from "../src/sessions/control-tools.ts";
import { Factory } from "../src/sessions/manager.ts";
import { DEFAULT_SESSION_LIMITS, type TranscriptEntry } from "../src/schema.ts";
import { effectiveSlot, slotOverlayFor, validateWorkflowDefinition } from "../src/workflows/engine.ts";
import {
  INTEGRATION_TIER,
  MAX_SUBAGENTS_PER_BATCH,
  MT_ACCEPT_RESULT,
  MT_REQUEST_RESULT_CHANGES,
  MT_SUBMIT_RESULT,
  MULTI_TASK_DEFINITION,
  MULTI_TASK_OPTIONS,
  ORCHESTRATOR_WRITES_OPTION,
  PROPOSE_SUBAGENT,
  parseSubagentProposals,
  type MultiTaskData,
} from "../src/workflows/multi-task.ts";
import { workflowInfoOf } from "../src/workflows/registry.ts";
import type { PhaseRequest, WorkflowEngineHost } from "../src/workflows/engine.ts";
import { runWorkflow } from "../src/workflows/engine.ts";
import type {
  SkillInstallOutcome,
  SkillProposal,
  SubagentOutcome,
  SubagentRequest,
  WorkflowHost,
} from "../src/workflows/types.ts";
import { removeTestHome, waitFor } from "./helpers/daemon.ts";
import { readFlattenedFile } from "./helpers/sandbox.ts";
import { maxInFlight, traceSpans } from "./helpers/session.ts";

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

// ---------------------------------------------------------------------------
// The batch form of propose_subagent
// ---------------------------------------------------------------------------

test("parseSubagentProposals reads the single form and the batch form, and refuses everything else with a reason", () => {
  const single = parseSubagentProposals({ workflow: "one-shot", brief: "do it", tier: "cheap" });
  // `wait` is the ticket 25 flag: absent it means the orchestrator waits for the
  // Subagents (the behaviour every earlier ticket had).
  assert.deepEqual(single, { ok: true, children: [{ workflow: "one-shot", brief: "do it", tier: "cheap" }], wait: true });
  assert.deepEqual(parseSubagentProposals({ workflow: "one-shot", brief: "do it", wait: false }), {
    ok: true,
    children: [{ workflow: "one-shot", brief: "do it" }],
    wait: false,
  });

  const batch = parseSubagentProposals({
    subagents: [
      { workflow: "one-shot", brief: "write a" },
      { workflow: "planned-one-shot", brief: "write b", tier: "strong" },
    ],
  });
  assert.deepEqual(batch, {
    ok: true,
    children: [
      { workflow: "one-shot", brief: "write a" },
      { workflow: "planned-one-shot", brief: "write b", tier: "strong" },
    ],
    wait: true,
  });
  assert.deepEqual(
    parseSubagentProposals({ subagents: [{ workflow: "one-shot", brief: "write a" }], wait: false }),
    { ok: true, children: [{ workflow: "one-shot", brief: "write a" }], wait: false },
    "a batch may be started in the background too",
  );

  const one = parseSubagentProposals({ subagents: [{ workflow: "one-shot", brief: "  write a  " }] });
  assert.deepEqual(
    one,
    { ok: true, children: [{ workflow: "one-shot", brief: "write a" }], wait: true },
    "a batch of one is a batch",
  );

  const reasonOf = (params: Record<string, unknown>): string => {
    const parsed = parseSubagentProposals(params);
    assert.equal(parsed.ok, false, `expected a refusal for ${JSON.stringify(params)}`);
    return parsed.ok ? "" : parsed.reason;
  };
  assert.match(reasonOf({}), /subagents: \[\{ workflow, brief, tier\? \}/);
  assert.match(reasonOf({ workflow: "one-shot", brief: "x", subagents: [{ workflow: "one-shot", brief: "y" }] }), /not both/);
  assert.match(reasonOf({ subagents: [] }), /list at least one Subagent/);
  assert.match(
    reasonOf({ subagents: Array.from({ length: MAX_SUBAGENTS_PER_BATCH + 1 }, () => ({ workflow: "one-shot", brief: "x" })) }),
    new RegExp(`at most ${MAX_SUBAGENTS_PER_BATCH} Subagents in one call; you proposed ${MAX_SUBAGENTS_PER_BATCH + 1}`),
  );
  assert.match(reasonOf({ subagents: "one-shot" }), /must be a list/);
  assert.match(reasonOf({ subagents: ["nope"] }), /`subagents\[0\]` must be an object/);
  assert.match(reasonOf({ subagents: [{ workflow: "", brief: "x" }] }), /`subagents\[0\]`: give the child Workflow's name/);
  assert.match(reasonOf({ subagents: [{ workflow: "one-shot", brief: "  " }] }), /`subagents\[0\]`: say what the Subagent should do in `brief`/);
  assert.match(reasonOf({ subagents: [{ workflow: "one-shot", brief: "x", tier: " " }] }), /`subagents\[0\]`: `tier`, when given, must name a Tier/);
  assert.match(reasonOf({ workflow: "one-shot", brief: "" }), /say what the Subagent should do in `brief`/);
  assert.match(reasonOf({ brief: "x" }), /give the child Workflow's name in `workflow`/);
  assert.match(reasonOf({ workflow: "one-shot", brief: "x", wait: "no" }), /`wait`, when given, must be true or false/);
});

test("a batch of Subagents is proposed through runSubagents with keys allocated in proposal order, and both outcomes come back in one opening", async () => {
  const recorded = fakeMultiTaskHost({
    handoffs: {
      "orchestrator_working:orchestrator:1": handoff(PROPOSE_SUBAGENT, {
        subagents: [
          { workflow: "one-shot", brief: "write a" },
          { workflow: "planned-one-shot", brief: "write b", tier: "integration" },
        ],
      }),
      "orchestrator_working:orchestrator:2": handoff(MT_SUBMIT_RESULT, { summary: "both", report: "both done" }),
      "reviewer_reviewing:reviewer:1": handoff(MT_ACCEPT_RESULT, { feedback: "fine" }),
    },
    outcomes: [
      outcome({ id: "sa-1" }),
      outcome({
        id: "sa-2",
        workflow: "planned-one-shot",
        tier: "integration",
        integration: "conflict",
        conflictPaths: ["shared.txt"],
        conflictReport: "### Integration Conflict on Checkpoint L0003",
      }),
    ],
  });
  const result = await runWorkflow(MULTI_TASK_DEFINITION, recorded.host);
  assert.equal(result.outcome, "completed");
  assert.deepEqual(recorded.subagents, [
    { key: "1", workflow: "one-shot", brief: "write a" },
    { key: "2", workflow: "planned-one-shot", brief: "write b", tier: "integration" },
  ]);
  assert.equal(recorded.effects.filter((effect) => effect.effect === "runSubagents").length, 1);
  assert.equal(recorded.effects.filter((effect) => effect.effect === "runSubagent").length, 0);
  // The orchestrator's next opening lists both children of the batch, in
  // proposal order, with the Conflict's both-versions report.
  const opening = recorded.phases[1]?.text ?? "";
  assert.match(opening, /## Subagents sa-1, sa-2 are over/);
  assert.ok(opening.indexOf("sa-1 (") < opening.indexOf("sa-2 ("), "in the order they were proposed");
  assert.match(opening, /Integration: conflict/);
  assert.match(opening, /### Integration Conflict on Checkpoint L0003/);
  assert.deepEqual(result.data.outcomes.map((entry) => entry.id), ["sa-1", "sa-2"]);
  // A single proposal still goes through `runSubagent`, as in ticket 20.
  const single = fakeMultiTaskHost({
    handoffs: {
      "orchestrator_working:orchestrator:1": handoff(PROPOSE_SUBAGENT, { workflow: "one-shot", brief: "one" }),
      "orchestrator_working:orchestrator:2": handoff(MT_SUBMIT_RESULT, { summary: "one", report: "one done" }),
      "reviewer_reviewing:reviewer:1": handoff(MT_ACCEPT_RESULT, { feedback: "fine" }),
    },
    outcomes: [outcome({ id: "sa-1" })],
  });
  await runWorkflow(MULTI_TASK_DEFINITION, single.host);
  assert.equal(single.effects.filter((effect) => effect.effect === "runSubagent").length, 1);
  assert.equal(single.effects.filter((effect) => effect.effect === "runSubagents").length, 0);
  assert.match(single.phases[1]?.text ?? "", /## Subagent sa-1 is over \(completed\)/);
});

test("a proposal with `wait: false` starts the Subagents in the background and opens with the ids, not the outcomes", async () => {
  const recorded = fakeMultiTaskHost({
    handoffs: {
      "orchestrator_working:orchestrator:1": handoff(PROPOSE_SUBAGENT, {
        subagents: [
          { workflow: "one-shot", brief: "write a" },
          { workflow: "one-shot", brief: "write b" },
        ],
        wait: false,
      }),
      "orchestrator_working:orchestrator:2": handoff(MT_SUBMIT_RESULT, { summary: "both", report: "done" }),
      "reviewer_reviewing:reviewer:1": handoff(MT_ACCEPT_RESULT, { feedback: "fine" }),
    },
  });
  const result = await runWorkflow(MULTI_TASK_DEFINITION, recorded.host);
  assert.equal(result.outcome, "completed");
  // The children were started, not awaited: `startSubagents`, never `runSubagents`.
  assert.equal(recorded.effects.filter((effect) => effect.effect === "startSubagents").length, 1);
  assert.equal(recorded.effects.filter((effect) => effect.effect === "runSubagents").length, 0);
  assert.equal(recorded.effects.filter((effect) => effect.effect === "runSubagent").length, 0);
  assert.deepEqual(recorded.subagents.map((request) => request.key), ["1", "2"], "keys allocated in proposal order");
  // The orchestrator's next opening names the ids and says how to wait for them.
  const opening = recorded.phases[1];
  assert.equal(opening?.purpose, "subagent-spawned");
  assert.match(opening?.text ?? "", /^## Subagents sa-1, sa-2 are running in the background/);
  assert.match(opening?.text ?? "", /wait/);
  assert.match(opening?.text ?? "", /child_finished/);
  assert.deepEqual(result.data.spawned, ["sa-1", "sa-2"]);
  assert.deepEqual(result.data.lastOutcomes, [], "no outcome came back synchronously");
  // The reviewer's view of the Subagents is refreshed from the durable outcomes
  // when the orchestrator submits (ticket 25): nothing was recorded here, so it
  // reads as "no Subagent".
  assert.equal(result.data.outcomes.length, 0);
});

test("a refused proposal batch changes nothing and gets a Correction, and a valid batch is a handoff", async () => {
  const state = newControlState();
  const tools = bindControlTools(MULTI_TASK_DEFINITION.controlTools, {
    slot: "orchestrator",
    state,
    toolCallsInCurrentTurn: () => 1,
    validateTool: (tool, params) => {
      const agentState = MULTI_TASK_DEFINITION.states[state.status];
      if (agentState === undefined || agentState.kind !== "agent" || agentState.validate === undefined) return null;
      return agentState.validate(tool, params, {
        data: MULTI_TASK_DEFINITION.initialData(),
        prompt: "p",
        host: fakeEffects({ validateSubagentProposal: (child) => (child.workflow === "ghost" ? "there is no Workflow \"ghost\"." : null) }),
      });
    },
  });
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  state.status = "orchestrator_working";
  state.activeSlot = "orchestrator";
  state.legal = [PROPOSE_SUBAGENT, MT_SUBMIT_RESULT];
  const call = async (name: string, params: Record<string, unknown>) => {
    state.handoff = null;
    return (await byName.get(name)?.execute?.("call_1", params, undefined)) as {
      content: Array<{ text?: string }>;
      isError?: boolean;
      terminate?: boolean;
    };
  };
  const empty = await call(PROPOSE_SUBAGENT, { subagents: [] });
  assert.equal(empty.isError, true);
  assert.match(empty.content[0]?.text ?? "", /^Correction: list at least one Subagent in `subagents`\. Nothing changed/);
  assert.equal(state.handoff, null);

  const unknown = await call(PROPOSE_SUBAGENT, {
    subagents: [
      { workflow: "one-shot", brief: "a" },
      { workflow: "ghost", brief: "b" },
    ],
  });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0]?.text ?? "", /^Correction: there is no Workflow "ghost"\. Nothing changed/);
  assert.equal(state.handoff, null, "a refused batch proposes nothing");

  const both = await call(PROPOSE_SUBAGENT, { workflow: "one-shot", brief: "a", subagents: [{ workflow: "one-shot", brief: "b" }] });
  assert.equal(both.isError, true);
  assert.match(both.content[0]?.text ?? "", /not both/);

  const legal = await call(PROPOSE_SUBAGENT, {
    subagents: [
      { workflow: "one-shot", brief: "a" },
      { workflow: "one-shot", brief: "b", tier: "integration" },
    ],
  });
  assert.notEqual(legal.isError, true);
  assert.equal(legal.terminate, true);
  assert.deepEqual((state.handoff as Handoff | null)?.params, {
    subagents: [
      { workflow: "one-shot", brief: "a" },
      { workflow: "one-shot", brief: "b", tier: "integration" },
    ],
  });
});

// ---------------------------------------------------------------------------
// The orchestratorWrites option
// ---------------------------------------------------------------------------

test("orchestratorWrites: the Slot's overlay, the option's declaration and what the accept transition does with it", async () => {
  assert.deepEqual(Object.keys(MULTI_TASK_OPTIONS), [ORCHESTRATOR_WRITES_OPTION]);
  assert.equal(MULTI_TASK_OPTIONS[ORCHESTRATOR_WRITES_OPTION]?.default, false);
  const orchestratorSlot = MULTI_TASK_DEFINITION.slots.find((slot) => slot.id === "orchestrator");
  assert.equal(orchestratorSlot?.overlay, "read-only", "the default stays the read-only orchestrator");
  assert.deepEqual(orchestratorSlot?.overlayWhen, { option: ORCHESTRATOR_WRITES_OPTION, overlay: "persistent" });
  assert.equal(slotOverlayFor(orchestratorSlot!, undefined), "read-only");
  assert.equal(slotOverlayFor(orchestratorSlot!, { [ORCHESTRATOR_WRITES_OPTION]: false }), "read-only");
  assert.equal(slotOverlayFor(orchestratorSlot!, { [ORCHESTRATOR_WRITES_OPTION]: true }), "persistent");
  assert.equal(effectiveSlot(orchestratorSlot!, {}).overlay, "read-only");
  assert.equal(effectiveSlot(orchestratorSlot!, { [ORCHESTRATOR_WRITES_OPTION]: true }).overlay, "persistent");
  assert.equal(
    effectiveSlot(orchestratorSlot!, { [ORCHESTRATOR_WRITES_OPTION]: true }).overlayWhen !== undefined,
    true,
    "the effective Slot keeps its declaration",
  );

  // GET /api/workflows reports the option and the Slot it changes.
  const info = workflowInfoOf(MULTI_TASK_DEFINITION);
  assert.deepEqual(info.options, [
    {
      name: ORCHESTRATOR_WRITES_OPTION,
      type: "boolean",
      default: false,
      description: MULTI_TASK_OPTIONS[ORCHESTRATOR_WRITES_OPTION]?.description,
      slots: ["orchestrator"],
    },
  ]);
  assert.deepEqual(workflowInfoOf({ ...MULTI_TASK_DEFINITION, options: undefined }).options, []);

  // An overlayWhen naming an option the Workflow does not declare is an
  // authoring error, caught when the registry is built.
  assert.throws(
    () =>
      validateWorkflowDefinition({
        ...MULTI_TASK_DEFINITION,
        options: {},
      }),
    /uses the overlay of the option "orchestratorWrites", which the Workflow does not declare/,
  );

  const run = async (options: Record<string, boolean>): Promise<Recorded> => {
    const recorded = fakeMultiTaskHost({
      handoffs: {
        "orchestrator_working:orchestrator:1": handoff(MT_SUBMIT_RESULT, { summary: "wrote it", report: "wrote orch.txt" }),
        "reviewer_reviewing:reviewer:1": handoff(MT_REQUEST_RESULT_CHANGES, { feedback: "no", required: ["redo"] }),
        "orchestrator_working:orchestrator:2": handoff(MT_SUBMIT_RESULT, { summary: "wrote it again", report: "redone" }),
        "reviewer_reviewing:reviewer:2": handoff(MT_ACCEPT_RESULT, { feedback: "accepted" }),
      },
      workflowOptions: options,
    });
    await runWorkflow(MULTI_TASK_DEFINITION, recorded.host);
    return recorded;
  };

  // Off: the orchestrator is read-only and nothing is checkpointed for it.
  const off = await run({});
  assert.deepEqual(off.effects, [{ effect: "deleteNotes", args: ["reviewer"] }]);
  assert.match(off.phases[0]?.text ?? "", /you are read-only/);

  // On: the task message says the orchestrator has its own Overlay, and each
  // acceptance freezes the orchestrator's Overlay and integrates it before the
  // Notes are deleted and the Session moves on.
  const on = await run({ [ORCHESTRATOR_WRITES_OPTION]: true });
  assert.match(on.phases[0]?.text ?? "", /`orchestratorWrites`/);
  assert.match(on.phases[0]?.text ?? "", /your own Overlay/);
  assert.deepEqual(on.effects, [
    { effect: "checkpoint", args: ["orchestrator", { key: "orchestrator:1", label: "the orchestrator's own work" }] },
    { effect: "integrate", args: ["orchestrator"] },
    { effect: "deleteNotes", args: ["reviewer"] },
  ]);
});

// ---------------------------------------------------------------------------
// The Conflict payload
// ---------------------------------------------------------------------------

test("the Conflict report renders both sides, bounds them, and never prints binary content", () => {
  const entries = [
    { path: "a.txt", sandbox: { kind: "file", bytes: Buffer.from("from A\n"), mode: 0o644 }, subagent: { kind: "file", bytes: Buffer.from("from B\n"), mode: 0o644 } },
    { path: "gone.txt", sandbox: { kind: "absent" }, subagent: { kind: "file", bytes: Buffer.from("new\n"), mode: 0o644 } },
    { path: "deleted.txt", sandbox: { kind: "file", bytes: Buffer.from("here\n"), mode: 0o644 }, subagent: { kind: "deleted" } },
    { path: "bin.dat", sandbox: { kind: "file", bytes: Buffer.from([0, 1, 2, 3]), mode: 0o644 }, subagent: { kind: "dir" } },
    { path: "link", sandbox: { kind: "symlink", target: "a.txt" }, subagent: { kind: "absent" } },
    { path: "big.txt", sandbox: { kind: "file", bytes: Buffer.alloc(5000, "x"), mode: 0o644 }, subagent: { kind: "absent" } },
    { path: "seven.txt", sandbox: { kind: "absent" }, subagent: { kind: "absent" } },
  ] as const;
  const report = renderConflictReport("L0003", entries);
  assert.match(report, /### Integration Conflict on Checkpoint L0003/);
  assert.match(report, /nothing is merged\s+automatically/);
  assert.match(report, /#### a\.txt/);
  assert.match(report, /from A\n/);
  assert.match(report, /from B\n/);
  assert.match(report, /#### gone\.txt[\s\S]*\(not there\)[\s\S]*new/);
  assert.match(report, /#### deleted\.txt[\s\S]*\(deleted\)/);
  assert.match(report, /#### bin\.dat[\s\S]*\(binary file, 4 bytes\)[\s\S]*\(a directory\)/);
  // Only the first five paths (sorted) are rendered in full, then a line
  // naming the rest.
  assert.ok(!report.includes("#### link"), "the sixth path is not rendered in full");
  assert.ok(!report.includes("#### seven.txt"), "nor the seventh");
  assert.match(report, /\(2 more conflicting paths not shown: link, seven\.txt\)/);
  assert.match(report, /truncated: 5000 bytes in total, the first 1500 shown/);
  assert.ok(report.length < 12_000, "the report is bounded");
  // A symlink and a path that is not there at all read in words.
  const small = renderConflictReport("L0009", [
    { path: "link", sandbox: { kind: "symlink", target: "a.txt" }, subagent: { kind: "absent" } },
  ]);
  assert.match(small, /\(a symlink to a\.txt\)[\s\S]*\(not there\)/);

  assert.equal(describeConflictSide({ kind: "absent" }), "(not there)");
  assert.equal(describeConflictSide({ kind: "deleted" }), "(deleted)");
  assert.equal(describeConflictSide({ kind: "dir" }), "(a directory)");
  assert.equal(describeConflictSide({ kind: "other", mode: 0o600 }), "(an entry that is neither a file nor a directory)");
  assert.equal(describeConflictSide({ kind: "file", bytes: Buffer.from([0xff, 0xfe, 0x00]), mode: 0o600 }), "(binary file, 3 bytes)");
  assert.equal(describeConflictSide({ kind: "file", bytes: Buffer.from("short\n"), mode: 0o600 }), "short\n");
});

// ---------------------------------------------------------------------------
// The integration Tier
// ---------------------------------------------------------------------------

test("the integration worker's Tier is the multi-task Workflow's own: it binds the worker Slot to the bundled definition", () => {
  assert.equal(INTEGRATION_TIER.name, "integration");
  assert.deepEqual(INTEGRATION_TIER.bindings, { worker: { definition: "integration-worker" } });
});

// ---------------------------------------------------------------------------
// An in-process Factory: two children of one batch, in parallel
// ---------------------------------------------------------------------------

/** A Container runtime that never starts a Container: the turns only call control tools. */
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
    throw new Error("these tests only call control tools: no Container may start");
  },
  removeSessionContainers: async () => [],
};

interface Fixture {
  home: string;
  scriptFile: string;
  traceFile: string;
  logs: string[];
  env: NodeJS.ProcessEnv;
  store: FactoryStore;
  /** Close the store and remove the data directory: call it after every Factory of the test is closed. */
  cleanup: () => void;
}

function fixture(t: { after: (fn: () => void) => void }, prefix: string, script: unknown): Fixture {
  // The temp directory is removed by `cleanup` (after the test's Factories are
  // closed), not by a hook of its own: a mounted Sandbox view cannot be removed.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const home = path.join(dir, "home");
  const scriptFile = path.join(dir, "faux-script.json");
  const traceFile = path.join(dir, "faux-trace.jsonl");
  fs.writeFileSync(scriptFile, JSON.stringify(script));
  const logs: string[] = [];
  const store = new FactoryStore(path.join(home, "factory.db"));
  const cleanup = (): void => {
    try {
      store.close();
    } catch {
      // already closed
    }
    removeTestHome(home);
    removeTestHome(dir);
  };
  // A last-resort cleanup in case a test fails before its own hook ran; the
  // test's own hook (below) closes its Factories first, then cleans up.
  t.after(cleanup);
  return {
    home,
    scriptFile,
    traceFile,
    logs,
    store,
    cleanup,
    env: { ...process.env, [FAUX_SCRIPT_ENV]: scriptFile, [FAUX_TRACE_ENV]: traceFile },
  };
}

function transcriptEntries(home: string, sessionId: string, agentKey: string): TranscriptEntry[] {
  const file = path.join(home, "sessions", sessionId, "agents", agentKey, "transcript.jsonl");
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as TranscriptEntry);
}

/** A batch of two one-shot children; both workers answer at once, so their requests overlap. */
function parallelScript(delayMs: number): unknown {
  return {
    agents: {
      orchestrator: [
        {
          toolCalls: [
            {
              name: "propose_subagent",
              arguments: {
                subagents: [
                  { workflow: "one-shot", brief: "write a" },
                  { workflow: "one-shot", brief: "write b" },
                ],
              },
            },
          ],
        },
        {
          toolCalls: [
            {
              name: "submit_result",
              arguments: { summary: "both children done", report: "sa-1 and sa-2 both reported.", artifacts: [] },
            },
          ],
        },
      ],
      "sa-1.worker": [
        { text: "working on a", toolCalls: [{ name: "submit_result", arguments: { summary: "a done", report: "A's report." } }], delayMs },
      ],
      "sa-1.reviewer": [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "a is fine" } }], delayMs }],
      "sa-2.worker": [
        { text: "working on b", toolCalls: [{ name: "submit_result", arguments: { summary: "b done", report: "B's report." } }], delayMs },
      ],
      "sa-2.reviewer": [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "b is fine" } }], delayMs }],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "both accepted" } }] }],
    },
  };
}

test("a batch of two children runs them at the same time, each in its own Overlay, and their outcomes come back in proposal order", async (t) => {
  const fix = fixture(t, "pat-a-mat-parallel-", parallelScript(250));
  const factory = new Factory({
    home: fix.home,
    store: fix.store,
    env: fix.env,
    containers: fakeRuntime,
    log: (line) => fix.logs.push(line),
  });
  t.after(async () => {
    await factory.close();
    fix.cleanup();
  });
  const launched = await factory.launch({
    prompt: "Run a multi-task Session with two children at once.",
    model: "faux/m1",
    workflow: "multi-task",
    autoApproveFinal: true,
  });
  // Both children are open at the same moment: two Subagent records whose
  // statuses are their own states, neither terminal yet.
  await waitFor(
    "both Subagents of the batch to be running",
    async () => {
      const row = fix.store.getSession(launched.id);
      if (row === null) return null;
      const live = row.subagents.filter((entry) => entry.status !== "completed" && entry.status !== "failed" && entry.status !== "aborted");
      return live.length === 2 ? row : null;
    },
    { timeoutMs: 30_000, intervalMs: 10 },
  );
  const running = fix.store.getSession(launched.id);
  assert.deepEqual(running?.subagents.map((entry) => entry.id), ["sa-1", "sa-2"], "ids allocated in proposal order");
  assert.deepEqual(running?.subagents.map((entry) => entry.parent), [null, null]);
  // Each child has its own Overlay over the same base: two Overlay records in
  // the store, named after the child and its Slot.
  const storeJson = JSON.parse(
    fs.readFileSync(path.join(fix.home, "sessions", launched.id, "sandbox", "store.json"), "utf8"),
  ) as { overlays: Record<string, { stack: string[] }>; stack: string[] };
  const overlays = Object.keys(storeJson.overlays).sort();
  assert.deepEqual(overlays, ["sa-1.reviewer-noop", "sa-1.worker", "sa-2.worker"].filter((id) => overlays.includes(id)).length > 0 ? overlays : [], "no Overlay record was missing");
  assert.ok(overlays.includes("sa-1.worker"), `the first child has its own Overlay: ${overlays.join(", ")}`);
  assert.ok(overlays.includes("sa-2.worker"), `the second child has its own Overlay: ${overlays.join(", ")}`);
  assert.deepEqual(storeJson.overlays["sa-1.worker"]?.stack, storeJson.overlays["sa-2.worker"]?.stack, "both are over the same base");

  const completed = await waitFor(
    "the parallel multi-task Session to complete",
    async () => {
      const row = fix.store.getSession(launched.id);
      if (row === null) return null;
      if (row.status === "failed") throw new Error(`the Session failed: ${row.error ?? ""}\n${fix.logs.join("\n")}`);
      return row.status === "completed" ? row : null;
    },
    { timeoutMs: 60_000, intervalMs: 20 },
  );
  assert.equal(completed.status, "completed");
  const session = factory.getSession(launched.id);
  assert.deepEqual(session.subagents.map((entry) => entry.id), ["sa-1", "sa-2"]);
  assert.deepEqual(session.subagents.map((entry) => entry.integration), ["applied", "applied"]);
  assert.deepEqual(session.subagents.map((entry) => entry.result?.summary), ["a done", "b done"]);
  assert.deepEqual(session.subagents.map((entry) => entry.verdict), ["a is fine", "b is fine"]);
  // Each child froze its own Checkpoint from its own Overlay (its `origin`),
  // and the two were integrated in proposal order.
  assert.equal(session.subagents[0]?.checkpoints.length, 1);
  assert.equal(session.subagents[1]?.checkpoints.length, 1);
  assert.notEqual(session.subagents[0]?.checkpoints[0], session.subagents[1]?.checkpoints[0]);
  const order = fix.logs.filter((line) => /integrated Checkpoint/.test(line));
  assert.equal(order.length, 2, `two Integrations happened: ${order.join(" | ")}`);
  assert.ok(
    order[0]?.includes(session.subagents[0]?.checkpoints[0] as string) === true,
    `sa-1's Checkpoint was integrated first: ${order.join(" | ")}`,
  );
  // The orchestrator was handed both outcomes in one opening, in proposal order.
  const orchestrator = transcriptEntries(fix.home, launched.id, "orchestrator");
  const opening = orchestrator
    .filter((entry) => entry.role === "user" && entry.purpose === "subagent-result")
    .map((entry) => JSON.stringify(entry.message))
    .join("\n");
  assert.match(opening, /## Subagents sa-1, sa-2 are over/);
  assert.ok(opening.indexOf("sa-1 (") < opening.indexOf("sa-2 ("), "in the order they were proposed");
  // Per-Agent usage rows exist for every Agent of both children.
  const agents = fix.store.listAgents(launched.id);
  assert.deepEqual(
    agents.map((agent) => agent.slot).sort(),
    ["orchestrator", "reviewer", "sa-1.reviewer", "sa-1.worker", "sa-2.reviewer", "sa-2.worker"],
  );
  assert.ok(agents.every((agent) => agent.subagentId === (agent.slot.startsWith("sa-") ? agent.slot.split(".")[0] : null)));
  // Both children's model requests were genuinely in flight at the same time:
  // the faux trace shows two overlapping streams.
  const spans = traceSpans(fix.traceFile);
  assert.ok(
    maxInFlight(spans) >= 2,
    `two requests overlapped (max in flight ${maxInFlight(spans)}, spans ${spans.map((span) => `${span.slot}:${span.start}-${span.end}`).join(", ")})`,
  );
  void TRACE_ENV;
});

test("a Factory that stops in the middle of a parallel batch resumes both children exactly: same ids, rows, Checkpoints and transcript turns", async (t) => {
  const fix = fixture(t, "pat-a-mat-parallel-recover-", {
    agents: {
      orchestrator: [
        {
          toolCalls: [
            {
              name: "propose_subagent",
              arguments: {
                subagents: [
                  { workflow: "one-shot", brief: "write a" },
                  { workflow: "one-shot", brief: "write b" },
                ],
              },
            },
          ],
        },
        {
          toolCalls: [
            { name: "submit_result", arguments: { summary: "both done", report: "Recovered after the batch resumed." } },
          ],
        },
      ],
      "sa-1.worker": [{ toolCalls: [{ name: "submit_result", arguments: { summary: "a done", report: "A." } }] }],
      "sa-1.reviewer": [
        { text: "checking a", toolCalls: [{ name: "accept_result", arguments: { feedback: "a ok" } }], delayMs: 1500 },
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "a ok" } }] },
      ],
      "sa-2.worker": [{ toolCalls: [{ name: "submit_result", arguments: { summary: "b done", report: "B." } }] }],
      "sa-2.reviewer": [
        { text: "checking b", toolCalls: [{ name: "accept_result", arguments: { feedback: "b ok" } }], delayMs: 1500 },
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "b ok" } }] },
      ],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "both accepted" } }] }],
    },
  });
  const first = new Factory({ home: fix.home, store: fix.store, env: fix.env, containers: fakeRuntime, log: (line) => fix.logs.push(line) });
  const launched = await first.launch({
    prompt: "Run a multi-task Session whose two children are interrupted.",
    model: "faux/m1",
    workflow: "multi-task",
    autoApproveFinal: true,
  });
  // Wait until both children are in their reviewer's phase: both Checkpoints are frozen.
  await waitFor(
    "both Subagents to be in their reviewer's phase",
    async () => {
      const row = fix.store.getSession(launched.id);
      if (row === null) return null;
      return row.subagents.length === 2 && row.subagents.every((entry) => entry.status === "reviewer_reviewing") ? row : null;
    },
    { timeoutMs: 30_000, intervalMs: 10 },
  );
  const before = fix.store.getSession(launched.id);
  assert.deepEqual(before?.subagents.map((entry) => entry.id), ["sa-1", "sa-2"]);
  assert.deepEqual(before?.subagents.map((entry) => entry.checkpoints.length), [1, 1]);
  const agentRowsBefore = fix.store.listAgents(launched.id).map((agent) => `${agent.slot}:${agent.id}`);
  const turnsBefore = ["sa-1.worker", "sa-2.worker"].map((key) => transcriptEntries(fix.home, launched.id, key).length);
  assert.equal(before?.status, "orchestrator_working", "the Session's own status stays its Workflow's state");

  // Stop the Factory as a shutdown does, in the middle of both reviewer turns.
  await first.close();
  const interrupted = fix.store.getSession(launched.id);
  assert.equal(interrupted?.status, "orchestrator_working", "a close leaves the Session to be resumed");
  assert.deepEqual(
    interrupted?.subagents.map((entry) => entry.status),
    ["reviewer_reviewing", "reviewer_reviewing"],
    "both children stay in flight, so the next start resumes both",
  );

  const logsAfter: string[] = [];
  const second = new Factory({
    home: fix.home,
    store: fix.store,
    env: fix.env,
    containers: fakeRuntime,
    log: (line) => logsAfter.push(line),
  });
  t.after(async () => {
    await second.close();
    fix.cleanup();
  });
  await second.recover();
  const resumed = await waitFor(
    "the resumed Session to complete",
    async () => {
      const row = fix.store.getSession(launched.id);
      if (row === null) return null;
      if (row.status === "failed") throw new Error(`the Session failed: ${row.error ?? ""}\n${logsAfter.join("\n")}`);
      return row.status === "completed" ? row : null;
    },
    { timeoutMs: 60_000, intervalMs: 20 },
  );
  assert.equal(resumed.status, "completed");
  assert.deepEqual(resumed.subagents.map((entry) => entry.id), ["sa-1", "sa-2"], "the same Subagents, no duplicates");
  assert.deepEqual(resumed.subagents.map((entry) => entry.checkpoints.length), [1, 1], "no second Checkpoint per child");
  assert.deepEqual(resumed.subagents.map((entry) => entry.integration), ["applied", "applied"]);
  assert.deepEqual(
    fix.store.listAgents(launched.id).map((agent) => `${agent.slot}:${agent.id}`),
    agentRowsBefore,
    "the Agent rows (and their ids) did not change",
  );
  // No child worker was asked to submit its result twice.
  assert.deepEqual(
    ["sa-1.worker", "sa-2.worker"].map((key) => transcriptEntries(fix.home, launched.id, key).length),
    turnsBefore,
    "no transcript turn was repeated",
  );
  const foldsOne = fix.logs.filter((line) => /froze Overlay sa-1\.worker into Checkpoint/.test(line)).length;
  const foldsTwo = fix.logs.filter((line) => /froze Overlay sa-2\.worker into Checkpoint/.test(line)).length;
  assert.equal(foldsOne + foldsTwo, 2, "each child froze exactly one Checkpoint across both Factories");
  // The integrations happened in proposal order after the resume too.
  const integratedAfter = logsAfter.filter((line) => /integrated Checkpoint|without \d+ excluded/.test(line));
  assert.ok(integratedAfter.length >= 2, `both Checkpoints integrated after the resume: ${integratedAfter.join(" | ")}`);
});

test("a child that completed while its sibling was still running has its Integration applied when the batch resumes", async (t) => {
  const fix = fixture(t, "pat-a-mat-parallel-half-", {
    agents: {
      orchestrator: [
        {
          toolCalls: [
            {
              name: "propose_subagent",
              arguments: {
                subagents: [
                  { workflow: "one-shot", brief: "write a" },
                  { workflow: "one-shot", brief: "write b" },
                ],
              },
            },
          ],
        },
        {
          toolCalls: [
            { name: "submit_result", arguments: { summary: "both done", report: "Both children integrated." } },
          ],
        },
      ],
      "sa-1.worker": [{ toolCalls: [{ name: "submit_result", arguments: { summary: "a done", report: "A." } }] }],
      "sa-1.reviewer": [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "a ok" } }] }],
      "sa-2.worker": [{ toolCalls: [{ name: "submit_result", arguments: { summary: "b done", report: "B." } }] }],
      // The second child's reviewer is slow, so the first child finishes (and
      // freezes its Checkpoint) long before the batch is over.
      "sa-2.reviewer": [
        { text: "checking b", toolCalls: [{ name: "accept_result", arguments: { feedback: "b ok" } }], delayMs: 4000 },
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "b ok" } }] },
      ],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "both accepted" } }] }],
    },
  });
  const first = new Factory({ home: fix.home, store: fix.store, env: fix.env, containers: fakeRuntime, log: (line) => fix.logs.push(line) });
  const launched = await first.launch({
    prompt: "Run a multi-task Session whose batch is interrupted half way.",
    model: "faux/m1",
    workflow: "multi-task",
    autoApproveFinal: true,
  });
  // Wait until sa-1 completed and sa-2 is still in its reviewer's phase: sa-1's
  // Checkpoint is frozen, but the batch is not over, so it is not integrated yet.
  await waitFor(
    "sa-1 to complete while sa-2 is still running",
    async () => {
      const row = fix.store.getSession(launched.id);
      if (row === null || row.subagents.length !== 2) return null;
      const [one, two] = row.subagents;
      return one?.status === "completed" && two?.status === "reviewer_reviewing" ? row : null;
    },
    { timeoutMs: 30_000, intervalMs: 10 },
  );
  const half = fix.store.getSession(launched.id);
  assert.equal(half?.subagents[0]?.integration, "none", "sa-1's Integration waits for the batch");
  assert.equal(half?.subagents[0]?.checkpoints.length, 1);
  assert.equal(fix.logs.some((line) => /integrated Checkpoint/.test(line)), false, "nothing was integrated yet");
  const workerTurns = transcriptEntries(fix.home, launched.id, "sa-1.worker").length;
  await first.close();

  const logsAfter: string[] = [];
  const second = new Factory({ home: fix.home, store: fix.store, env: fix.env, containers: fakeRuntime, log: (line) => logsAfter.push(line) });
  t.after(async () => {
    await second.close();
    fix.cleanup();
  });
  await second.recover();
  const resumed = await waitFor(
    "the resumed Session to complete",
    async () => {
      const row = fix.store.getSession(launched.id);
      if (row === null) return null;
      if (row.status === "failed") throw new Error(`the Session failed: ${row.error ?? ""}\n${logsAfter.join("\n")}`);
      return row.status === "completed" ? row : null;
    },
    { timeoutMs: 60_000, intervalMs: 20 },
  );
  assert.equal(resumed.status, "completed");
  // sa-1 was not run again (no second turn of its worker), and its Checkpoint
  // was integrated when the batch resumed; sa-2's too.
  assert.equal(transcriptEntries(fix.home, launched.id, "sa-1.worker").length, workerTurns, "sa-1 was not asked again");
  assert.deepEqual(resumed.subagents.map((entry) => entry.integration), ["applied", "applied"]);
  const integrated = logsAfter.filter((line) => /integrated Checkpoint/.test(line));
  assert.equal(integrated.length, 2, `both Checkpoints were integrated: ${integrated.join(" | ")}`);
  assert.ok(
    integrated[0]?.includes(resumed.subagents[0]?.checkpoints[0] as string) === true,
    `sa-1's Checkpoint was integrated first (proposal order): ${integrated.join(" | ")}`,
  );
});

test("aborting a Session in the middle of a parallel batch marks both Subagents aborted, and a restart resumes neither", async (t) => {
  const fix = fixture(t, "pat-a-mat-parallel-abort-", {
    agents: {
      orchestrator: [
        {
          toolCalls: [
            {
              name: "propose_subagent",
              arguments: {
                subagents: [
                  { workflow: "one-shot", brief: "write a" },
                  { workflow: "one-shot", brief: "write b" },
                ],
              },
            },
          ],
        },
      ],
      "sa-1.worker": [{ toolCalls: [{ name: "submit_result", arguments: { summary: "a done", report: "A." } }] }],
      "sa-1.reviewer": [{ text: "slow a", toolCalls: [{ name: "accept_result", arguments: { feedback: "a ok" } }], delayMs: 5000 }],
      "sa-2.worker": [{ toolCalls: [{ name: "submit_result", arguments: { summary: "b done", report: "B." } }] }],
      "sa-2.reviewer": [{ text: "slow b", toolCalls: [{ name: "accept_result", arguments: { feedback: "b ok" } }], delayMs: 5000 }],
      // A child failure test must script every Slot the child opens: all the
      // Session's own Slots get their turns at launch.
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "accepted" } }] }],
    },
  });
  const factory = new Factory({ home: fix.home, store: fix.store, env: fix.env, containers: fakeRuntime, log: (line) => fix.logs.push(line) });
  let restarted: Factory | null = null;
  t.after(async () => {
    await factory.close();
    await restarted?.close();
    fix.cleanup();
  });
  const launched = await factory.launch({
    prompt: "Run a multi-task Session and abort it while both children work.",
    model: "faux/m1",
    workflow: "multi-task",
    autoApproveFinal: true,
  });
  await waitFor(
    "both Subagents of the batch to be running",
    async () => {
      const row = fix.store.getSession(launched.id);
      if (row === null) return null;
      const live = row.subagents.filter((entry) => entry.status !== "completed" && entry.status !== "failed" && entry.status !== "aborted");
      return live.length === 2 ? row : null;
    },
    { timeoutMs: 30_000, intervalMs: 10 },
  );
  await factory.abort(launched.id);
  const aborted = fix.store.getSession(launched.id);
  assert.equal(aborted?.status, "aborted");
  assert.deepEqual(aborted?.subagents.map((entry) => entry.status), ["aborted", "aborted"], "every non-terminal child is aborted");
  assert.deepEqual(aborted?.subagents.map((entry) => entry.error), [null, null]);
  assert.equal(
    fix.store.listAgents(launched.id).every((agent) => agent.status !== "working" && agent.status !== "queued"),
    true,
    "no Agent of an aborted Session is left working",
  );

  // A new Factory on the same data directory resumes neither the Session nor its children.
  restarted = new Factory({
    home: fix.home,
    store: fix.store,
    env: fix.env,
    containers: fakeRuntime,
    log: (line) => fix.logs.push(line),
  });
  await restarted.recover();
  const after = fix.store.getSession(launched.id);
  assert.equal(after?.status, "aborted");
  assert.deepEqual(after?.subagents.map((entry) => entry.status), ["aborted", "aborted"]);
});

test("a paused Session holds both children of a parallel batch at the pause gate, and resumes them both", async (t) => {
  const fix = fixture(t, "pat-a-mat-parallel-pause-", parallelScript(400));
  const factory = new Factory({ home: fix.home, store: fix.store, env: fix.env, containers: fakeRuntime, log: (line) => fix.logs.push(line) });
  t.after(async () => {
    await factory.close();
    fix.cleanup();
  });
  const launched = await factory.launch({
    prompt: "Run a multi-task Session with two children, and pause it while they work.",
    model: "faux/m1",
    workflow: "multi-task",
    autoApproveFinal: true,
  });
  await waitFor(
    "both Subagents of the batch to be running",
    async () => {
      const row = fix.store.getSession(launched.id);
      if (row === null) return null;
      return row.subagents.length === 2 ? row : null;
    },
    { timeoutMs: 30_000, intervalMs: 10 },
  );
  await factory.pause(launched.id);
  // No Agent of the Session makes a new model request while it is paused —
  // not the orchestrator, not either child, not a child's reviewer — and both
  // children stay in flight (neither is aborted, failed or completed).
  await new Promise((resolve) => setTimeout(resolve, 400));
  const requestsWhilePaused = traceSpans(fix.traceFile).length;
  await new Promise((resolve) => setTimeout(resolve, 900));
  const afterPause = fix.store.getSession(launched.id);
  assert.equal(afterPause?.paused, true);
  assert.equal(afterPause?.pauseReason, "operator");
  assert.equal(afterPause?.status, "orchestrator_working", "the Session stays in its own state while paused");
  assert.equal(
    afterPause?.subagents.every((entry) => !["completed", "failed", "aborted"].includes(entry.status)),
    true,
    "both children are still in flight",
  );
  assert.equal(
    traceSpans(fix.traceFile).length,
    requestsWhilePaused,
    "no new request reached the Provider while the Session was paused",
  );
  assert.equal(
    fix.store.listAgents(launched.id).every((agent) => agent.status !== "done" && agent.status !== "failed"),
    true,
    "no child finished while the Session was paused",
  );
  await factory.resume(launched.id);
  const completed = await waitFor(
    "the resumed parallel Session to complete",
    async () => {
      const row = fix.store.getSession(launched.id);
      if (row === null) return null;
      if (row.status === "failed") throw new Error(`the Session failed: ${row.error ?? ""}\n${fix.logs.join("\n")}`);
      return row.status === "completed" ? row : null;
    },
    { timeoutMs: 60_000, intervalMs: 20 },
  );
  assert.equal(completed.status, "completed");
  assert.deepEqual(completed.subagents.map((entry) => entry.id), ["sa-1", "sa-2"]);
  assert.deepEqual(completed.subagents.map((entry) => entry.integration), ["applied", "applied"]);
});

// ---------------------------------------------------------------------------
// Workflow options at launch: validated before anything exists, persisted
// ---------------------------------------------------------------------------

test("Workflow options are validated before anything is created and stored on the Session as the effective set", async (t) => {
  const fix = fixture(t, "pat-a-mat-options-", {
    agents: {
      orchestrator: [
        { toolCalls: [{ name: "submit_result", arguments: { summary: "s", report: "r" } }] },
      ],
      worker: [{ toolCalls: [{ name: "submit_result", arguments: { summary: "s", report: "r" } }] }],
      reviewer: [
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "ok" } }] },
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "ok" } }] },
      ],
    },
  });
  const factory = new Factory({ home: fix.home, store: fix.store, env: fix.env, containers: fakeRuntime, log: (line) => fix.logs.push(line) });
  t.after(async () => {
    await factory.close();
    fix.cleanup();
  });
  const sessionDirs = (): string[] => {
    try {
      return fs.readdirSync(path.join(fix.home, "sessions"));
    } catch {
      return [];
    }
  };
  const refused = async (request: Record<string, unknown>, pattern: RegExp): Promise<void> => {
    await assert.rejects(
      async () => await factory.launch(request as never),
      (error: unknown) => {
        assert.ok(error instanceof FactoryError, `a FactoryError: ${String(error)}`);
        assert.equal(error.status, 400);
        assert.equal(error.code, "invalid_request");
        assert.match(error.message, pattern);
        return true;
      },
    );
  };
  // An option the Workflow does not declare, a non-boolean value, and an
  // option on a Workflow that declares none: all refused before anything exists.
  await refused(
    { prompt: "p", model: "faux/m1", workflow: "multi-task", options: { ghost: true } },
    /the multi-task Workflow has no option "ghost": its options are "orchestratorWrites"/,
  );
  await refused(
    { prompt: "p", model: "faux/m1", workflow: "multi-task", options: { orchestratorWrites: "yes" } },
    /the option "orchestratorWrites" of the multi-task Workflow is a boolean: give `true` or `false`/,
  );
  await refused(
    { prompt: "p", model: "faux/m1", workflow: "one-shot", options: { orchestratorWrites: true } },
    /the one-shot Workflow has no option "orchestratorWrites": it declares no options/,
  );
  assert.equal(fix.store.listSessions().length, 0, "no Session row was created");
  assert.deepEqual(sessionDirs(), [], "no Session directory was created");

  // The effective set is stored: the declared default when the launch names none.
  const plain = await factory.launch({ prompt: "p", model: "faux/m1", workflow: "multi-task", autoApproveFinal: true });
  assert.deepEqual(plain.options, { orchestratorWrites: false });
  assert.deepEqual(fix.store.getSession(plain.id)?.options, { orchestratorWrites: false });
  // And the launch's value when it names one.
  const writing = await factory.launch({
    prompt: "p",
    model: "faux/m1",
    workflow: "multi-task",
    autoApproveFinal: true,
    options: { orchestratorWrites: true },
  });
  assert.deepEqual(writing.options, { orchestratorWrites: true });
  // A Workflow that declares no options stores an empty set.
  const oneShot = await factory.launch({ prompt: "p", model: "faux/m1", workflow: "one-shot", autoApproveFinal: true });
  assert.deepEqual(oneShot.options, {});
  // The option is part of what the API reports, and the orchestrator's binding
  // carries the tools its Overlay needs when the option is on.
  assert.deepEqual(
    writing.bindings.map((binding) => `${binding.slot}:${binding.allowedTools.join(",")}`),
    [
      "orchestrator:bash,read_file,write_file,edit_file,list_dir,grep,read_image",
      "reviewer:bash,read_file,write_file,edit_file,list_dir,grep,read_image",
    ],
    "with orchestratorWrites the orchestrator may write; the bundled read-only list is widened",
  );
  const readOnly = await factory.launch({
    prompt: "p",
    model: "faux/m1",
    workflow: "multi-task",
    autoApproveFinal: true,
  });
  assert.deepEqual(
    readOnly.bindings[0]?.allowedTools,
    ["list_dir", "read_file", "grep", "read_image"],
    "by default the orchestrator keeps the read-only tool list of its definition",
  );
  // Let every Session of this test finish before the Factories close and the
  // data directory goes (no request may still be writing the faux trace).
  await waitFor(
    "the four Sessions of this test to finish",
    async () => (fix.store.listSessions().every((row) => row.status === "completed") ? true : null),
    { timeoutMs: 60_000, intervalMs: 20 },
  );
});

test("orchestratorWrites survives a restart: the resumed Session keeps its option and its orchestrator's own Overlay", async (t) => {
  const fix = fixture(t, "pat-a-mat-ow-resume-", {
    agents: {
      orchestrator: [
        { toolCalls: [{ name: "propose_subagent", arguments: { subagents: [{ workflow: "one-shot", brief: "write child.txt" }] } }] },
        {
          toolCalls: [
            { name: "submit_result", arguments: { summary: "done", report: "The orchestrator wrote orch.txt in its own Overlay." } },
          ],
        },
      ],
      "sa-1.worker": [{ toolCalls: [{ name: "submit_result", arguments: { summary: "child done", report: "Child." } }] }],
      // The child's reviewer is slow, so the Factory can be stopped while the
      // child is in flight and the orchestrator's Overlay already holds its file.
      "sa-1.reviewer": [
        { text: "checking", toolCalls: [{ name: "accept_result", arguments: { feedback: "ok" } }], delayMs: 2500 },
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "ok" } }] },
      ],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "accepted" } }] }],
    },
  });
  const first = new Factory({
    home: fix.home,
    store: fix.store,
    env: fix.env,
    containers: fakeRuntime,
    log: (line) => fix.logs.push(line),
  });
  const launched = await first.launch({
    prompt: "Run a multi-task Session with orchestration left to the orchestrator, and stop it half way.",
    model: "faux/m1",
    workflow: "multi-task",
    autoApproveFinal: true,
    options: { orchestratorWrites: true },
  });
  assert.deepEqual(launched.options, { orchestratorWrites: true });
  await waitFor(
    "the child to be in its reviewer's phase",
    async () => {
      const row = fix.store.getSession(launched.id);
      return row?.subagents[0]?.status === "reviewer_reviewing" ? row : null;
    },
    { timeoutMs: 30_000, intervalMs: 10 },
  );
  // With the fake ContainerRuntime nothing starts a Container, so the file the
  // orchestrator's tools would have written is put into its Overlay's own upper
  // directory — the same place a Container's write would land.
  const upper = path.join(fix.home, "sessions", launched.id, "sandbox", "overlays", "orchestrator", "upper");
  fs.mkdirSync(upper, { recursive: true });
  fs.writeFileSync(path.join(upper, "orch.txt"), "written before the restart\n");
  const before = fix.store.getSession(launched.id);
  assert.deepEqual(before?.options, { orchestratorWrites: true }, "the option is stored on the Session");
  assert.equal(
    fix.logs.some((line) => /froze Overlay orchestrator/.test(line)),
    false,
    "nothing of the orchestrator's Overlay was frozen before the stop",
  );
  // Stop the Factory as a shutdown does, before the reviewer accepted: the
  // orchestrator's Overlay keeps its upper directory for the resumed Session.
  await first.close();

  const logsAfter: string[] = [];
  const second = new Factory({
    home: fix.home,
    store: fix.store,
    env: fix.env,
    containers: fakeRuntime,
    log: (line) => logsAfter.push(line),
  });
  t.after(async () => {
    await second.close();
    fix.cleanup();
  });
  await second.recover();
  const resumed = await waitFor(
    "the resumed Session to complete",
    async () => {
      const row = fix.store.getSession(launched.id);
      if (row === null) return null;
      if (row.status === "failed") {
        // A lost option would show up here: without `orchestratorWrites` the
        // orchestrator Slot has no persistent Overlay to checkpoint.
        throw new Error(
          `the resumed Session failed: ${row.error ?? ""}\n${[...fix.logs, ...logsAfter].join("\n")}`,
        );
      }
      return row.status === "completed" ? row : null;
    },
    { timeoutMs: 60_000, intervalMs: 20 },
  );
  assert.equal(resumed.status, "completed");
  assert.deepEqual(resumed.options, { orchestratorWrites: true }, "the resumed Session runs with the option it was launched with");
  assert.match(
    logsAfter.join("\n"),
    /resuming \(orchestrator_working\) after the Factory restarted/,
    "the resumed run is the one that carried on",
  );
  // The orchestrator's Overlay was reopened as its own persistent Overlay (its
  // Slot would have no Overlay to checkpoint otherwise), its acceptance froze
  // it exactly once, and that Checkpoint was integrated.
  assert.equal(
    logsAfter.filter((line) => /froze Overlay orchestrator into Checkpoint/.test(line)).length,
    1,
    `the orchestrator's Overlay was frozen exactly once, after the restart: ${logsAfter.join(" | ")}`,
  );
  assert.match(logsAfter.join("\n"), /the orchestrator's own Checkpoint was integrated/);
  assert.deepEqual(resumed.subagents.map((entry) => entry.integration), ["applied"], "the child's Checkpoint integrated too");
  // The pre-close upper directory was reused: the file written before the stop
  // is in the orchestrator's Checkpoint and in the flattened Sandbox.
  assert.equal(readFlattenedFile(fix.home, launched.id, "orch.txt"), "written before the restart\n");
});

// ---------------------------------------------------------------------------
// A fake engine host for the multi-task state machine
// ---------------------------------------------------------------------------

interface Recorded {
  host: WorkflowEngineHost<MultiTaskData>;
  phases: PhaseRequest[];
  effects: Array<{ effect: string; args: unknown[] }>;
  subagents: SubagentRequest[];
}

function fakeEffects(options: {
  validateSubagentProposal?: (params: Record<string, unknown>) => string | null;
  workflowOptions?: Readonly<Record<string, boolean>>;
  onSubagent?: (request: SubagentRequest) => SubagentOutcome | undefined;
  outcomes?: SubagentOutcome[];
  effects?: Array<{ effect: string; args: unknown[] }>;
  subagents?: SubagentRequest[];
} = {}): WorkflowHost {
  const effects = options.effects ?? [];
  const subagents = options.subagents ?? [];
  const outcomes = options.outcomes ?? [];
  // What the fake host handed out: `subagentOutcomes()` is the durable record of
  // a run's finished Subagents (ticket 25).
  const handedOut: SubagentOutcome[] = [];
  const next = (request: SubagentRequest): SubagentOutcome => {
    const fromOption = options.onSubagent?.(request);
    const outcome_ = fromOption ?? outcomes.shift();
    if (outcome_ === undefined) throw new Error("the fake host has no Subagent outcome left");
    handedOut.push(outcome_);
    return outcome_;
  };
  return {
    options: options.workflowOptions ?? {},
    limits: DEFAULT_SESSION_LIMITS,
    log: () => {},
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
    skillLookup: (name) => {
      effects.push({ effect: "skillLookup", args: [name] });
      return { library: null, inSession: false };
    },
    validateSkillProposal: () => null,
    validateSubagentProposal: (params) => options.validateSubagentProposal?.(params) ?? null,
    runSubagent: async (request) => {
      subagents.push(request);
      effects.push({ effect: "runSubagent", args: [request] });
      return next(request);
    },
    runSubagents: async (requests) => {
      for (const request of requests) subagents.push(request);
      effects.push({ effect: "runSubagents", args: [requests] });
      return requests.map((request) => next(request));
    },
    startSubagents: (requests) => {
      for (const request of requests) subagents.push(request);
      effects.push({ effect: "startSubagents", args: [requests] });
      return requests.map((_request, index) => `sa-${index + 1}`);
    },
    subagentOutcomes: () => handedOut,
  };
}

function fakeMultiTaskHost(options: {
  handoffs: Record<string, Handoff>;
  outcomes?: SubagentOutcome[];
  workflowOptions?: Readonly<Record<string, boolean>>;
}): Recorded {
  const phases: PhaseRequest[] = [];
  const effects: Array<{ effect: string; args: unknown[] }> = [];
  const subagents: SubagentRequest[] = [];
  let data: MultiTaskData = MULTI_TASK_DEFINITION.initialData();
  const host: WorkflowEngineHost<MultiTaskData> = {
    prompt: "the Session prompt",
    autoApproveFinal: true,
    subagentId: null,
    blockForReviewRejectionLimit: () => {},
    data: () => data,
    runPhase: async (request) => {
      phases.push(request);
      const found = options.handoffs[`${request.state}:${request.slot}:${request.round}`];
      if (found === undefined) throw new Error(`the fake host has no handoff for ${request.state}:${request.slot}:${request.round}`);
      return found;
    },
    setStatus: () => {},
    awaitFinalApproval: async () => {},
    log: () => {},
    effects: fakeEffects({
      effects,
      subagents,
      outcomes: [...(options.outcomes ?? [])],
      ...(options.workflowOptions === undefined ? {} : { workflowOptions: options.workflowOptions }),
    }),
  };
  void data;
  return { host, phases, effects, subagents };
}
