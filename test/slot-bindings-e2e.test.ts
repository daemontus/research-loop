/**
 * Per-Slot bindings at launch (ticket 18), over the daemon's REST API and a
 * real faux-scripted one-shot Session:
 *
 * - a Slot bound to a custom Agent definition runs with that definition's
 *   system prompt (the reviewer does one real tool call in its Container), while
 *   the worker keeps the bundled worker definition;
 * - a definition of the wrong Role for a Slot is `400 role_mismatch`, and an
 *   unknown definition, unknown Slot, unusable model, unknown skill or unknown
 *   Environment are refused before any Session, Sandbox, upload or Agent is
 *   created;
 * - a definition's default model, Environment and skills apply when the
 *   binding omits them, and the binding's own values override them;
 * - a running Session's system prompt is fixed when it launches: editing the
 *   definition afterwards changes later Sessions only (the waiting Session's
 *   next request still carries the prompt it launched with);
 * - the per-Slot model, Environment and skills appear in the Session record
 *   and in each Agent's system prompt.
 *
 * Only the scripted faux Provider is called: no test contacts a real LLM.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Value } from "typebox/value";

import { ApiError, Session as SessionSchema, type Session } from "../src/schema.ts";
import {
  getJson,
  postJson,
  putJson,
  startDaemonProcess,
  waitFor,
  type DaemonHandle,
} from "./helpers/daemon.ts";
import { readTrace, textOf, transcriptOf, waitForStatus } from "./helpers/session.ts";
import { makeSkillFolder } from "./helpers/skills.ts";

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // the daemon's home is removed by its own stop()
    }
  });
  return dir;
}

async function expectError(
  response: { status: number; body: unknown },
  status: number,
  code: string,
): Promise<{ message: string; body: { error: { code: string; message: string } } }> {
  assert.equal(response.status, status, `expected ${status} ${code}: ${JSON.stringify(response.body)}`);
  assert.ok(Value.Check(ApiError, response.body), "every failure uses the ApiError body");
  const body = response.body as { error: { code: string; message: string } };
  assert.equal(body.error.code, code, JSON.stringify(response.body));
  return { message: body.error.message, body };
}

function sessionOf(body: unknown): Session {
  assert.ok(Value.Check(SessionSchema, body), `a Session body: ${JSON.stringify(body)}`);
  return body as Session;
}

function sessionsDirs(daemon: DaemonHandle): string[] {
  const dir = path.join(daemon.home, "sessions");
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
}

async function createDefinition(
  daemon: DaemonHandle,
  input: {
    id: string;
    name?: string;
    role: "worker" | "reviewer" | "orchestrator" | "planner";
    body: string;
    skills?: string[];
    allowedTools?: string[];
    model?: string | null;
    environment?: string | null;
  },
): Promise<void> {
  const response = await postJson(`${daemon.url}/api/agent-definitions`, daemon.token, {
    id: input.id,
    name: input.name ?? input.id,
    role: input.role,
    body: input.body,
    ...(input.skills === undefined ? {} : { skills: input.skills }),
    ...(input.allowedTools === undefined ? {} : { allowedTools: input.allowedTools }),
    ...(input.model === undefined ? {} : { model: input.model }),
    ...(input.environment === undefined ? {} : { environment: input.environment }),
  });
  assert.equal(response.status, 201, `create ${input.id}: ${JSON.stringify(response.body)}`);
}

/** The first transcript entry (the system prompt) text of one Agent. */
async function systemPromptOf(daemon: DaemonHandle, sessionId: string, slot: string): Promise<string> {
  const entries = await transcriptOf(daemon, sessionId, slot);
  const system = entries.find((entry) => entry.role === "system");
  assert.ok(system !== undefined, `${slot} has a system prompt entry`);
  return textOf(system);
}

test("a Slot bound to a custom definition runs with its prompt; the defaults, overrides and refusals hold", async (t) => {
  const dir = tempDir(t, "pat-a-mat-bindings-");
  const traceFile = path.join(dir, "faux-trace.jsonl");
  const scriptFile = path.join(dir, "faux-script.json");
  fs.writeFileSync(
    scriptFile,
    JSON.stringify({
      agents: {
        worker: [{ toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "Done." } }] }],
        reviewer: [
          // One real tool call in the reviewer's Container (a Review view), then accept.
          { toolCalls: [{ name: "list_dir", arguments: { path: "." } }] },
          { toolCalls: [{ name: "accept_result", arguments: { feedback: "fine" } }] },
        ],
      },
    }),
  );
  const alphaFolder = makeSkillFolder(dir, { name: "alpha", description: "Alpha: the first skill." });
  const betaFolder = makeSkillFolder(path.join(dir, "more"), { name: "beta", description: "Beta: the second skill." });

  const daemon = await startDaemonProcess({
    env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: traceFile },
  });
  t.after(() => daemon.stop());

  // Two skills in the library.
  for (const folder of [alphaFolder, betaFolder]) {
    const installed = await postJson(`${daemon.url}/api/skills`, daemon.token, { source: { kind: "local", path: folder } });
    assert.equal(installed.status, 201, JSON.stringify(installed.body));
  }

  // An alternative Environment with its own agent-facing description.
  const createEnv = await postJson(`${daemon.url}/api/environments`, daemon.token, {
    id: "alt",
    name: "Alt",
    description: "ALT ENVIRONMENT DESCRIPTION",
    dockerfile: "FROM debian:stable-slim\nLABEL pat-a-mat.environment=\"alt\"\n",
    cachePaths: [],
  });
  assert.equal(createEnv.status, 201, JSON.stringify(createEnv.body));
  const build = await fetch(`${daemon.url}/api/environments/alt/build`, {
    method: "POST",
    headers: { Authorization: `Bearer ${daemon.token}`, "Content-Type": "application/json" },
    body: "{}",
  });
  const buildLog = await build.text();
  assert.equal(build.status, 200, buildLog);

  // The definitions this test binds.
  await createDefinition(daemon, {
    id: "custom-reviewer",
    name: "Custom Reviewer",
    role: "reviewer",
    body: "You are CUSTOM_REVIEWER_MARKER, a hand-picked reviewer. Check everything.",
    skills: ["alpha"],
    allowedTools: ["bash", "list_dir", "read_file", "grep"],
  });
  await createDefinition(daemon, {
    id: "defaults-reviewer",
    name: "Defaults Reviewer",
    role: "reviewer",
    body: "You are DEFAULTS_REVIEWER_MARKER.",
    skills: ["alpha"],
    model: "faux/alt-model",
    environment: "alt",
  });
  await createDefinition(daemon, {
    id: "worker-def",
    name: "Worker Def",
    role: "worker",
    body: "You are WORKER_DEF_MARKER, an alternative worker.",
  });
  await createDefinition(daemon, {
    id: "bad-model-reviewer",
    role: "reviewer",
    body: "Bad model.",
    // A Provider this Factory has never been configured with: refused before
    // any request, and no real Provider is named anywhere in this test.
    model: "nowhere/m1",
  });
  await createDefinition(daemon, {
    id: "unknown-skill-reviewer",
    role: "reviewer",
    body: "Unknown skill.",
    skills: ["ghost-skill"],
  });
  await createDefinition(daemon, {
    id: "unknown-env-reviewer",
    role: "reviewer",
    body: "Unknown Environment.",
    environment: "nowhere",
  });

  // ---- 1. A custom reviewer definition: its prompt is used, end to end. ----
  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "write a greeting",
    model: "faux/m1",
    workflow: "one-shot",
    bindings: { worker: { definition: "worker" }, reviewer: { definition: "custom-reviewer" } },
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  assert.deepEqual(
    session.bindings.map((binding) => [binding.slot, binding.role, binding.definition, binding.model, binding.environment]),
    [
      ["worker", "worker", "worker", "faux/m1", "default"],
      ["reviewer", "reviewer", "custom-reviewer", "faux/m1", "default"],
    ],
  );
  assert.deepEqual(session.bindings[1]?.skills, ["alpha"]);
  assert.deepEqual(
    session.bindings[1]?.allowedTools,
    ["bash", "list_dir", "read_file", "grep"],
    "the resolved binding records the definition's allowed generic tools",
  );
  assert.deepEqual(
    session.skills.map((skill) => skill.name),
    ["alpha"],
    "a definition's default skills are installed into the Session's /skills view",
  );
  const completed = await waitForStatus(daemon, session.id, ["completed", "failed"], 120_000);
  assert.equal(completed.status, "completed", completed.error ?? "");

  const reviewerPrompt = await systemPromptOf(daemon, session.id, "reviewer");
  assert.match(reviewerPrompt, /CUSTOM_REVIEWER_MARKER/, "the reviewer's system prompt is the custom definition");
  assert.match(reviewerPrompt, /## Environment/);
  assert.match(reviewerPrompt, /## Skills\n\nThese skills are installed for this Session, read-only, at \/skills/);
  assert.match(reviewerPrompt, /- alpha: Alpha: the first skill\. — \/skills\/alpha\/SKILL\.md/);
  const workerPrompt = await systemPromptOf(daemon, session.id, "worker");
  assert.match(workerPrompt, /You are the worker Agent of a one-shot Session/);
  assert.equal(workerPrompt.includes("CUSTOM_REVIEWER_MARKER"), false);
  assert.equal(workerPrompt.includes("## Skills"), false, "the worker's Slot was given no skills");

  // The model requests carried a system prompt (the trace summarizes it as
  // its role only; the transcript above is where the text is checked).
  const reviewerRequests = readTrace(traceFile).filter((line) => line.slot === "reviewer");
  assert.ok(reviewerRequests.length >= 2, "the reviewer made its tool call and then accepted");
  for (const line of reviewerRequests) {
    assert.equal(line.messages[0]?.role, "system", "every request opens with the Agent's system prompt");
  }
  // The reviewer's tool call really ran in its Container on a Review view.
  const reviewerEntries = await transcriptOf(daemon, session.id, "reviewer");
  assert.ok(reviewerEntries.some((entry) => entry.role === "toolResult"));

  // ---- 2. Binding refusals happen before any side effect. ----
  const sessionsBefore = ((await getJson(`${daemon.url}/api/sessions`, daemon.token)).body as { sessions: Session[] }).sessions.length;
  const dirsBefore = sessionsDirs(daemon);
  const refusals: Array<[Record<string, unknown>, number, string, RegExp]> = [
    [
      { bindings: { worker: { definition: "worker" }, reviewer: { definition: "worker" } } },
      400,
      "role_mismatch",
      /Agent definition "worker" has the Role worker, but the Slot "reviewer" of the one-shot Workflow requires a reviewer/,
    ],
    [
      { bindings: { worker: { definition: "worker" }, reviewer: { definition: "nobody" } } },
      400,
      "unknown_agent_definition",
      /no Agent definition "nobody"/,
    ],
    [
      { bindings: { worker: { definition: "worker" }, reviewer: { definition: "custom-reviewer" }, spare: { definition: "worker" } } },
      400,
      "invalid_request",
      /unknown Slot "spare"/,
    ],
    [
      { bindings: { worker: { definition: "worker" }, reviewer: { definition: "bad-model-reviewer" } } },
      400,
      "provider_not_configured",
      /no Provider "nowhere" is configured/,
    ],
    [
      { bindings: { worker: { definition: "worker" }, reviewer: { definition: "unknown-skill-reviewer" } } },
      400,
      "unknown_skill",
      /ghost-skill/,
    ],
    [
      { bindings: { worker: { definition: "worker" }, reviewer: { definition: "unknown-env-reviewer" } } },
      400,
      "unknown_environment",
      /nowhere/,
    ],
  ];
  for (const [extra, status, code, pattern] of refusals) {
    const response = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
      prompt: "refused",
      model: "faux/m1",
      ...extra,
    });
    const { message } = await expectError(response, status, code);
    assert.match(message, pattern, `${code}: ${message}`);
  }
  const sessionsAfter = ((await getJson(`${daemon.url}/api/sessions`, daemon.token)).body as { sessions: Session[] }).sessions.length;
  assert.equal(sessionsAfter, sessionsBefore, "no refused binding created a Session");
  assert.deepEqual(sessionsDirs(daemon), dirsBefore, "no refused binding created a Sandbox or a /skills view");

  // ---- 3. Definition defaults apply; binding overrides win. ----
  // A binding that omits model, Environment and skills gets the definition's.
  const withDefaults = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "run with the definition's defaults",
    model: "faux/m1",
    // The launch asks for the default Environment; the definition's `alt` wins.
    environment: "default",
    bindings: { worker: { definition: "worker" }, reviewer: { definition: "defaults-reviewer" } },
    autoApproveFinal: true,
  });
  assert.equal(withDefaults.status, 201, JSON.stringify(withDefaults.body));
  const defaultsSession = sessionOf(withDefaults.body);
  const defaultsReviewer = defaultsSession.bindings.find((binding) => binding.slot === "reviewer");
  assert.equal(defaultsReviewer?.model, "faux/alt-model", "the definition's default model applies");
  assert.equal(defaultsReviewer?.environment, "alt", "the definition's default Environment applies");
  assert.deepEqual(defaultsReviewer?.skills, ["alpha"]);
  assert.equal(defaultsSession.agents.find((agent) => agent.slot === "reviewer")?.model, "faux/alt-model");
  assert.equal(defaultsSession.agents.find((agent) => agent.slot === "worker")?.model, "faux/m1");
  const defaultsDone = await waitForStatus(daemon, defaultsSession.id, ["completed", "failed"], 120_000);
  assert.equal(defaultsDone.status, "completed", defaultsDone.error ?? "");
  const defaultsPrompt = await systemPromptOf(daemon, defaultsSession.id, "reviewer");
  assert.match(defaultsPrompt, /DEFAULTS_REVIEWER_MARKER/);
  assert.match(defaultsPrompt, /ALT ENVIRONMENT DESCRIPTION/, "the reviewer's prompt describes its own Environment");
  assert.match(defaultsPrompt, /- alpha: Alpha: the first skill\./);
  const defaultsWorkerPrompt = await systemPromptOf(daemon, defaultsSession.id, "worker");
  assert.match(defaultsWorkerPrompt, /Debian slim with bash and coreutils/, "the worker keeps the Session's Environment");

  // Binding-level values override the definition's: model, Environment and skills.
  const overridden = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "override the definition",
    model: "faux/m1",
    environment: "alt",
    bindings: {
      worker: { definition: "worker" },
      reviewer: { definition: "defaults-reviewer", model: "faux/m1", environment: "default", skills: ["beta"] },
    },
    autoApproveFinal: true,
  });
  assert.equal(overridden.status, 201, JSON.stringify(overridden.body));
  const overrideSession = sessionOf(overridden.body);
  const overrideReviewer = overrideSession.bindings.find((binding) => binding.slot === "reviewer");
  assert.equal(overrideReviewer?.model, "faux/m1", "the binding's model wins over the definition's");
  assert.equal(overrideReviewer?.environment, "default", "the binding's Environment wins over the definition's");
  assert.deepEqual(overrideReviewer?.skills, ["beta"], "the binding's skills replace the definition's default");
  assert.deepEqual(
    overrideSession.bindings.find((binding) => binding.slot === "worker")?.skills,
    [],
    "the worker Slots's binding names no skills",
  );
  assert.deepEqual(overrideSession.skills.map((skill) => skill.name), ["beta"]);
  const overrideDone = await waitForStatus(daemon, overrideSession.id, ["completed", "failed"], 120_000);
  assert.equal(overrideDone.status, "completed", overrideDone.error ?? "");
  const overridePrompt = await systemPromptOf(daemon, overrideSession.id, "reviewer");
  assert.match(overridePrompt, /DEFAULTS_REVIEWER_MARKER/);
  assert.match(overridePrompt, /Debian slim with bash and coreutils/, "the override's Environment is the default one");
  assert.match(overridePrompt, /- beta: Beta: the second skill\./);
  assert.equal(overridePrompt.includes("- alpha:"), false, "the binding's skills replaced the definition's default");
  const overrideWorkerPrompt = await systemPromptOf(daemon, overrideSession.id, "worker");
  assert.equal(overrideWorkerPrompt.includes("## Skills"), false, "the worker was given no skills");
  assert.match(overrideWorkerPrompt, /ALT ENVIRONMENT DESCRIPTION/, "the Session's Environment is the worker's");

  // The Session's own launch skills apply to every Slot, and a Slot's own
  // skills are only its own.
  const shared = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "shared skills",
    model: "faux/m1",
    skills: ["alpha"],
    bindings: {
      worker: { definition: "worker" },
      reviewer: { definition: "defaults-reviewer", skills: ["beta"] },
    },
    autoApproveFinal: true,
  });
  assert.equal(shared.status, 201, JSON.stringify(shared.body));
  const sharedSession = sessionOf(shared.body);
  assert.deepEqual(sharedSession.bindings.find((binding) => binding.slot === "reviewer")?.skills, ["alpha", "beta"]);
  assert.deepEqual(sharedSession.bindings.find((binding) => binding.slot === "worker")?.skills, ["alpha"]);
  assert.deepEqual(sharedSession.skills.map((skill) => skill.name).sort(), ["alpha", "beta"]);
  const sharedDone = await waitForStatus(daemon, sharedSession.id, ["completed", "failed"], 120_000);
  assert.equal(sharedDone.status, "completed", sharedDone.error ?? "");
  const sharedReviewerPrompt = await systemPromptOf(daemon, sharedSession.id, "reviewer");
  assert.match(sharedReviewerPrompt, /- alpha: Alpha: the first skill\./);
  assert.match(sharedReviewerPrompt, /- beta: Beta: the second skill\./);
  const sharedWorkerPrompt = await systemPromptOf(daemon, sharedSession.id, "worker");
  assert.match(sharedWorkerPrompt, /- alpha: Alpha: the first skill\./);
  assert.equal(sharedWorkerPrompt.includes("beta"), false, "the reviewer's own skill is not the worker's");

  // ---- 4. A running Session keeps the prompt it launched with. ----
  const waitingScript = path.join(dir, "faux-waiting.json");
  fs.writeFileSync(
    waitingScript,
    JSON.stringify({
      agents: {
        worker: [{ toolCalls: [{ name: "submit_result", arguments: { summary: "waiting", report: "Done." } }] }],
        reviewer: [
          { toolCalls: [{ name: "accept_result", arguments: { feedback: "accepted" } }] },
          { text: "Second look, nothing to add." },
          { toolCalls: [{ name: "accept_result", arguments: { feedback: "accepted again" } }] },
        ],
      },
    }),
  );
  // A second daemon on its own data directory with this script: it waits for
  // the Operator's Final approval, so it stays open while the definition changes.
  const waiting = await startDaemonProcess({
    env: { PAT_A_MAT_FAUX_SCRIPT: waitingScript, PAT_A_MAT_FAUX_TRACE: traceFile },
  });
  t.after(() => waiting.stop());
  assert.deepEqual(
    await (async () => {
      const response = await postJson(`${waiting.url}/api/agent-definitions`, waiting.token, {
        id: "evolving-reviewer",
        name: "Evolving Reviewer",
        role: "reviewer",
        body: "You are EVOLVING_REVIEWER_V1.",
      });
      return response.status;
    })(),
    201,
  );
  const waitingLaunch = await postJson(`${waiting.url}/api/sessions`, waiting.token, {
    prompt: "keep your prompt",
    model: "faux/m1",
    bindings: { worker: { definition: "worker" }, reviewer: { definition: "evolving-reviewer" } },
  });
  assert.equal(waitingLaunch.status, 201, JSON.stringify(waitingLaunch.body));
  const waitingSession = sessionOf(waitingLaunch.body);
  await waitForStatus(waiting, waitingSession.id, ["awaiting_final_approval"], 120_000);

  // Edit the definition: a new prompt for later Sessions.
  const edited = await putJson(`${waiting.url}/api/agent-definitions/evolving-reviewer`, waiting.token, {
    name: "Evolving Reviewer",
    role: "reviewer",
    body: "You are EVOLVING_REVIEWER_V2.",
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));

  // Wake the waiting Session's reviewer with a human message: the request it
  // makes carries the prompt it was launched with (V1), not the edited one.
  const message = await postJson(
    `${waiting.url}/api/sessions/${waitingSession.id}/agents/reviewer/messages`,
    waiting.token,
    { text: "one more look, please" },
  );
  assert.equal(message.status, 201, JSON.stringify(message.body));
  await waitFor(
    "the reviewer's human turn to answer",
    async () => {
      const entries = await transcriptOf(waiting, waitingSession.id, "reviewer");
      return entries.some((entry) => entry.role === "assistant" && textOf(entry).includes("Second look")) ? true : null;
    },
    { timeoutMs: 120_000 },
  );
  // The replayed conversation's system prompt is still V1: the edit changed
  // the definition file, not the prompt of the Session that already launched.
  const evolvedEntries = await transcriptOf(waiting, waitingSession.id, "reviewer");
  const systemEntries = evolvedEntries.filter((entry) => entry.role === "system");
  assert.equal(systemEntries.length, 1, "the conversation has one system prompt");
  assert.match(textOf(systemEntries[0] as (typeof evolvedEntries)[number]), /EVOLVING_REVIEWER_V1/);
  assert.equal(
    evolvedEntries.some((entry) => textOf(entry).includes("EVOLVING_REVIEWER_V2")),
    false,
    "the edited definition did not reach the running Session",
  );
  // The human turn really asked the model again (the system prompt was in the request).
  const lastReviewerRequest = readTrace(traceFile).filter((line) => line.slot === "reviewer").slice(-1)[0];
  assert.equal(lastReviewerRequest?.messages[0]?.role, "system");

  // A Session launched afterwards gets V2.
  const later = await postJson(`${waiting.url}/api/sessions`, waiting.token, {
    prompt: "later session",
    model: "faux/m1",
    bindings: { worker: { definition: "worker" }, reviewer: { definition: "evolving-reviewer" } },
    autoApproveFinal: true,
  });
  assert.equal(later.status, 201, JSON.stringify(later.body));
  const laterSession = sessionOf(later.body);
  const laterDone = await waitForStatus(waiting, laterSession.id, ["completed", "failed"], 120_000);
  assert.equal(laterDone.status, "completed", laterDone.error ?? "");
  assert.match(await systemPromptOf(waiting, laterSession.id, "reviewer"), /EVOLVING_REVIEWER_V2/);

  // Clean up the waiting Session.
  const aborted = await postJson(`${waiting.url}/api/sessions/${waitingSession.id}/abort`, waiting.token, {});
  assert.equal(aborted.status, 200, JSON.stringify(aborted.body));
});
