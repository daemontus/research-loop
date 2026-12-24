/**
 * Multi-task at the Factory level (ticket 20), without Podman: an in-process
 * Factory with a fake ContainerRuntime, the real Sandbox store, SQLite, the
 * transcripts and the generic engine, and faux turns that only call control
 * tools (so no Container ever starts).
 *
 * It proves what the daemon tests cannot see as precisely:
 *
 * - a restart in the middle of a child run replays the Subagent deterministically:
 *   the same id, the same Agent rows (with their ids), no second Checkpoint and
 *   no repeated transcript turn, and the parent Workflow carries on;
 * - a child Workflow's Slot bindings are resolved with the documented
 *   precedence: the Session's binding of the same Slot id, the Session's
 *   binding of the same Role, the Workflow's default definition (whose own
 *   model is the definition default), and the bundled definition of the Role;
 * - an Agent id that is not a safe key is refused by every route that takes
 *   one (transcript, human messages).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Type } from "typebox";

import { AGENT_DEFINITIONS_DIR, agentDefinitionFile, renderAgentDefinitionText } from "../src/agents/definitions.ts";
import type { ContainerRuntime } from "../src/container/types.ts";
import { FactoryStore } from "../src/daemon/store.ts";
import { FactoryError } from "../src/errors.ts";
import { FAUX_SCRIPT_ENV } from "../src/models/faux.ts";
import { Factory } from "../src/sessions/manager.ts";
import type { ControlToolSpec } from "../src/sessions/control-tools.ts";
import type { TranscriptEntry } from "../src/schema.ts";
import type { WorkflowDefinition } from "../src/workflows/types.ts";
import { removeTestHome, waitFor } from "./helpers/daemon.ts";

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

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
    throw new Error("the multi-task factory tests only call control tools: no Container may start");
  },
  removeSessionContainers: async () => [],
};

function writeDefinition(home: string, definition: { id: string; name: string; role: "worker" | "reviewer" | "orchestrator" | "planner"; model?: string; body: string }): void {
  fs.mkdirSync(path.join(home, AGENT_DEFINITIONS_DIR), { recursive: true });
  fs.writeFileSync(
    agentDefinitionFile(home, definition.id),
    renderAgentDefinitionText({
      name: definition.name,
      role: definition.role,
      skills: [],
      allowedTools: ["list_dir", "read_file"],
      model: definition.model ?? null,
      environment: null,
      body: definition.body,
    }),
  );
}

/** The transcript lines of one Agent (from the data directory's JSONL). */
function transcriptLines(home: string, sessionId: string, agentKey: string): TranscriptEntry[] {
  const file = path.join(home, "sessions", sessionId, "agents", agentKey, "transcript.jsonl");
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as TranscriptEntry);
}

const PRECEDENCE_TOOLS: readonly ControlToolSpec[] = [
  {
    name: "writer_done",
    label: "Writer Done",
    description: "Hand the result over.",
    roles: ["worker"],
    parameters: Type.Object({ note: Type.String() }),
    accepted: "The work is handed over.",
  },
];

/** A small child Workflow whose two Slots exercise the binding precedence. */
const PRECEDENCE_CHILD: WorkflowDefinition<{ done: string | null }> = {
  name: "precedence-child",
  title: "Precedence test child: one writer and one critic (never acts).",
  slots: [
    { id: "writer", role: "worker", name: "Writer", overlay: "read-only" },
    { id: "critic", role: "reviewer", name: "Critic", overlay: "scratch", notes: "critic" },
  ],
  controlTools: PRECEDENCE_TOOLS,
  // The Workflow's default binding names a definition with its own model (the
  // definition default step of the precedence).
  defaultBindings: { writer: { definition: "modeled-worker" } },
  initialState: "writer_working",
  initialData: () => ({ done: null }),
  states: {
    writer_working: {
      kind: "agent",
      slot: "writer",
      legal: ["writer_done"],
      opening: ({ prompt }) => ({ purpose: "task", text: `Do this: ${prompt}` }),
      transition: ({ data, handoff }) => {
        data.done = String(handoff.params.note);
        return "completed";
      },
    },
    completed: { kind: "terminal", outcome: "completed" },
    failed: { kind: "terminal", outcome: "failed" },
    aborted: { kind: "terminal", outcome: "aborted" },
  },
};

test("a restart in the middle of a child run resumes the Subagent deterministically: the same id, Agent rows, Checkpoint and transcript turns", async (t) => {
  const dir = tempDir(t, "pat-a-mat-multi-recover-");
  const home = path.join(dir, "home");
  const store = new FactoryStore(path.join(home, "factory.db"));
  const scriptFile = path.join(dir, "faux-script.json");
  fs.writeFileSync(
    scriptFile,
    JSON.stringify({
      agents: {
        orchestrator: [
          {
            toolCalls: [
              { name: "propose_subagent", arguments: { subagents: [{ workflow: "one-shot", brief: "a child with a slow reviewer" }] } },
            ],
          },
          {
            toolCalls: [
              { name: "submit_result", arguments: { summary: "parent done", report: "Done after the child." } },
            ],
          },
        ],
        "sa-1.worker": [
          {
            toolCalls: [
              { name: "submit_result", arguments: { summary: "child work", report: "The child's report." } },
            ],
          },
        ],
        // The crash lands during the reviewer's first (slow) turn; both turns
        // make the same call, so whichever turn the resumed Agent is on fits.
        "sa-1.reviewer": [
          { text: "checking slowly", toolCalls: [{ name: "accept_result", arguments: { feedback: "child ok" } }], delayMs: 1500 },
          { toolCalls: [{ name: "accept_result", arguments: { feedback: "child ok" } }] },
        ],
        reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "parent ok" } }] }],
      },
    }),
  );
  const env: NodeJS.ProcessEnv = { ...process.env, [FAUX_SCRIPT_ENV]: scriptFile };
  const logs: string[] = [];
  const first = new Factory({ home, store, env, containers: fakeRuntime, log: (line) => logs.push(line) });
  const launched = await first.launch({
    prompt: "Run a multi-task Session with a child.",
    model: "faux/m1",
    workflow: "multi-task",
    autoApproveFinal: true,
  });
  // Wait until the child is in its reviewer's phase (its Checkpoint is frozen).
  await waitFor(
    "the Subagent sa-1 to be in its reviewer's phase",
    async () => (store.getSession(launched.id)?.subagents[0]?.status === "reviewer_reviewing" ? true : null),
    { timeoutMs: 30_000, intervalMs: 10 },
  );
  const before = store.getSession(launched.id);
  assert.ok(before !== null);
  const beforeSubagents = before.subagents;
  assert.equal(before.status, "orchestrator_working", "the Session's own status stays its Workflow's state");
  assert.equal(beforeSubagents.length, 1);
  const sa1Before = beforeSubagents[0]!;
  assert.equal(sa1Before.id, "sa-1");
  assert.equal(sa1Before.checkpoints.length, 1, "the worker's Checkpoint was frozen before the crash");
  const beforeAgents = store.listAgents(launched.id).map((agent) => `${agent.slot}:${agent.id}:${agent.subagentId ?? "-"}`);
  assert.deepEqual(beforeAgents.map((entry) => entry.split(":")[0]), [
    "orchestrator",
    "reviewer",
    "sa-1.worker",
    "sa-1.reviewer",
  ]);
  const workerLinesBefore = transcriptLines(home, launched.id, "sa-1.worker").length;
  // Stop the Factory as a shutdown does, right in the middle of the child's
  // reviewer turn (a crash is the same state on disk).
  await first.close();
  assert.equal(store.getSession(launched.id)?.status, "orchestrator_working");
  const afterClose = store.getSession(launched.id)?.subagents[0];
  assert.equal(afterClose?.status, "reviewer_reviewing");
  assert.equal(afterClose?.checkpoints.length, 1);

  // A new Factory on the same data directory recovers the Session.
  const recoveredLogs: string[] = [];
  const second = new Factory({ home, store, env, containers: fakeRuntime, log: (line) => recoveredLogs.push(line) });
  t.after(async () => {
    await second.close();
    store.close();
    removeTestHome(home);
  });
  await second.recover();
  const completed = await waitFor(
    "the recovered multi-task Session to complete",
    async () => {
      const row = store.getSession(launched.id);
      if (row === null) return null;
      if (row.status === "failed") {
        throw new Error(`the recovered Session failed: ${row.error ?? ""}\n${recoveredLogs.join("\n")}`);
      }
      return row.status === "completed" ? row : null;
    },
    { timeoutMs: 30_000, intervalMs: 25 },
  );
  assert.equal(completed.status, "completed");
  assert.equal(completed.subagents.length, 1, "the replay did not create a second Subagent");
  const sa1 = completed.subagents[0]!;
  assert.equal(sa1.id, "sa-1", "the Subagent id is the same across the replay");
  assert.equal(sa1.status, "completed");
  assert.equal(sa1.result?.report, "The child's report.");
  assert.equal(sa1.verdict, "child ok");
  assert.equal(sa1.integration, "applied");
  assert.deepEqual(sa1.checkpoints, sa1Before.checkpoints, "the same Checkpoint, frozen once");
  // The Agent rows (and their ids) did not change: no second Agent per Slot.
  assert.deepEqual(
    store.listAgents(launched.id).map((agent) => `${agent.slot}:${agent.id}:${agent.subagentId ?? "-"}`),
    beforeAgents,
  );
  assert.ok(sa1.agents.every((agent) => agent.status === "done"));

  // Exactly one Checkpoint was ever frozen (one `froze Checkpoint` log line
  // across both Factories), and no transcript repeated a turn.
  const frozen = [...logs, ...recoveredLogs].filter((line) => /into Checkpoint L\d+/.test(line));
  assert.equal(frozen.length, 1, `one Checkpoint froze: ${frozen.join("\n")}`);
  const workerLinesAfter = transcriptLines(home, launched.id, "sa-1.worker");
  assert.equal(workerLinesAfter.length, workerLinesBefore, "the child worker's transcript was not extended by the replay");
  const reviewerLines = transcriptLines(home, launched.id, "sa-1.reviewer");
  const accepted = reviewerLines.filter(
    (entry) =>
      entry.role === "toolResult" &&
      (entry.message as { toolName?: string; isError?: boolean }).toolName === "accept_result" &&
      (entry.message as { isError?: boolean }).isError !== true,
  );
  assert.equal(accepted.length, 1, "the child's reviewer accepted exactly once");
  const orchestratorLines = transcriptLines(home, launched.id, "orchestrator");
  assert.equal(
    orchestratorLines.filter((entry) => entry.role === "assistant").length,
    2,
    "the orchestrator's two turns (propose, submit) were not repeated",
  );
  const rootReviewerLines = transcriptLines(home, launched.id, "reviewer");
  assert.equal(rootReviewerLines.filter((entry) => entry.role === "assistant").length, 1);

  // The recovered Session's transcript API serves the nested Agents by id,
  // and the Session view lists them under their Subagent.
  const view = second.getSession(launched.id);
  const sa1View = view.subagents[0];
  assert.ok(sa1View !== undefined);
  assert.deepEqual(
    sa1View.agents.map((agent) => agent.slot),
    ["sa-1.worker", "sa-1.reviewer"],
  );
  const page = second.transcript(launched.id, "sa-1.worker");
  assert.equal(page.slot, "sa-1.worker");
  assert.equal(page.agentId, sa1View.agents.find((agent) => agent.slot === "sa-1.worker")?.id);

  // Retention: deleting the Session removes the nested Agents' transcript
  // directories too, and their usage records survive (ticket 14).
  const usageAgents = store.usageTotalsByAgent().filter((row) => row.sessionId === launched.id);
  assert.ok(
    usageAgents.some((row) => row.slot === "sa-1.worker") && usageAgents.some((row) => row.slot === "sa-1.reviewer"),
    `nested Agents have their own usage rows: ${usageAgents.map((row) => row.slot).join(", ")}`,
  );
  second.deleteSession(launched.id);
  assert.equal(fs.existsSync(path.join(home, "sessions", launched.id)), false, "the Session directory, nested Agents included, is gone");
  assert.ok(
    store.usageTotalsByAgent().some((row) => row.sessionId === launched.id && row.slot === "sa-1.worker"),
    "the nested Agent's usage history survives the delete",
  );
  const deletedRow = store.getSession(launched.id);
  assert.equal(deletedRow, null);

  // A crafted Agent id is refused by every route that takes one: it would be
  // a directory name under the Session's data otherwise.
  for (const crafted of ["../etc", "..", "sa-1/worker", "sa-1\\\\worker", "a..b", ".hidden", "with space"]) {
    let caught: unknown = null;
    try {
      second.transcript(launched.id, crafted);
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof FactoryError, `transcript(${JSON.stringify(crafted)}) throws a FactoryError`);
    assert.equal(caught.status, 400);
    assert.equal(caught.code, "invalid_request");
    assert.throws(() => second.humanMessages(launched.id, crafted), /invalid Agent id/);
    assert.throws(() => second.sendHumanMessage(launched.id, crafted, "hi"), /invalid Agent id/);
  }
});

test("a child Workflow's bindings are inherited: same Slot id, then same Role, then the Workflow's default definition (with its own model)", async (t) => {
  const dir = tempDir(t, "pat-a-mat-multi-inherit-");
  const home = path.join(dir, "home");
  writeDefinition(home, {
    id: "modeled-worker",
    name: "Modeled Worker",
    role: "worker",
    model: "faux/mdef",
    body: "MODELED-WORKER-MARKER",
  });
  writeDefinition(home, {
    id: "strict-reviewer",
    name: "Strict Reviewer",
    role: "reviewer",
    body: "STRICT-REVIEWER-MARKER",
  });
  writeDefinition(home, {
    id: "custom-orchestrator",
    name: "Custom Orchestrator",
    role: "orchestrator",
    body: "CUSTOM-ORCHESTRATOR-MARKER",
  });
  const scriptFile = path.join(dir, "faux-script.json");
  fs.writeFileSync(
    scriptFile,
    JSON.stringify({
      agents: {
        orchestrator: [
          {
            toolCalls: [
              { name: "propose_subagent", arguments: { subagents: [{ workflow: "precedence-child", brief: "check the bindings" }] } },
            ],
          },
          {
            toolCalls: [
              { name: "submit_result", arguments: { summary: "child ran", report: "The precedence child ran." } },
            ],
          },
        ],
        "sa-1.writer": [{ toolCalls: [{ name: "writer_done", arguments: { note: "done" } }] }],
        "sa-1.critic": [{ text: "never used" }],
        reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "ok" } }] }],
      },
    }),
  );
  const env: NodeJS.ProcessEnv = { ...process.env, [FAUX_SCRIPT_ENV]: scriptFile };
  const store = new FactoryStore(path.join(home, "factory.db"));
  const logs: string[] = [];
  const factory = new Factory({
    home,
    store,
    env,
    containers: fakeRuntime,
    workflows: [PRECEDENCE_CHILD],
    log: (line) => logs.push(line),
  });
  t.after(async () => {
    await factory.close();
    store.close();
    removeTestHome(home);
  });
  const launched = await factory.launch({
    prompt: "Run a multi-task Session with a custom child Workflow.",
    model: "faux/m1",
    workflow: "multi-task",
    bindings: {
      orchestrator: { definition: "custom-orchestrator" },
      reviewer: { definition: "strict-reviewer", model: "faux/mrev" },
    },
    autoApproveFinal: true,
  });
  const completed = await waitFor(
    "the multi-task Session with the custom child Workflow to complete",
    async () => {
      const row = store.getSession(launched.id);
      if (row === null) return null;
      if (row.status === "failed") throw new Error(`the Session failed: ${row.error ?? ""}\n${logs.join("\n")}`);
      return row.status === "completed" ? row : null;
    },
    { timeoutMs: 30_000, intervalMs: 25 },
  );
  assert.equal(completed.status, "completed");
  const sa1 = factory.getSession(launched.id).subagents[0];
  assert.ok(sa1 !== undefined);
  assert.equal(sa1.workflow, "precedence-child");
  // `critic` (role reviewer) has no Session binding of its own Slot id, so it
  // inherits the Session's reviewer binding by Role; `writer` falls to the
  // child Workflow's default binding `modeled-worker`, whose own model is the
  // definition default (`faux/mdef`).
  assert.deepEqual(
    sa1.bindings.map((binding) => `${binding.slot}=${binding.definition}[${binding.model}]:${binding.allowedTools.join(",")}`),
    [
      "writer=modeled-worker[faux/mdef]:list_dir,read_file",
      "critic=strict-reviewer[faux/mrev]:list_dir,read_file",
    ],
  );
  assert.deepEqual(
    sa1.agents.map((agent) => `${agent.slot}=${agent.model}`),
    ["sa-1.writer=faux/mdef", "sa-1.critic=faux/mrev"],
  );
  const writer = transcriptLines(home, launched.id, "sa-1.writer");
  assert.match(JSON.stringify(writer[0]?.message), /MODELED-WORKER-MARKER/);
  const critic = transcriptLines(home, launched.id, "sa-1.critic");
  assert.match(JSON.stringify(critic[0]?.message), /STRICT-REVIEWER-MARKER/);
  // The root orchestrator ran on the Session's own binding.
  const orchestrator = transcriptLines(home, launched.id, "orchestrator");
  assert.match(JSON.stringify(orchestrator[0]?.message), /CUSTOM-ORCHESTRATOR-MARKER/);
});


test("nested multi-task Subagents compose recursively to depth 3 with deterministic ids and parents", async (t) => {
  const dir = tempDir(t, "pat-a-mat-multi-depth-");
  const home = path.join(dir, "home");
  const scriptFile = path.join(dir, "faux-script.json");
  const proposeThenSubmit = [
    { toolCalls: [{ name: "propose_subagent", arguments: { subagents: [{ workflow: "multi-task", brief: "go deeper" }] } }] },
    { toolCalls: [{ name: "submit_result", arguments: { summary: "nested done", report: "nested report" } }] },
  ];
  fs.writeFileSync(
    scriptFile,
    JSON.stringify({
      agents: {
        orchestrator: [
          { toolCalls: [{ name: "propose_subagent", arguments: { subagents: [{ workflow: "multi-task", brief: "level 1" }] } }] },
          { toolCalls: [{ name: "submit_result", arguments: { summary: "root done", report: "root report" } }] },
        ],
        "sa-1.orchestrator": proposeThenSubmit,
        "sa-1-1.orchestrator": [
          { toolCalls: [{ name: "propose_subagent", arguments: { subagents: [{ workflow: "one-shot", brief: "the leaf" }] } }] },
          { toolCalls: [{ name: "submit_result", arguments: { summary: "level 2 done", report: "level 2 report" } }] },
        ],
        "sa-1-1-1.worker": [
          { toolCalls: [{ name: "submit_result", arguments: { summary: "leaf done", report: "leaf report" } }] },
        ],
        "sa-1-1-1.reviewer": [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "leaf verdict" } }] }],
        "sa-1-1.reviewer": [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "level 2 verdict" } }] }],
        "sa-1.reviewer": [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "level 1 verdict" } }] }],
        reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "root verdict" } }] }],
      },
    }),
  );
  const store = new FactoryStore(path.join(home, "factory.db"));
  const logs: string[] = [];
  const factory = new Factory({
    home,
    store,
    env: { ...process.env, [FAUX_SCRIPT_ENV]: scriptFile },
    containers: fakeRuntime,
    log: (line) => logs.push(line),
  });
  t.after(async () => {
    await factory.close();
    store.close();
    removeTestHome(home);
  });
  const launched = await factory.launch({
    prompt: "Recurse three levels deep.",
    model: "faux/m1",
    workflow: "multi-task",
    autoApproveFinal: true,
  });
  await waitFor(
    "the deeply nested Session to complete",
    async () => {
      const row = store.getSession(launched.id);
      if (row === null) return null;
      if (row.status === "failed") throw new Error(`the Session failed: ${row.error ?? ""}\n${logs.join("\n")}`);
      return row.status === "completed" ? true : null;
    },
    { timeoutMs: 30_000, intervalMs: 25 },
  );
  const view = factory.getSession(launched.id);
  assert.deepEqual(
    view.subagents.map((subagent) => `${subagent.id}<${subagent.parent ?? "root"}:d${subagent.depth}:${subagent.workflow}`),
    [
      "sa-1<root:d1:multi-task",
      "sa-1-1<sa-1:d2:multi-task",
      "sa-1-1-1<sa-1-1:d3:one-shot",
    ],
  );
  // The verdict of each nested child came back through its own reviewer.
  assert.equal(view.subagents.find((entry) => entry.id === "sa-1-1-1")?.verdict, "leaf verdict");
  assert.equal(view.subagents.find((entry) => entry.id === "sa-1-1")?.verdict, "level 2 verdict");
  assert.equal(view.subagents.find((entry) => entry.id === "sa-1")?.verdict, "level 1 verdict");
  // Every nested Agent sits under its own Subagent, at each depth.
  assert.deepEqual(
    view.subagents.map((subagent) => subagent.agents.map((agent) => agent.slot).join(",")),
    [
      "sa-1.orchestrator,sa-1.reviewer",
      "sa-1-1.orchestrator,sa-1-1.reviewer",
      "sa-1-1-1.worker,sa-1-1-1.reviewer",
    ],
  );
  assert.deepEqual(view.agents.map((agent) => agent.slot), ["orchestrator", "reviewer"]);
  assert.equal(view.usage.requests > 0, true);
});


test("aborting a Session in the middle of a child marks its Subagent aborted, leaves its Agents idle, and a restart resumes neither", async (t) => {
  const dir = tempDir(t, "pat-a-mat-multi-abort-");
  const home = path.join(dir, "home");
  const store = new FactoryStore(path.join(home, "factory.db"));
  const scriptFile = path.join(dir, "faux-script.json");
  fs.writeFileSync(
    scriptFile,
    JSON.stringify({
      agents: {
        orchestrator: [
          { toolCalls: [{ name: "propose_subagent", arguments: { subagents: [{ workflow: "one-shot", brief: "a slow child" }] } }] },
          { toolCalls: [{ name: "submit_result", arguments: { summary: "never", report: "never" } }] },
        ],
        // The child's worker is mid-turn when the Operator aborts.
        "sa-1.worker": [
          { text: "working", toolCalls: [{ name: "submit_result", arguments: { summary: "w", report: "r" } }], delayMs: 1500 },
          { toolCalls: [{ name: "submit_result", arguments: { summary: "w", report: "r" } }] },
        ],
        "sa-1.reviewer": [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "never" } }] }],
        reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "never" } }] }],
      },
    }),
  );
  const env: NodeJS.ProcessEnv = { ...process.env, [FAUX_SCRIPT_ENV]: scriptFile };
  const logs: string[] = [];
  const first = new Factory({ home, store, env, containers: fakeRuntime, log: (line) => logs.push(line) });
  const launched = await first.launch({
    prompt: "Run a multi-task Session and abort it mid-child.",
    model: "faux/m1",
    workflow: "multi-task",
    autoApproveFinal: true,
  });
  await waitFor(
    "the child sa-1 to be in its worker's phase",
    async () => {
      const row = store.getSession(launched.id);
      const sa1 = row?.subagents[0];
      return sa1?.status === "worker_working" && store.getAgent(launched.id, "sa-1.worker")?.status === "working"
        ? true
        : null;
    },
    { timeoutMs: 30_000, intervalMs: 10 },
  );

  const aborted = await first.abort(launched.id);
  assert.equal(aborted.status, "aborted");
  assert.equal(aborted.subagents.length, 1);
  assert.equal(aborted.subagents[0]?.status, "aborted", "the in-flight Subagent ends aborted, not dangling");
  assert.equal(aborted.subagents[0]?.error, null);
  assert.equal(aborted.subagents[0]?.result, null);
  assert.equal(aborted.subagents[0]?.verdict, null);
  assert.equal(aborted.subagents[0]?.integration, "none");
  assert.deepEqual(
    aborted.subagents[0]?.agents.map((agent) => `${agent.slot}:${agent.status}`),
    ["sa-1.worker:idle", "sa-1.reviewer:idle"],
    "no Agent of the Subagent is left working",
  );
  assert.deepEqual(
    aborted.agents.map((agent) => `${agent.slot}:${agent.status}`),
    ["orchestrator:idle", "reviewer:idle"],
  );
  const stored = store.getSession(launched.id);
  assert.equal(stored?.status, "aborted", "the stored record is terminal too");
  assert.equal(stored?.subagents[0]?.status, "aborted");
  const workerLines = transcriptLines(home, launched.id, "sa-1.worker").length;
  await first.close();

  // A restart on the same data directory resumes neither the Session nor the
  // Subagent: an aborted Session is terminal.
  const recoveredLogs: string[] = [];
  const second = new Factory({ home, store, env, containers: fakeRuntime, log: (line) => recoveredLogs.push(line) });
  t.after(async () => {
    await second.close();
    store.close();
    removeTestHome(home);
  });
  await second.recover();
  const after = second.getSession(launched.id);
  assert.equal(after.status, "aborted");
  assert.equal(after.subagents[0]?.status, "aborted");
  assert.deepEqual(
    after.subagents[0]?.agents.map((agent) => `${agent.slot}:${agent.status}`),
    ["sa-1.worker:idle", "sa-1.reviewer:idle"],
  );
  assert.equal(transcriptLines(home, launched.id, "sa-1.worker").length, workerLines, "nothing ran for the aborted child");
  assert.equal(
    transcriptLines(home, launched.id, "orchestrator").filter((entry) => entry.role === "assistant").length,
    1,
    "the abort did not repeat the orchestrator's turn",
  );
  assert.equal(recoveredLogs.some((line) => /resum/.test(line)), false, `nothing resumed:\n${recoveredLogs.join("\n")}`);
});

test("a planned one-shot Subagent keeps its Plan on its own record and its verdict from the last approved task", async (t) => {
  const dir = tempDir(t, "pat-a-mat-multi-planned-");
  const home = path.join(dir, "home");
  const store = new FactoryStore(path.join(home, "factory.db"));
  const task = {
    id: "t1",
    title: "Write notes.txt",
    description: "Create /sandbox/notes.txt.",
    acceptanceCriteria: ["notes.txt exists"],
  };
  const scriptFile = path.join(dir, "faux-script.json");
  fs.writeFileSync(
    scriptFile,
    JSON.stringify({
      agents: {
        orchestrator: [
          {
            toolCalls: [
              { name: "propose_subagent", arguments: { subagents: [{ workflow: "planned-one-shot", brief: "plan the notes" }] } },
            ],
          },
          { toolCalls: [{ name: "submit_result", arguments: { summary: "planned child done", report: "The planned child finished." } }] },
        ],
        "sa-1.worker": [
          { toolCalls: [{ name: "begin_plan", arguments: { title: "Ship the notes", summary: "One task." } }] },
          { toolCalls: [{ name: "add_plan_tasks", arguments: { tasks: [task] } }] },
          { toolCalls: [{ name: "submit_plan", arguments: {} }] },
          {
            toolCalls: [
              {
                name: "complete_task",
                arguments: { taskId: "t1", summary: "Wrote notes.txt", report: "Did t1.", artifacts: ["notes.txt"] },
              },
            ],
          },
        ],
        "sa-1.reviewer": [
          { toolCalls: [{ name: "approve_plan", arguments: { feedback: "clear" } }] },
          { toolCalls: [{ name: "approve_task", arguments: { taskId: "t1", feedback: "task t1 verdict" } }] },
        ],
        reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "root ok" } }] }],
      },
    }),
  );
  const env: NodeJS.ProcessEnv = { ...process.env, [FAUX_SCRIPT_ENV]: scriptFile };
  const logs: string[] = [];
  const factory = new Factory({ home, store, env, containers: fakeRuntime, log: (line) => logs.push(line) });
  t.after(async () => {
    await factory.close();
    store.close();
    removeTestHome(home);
  });
  const launched = await factory.launch({
    prompt: "Run a multi-task Session with a planned child.",
    model: "faux/m1",
    workflow: "multi-task",
    autoApproveFinal: true,
  });
  await waitFor(
    "the Session with the planned child to complete",
    async () => {
      const row = store.getSession(launched.id);
      if (row === null) return null;
      if (row.status === "failed") throw new Error(`the Session failed: ${row.error ?? ""}\n${logs.join("\n")}`);
      return row.status === "completed" ? true : null;
    },
    { timeoutMs: 30_000, intervalMs: 25 },
  );
  const view = factory.getSession(launched.id);
  assert.equal(view.plan, null, "a multi-task Session has no Session-level Plan");
  const sa1 = view.subagents[0];
  assert.ok(sa1 !== undefined);
  assert.equal(sa1.workflow, "planned-one-shot");
  assert.equal(sa1.status, "completed");
  assert.equal(sa1.plan?.status, "approved");
  assert.equal(sa1.plan?.title, "Ship the notes");
  assert.deepEqual(
    sa1.plan?.tasks.map((entry) => `${entry.id}:${entry.status}`),
    ["t1:done"],
  );
  assert.equal(sa1.verdict, "task t1 verdict", "the verdict is the last approved task's feedback");
  assert.equal(sa1.result?.report, "Did t1.");
  assert.deepEqual(sa1.result?.artifacts, ["notes.txt"]);
  assert.equal(sa1.integration, "applied");
  assert.equal(sa1.checkpoints.length, 1, "the planned child's completion froze one Checkpoint");
  assert.deepEqual(
    sa1.agents.map((agent) => `${agent.slot}:${agent.status}`),
    ["sa-1.worker:done", "sa-1.reviewer:done"],
  );
  assert.deepEqual(
    sa1.bindings.map((binding) => `${binding.slot}=${binding.definition}`),
    ["worker=worker", "reviewer=reviewer"],
  );
});
