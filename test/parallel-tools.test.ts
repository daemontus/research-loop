/**
 * Parallel tool calls (ticket 23), without Podman:
 *
 * - the AgentRuntime's default: the tool calls of one assistant message run at
 *   the same time, their results are recorded in call order whatever order
 *   they finish in, and a failing call does not stop the others;
 * - `ManagedContainer`'s start is single-flight: three concurrent `exec` calls
 *   on a not-yet-started Container cause one start and then run side by side,
 *   and a failed start does not wedge later calls;
 * - `toolExecution: "sequential"` is still there for a caller that asks.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";

import { ManagedContainer } from "../src/container/managed.ts";
import type {
  Container,
  ContainerRuntime,
  ContainerSpec,
  ExecOptions,
  ExecResult,
} from "../src/container/types.ts";
import { FAUX_SCRIPT_ENV } from "../src/models/faux.ts";
import { resolveModel } from "../src/models/model.ts";
import { PiAgentRuntime } from "../src/runtime/pi-agent-runtime.ts";
import type { RecordedMessage } from "../src/runtime/types.ts";

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-parallel-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeScript(dir: string, script: unknown): string {
  const file = path.join(dir, "faux-script.json");
  fs.writeFileSync(file, JSON.stringify(script));
  return file;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** A spec an Agent's Container gets. */
function spec(slot = "worker"): ContainerSpec {
  return {
    sessionId: "sess-1",
    slot,
    image: "fake/image:1",
    sandbox: { host: "/host/sandbox", readOnly: false },
    scratch: { host: "/host/scratch" },
  };
}

interface FakeRuntime {
  runtime: ContainerRuntime;
  creates: () => number;
  startAttempts: () => number;
  starts: () => number;
  maxInFlight: () => number;
  events: () => string[];
  setStartFailure: (fail: boolean) => void;
}

/**
 * A `ContainerRuntime` whose Container does NOT single-flight its own
 * `ensureStarted`, so what is tested is the wrapper's start.
 */
function fakeRuntime(options: { startMs?: number; execMs?: number } = {}): FakeRuntime {
  const startMs = options.startMs ?? 20;
  const execMs = options.execMs ?? 40;
  let creates = 0;
  let startAttempts = 0;
  let starts = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  let failStart = false;
  const events: string[] = [];
  const runtime: ContainerRuntime = {
    name: "fake",
    ensureEnvironment: async () => ({ tag: "fake/image:1", hash: "h", built: false }),
    buildImage: async () => {
      throw new Error("not used");
    },
    imageExists: async () => true,
    removeSessionContainers: async () => [],
    create(_spec: ContainerSpec): Container {
      creates += 1;
      let started = false;
      return {
        name: `fake-${_spec.slot}`,
        mounts: [],
        view: { sandbox: _spec.sandbox.host, scratch: _spec.scratch.host },
        // Like PodmanContainer: once started, a call returns at once; nothing
        // here makes concurrent calls before that share a start.
        ensureStarted: async (): Promise<void> => {
          if (started) return;
          startAttempts += 1;
          await delay(startMs);
          if (failStart) {
            failStart = false;
            throw new Error("the Container did not start");
          }
          starts += 1;
          started = true;
        },
        exec: async (argv: string[], _options?: ExecOptions): Promise<ExecResult> => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          events.push(`start:${argv.join(" ")}`);
          await delay(execMs);
          events.push(`end:${argv.join(" ")}`);
          inFlight -= 1;
          return {
            exitCode: 0,
            stdout: Buffer.from(`ran ${argv.join(" ")}`),
            stderr: "",
            timedOut: false,
            truncated: false,
            aborted: false,
            spawnError: null,
          };
        },
        remove: async (): Promise<void> => {
          started = false;
        },
      };
    },
  };
  return {
    runtime,
    creates: () => creates,
    startAttempts: () => startAttempts,
    starts: () => starts,
    maxInFlight: () => maxInFlight,
    events: () => events,
    setStartFailure: (fail: boolean) => {
      failStart = fail;
    },
  };
}

test("three concurrent execs on a not-yet-started Container start it once and run side by side", async () => {
  const fake = fakeRuntime();
  let changed = 0;
  const container = new ManagedContainer({
    runtime: fake.runtime,
    spec: spec(),
    onChange: () => {
      changed += 1;
    },
  });

  const results = await Promise.all([container.exec(["a"]), container.exec(["b"]), container.exec(["c"])]);
  assert.deepEqual(
    results.map((result) => result.stdout.toString("utf8")),
    ["ran a", "ran b", "ran c"],
  );
  assert.equal(fake.creates(), 1, "one Container handle for the Agent");
  assert.equal(fake.startAttempts(), 1, "one start for three concurrent execs");
  assert.equal(fake.starts(), 1);
  assert.equal(fake.maxInFlight(), 3, "all three execs were in flight at the same time");
  assert.equal(changed, 1, "the Container changed state once");
  assert.deepEqual(
    fake.events(),
    ["start:a", "start:b", "start:c", "end:a", "end:b", "end:c"],
    "every exec started before any finished",
  );
  assert.equal(container.hasContainer, true);

  // A later exec does not start it again.
  await container.exec(["d"]);
  assert.equal(fake.startAttempts(), 1);
});

test("a removal in flight is visible (`removing`) and a second remove awaits the same one", async () => {
  let removes = 0;
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const runtime: ContainerRuntime = {
    name: "fake",
    ensureEnvironment: async () => ({ tag: "fake/image:1", hash: "h", built: false }),
    buildImage: async () => {
      throw new Error("not used");
    },
    imageExists: async () => true,
    removeSessionContainers: async () => [],
    create(spec: ContainerSpec): Container {
      return {
        name: `fake-${spec.slot}`,
        mounts: [],
        view: { sandbox: spec.sandbox.host, scratch: spec.scratch.host },
        ensureStarted: async (): Promise<void> => {},
        exec: async (): Promise<ExecResult> => ({
          exitCode: 0,
          stdout: Buffer.alloc(0),
          stderr: "",
          timedOut: false,
          truncated: false,
          aborted: false,
          spawnError: null,
        }),
        remove: async (): Promise<void> => {
          removes += 1;
          await gate;
        },
      };
    },
  };
  const container = new ManagedContainer({ runtime, spec: spec() });
  await container.ensureStarted();
  assert.equal(container.hasContainer, true);
  assert.equal(container.removing, false);
  const first = container.remove();
  assert.equal(container.removing, true, "a removal in flight is visible to the idle monitor");
  assert.equal(container.hasContainer, true, "the Container is up until the runtime says it is gone");
  // The idle monitor's stop arrives while the removal is in flight: it awaits
  // the same removal and does not call the runtime a second time.
  const second = container.remove();
  release();
  await Promise.all([first, second]);
  assert.equal(removes, 1);
  assert.equal(container.hasContainer, false);
  assert.equal(container.removing, false);
});

test("a failed Container start rejects the calls that shared it and does not wedge later ones", async () => {
  const fake = fakeRuntime({ startMs: 10 });
  fake.setStartFailure(true);
  const container = new ManagedContainer({ runtime: fake.runtime, spec: spec() });

  const settled = await Promise.allSettled([container.exec(["a"]), container.exec(["b"])]);
  assert.deepEqual(
    settled.map((entry) => entry.status),
    ["rejected", "rejected"],
  );
  for (const entry of settled) {
    if (entry.status !== "rejected") throw new Error("a start that failed must reject its callers");
    assert.ok(entry.reason instanceof Error);
    assert.match(entry.reason.message, /did not start/);
  }
  assert.equal(fake.startAttempts(), 1, "the concurrent calls shared the one failed start");
  assert.equal(fake.starts(), 0);
  assert.equal(container.hasContainer, false);

  // The next call starts the Container again and succeeds.
  const after = await container.exec(["c"]);
  assert.equal(after.stdout.toString("utf8"), "ran c");
  assert.equal(fake.startAttempts(), 2, "the next call retried the start");
  assert.equal(fake.starts(), 1);
  assert.equal(container.hasContainer, true);
});

/** A tool that waits until `expected` calls have entered it, then answers. */
function barrierTool(expected: number, state: { inFlight: number; maxInFlight: number }): AgentTool {
  let entered = 0;
  let release: (() => void) | null = null;
  const allIn = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    name: "hold",
    label: "Hold",
    description: "Wait until the whole turn's calls have started.",
    parameters: Type.Object({ n: Type.Number(), waitMs: Type.Number() }),
    execute: async (_id, params) => {
      const { n, waitMs } = params as { n: number; waitMs: number };
      state.inFlight += 1;
      state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
      entered += 1;
      if (entered === expected) release?.();
      // Sequential execution never gets here with all calls started: fail loudly.
      const all = await Promise.race([allIn.then(() => true), delay(1000).then(() => false)]);
      await delay(waitMs);
      state.inFlight -= 1;
      if (!all) {
        return { content: [{ type: "text", text: `n=${n} overlapped=no` }], details: {} };
      }
      return { content: [{ type: "text", text: `n=${n} overlapped=yes` }], details: {} };
    },
  };
}

test("by default the tool calls of one assistant message run in parallel and results keep call order", async (t) => {
  const dir = tempDir(t);
  const file = writeScript(dir, {
    agents: {
      worker: [
        {
          text: "three at once",
          toolCalls: [
            { id: "call-1", name: "hold", arguments: { n: 1, waitMs: 80 } },
            { id: "call-missing", name: "no_such_tool", arguments: {} },
            { id: "call-2", name: "hold", arguments: { n: 2, waitMs: 40 } },
            { id: "call-3", name: "hold", arguments: { n: 3, waitMs: 0 } },
          ],
        },
        "all done",
      ],
    },
  });
  const state = { inFlight: 0, maxInFlight: 0 };
  const boom: AgentTool = {
    name: "boom",
    label: "Boom",
    description: "Always throws.",
    parameters: Type.Object({}),
    execute: async () => {
      throw new Error("tool exploded");
    },
  };
  const records: RecordedMessage[] = [];
  const runtime = new PiAgentRuntime();
  const conversation = runtime.open({
    slot: "worker",
    systemPrompt: "You are the worker.",
    model: resolveModel("faux/m1", { slot: "worker", env: { [FAUX_SCRIPT_ENV]: file } }),
    tools: [barrierTool(3, state), boom],
    onMessage: (record) => records.push(record),
  });

  const started = Date.now();
  const outcome = await conversation.send("go", { purpose: "task" });
  const elapsed = Date.now() - started;
  assert.deepEqual(outcome, { reason: "stopped", turns: 2 });
  assert.equal(state.maxInFlight, 3, "all three hold calls were executing at the same time");
  assert.ok(elapsed < 1000, `the turn took ${elapsed} ms; the barrier only releases when all three started`);

  const toolResults = records
    .filter((record) => record.message.role === "toolResult")
    .map((record) => record.message as { toolCallId: string; toolName: string; content: Array<{ text?: string }>; isError?: boolean });
  assert.deepEqual(
    toolResults.map((result) => result.toolCallId),
    ["call-1", "call-missing", "call-2", "call-3"],
    "results are recorded in call order, whatever order they finished in",
  );
  assert.match(toolResults[0]?.content[0]?.text ?? "", /^n=1 overlapped=yes$/);
  assert.equal(toolResults[1]?.isError, true, "an unknown tool is an error result and stops nothing");
  assert.match(toolResults[1]?.content[0]?.text ?? "", /Tool no_such_tool not found/);
  assert.match(toolResults[2]?.content[0]?.text ?? "", /^n=2 overlapped=yes$/);
  assert.match(toolResults[3]?.content[0]?.text ?? "", /^n=3 overlapped=yes$/);
});

test("a tool that throws is one error result beside the turn's successful calls", async (t) => {
  const dir = tempDir(t);
  const file = writeScript(dir, {
    agents: {
      worker: [
        {
          toolCalls: [
            { id: "c-1", name: "boom", arguments: {} },
            { id: "c-2", name: "hold", arguments: { n: 1, waitMs: 0 } },
          ],
        },
        "carried on after the failure",
      ],
    },
  });
  const state = { inFlight: 0, maxInFlight: 0 };
  const boom: AgentTool = {
    name: "boom",
    label: "Boom",
    description: "Always throws.",
    parameters: Type.Object({}),
    execute: async () => {
      throw new Error("tool exploded");
    },
  };
  // The barrier tool expects one call, so it completes at once.
  const records: RecordedMessage[] = [];
  const conversation = new PiAgentRuntime().open({
    slot: "worker",
    systemPrompt: "You are the worker.",
    model: resolveModel("faux/m1", { slot: "worker", env: { [FAUX_SCRIPT_ENV]: file } }),
    tools: [boom, barrierTool(1, state)],
    onMessage: (record) => records.push(record),
  });
  const outcome = await conversation.send("go", { purpose: "task" });
  assert.deepEqual(outcome, { reason: "stopped", turns: 2 }, "the model was asked again with both results");
  const toolResults = records
    .filter((record) => record.message.role === "toolResult")
    .map((record) => record.message as { toolCallId: string; isError?: boolean; content: Array<{ text?: string }> });
  assert.deepEqual(
    toolResults.map((result) => result.toolCallId),
    ["c-1", "c-2"],
  );
  assert.equal(toolResults[0]?.isError, true);
  assert.match(toolResults[0]?.content[0]?.text ?? "", /tool exploded/);
  assert.equal(toolResults[1]?.isError, false);
  assert.match(toolResults[1]?.content[0]?.text ?? "", /n=1 overlapped=yes/);
});

/** A tool that takes a moment and records how many calls execute at once. */
function slowTool(state: { inFlight: number; maxInFlight: number }): AgentTool {
  return {
    name: "hold",
    label: "Hold",
    description: "Take a moment.",
    parameters: Type.Object({ n: Type.Number(), waitMs: Type.Number() }),
    execute: async (_id, params) => {
      const { n, waitMs } = params as { n: number; waitMs: number };
      state.inFlight += 1;
      state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
      await delay(waitMs);
      state.inFlight -= 1;
      return { content: [{ type: "text", text: `n=${n}` }], details: {} };
    },
  };
}

test("sequential tool execution is still available when a caller asks for it", async (t) => {
  const dir = tempDir(t);
  const file = writeScript(dir, {
    agents: {
      worker: [
        {
          toolCalls: [
            { id: "s-1", name: "hold", arguments: { n: 1, waitMs: 10 } },
            { id: "s-2", name: "hold", arguments: { n: 2, waitMs: 10 } },
          ],
        },
        "done",
      ],
    },
  });
  const state = { inFlight: 0, maxInFlight: 0 };
  const records: RecordedMessage[] = [];
  const conversation = new PiAgentRuntime().open({
    slot: "worker",
    systemPrompt: "You are the worker.",
    model: resolveModel("faux/m1", { slot: "worker", env: { [FAUX_SCRIPT_ENV]: file } }),
    tools: [slowTool(state)],
    toolExecution: "sequential",
    onMessage: (record) => records.push(record),
  });
  const outcome = await conversation.send("go", { purpose: "task" });
  assert.equal(outcome.reason, "stopped");
  assert.equal(state.maxInFlight, 1, "one call at a time");
  const texts = records
    .filter((record) => record.message.role === "toolResult")
    .map((record) => ((record.message as { content: Array<{ text?: string }> }).content[0]?.text ?? ""));
  assert.deepEqual(texts, ["n=1", "n=2"]);
});
