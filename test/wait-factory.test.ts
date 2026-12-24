/**
 * `wait` and the event bus (ticket 25), without Podman: the bus itself, reading
 * a `wait` call's arguments, the phase reading of a transcript that ends in a
 * wait, the control-tool binder, the Waiting section of the system prompt —
 * and an in-process Factory with a fake ContainerRuntime (turns that only call
 * control tools and `wait`, so no Container ever starts) for what only the
 * Factory can show:
 *
 * - a restart while an Agent waits puts it back on the bus with no new model
 *   request and no nudge (the wait's own tool result is not an interrupted
 *   tool call), and the human message that wakes it is delivered exactly once;
 * - a paused Session's wake waits for the resume and arrives once;
 * - an abort while waiting cancels the wait, its timer and its wake;
 * - two events while waiting: the first wakes the Agent, the second is
 *   delivered at the next turn boundary, oldest first;
 * - no Provider slot is held while an Agent waits;
 * - a background Subagent (`wait: false`) hands its outcome to the waiting
 *   orchestrator exactly once.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { ContainerRuntime } from "../src/container/types.ts";
import { FactoryStore } from "../src/daemon/store.ts";
import { FAUX_SCRIPT_ENV, FAUX_TRACE_ENV } from "../src/models/faux.ts";
import { EventBus, WAIT_EVENT_KINDS, newWaitId } from "../src/sessions/bus.ts";
import { bindControlTools, newControlState } from "../src/sessions/control-tools.ts";
import { systemPromptFor, waitingSection } from "../src/sessions/environment-prompt.ts";
import { Factory, inspectPhase } from "../src/sessions/manager.ts";
import {
  MAX_WAIT_TIMEOUT_MS,
  WAIT_TOOL_NAME,
  parseWaitArgs,
  planWait,
  timerWakeText,
  waitAcceptedText,
  waitControlTool,
  waitDescription,
} from "../src/sessions/wait.ts";
import type { AgentRole, Environment, TranscriptEntry } from "../src/schema.ts";
import type { Message } from "@earendil-works/pi-ai";
import { removeTestHome, waitFor } from "./helpers/daemon.ts";
import { readTrace } from "./helpers/session.ts";

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const ENVIRONMENT: Environment = {
  id: "default",
  name: "default",
  description: "An Environment for tests.",
  dockerfile: "FROM debian:stable-slim\n",
  cachePaths: [],
  nestedPodman: false,
  limits: { memoryMb: null, cpus: null, pids: null },
  builtIn: true,
  image: null,
  imageId: null,
  dockerfileHash: "hash",
  builtHash: null,
  built: false,
  builtAt: null,
  buildLog: "",
  buildError: null,
  createdAt: "2024-01-01T00:00:00.000Z",
  updatedAt: "2024-01-01T00:00:00.000Z",
};

/** A Container runtime that never starts a Container: the turns call control tools and `wait` only. */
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
    throw new Error("the wait tests only call control tools and wait: no Container may start");
  },
  removeSessionContainers: async () => [],
};

/** The transcript lines of one Agent, from the data directory's JSONL. */
function transcriptLines(home: string, sessionId: string, agentKey: string): TranscriptEntry[] {
  const file = path.join(home, "sessions", sessionId, "agents", agentKey, "transcript.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as TranscriptEntry);
}

/** How many model requests the worker made (the faux trace counts every Agent's). */
function workerRequests(trace: string): number {
  return readTrace(trace).filter((line) => line.slot === "worker").length;
}

/** The text of a transcript entry's message. */
function textOf(entry: TranscriptEntry): string {
  const message = entry.message as { content?: unknown };
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return (message.content as Array<{ type?: string; text?: string }>)
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join("\n");
}

/** A one-shot faux script: the worker's turns, then a reviewer that accepts. */
function oneShotScript(dir: string, name: string, worker: unknown[]): string {
  const file = path.join(dir, name);
  fs.writeFileSync(
    file,
    JSON.stringify({
      agents: {
        worker,
        reviewer: [
          { toolCalls: [{ name: "accept_result", arguments: { feedback: "accepted", verification: ["read it"] } }] },
        ],
      },
    }),
  );
  return file;
}

/** A transcript entry as `inspectPhase` reads it. */
function entry(seq: number, role: string, message: unknown, extra: Record<string, unknown> = {}): TranscriptEntry {
  return {
    seq,
    id: `e${seq}`,
    at: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString(),
    sessionId: "ses_1",
    agentId: "agt_1",
    slot: "worker",
    role: role as TranscriptEntry["role"],
    source: "factory",
    message: message as Message,
    ...extra,
  } as TranscriptEntry;
}

function assistantWith(call: { id: string; name: string; arguments: Record<string, unknown> }): unknown {
  return { role: "assistant", content: [{ type: "toolCall", id: call.id, name: call.name, arguments: call.arguments }] };
}

function toolResult(id: string, name: string, text: string, isError = false): unknown {
  return {
    role: "toolResult",
    toolCallId: id,
    toolName: name,
    content: [{ type: "text", text }],
    isError,
    timestamp: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// The bus
// ---------------------------------------------------------------------------

test("the event bus delivers an event to every subscriber, and stops when one unsubscribes", () => {
  const bus = new EventBus();
  const seen: string[] = [];
  const unsubscribe = bus.subscribe((event) => seen.push(`${event.kind}:${event.agent}:${event.ref ?? "-"}`));
  bus.subscribe((event) => seen.push(`second:${event.kind}`));
  assert.equal(bus.subscriberCount, 2);
  const published = bus.publish({ kind: "job_completed", sessionId: "ses_1", agent: "worker", ref: "job-1" });
  assert.equal(published.at.length > 0, true, "the bus stamps the event");
  assert.deepEqual(seen, ["job_completed:worker:job-1", "second:job_completed"]);
  unsubscribe();
  assert.equal(bus.subscriberCount, 1);
  seen.length = 0;
  bus.publish({ kind: "timer", sessionId: "ses_1", agent: "worker", ref: null });
  assert.deepEqual(seen, ["second:timer"]);
  // The four wake sources of ticket 25 and the four GitHub kinds of ticket 31
  // are the bus's kinds.
  assert.deepEqual([...WAIT_EVENT_KINDS], [
    "job_completed",
    "human_message",
    "timer",
    "child_finished",
    "github_comment",
    "github_review",
    "github_ci",
    "github_state",
  ]);
});

test("a subscriber that throws does not stop the others, and the bus logs it", () => {
  const lines: string[] = [];
  const bus = new EventBus({ log: (line) => lines.push(line) });
  const seen: string[] = [];
  bus.subscribe(() => {
    throw new Error("broken listener");
  });
  bus.subscribe((event) => seen.push(event.kind));
  bus.publish({ kind: "human_message", sessionId: "ses_1", agent: "worker", ref: "hmsg_1" });
  assert.deepEqual(seen, ["human_message"]);
  assert.equal(lines.length, 1);
  assert.match(lines[0] as string, /the human_message event listener failed: broken listener/);
});

test("a timer fires at its deadline, is cancelled by id, and a timer already due fires at once", async () => {
  const bus = new EventBus();
  const fired: string[] = [];
  const started = Date.now();
  bus.scheduleTimer("wt_soon", Date.now() + 40, () => fired.push("soon"));
  bus.scheduleTimer("wt_later", Date.now() + 60_000, () => fired.push("later"));
  assert.deepEqual(bus.armedTimers(), ["wt_later", "wt_soon"]);

  // Arming the same id again replaces the first timer (a recovered wait
  // re-arms from the same deadline).
  bus.scheduleTimer("wt_soon", Date.now() + 40, () => fired.push("soon"));
  assert.deepEqual(bus.armedTimers(), ["wt_later", "wt_soon"]);

  await waitFor("the 40 ms timer to fire", async () => (fired.includes("soon") ? true : null), {
    timeoutMs: 5_000,
    intervalMs: 5,
  });
  assert.deepEqual(fired, ["soon"]);
  assert.ok(Date.now() - started < 5_000, "the timer fires at its deadline, not later");
  assert.deepEqual(bus.armedTimers(), ["wt_later"]);

  // Cancelling a timer that never fires again.
  bus.cancelTimer("wt_later");
  assert.deepEqual(bus.armedTimers(), []);
  bus.cancelTimer("wt_unknown");

  // A deadline that has already passed fires at once (a wait recovered after
  // the daemon was down past its deadline).
  const due: string[] = [];
  bus.scheduleTimer("wt_past", Date.now() - 1_000, () => due.push("past"));
  await waitFor("an overdue timer to fire", async () => (due.includes("past") ? true : null), {
    timeoutMs: 5_000,
    intervalMs: 5,
  });
  assert.deepEqual(due, ["past"]);

  // `close` cancels every timer and refuses new ones: a Factory shutdown with a
  // wait pending for days leaves nothing armed.
  const afterClose: string[] = [];
  bus.scheduleTimer("wt_long", Date.now() + 60_000, () => afterClose.push("long"));
  bus.scheduleTimer("wt_short", Date.now() + 5, () => afterClose.push("short"));
  assert.equal(bus.armedTimers().length, 2);
  bus.close();
  assert.deepEqual(bus.armedTimers(), []);
  bus.scheduleTimer("wt_new", Date.now() + 1, () => afterClose.push("new"));
  assert.deepEqual(bus.armedTimers(), []);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(afterClose, [], "no timer fires after close");
});

// ---------------------------------------------------------------------------
// Reading a `wait` call and the texts it produces
// ---------------------------------------------------------------------------

test("parseWaitArgs reads the event kinds and the timeout, and refuses everything else with a reason", () => {
  const ok = parseWaitArgs({ for: ["job_completed"], timeout: 30_000 });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.ok ? ok.request.kinds : [], ["job_completed", "timer"]);
  assert.equal(ok.ok ? ok.request.timeoutMs : null, 30_000);

  // A timeout is a wake of its own, whatever `for` names — and `timer` without
  // a timeout is refused.
  const timerOnly = parseWaitArgs({ for: ["timer"], timeout: 500 });
  assert.deepEqual(timerOnly.ok ? (timerOnly.ok ? timerOnly.request.kinds : []) : [], ["timer"]);
  const timerNoTimeout = parseWaitArgs({ for: ["timer"] });
  assert.equal(timerNoTimeout.ok, false);
  assert.match(!timerNoTimeout.ok ? timerNoTimeout.reason : "", /`timer` needs a `timeout`/);

  const human = parseWaitArgs({ for: ["human_message"] });
  assert.deepEqual(human.ok ? human.request.kinds : [], ["human_message"]);
  assert.equal(human.ok ? human.request.timeoutMs : 1, null, "no timeout is a wait with no deadline");

  // Duplicates collapse; every kind of ticket 25 is accepted.
  const all = parseWaitArgs({ for: ["child_finished", "job_completed", "human_message", "child_finished"] });
  assert.deepEqual(all.ok ? all.request.kinds : [], ["child_finished", "job_completed", "human_message"]);

  const refusals: Array<[Record<string, unknown>, RegExp]> = [
    [{ for: [] }, /names no event kind/],
    [{}, /say what to wait for in `for`/],
    [{ for: "job_completed" }, /say what to wait for in `for`/],
    [{ for: ["job_completed", "watch_github"] }, /`watch_github` is not a wait event kind/],
    [{ for: ["job_completed", 7] }, /every entry of `for` must be an event kind/],
    [{ for: ["job_completed"], timeout: 0 }, /at least 1 ms/],
    [{ for: ["job_completed"], timeout: -5 }, /at least 1 ms/],
    [{ for: ["job_completed"], timeout: 1.5 }, /whole number of milliseconds/],
    [{ for: ["job_completed"], timeout: "soon" }, /whole number of milliseconds/],
    [{ for: ["job_completed"], timeout: MAX_WAIT_TIMEOUT_MS + 1 }, /at most 604800000 ms/],
  ];
  for (const [params, expected] of refusals) {
    const parsed = parseWaitArgs(params);
    assert.equal(parsed.ok, false, `refused: ${JSON.stringify(params)}`);
    assert.match(!parsed.ok ? parsed.reason : "", expected, JSON.stringify(params));
  }
});

test("a wait's texts name what it waits for, and its tool result says the wait is free", () => {
  const parsed = parseWaitArgs({ for: ["job_completed", "human_message"], timeout: 1_000 });
  assert.equal(parsed.ok, true);
  const request = parsed.ok ? parsed.request : { kinds: [], timeoutMs: null };
  assert.equal(waitDescription(request), "a background Job to finish, a human message or 1000 ms to pass");
  assert.equal(waitDescription({ kinds: ["timer"], timeoutMs: 250 }), "250 ms to pass");
  assert.equal(waitDescription({ kinds: ["child_finished"], timeoutMs: null }), "a Subagent to finish");

  const accepted = waitAcceptedText(request);
  assert.match(accepted, /^Waiting until a background Job to finish, a human message or 1000 ms to pass\./);
  assert.match(accepted, /no tokens and no Provider slot/);
  assert.match(accepted, /Container may be stopped/);
  assert.match(accepted, /The Session's state does not change/);

  assert.match(timerWakeText(1_000), /^Your wait is over: 1000 ms passed, the timeout you set\./);
  assert.match(timerWakeText(null), /^Your wait is over: Your wait's timeout passed\./);

  const plan = planWait(request, Date.UTC(2026, 0, 1, 0, 0, 0));
  assert.match(plan.waitId, /^wt_[0-9a-f]{12}$/);
  assert.equal(plan.deadlineAt, new Date(Date.UTC(2026, 0, 1, 0, 0, 1)).toISOString(), "the deadline is absolute");
  assert.equal(planWait({ kinds: ["human_message"], timeoutMs: null }).deadlineAt, null);
  assert.notEqual(newWaitId(), plan.waitId);
});

// ---------------------------------------------------------------------------
// The phase reading of a transcript that ends in a wait
// ---------------------------------------------------------------------------

test("inspectPhase reads a wait call as a deliberate wait: not a silent turn, and never a nudge", () => {
  const spec = { slot: "worker", legal: ["submit_result"], purpose: "task" as const, round: 1, waitTool: WAIT_TOOL_NAME };
  const opening = entry(2, "user", { role: "user", content: [{ type: "text", text: "## Task" }] }, {
    source: "factory",
    purpose: "task",
  });
  const waitCall = entry(3, "assistant", assistantWith({ id: "w1", name: "wait", arguments: { for: ["timer"], timeout: 500 } }), {
    source: "agent",
  });
  const waited = entry(5, "toolResult", toolResult("w1", "wait", "Waiting until 500 ms to pass."), {
    source: "tool",
  });

  const waiting = inspectPhase([opening, waitCall, waited], spec);
  assert.equal(waiting.next, "wait", "the last thing the Agent did was wait");
  assert.equal(waiting.handoff, null);
  assert.equal(waiting.nudges, 0, "a wait is not a turn without a control tool");

  // The wake message has been delivered: the conversation continues with it.
  const woke = entry(6, "user", { role: "user", content: [{ type: "text", text: "Your wait is over." }] }, {
    source: "factory",
    purpose: "wait-wake",
  });
  assert.equal(inspectPhase([opening, waitCall, waited, woke], spec).next, "continue");

  // The wait call was refused (`Correction:`): it is no wait at all.
  const refused = entry(5, "toolResult", toolResult("w1", "wait", "Correction: ...", true), { source: "tool" });
  assert.equal(inspectPhase([opening, waitCall, refused], spec).next, "continue");

  // A turn that ended in text only is a nudge, as before.
  const textOnly = entry(4, "assistant", { role: "assistant", content: [{ type: "text", text: "hmm" }] }, {
    source: "agent",
  });
  assert.equal(inspectPhase([opening, textOnly], spec).next, "nudge");

  // A handoff already recorded still wins over everything.
  const submit = entry(4, "assistant", assistantWith({ id: "s1", name: "submit_result", arguments: {} }), {
    source: "agent",
  });
  const submitted = entry(5, "toolResult", toolResult("s1", "submit_result", "submitted"), { source: "tool" });
  const handed = inspectPhase([opening, submit, submitted], spec);
  assert.equal(handed.handoff?.tool, "submit_result");
});

// ---------------------------------------------------------------------------
// The control-tool binder
// ---------------------------------------------------------------------------

test("the wait tool obeys the control-tool rules: alone in its turn, one per turn, and legal in any state", async () => {
  const state = newControlState();
  state.status = "worker_working";
  state.activeSlot = "worker";
  state.legal = ["submit_result"];
  let callsInTurn = 1;
  const waits: unknown[] = [];
  const tools = bindControlTools([waitControlTool()], {
    slot: "worker",
    role: "worker" as AgentRole,
    state,
    toolCallsInCurrentTurn: () => callsInTurn,
    prepareSleep: (params) => {
      const parsed = parseWaitArgs(params);
      if (!parsed.ok) return { reason: parsed.reason };
      state.wait = planWait(parsed.request);
      waits.push(state.wait);
      return { accepted: waitAcceptedText(parsed.request) };
    },
  });
  const wait = tools[0];
  assert.ok(wait !== undefined);
  assert.equal(wait.name, WAIT_TOOL_NAME);

  // Legal in this state although `legal` does not list it, and for any Role.
  const accepted = await wait.execute("c1", { for: ["job_completed"], timeout: 5_000 });
  assert.equal(accepted.isError, undefined);
  assert.equal(accepted.terminate, true, "the turn ends with the wait call");
  assert.match((accepted.content[0] as { text: string }).text, /^Waiting until a background Job to finish or 5000 ms/);
  assert.equal(state.handoff, null, "a wait hands nothing over: the Workflow state does not move");
  assert.ok(state.wait !== null, "what the Agent waits for is on the control state");
  assert.equal(waits.length, 1);

  // Two control tool calls in one turn: the wait is refused, nothing changes.
  state.wait = null;
  callsInTurn = 2;
  const mixed = await wait.execute("c2", { for: ["timer"], timeout: 100 });
  assert.equal(mixed.isError, true);
  assert.match((mixed.content[0] as { text: string }).text, /^Correction: a control tool must be the only tool call in its turn/);
  assert.equal(state.wait, null, "a refused wait changes nothing");

  // A second control tool after one was accepted is refused as well.
  callsInTurn = 1;
  state.handoff = { tool: "submit_result", params: {}, at: new Date().toISOString() };
  const twice = await wait.execute("c3", { for: ["timer"], timeout: 100 });
  assert.equal(twice.isError, true);
  assert.match((twice.content[0] as { text: string }).text, /^Correction: you already called submit_result in this turn/);
  state.handoff = null;

  // Two `wait` calls in one turn: a turn with two tool calls, so both get the
  // alone-in-turn correction and no wait is recorded.
  callsInTurn = 2;
  const firstOfTwo = await wait.execute("c2a", { for: ["timer"], timeout: 100 });
  const secondOfTwo = await wait.execute("c2b", { for: ["human_message"] });
  for (const result of [firstOfTwo, secondOfTwo]) {
    assert.equal(result.isError, true);
    assert.match(
      (result.content[0] as { text: string }).text,
      /^Correction: a control tool must be the only tool call in its turn, and this turn calls 2 tools/,
    );
  }
  assert.equal(state.wait, null, "no wait was recorded");

  // A control tool call after an accepted `wait` in the same turn is refused as
  // well, and the wait that stands is the first one.
  callsInTurn = 1;
  state.wait = planWait({ kinds: ["timer"], timeoutMs: 100 });
  const afterWait = await wait.execute("c2c", { for: ["human_message"] });
  assert.equal(afterWait.isError, true);
  assert.match(
    (afterWait.content[0] as { text: string }).text,
    /^Correction: you already called wait in this turn; a turn takes one control tool call/,
  );
  assert.deepEqual((state.wait as { kinds: string[] } | null)?.kinds, ["timer"], "the first wait stands");
  state.wait = null;

  // Illegal arguments are a `Correction:` too, and change nothing.
  for (const params of [{ for: [] }, { for: ["nope"] }, { for: ["timer"] }, { for: ["timer"], timeout: 0 }]) {
    const refused = await wait.execute("c4", params);
    assert.equal(refused.isError, true, JSON.stringify(params));
    assert.match((refused.content[0] as { text: string }).text, /^Correction: /, JSON.stringify(params));
    assert.equal(state.wait, null);
  }

  // It is not the worker's turn: nothing may be waited for either.
  state.activeSlot = null;
  const notMyTurn = await wait.execute("c5", { for: ["timer"], timeout: 100 });
  assert.equal(notMyTurn.isError, true);
  assert.match((notMyTurn.content[0] as { text: string }).text, /^Correction: it is not the worker's turn/);

  // Another Role may wait in the same state (`alwaysLegal`).
  state.activeSlot = "orchestrator";
  const otherRole = bindControlTools([waitControlTool()], {
    slot: "orchestrator",
    role: "orchestrator" as AgentRole,
    state,
    toolCallsInCurrentTurn: () => 1,
    prepareSleep: () => ({ accepted: "waiting" }),
  })[0];
  const acceptedOther = await otherRole?.execute("c6", { for: ["child_finished"] });
  assert.equal(acceptedOther?.isError, undefined);
});

// ---------------------------------------------------------------------------
// The system prompt
// ---------------------------------------------------------------------------

test("the assembled system prompt discourages sleep-based waiting and names the wait tool", () => {
  const section = waitingSection();
  assert.match(section, /^## Waiting/);
  assert.match(section, /Never wait by running `sleep` in `bash`/);
  assert.match(section, /Use the `wait` control tool instead/);
  assert.match(section, /job_completed/);
  assert.match(section, /human_message/);
  assert.match(section, /child_finished/);
  assert.match(section, /no tokens and no Provider slot/);

  const prompt = systemPromptFor("You are the worker.", ENVIRONMENT);
  assert.match(prompt, /^You are the worker\./);
  assert.match(prompt, /## Environment/);
  assert.match(prompt, /## Waiting\n\nNever wait by running `sleep` in `bash`/);
  // The section is in the assembled prompt, before the skills listing.
  const withSkills = systemPromptFor("You are the worker.", ENVIRONMENT, [{ name: "s", description: "d" }]);
  assert.ok(withSkills.indexOf("## Waiting") < withSkills.indexOf("## Skills"));
});

// ---------------------------------------------------------------------------
// The Factory: a wait across a restart, a wake, a pause, an abort
// ---------------------------------------------------------------------------

interface Harness {
  dir: string;
  home: string;
  store: FactoryStore;
  env: NodeJS.ProcessEnv;
  trace: string;
  logs: string[];
  factory: () => Factory;
  restart: () => Promise<Factory>;
}

function harness(t: { after: (fn: () => Promise<void> | void) => void }, worker: unknown[]): Harness {
  const dir = tempDir(t, "pat-a-mat-wait-factory-");
  const home = path.join(dir, "home");
  const store = new FactoryStore(path.join(home, "factory.db"));
  const scriptFile = oneShotScript(dir, "faux-script.json", worker);
  const trace = path.join(dir, "trace.jsonl");
  const env: NodeJS.ProcessEnv = { ...process.env, [FAUX_SCRIPT_ENV]: scriptFile, [FAUX_TRACE_ENV]: trace };
  const logs: string[] = [];
  let current: Factory | null = null;
  t.after(async () => {
    await current?.close();
    store.close();
    removeTestHome(home);
  });
  const build = (): Factory => {
    current = new Factory({ home, store, env, containers: fakeRuntime, log: (line) => logs.push(line) });
    return current;
  };
  return {
    dir,
    home,
    store,
    env,
    trace,
    logs,
    factory: build,
    restart: async () => {
      await current?.close();
      return build();
    },
  };
}

/** Poll until one Agent of a Session is in a status. */
async function waitForAgentStatus(
  store: FactoryStore,
  sessionId: string,
  slot: string,
  status: string,
  lowerInStore?: Harness,
  timeoutMs = 30_000,
): Promise<void> {
  await waitFor(
    `the ${slot} of ${sessionId} to be ${status}`,
    async () => (store.getAgent(sessionId, slot)?.status === status ? true : null),
    { timeoutMs, intervalMs: 10 },
  );
  void lowerInStore;
}

test("a restart while an Agent waits puts it straight back on the bus, makes no request and never nudges it; the human message then wakes it once", async (t) => {
  const h = harness(t, [
    { toolCalls: [{ name: "wait", arguments: { for: ["human_message"] } }] },
    {
      text: "The Operator wrote.",
      toolCalls: [{ name: "submit_result", arguments: { summary: "woke", report: "Woke on a human message." } }],
    },
  ]);
  const first = h.factory();
  // The built-in faux Provider, as the daemon creates it on startup: without
  // its row there is no Provider limiter to hold (or not hold) a slot.
  first.providers.ensureBuiltinProviders();
  const launched = await first.launch({
    prompt: "Wait for a message from the Operator.",
    model: "faux/m1",
    autoApproveFinal: true,
  });
  await waitForAgentStatus(h.store, launched.id, "worker", "waiting");
  const before = transcriptLines(h.home, launched.id, "worker");
  const waitResult = before.find((entry) => entry.role === "toolResult");
  assert.ok(waitResult !== undefined, "the wait's tool result is in the transcript");
  assert.notEqual((waitResult.message as { isError?: boolean }).isError, true, "the wait call was accepted");
  assert.match(textOf(waitResult), /^Waiting until a human message\./);
  assert.equal(before.length, 4, "system prompt, task, the wait call and its result");

  // No Provider slot is held while the Agent waits.
  const limiter = first.providers.limiterFor("faux");
  assert.ok(limiter !== null);
  const inFlight = limiter.inFlight();
  assert.equal(inFlight.provider, 0, "a waiting Agent holds no Provider slot");
  assert.deepEqual(
    Object.values(inFlight.models),
    Object.values(inFlight.models).map(() => 0),
    "and none of a model's own override buckets either",
  );
  assert.equal(workerRequests(h.trace), 1, "one model request so far: the one that called wait");

  // The Factory stops (a shutdown, like a SIGKILL in the state it leaves on
  // disk) and a new one recovers the Session.
  const second = await h.restart();
  await second.recover();
  await waitForAgentStatus(h.store, launched.id, "worker", "waiting");
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(workerRequests(h.trace), 1, "a recovered waiting Agent makes no model request");
  assert.equal(
    transcriptLines(h.home, launched.id, "worker").length,
    4,
    "no nudge and no interrupted-tool-result entry: the wait result is the Agent's last turn",
  );
  assert.equal(
    transcriptLines(h.home, launched.id, "worker").some((entry) => /Interrupted/.test(textOf(entry))),
    false,
    "the wait call is never reported as an interrupted tool call",
  );
  const waits = h.store.listAgentWaits(launched.id);
  assert.equal(waits.length, 1);
  assert.deepEqual(waits[0]?.kinds, ["human_message"]);
  assert.equal(waits[0]?.deadlineAt, null, "a wait with no timeout has no deadline");

  // The human message wakes it: delivered once, and the Session completes.
  second.sendHumanMessage(launched.id, "worker", "Please carry on.");
  await waitFor(
    "the Session to complete",
    async () => {
      const row = h.store.getSession(launched.id);
      return row !== null && row.status === "completed" ? row : null;
    },
    { timeoutMs: 30_000, intervalMs: 10 },
  );
  const after = transcriptLines(h.home, launched.id, "worker");
  const humanEntries = after.filter((entry) => entry.purpose === "human");
  assert.equal(humanEntries.length, 1, "the human message was delivered exactly once");
  assert.equal(humanEntries[0]?.source, "operator");
  assert.match(textOf(humanEntries[0] as TranscriptEntry), /Please carry on\./);
  assert.equal(after.filter((entry) => entry.purpose === "wait-wake").length, 0, "no second wake message");
  assert.equal(after.filter((entry) => entry.purpose === "nudge").length, 0, "no nudge anywhere");
  assert.equal(h.store.listAgentWaits(launched.id).length, 0, "the wait is over");
  assert.equal(h.store.listWaitWakes(launched.id).length, 0, "a human message is its own durable record");
});

test("a paused Session keeps a waiting Agent's wake until the resume, and delivers it once", async (t) => {
  const h = harness(t, [
    { toolCalls: [{ name: "wait", arguments: { for: ["human_message"] } }] },
    {
      toolCalls: [{ name: "submit_result", arguments: { summary: "woke", report: "Woke after the resume." } }],
    },
  ]);
  const factory = h.factory();
  const launched = await factory.launch({
    prompt: "Wait for a message, paused.",
    model: "faux/m1",
    autoApproveFinal: true,
  });
  await waitForAgentStatus(h.store, launched.id, "worker", "waiting");
  await factory.pause(launched.id);
  assert.equal(h.store.getSession(launched.id)?.paused, true);

  // The message arrives while the Session is paused: the Agent wakes, the
  // message is recorded, and the model request parks at the pause gate.
  factory.sendHumanMessage(launched.id, "worker", "While you were paused.");
  await waitFor(
    "the human message to reach the waiting Agent's transcript",
    async () => (transcriptLines(h.home, launched.id, "worker").some((e) => e.purpose === "human") ? true : null),
    { timeoutMs: 20_000, intervalMs: 10 },
  );
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(workerRequests(h.trace), 1, "no model request while the Session is paused");
  assert.equal(
    transcriptLines(h.home, launched.id, "worker").filter((entry) => entry.role === "assistant").length,
    1,
    "the Agent has not answered yet",
  );

  await factory.resume(launched.id);
  await waitFor(
    "the Session to complete",
    async () => {
      const row = h.store.getSession(launched.id);
      return row !== null && row.status === "completed" ? row : null;
    },
    { timeoutMs: 30_000, intervalMs: 10 },
  );
  const worker = transcriptLines(h.home, launched.id, "worker");
  assert.equal(worker.filter((entry) => entry.purpose === "human").length, 1, "the message was delivered once");
  assert.equal(worker.filter((entry) => entry.purpose === "nudge").length, 0);
  assert.equal(workerRequests(h.trace), 2, "one request before the wait, one answer after the resume");
});

test("aborting a Session while an Agent waits cancels the wait, its timer and its wake", async (t) => {
  const h = harness(t, [
    { toolCalls: [{ name: "wait", arguments: { for: ["timer", "human_message"], timeout: 600_000 } }] },
    { text: "This turn must never run." },
  ]);
  const factory = h.factory();
  const launched = await factory.launch({
    prompt: "Wait for a long timer.",
    model: "faux/m1",
    autoApproveFinal: true,
  });
  await waitForAgentStatus(h.store, launched.id, "worker", "waiting");
  const waits = h.store.listAgentWaits(launched.id);
  assert.equal(waits.length, 1);
  assert.deepEqual(waits[0]?.kinds, ["timer", "human_message"]);
  assert.equal(typeof waits[0]?.deadlineAt, "string", "the timer's absolute deadline is stored");

  const started = Date.now();
  const aborted = await factory.abort(launched.id);
  assert.equal(aborted.status, "aborted");
  assert.ok(Date.now() - started < 10_000, "the abort does not wait for the timer");
  assert.equal(h.store.listAgentWaits(launched.id).length, 0, "the wait is gone");
  assert.equal(h.store.listWaitWakes(launched.id).length, 0, "no wake is owed");
  assert.equal(h.store.getAgent(launched.id, "worker")?.status, "idle", "the waiting status is cleared");

  // A late message reaches nothing: the Session is terminal.
  assert.throws(() => factory.sendHumanMessage(launched.id, "worker", "too late"), /aborted/);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(workerRequests(h.trace), 1, "the aborted Agent made no further request");
  assert.equal(transcriptLines(h.home, launched.id, "worker").filter((e) => e.role === "assistant").length, 1);
});

test("closing the Factory with a long wait pending returns at once and keeps the wait for the resume", async (t) => {
  const h = harness(t, [
    { toolCalls: [{ name: "wait", arguments: { for: ["timer"], timeout: 600_000 } }] },
    { text: "Never reached in this test." },
  ]);
  const factory = h.factory();
  const launched = await factory.launch({
    prompt: "Wait for a timer nobody will wait for.",
    model: "faux/m1",
    autoApproveFinal: true,
  });
  await waitForAgentStatus(h.store, launched.id, "worker", "waiting");
  const waits = h.store.listAgentWaits(launched.id);
  assert.equal(waits.length, 1);
  assert.equal(typeof waits[0]?.deadlineAt, "string");

  // The Factory shuts down: the timer of a wait that had ten minutes left does
  // not hold it, and the wait itself stays for the resume.
  const started = Date.now();
  await factory.close();
  const took = Date.now() - started;
  assert.ok(took < 10_000, `close() took ${took} ms with a ten-minute wait pending`);
  assert.equal(h.store.getSession(launched.id)?.status, "worker_working", "a closed Session keeps its status");
  assert.equal(h.store.listAgentWaits(launched.id).length, 1, "the wait is kept for the resumed Session");

  // The next start resumes the wait on the bus — and, the deadline being far
  // away, makes no request and sends no message.
  const second = h.factory();
  await second.recover();
  await waitForAgentStatus(h.store, launched.id, "worker", "waiting");
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(readTrace(h.trace).length, 1, "no model request after the resume: it is still waiting");
  // The third way out: the Session ends here, and the Agent's wait goes with it.
  await second.abort(launched.id);
  assert.equal(h.store.getSession(launched.id)?.status, "aborted");
  assert.equal(h.store.listAgentWaits(launched.id).length, 0);
});

test("two events while an Agent waits: the first wakes it, the second is delivered at the next boundary, oldest first", async (t) => {
  const h = harness(t, [
    { toolCalls: [{ name: "wait", arguments: { for: ["human_message"] } }] },
    {
      text: "Answering the first message.",
      toolCalls: [{ name: "wait", arguments: { for: ["human_message"], timeout: 5_000 } }],
    },
    {
      text: "Answering the second message.",
      toolCalls: [{ name: "submit_result", arguments: { summary: "both", report: "Read both messages." } }],
    },
  ]);

  const factory = h.factory();
  const launched = await factory.launch({
    prompt: "Read two messages.",
    model: "faux/m1",
    autoApproveFinal: true,
  });
  await waitForAgentStatus(h.store, launched.id, "worker", "waiting");

  // Both messages arrive while the first wait is registered: the oldest wakes
  // the Agent, the second is delivered before the Agent's next wait (a wait is
  // not entered while something is already owed to the Agent).
  factory.sendHumanMessage(launched.id, "worker", "first message");
  factory.sendHumanMessage(launched.id, "worker", "second message");
  await waitFor(
    "the Session to complete",
    async () => {
      const row = h.store.getSession(launched.id);
      return row !== null && row.status === "completed" ? row : null;
    },
    { timeoutMs: 30_000, intervalMs: 10 },
  );
  const worker = transcriptLines(h.home, launched.id, "worker");
  const humans = worker.filter((entry) => entry.purpose === "human").map((entry) => textOf(entry));
  assert.equal(humans.length, 2, "both messages were delivered, each once");
  assert.match(humans[0] as string, /first message/);
  assert.match(humans[1] as string, /second message/);
  const asks = worker.filter((entry) => entry.role === "assistant").map((entry) => textOf(entry));
  assert.deepEqual(asks, ["", "Answering the first message.", "Answering the second message."]);
  assert.equal(worker.filter((entry) => entry.role === "assistant").length, 3, "one turn per scripted turn");
});

test("a Session with a background Subagent: the orchestrator waits for child_finished and receives the outcome once", async (t) => {
  const dir = tempDir(t, "pat-a-mat-wait-child-");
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
              { name: "propose_subagent", arguments: { workflow: "one-shot", brief: "the child's work", wait: false } },
            ],
          },
          { toolCalls: [{ name: "wait", arguments: { for: ["child_finished"], timeout: 120_000 } }] },
          {
            text: "The child reported.",
            toolCalls: [{ name: "submit_result", arguments: { summary: "parent done", report: "Done after the child." } }],
          },
        ],
        "sa-1.worker": [
          { toolCalls: [{ name: "submit_result", arguments: { summary: "child work", report: "The child's report." } }] },
        ],
        "sa-1.reviewer": [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "child ok" } }] }],
        reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "parent ok" } }] }],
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
    prompt: "Run a multi-task Session with a background child.",
    model: "faux/m1",
    workflow: "multi-task",
    autoApproveFinal: true,
  });
  const finished = await waitFor(
    "the multi-task Session to complete",
    async () => {
      const row = store.getSession(launched.id);
      if (row === null) return null;
      if (row.status === "failed") throw new Error(`the Session failed: ${row.error ?? ""}`);
      return row.status === "completed" ? row : null;
    },
    { timeoutMs: 60_000, intervalMs: 10 },
  );
  assert.equal(finished.subagents.length, 1);
  assert.equal(finished.subagents[0]?.status, "completed");
  assert.equal(finished.subagents[0]?.integration, "applied");

  const orchestrator = transcriptLines(home, launched.id, "orchestrator");
  assert.equal(
    orchestrator.filter((entry) => entry.purpose === "subagent-spawned").length,
    1,
    "the orchestrator was told the Subagent is running in the background",
  );
  const wakes = orchestrator.filter((entry) => entry.purpose === "wait-wake");
  assert.equal(wakes.length, 1, "the child's outcome reaches the orchestrator as one wake message");
  const text = textOf(wakes[0] as TranscriptEntry);
  assert.match(text, /^## Subagent sa-1 finished \(completed\)/);
  assert.match(text, /The child's report\./);
  assert.match(text, /Verdict of its reviewer: child ok/);
  const wake = wakes[0] as TranscriptEntry;
  assert.equal(typeof wake.waitWakeId, "string", "the wake message carries the wake it delivers");
  assert.equal(
    orchestrator.filter((entry) => entry.purpose === "nudge").length,
    0,
    "waiting for a child is never nudged",
  );
  // The wake and the waits of the Session went with it: a Session that is over
  // keeps no waiter and no wake.
  assert.equal(store.listAgentWaits(launched.id).length, 0);
  assert.equal(store.listWaitWakes(launched.id).length, 0);

  // The reviewer saw the Subagent's outcome, although the orchestrator never
  // waited for it synchronously: `data.outcomes` is refreshed from the durable
  // records before the reviewer reads them.
  const reviewer = transcriptLines(home, launched.id, "reviewer");
  const reviewOpening = reviewer.find((entry) => entry.purpose === "review");
  assert.ok(reviewOpening !== undefined);
  assert.match(textOf(reviewOpening), /## Subagents \(each one's report and its own reviewer's verdict, as recorded\)/);
  assert.match(textOf(reviewOpening), /sa-1 \(one-shot, depth 1\): completed/);
  assert.equal(orchestrator.filter((entry) => entry.purpose === "subagent-result").length, 0);
  assert.equal(store.listAgentWaits(launched.id).length, 0, "the orchestrator's wait is over");
});

test("the store keeps one wait per Agent, records a wake once, and never sends a claimed Job's notice twice", (t) => {
  const dir = tempDir(t, "pat-a-mat-wait-store-");
  const store = new FactoryStore(path.join(dir, "factory.db"));
  t.after(() => store.close());
  store.createSession({
    id: "s1",
    workflow: "one-shot",
    prompt: "p",
    model: "faux/m1",
    autoApproveFinal: true,
    status: "working",
    environment: "default",
    image: null,
    secrets: [],
    skills: [],
  });

  // One wait per Agent: recording a new one replaces it.
  const first = store.saveAgentWait({
    sessionId: "s1",
    slot: "worker",
    waitId: "wt_1",
    kinds: ["human_message"],
    timeoutMs: null,
    deadlineAt: null,
  });
  assert.deepEqual(first.kinds, ["human_message"]);
  assert.equal(first.deadlineAt, null);
  const second = store.saveAgentWait({
    sessionId: "s1",
    slot: "worker",
    waitId: "wt_2",
    kinds: ["job_completed", "timer"],
    timeoutMs: 1_500,
    deadlineAt: "2026-01-01T00:00:01.500Z",
  });
  assert.equal(second.waitId, "wt_2");
  assert.deepEqual(second.kinds, ["job_completed", "timer"]);
  assert.equal(second.timeoutMs, 1_500);
  assert.equal(second.deadlineAt, "2026-01-01T00:00:01.500Z", "the absolute deadline is what is stored");
  assert.equal(store.listAgentWaits("s1").length, 1);
  assert.equal(store.getAgentWait("s1", "worker")?.waitId, "wt_2");
  assert.equal(store.getAgentWait("s1", "reviewer"), null);
  store.deleteAgentWait("s1", "worker");
  assert.equal(store.getAgentWait("s1", "worker"), null);
  store.deleteAgentWait("s1", "worker");

  // A wake is recorded once per Agent, kind and record: recording the same
  // wake again (a recovery replays the transition that hands a Subagent's
  // outcome over) returns the wake that is already there.
  store.createWaitWake({
    id: "wk_1",
    sessionId: "s1",
    slot: "orchestrator",
    kind: "child_finished",
    ref: "sa-1",
    waitId: null,
    text: "the child is over",
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  const again = store.createWaitWake({
    id: "wk_other",
    sessionId: "s1",
    slot: "orchestrator",
    kind: "child_finished",
    ref: "sa-1",
    waitId: null,
    text: "the child is over, again",
    createdAt: "2026-01-01T00:00:01.000Z",
  });
  assert.equal(again.id, "wk_1", "the wake already recorded is the one returned");
  assert.equal(again.text, "the child is over");
  assert.deepEqual(store.pendingWaitWakes("s1", "orchestrator").map((row) => row.id), ["wk_1"]);
  assert.deepEqual(store.pendingWaitWakes("s1", "reviewer"), []);
  store.markWaitWakeDelivered("wk_1", "2026-01-01T00:00:02.000Z");
  assert.deepEqual(store.pendingWaitWakes("s1", "orchestrator"), [], "a delivered wake is not pending");
  assert.equal(store.getWaitWake("wk_1")?.deliveredAt, "2026-01-01T00:00:02.000Z");
  store.markWaitWakeDelivered("wk_1", "2026-01-01T00:00:03.000Z");
  assert.equal(store.getWaitWake("wk_1")?.deliveredAt, "2026-01-01T00:00:02.000Z", "the first delivery time stands");
  assert.equal(store.listWaitWakes("s1").length, 1);

  // A Job whose completion message is a wait's wake message is not a pending
  // notice of its own: the Agent gets one message, not two.
  store.createJob({
    sessionId: "s1",
    slot: "worker",
    id: "job-1",
    command: "echo one",
    cwd: "/sandbox",
    startedAt: "2026-01-01T00:00:00.000Z",
    mountPaths: [],
    slotOverlay: "persistent",
  });
  store.finishJob("s1", "worker", "job-1", { status: "exited", exitCode: 0, finishedAt: "2026-01-01T00:00:01.000Z" });
  assert.deepEqual(store.pendingJobNotices("s1", "worker").map((job) => job.id), ["job-1"]);
  store.createWaitWake({
    id: "wk_job",
    sessionId: "s1",
    slot: "worker",
    kind: "job_completed",
    ref: "job-1",
    waitId: "wt_3",
    text: "Background job job-1 finished",
    createdAt: "2026-01-01T00:00:02.000Z",
  });
  assert.deepEqual(
    store.pendingJobNotices("s1", "worker"),
    [],
    "the Job's completion message is claimed by the wait's wake",
  );

  // Everything of a Session goes at once.
  store.saveAgentWait({ sessionId: "s1", slot: "worker", waitId: "wt_4", kinds: ["timer"], timeoutMs: 10, deadlineAt: "2026-01-01T00:00:00.010Z" });
  store.clearSessionWaits("s1");
  assert.deepEqual(store.listAgentWaits("s1"), []);
  assert.deepEqual(store.listWaitWakes("s1"), []);
});
