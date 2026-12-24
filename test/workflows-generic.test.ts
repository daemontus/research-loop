/**
 * A test Workflow driven through a real Factory (ticket 18), without Podman:
 * the scripted faux turns only call control tools, so no Container ever
 * starts, while the Sandbox store, SQLite, the transcripts, the Agent
 * definitions and the generic engine are the real ones.
 *
 * It proves the engine is generic rather than a renamed one-shot:
 *
 * - the Workflow ("probe") has two different Slot Roles — a builder with the
 *   worker Role and a checker with the orchestrator Role — three states and a
 *   custom effect (it installs a skill);
 * - an illegal control tool (the orchestrator's tool called by the worker, in
 *   the builder's state) gets a `Correction:` result and the Session carries
 *   on; a turn with no control tool gets a nudge;
 * - the launch validates the bindings before any side effect: a missing Slot
 *   binding, a definition of the wrong Role, an unknown Slot and an unknown
 *   definition are all refused with no Session, Sandbox or Agent created;
 * - a restart in the middle of the checker's phase replays the engine: the
 *   builder's phase is answered from its transcript (no second model request,
 *   no second Checkpoint), and the Session completes after the replay.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Type } from "typebox";

import type { ContainerRuntime } from "../src/container/types.ts";
import { FactoryStore } from "../src/daemon/store.ts";
import type { FactoryEventSink } from "../src/daemon/events.ts";
import { FactoryError } from "../src/errors.ts";
import type { TranscriptEntry } from "../src/schema.ts";
import { Factory } from "../src/sessions/manager.ts";
import { FAUX_SCRIPT_ENV, FAUX_TRACE_ENV } from "../src/models/faux.ts";
import type { ControlToolSpec } from "../src/sessions/control-tools.ts";
import { ONE_SHOT_CONTROL_TOOLS } from "../src/workflows/one-shot.ts";
import type { WorkflowDefinition } from "../src/workflows/types.ts";
import { removeTestHome, waitFor } from "./helpers/daemon.ts";

const PROBE_TOOLS: readonly ControlToolSpec[] = [
  ...ONE_SHOT_CONTROL_TOOLS.filter((tool) => tool.name === "propose_skill_install"),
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

interface ProbeData {
  built: string | null;
  checked: string | null;
}

/** The test Workflow: not the one-shot — two Roles, three states, a skill-install effect. */
const probeWorkflow: WorkflowDefinition<ProbeData> = {
  name: "probe",
  title: "Probe: a builder builds, a checker checks.",
  slots: [
    { id: "builder", role: "worker", name: "Builder", overlay: "persistent" },
    { id: "checker", role: "orchestrator", name: "Checker", overlay: "scratch", notes: "checker" },
  ],
  controlTools: PROBE_TOOLS,
  // Only the builder has a default binding: the checker must be bound at launch.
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
        data.built = `${String(handoff.params.note)}@${checkpoint.id}`;
        return "checker_checking";
      },
    },
    checker_checking: {
      kind: "agent",
      slot: "checker",
      legal: ["check_ok"],
      view: () => ({ kind: "scratch", id: "checker-view", label: "checker view" }),
      opening: ({ prompt }) => ({ purpose: "review", text: `Check the build of: ${prompt}` }),
      transition: async ({ data, handoff, host }) => {
        const installed = await host.installSkill({ name: "probe-skill", reason: "the probe needs it" });
        data.checked = `${String(handoff.params.verdict)}:${installed.ok ? installed.name : "failed"}`;
        return "completed";
      },
    },
    completed: { kind: "terminal", outcome: "completed" },
    failed: { kind: "terminal", outcome: "failed" },
    aborted: { kind: "terminal", outcome: "aborted" },
  },
};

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
    throw new Error("the probe Workflow's turns only call control tools: no Container may start");
  },
  removeSessionContainers: async () => [],
};

/** A fake local skill folder to install into the library. */
function skillFolder(dir: string, name: string): string {
  const folder = path.join(dir, name);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(
    path.join(folder, "SKILL.md"),
    `---\nname: ${name}\ndescription: The ${name} skill for the probe.\n---\n\n# ${name}\n`,
  );
  return folder;
}

interface Sink extends FactoryEventSink {
  statuses: string[];
  entries: TranscriptEntry[];
}

function recordingSink(): Sink {
  const statuses: string[] = [];
  const entries: TranscriptEntry[] = [];
  return {
    statuses,
    entries,
    sessionChanged: (session) => {
      statuses.push(session.status);
    },
    transcriptEntry: (entry) => {
      entries.push(entry);
    },
    transcriptDelta: () => {},
    sessionRemoved: () => {},
    notice: () => {},
    notification: () => {},
    jobUpdated: () => {},
    compaction: () => {},
  };
}

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function entriesOf(entries: readonly TranscriptEntry[], slot: string): TranscriptEntry[] {
  return entries.filter((entry) => entry.slot === slot);
}

function textOf(entry: TranscriptEntry): string {
  const message = entry.message as { content?: unknown };
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .map((block: { type?: string; text?: string }) => (block.type === "text" && typeof block.text === "string" ? block.text : ""))
    .filter((text: string) => text !== "")
    .join("\n");
}

async function expectRejection(action: () => Promise<unknown> | unknown, status: number, code: string): Promise<string> {
  let caught: unknown = null;
  try {
    await action();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof FactoryError, `expected ${status} ${code}, got ${String(caught)}`);
  assert.equal(caught.status, status);
  assert.equal(caught.code, code);
  return caught.message;
}

test("the probe Workflow runs through the Factory: an illegal control tool is corrected, a nudge is given, and its custom effect runs", async (t) => {
  const dir = tempDir(t, "pat-a-mat-probe-");
  const home = path.join(dir, "home");
  const store = new FactoryStore(path.join(home, "factory.db"));
  const scriptFile = path.join(dir, "faux-script.json");
  fs.writeFileSync(
    scriptFile,
    JSON.stringify({
      agents: {
        builder: [
          // Not the worker's tool: check_ok is only offered to the orchestrator Role.
          { toolCalls: [{ name: "check_ok", arguments: { verdict: "too early" } }] },
          { toolCalls: [{ name: "build_done", arguments: { note: "v1" } }] },
        ],
        checker: [
          // A turn with no control tool: nudged, then the handoff.
          { text: "looking at it" },
          { toolCalls: [{ name: "check_ok", arguments: { verdict: "good" } }] },
        ],
      },
    }),
  );
  const sink = recordingSink();
  const logs: string[] = [];
  const env: NodeJS.ProcessEnv = { ...process.env, [FAUX_SCRIPT_ENV]: scriptFile };
  const factory = new Factory({
    home,
    store,
    env,
    containers: fakeRuntime,
    workflows: [probeWorkflow],
    events: sink,
    log: (line) => logs.push(line),
  });
  const skill = skillFolder(dir, "probe-skill");
  factory.skills.installLocal({ path: skill });
  t.after(async () => {
    await factory.close();
    store.close();
    removeTestHome(home);
  });

  // Launch validation happens before any side effect.
  const sessionsBefore = store.listSessions().length;
  const sessions0 = fs.existsSync(path.join(home, "sessions")) ? fs.readdirSync(path.join(home, "sessions")) : [];
  const bindings = { builder: { definition: "worker" }, checker: { definition: "orchestrator" } };
  // The checker Slot has no default binding: missing_slot_binding.
  const missing = await expectRejection(
    () => factory.launch({ prompt: "x", model: "faux/m1", workflow: "probe" as never }),
    400,
    "missing_slot_binding",
  );
  assert.match(missing, /Slot "checker"/);
  // The wrong Role: a reviewer definition for an orchestrator Slot.
  const wrongRole = await expectRejection(
    () =>
      factory.launch({
        prompt: "x",
        model: "faux/m1",
        workflow: "probe" as never,
        bindings: { ...bindings, checker: { definition: "reviewer" } },
      }),
    400,
    "role_mismatch",
  );
  assert.match(wrongRole, /"reviewer" has the Role reviewer/);
  assert.match(wrongRole, /requires a orchestrator/);
  // An unknown definition and an unknown Slot.
  await expectRejection(
    () =>
      factory.launch({
        prompt: "x",
        model: "faux/m1",
        workflow: "probe" as never,
        bindings: { ...bindings, builder: { definition: "nobody" } },
      }),
    400,
    "unknown_agent_definition",
  );
  await expectRejection(
    () =>
      factory.launch({
        prompt: "x",
        model: "faux/m1",
        workflow: "probe" as never,
        bindings: { ...bindings, spare: { definition: "worker" } },
      }),
    400,
    "invalid_request",
  );
  // An unknown Workflow.
  await expectRejection(
    () => factory.launch({ prompt: "x", model: "faux/m1", workflow: "no-such-workflow" as never }),
    400,
    "invalid_request",
  );
  assert.equal(store.listSessions().length, sessionsBefore, "no refused launch created a Session");
  const sessions1 = fs.existsSync(path.join(home, "sessions")) ? fs.readdirSync(path.join(home, "sessions")) : [];
  assert.deepEqual(sessions1, sessions0, "no refused launch created a Sandbox or a /skills view");

  // The real launch: the builder binds its default definition, the checker is bound explicitly.
  const launched = await factory.launch({
    prompt: "ship the probe",
    model: "faux/m1",
    workflow: "probe" as never,
    bindings,
    autoApproveFinal: true,
  });
  assert.equal(launched.workflow, "probe");
  assert.equal(launched.status, "builder_building");
  assert.deepEqual(
    launched.bindings.map((binding) => [binding.slot, binding.role, binding.definition, binding.model]),
    [
      ["builder", "worker", "worker", "faux/m1"],
      ["checker", "orchestrator", "orchestrator", "faux/m1"],
    ],
  );
  assert.deepEqual(
    launched.agents.map((agent) => [agent.slot, agent.role]),
    [
      ["builder", "worker"],
      ["checker", "orchestrator"],
    ],
  );

  const completed = await waitFor(
    "the probe Session to complete",
    async () => {
      const row = store.getSession(launched.id);
      if (row === null) return null;
      if (row.status === "failed") throw new Error(`the probe Session failed: ${row.error ?? "(no error)"}\n${logs.join("\n")}`);
      return row.status === "completed" ? row : null;
    },
    { timeoutMs: 30_000, intervalMs: 25 },
  );
  assert.equal(completed.error, null);
  assert.equal(completed.status, "completed");
  // The Session's status (the Workflow's state ids) was published as it moved.
  for (const status of ["builder_building", "checker_checking", "completed"]) {
    assert.ok(sink.statuses.includes(status), `the session event reported ${status}: ${sink.statuses.join(", ")}`);
  }

  const builder = entriesOf(sink.entries, "builder");
  const checker = entriesOf(sink.entries, "checker");
  // The builder's system prompt is the bound definition's body plus the Environment.
  const builderPrompt = textOf(builder[0] as TranscriptEntry);
  assert.match(builderPrompt, /You are the worker Agent of a Session/);
  // The rest is generated from the Workflow: this Slot's own tools, and no other Role's.
  assert.match(builderPrompt, /You fill the Builder Slot of a `[^`]+` Workflow run/);
  assert.match(builderPrompt, /\n- build_done: /);
  assert.equal(builderPrompt.includes("check_ok"), false);
  assert.match(textOf(builder[0] as TranscriptEntry), /## Environment/);
  assert.equal(builder[0]?.source, "system-prompt");

  // The other Role's tool is not there and calling it changed nothing; the
  // legal call then handed over.
  const illegal = builder.find(
    (entry) => entry.role === "toolResult" && (entry.message as { toolName?: string }).toolName === "check_ok",
  );
  assert.ok(illegal !== undefined, "the illegal call has a tool result");
  assert.equal((illegal.message as { isError?: boolean }).isError, true);
  assert.match(textOf(illegal), /check_ok not found/);
  const accepted = builder.find(
    (entry) => entry.role === "toolResult" && (entry.message as { toolName?: string }).toolName === "build_done",
  );
  assert.ok(accepted !== undefined);
  assert.notEqual((accepted.message as { isError?: boolean }).isError, true);
  assert.equal(textOf(accepted), "The build is handed over to the checker.");

  // The checker was nudged once (its turn ended without a control tool), then accepted.
  const nudges = checker.filter((entry) => entry.role === "user" && entry.purpose === "nudge");
  assert.equal(nudges.length, 1);
  assert.match(textOf(nudges[0] as TranscriptEntry), /state: checker_checking/);
  assert.match(textOf(nudges[0] as TranscriptEntry), /call check_ok, as the only tool call in its turn/);
  const checked = checker.find(
    (entry) => entry.role === "toolResult" && (entry.message as { toolName?: string }).toolName === "check_ok",
  );
  assert.ok(checked !== undefined);
  assert.equal(textOf(checked), "The build is accepted.");
  assert.notEqual((checked.message as { isError?: boolean }).isError, true);

  // The custom effect ran: the approved skill is in the Session's /skills view and record.
  const row = store.getSession(launched.id);
  assert.ok(row?.skills.some((skill) => skill.name === "probe-skill"), "the Workflow's installSkill effect installed the skill");
  assert.ok(sink.entries.some((entry) => entry.slot === "builder" && entry.role === "assistant"));
  assert.ok(sink.entries.some((entry) => entry.slot === "checker" && entry.role === "assistant"));
});

test("a restart in the middle of the probe Workflow replays the engine and completes without repeating a phase", async (t) => {
  const dir = tempDir(t, "pat-a-mat-probe-recover-");
  const home = path.join(dir, "home");
  const store = new FactoryStore(path.join(home, "factory.db"));
  const scriptFile = path.join(dir, "faux-script.json");
  const traceFile = path.join(dir, "faux-trace.jsonl");
  fs.writeFileSync(
    scriptFile,
    JSON.stringify({
      agents: {
        builder: [{ toolCalls: [{ name: "build_done", arguments: { note: "v1" } }] }],
        checker: [
          // The first checker request is held back long enough to stop the
          // Factory in the middle of the checker's phase; both turns make the
          // same legal call, so whichever turn the resumed Agent is on fits.
          { text: "checking slowly", toolCalls: [{ name: "check_ok", arguments: { verdict: "good" } }], delayMs: 1500 },
          { toolCalls: [{ name: "check_ok", arguments: { verdict: "good" } }] },
        ],
      },
    }),
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    [FAUX_SCRIPT_ENV]: scriptFile,
    [FAUX_TRACE_ENV]: traceFile,
  };
  const bindings = { builder: { definition: "worker" }, checker: { definition: "orchestrator" } };
  const skill = skillFolder(dir, "probe-skill");

  const first = new Factory({ home, store, env, containers: fakeRuntime, workflows: [probeWorkflow], log: () => {} });
  first.skills.installLocal({ path: skill });
  const launched = await first.launch({
    prompt: "ship the probe",
    model: "faux/m1",
    workflow: "probe" as never,
    bindings,
    autoApproveFinal: true,
  });
  // Wait until the builder's phase is done (the Session is in the checker's
  // phase) and then stop the Factory as a shutdown would: mid-phase.
  await waitFor(
    "the Session to reach the checker's phase",
    async () => (store.getSession(launched.id)?.status === "checker_checking" ? true : null),
    { timeoutMs: 30_000, intervalMs: 10 },
  );
  await first.close();
  assert.equal(store.getSession(launched.id)?.status, "checker_checking", "a stopped Factory leaves the phase as it was");
  const builderEntriesBefore = fs
    .readFileSync(path.join(home, "sessions", launched.id, "agents", "builder", "transcript.jsonl"), "utf8")
    .trim()
    .split("\n")
    .length;

  // A new Factory on the same data directory recovers the Session.
  const recovered: string[] = [];
  const second = new Factory({
    home,
    store,
    env,
    containers: fakeRuntime,
    workflows: [probeWorkflow],
    log: (line) => recovered.push(line),
  });
  t.after(async () => {
    await second.close();
    store.close();
    removeTestHome(home);
  });
  await second.recover();
  const completed = await waitFor(
    "the recovered Session to complete",
    async () => {
      const row = store.getSession(launched.id);
      if (row === null) return null;
      if (row.status === "failed") throw new Error(`the recovered Session failed: ${row.error ?? "(no error)"}\n${recovered.join("\n")}`);
      return row.status === "completed" ? row : null;
    },
    { timeoutMs: 30_000, intervalMs: 25 },
  );
  assert.equal(completed.error, null);

  // The replay answered the builder's phase from its transcript: the builder's
  // transcript is unchanged and only one builder request ever reached the model.
  const builderFile = path.join(home, "sessions", launched.id, "agents", "builder", "transcript.jsonl");
  const builderLinesAfter = fs.readFileSync(builderFile, "utf8").trim().split("\n");
  assert.equal(builderLinesAfter.length, builderEntriesBefore, "the builder's phase was not re-run");
  const requests = fs
    .readFileSync(traceFile, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { kind: string; slot?: string })
    .filter((line) => line.kind === "request");
  assert.equal(
    requests.filter((line) => line.slot === "builder").length,
    1,
    "the builder's phase made one model request in total, not two",
  );

  // The checker accepted the build exactly once (one accepted check_ok tool result).
  const checkerLines = fs
    .readFileSync(path.join(home, "sessions", launched.id, "agents", "checker", "transcript.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as TranscriptEntry);
  const accepted = checkerLines.filter(
    (entry) =>
      entry.role === "toolResult" &&
      (entry.message as { toolName?: string; isError?: boolean }).toolName === "check_ok" &&
      (entry.message as { isError?: boolean }).isError !== true,
  );
  assert.equal(accepted.length, 1, "the checker's handoff is recorded once");
  assert.equal(accepted[0]?.seq !== undefined, true);
  assert.ok(
    recovered.some((line) => line.includes("had already called build_done in round 1")),
    `the replay logged the fast-forwarded builder phase:\n${recovered.join("\n")}`,
  );
});
