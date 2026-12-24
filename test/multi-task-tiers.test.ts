/**
 * Seam 1: Tiers and binding inheritance for Subagents (ticket 20).
 *
 * A multi-task Session is launched with two Tiers (`cheap` and `wrongrole`)
 * and a reviewer binding of its own. Its orchestrator proposes one child with
 * `tier: "cheap"`, one with no Tier, one with an unknown Tier and one whose
 * Tier binds a definition of the wrong Role. The refusals are `Correction:`
 * tool results and leave no Subagent or Checkpoint behind; the two accepted
 * children run with exactly the bindings the documented precedence names —
 * the Tier's binding first, then the Session's binding for the same Slot id,
 * then the Session's binding of the same Role, then the Workflow's and the
 * definition's defaults.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { TranscriptEntry } from "../src/schema.ts";
import { getJson, postJson, startDaemonProcess } from "./helpers/daemon.ts";
import { readTrace, sessionOf, textOf, toolResults, transcriptOf, waitForStatus, writeScript } from "./helpers/session.ts";

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const CHEAP_WORKER = "CHEAP-WORKER-MARKER";
const LOOSE_REVIEWER = "LOOSE-REVIEWER-MARKER";
const STRICT_REVIEWER = "STRICT-REVIEWER-MARKER";

test("a Tier selection uses that Tier's bindings, and a child without a Tier inherits the Session's bindings", async (t) => {
  const dir = tempDir(t, "pat-a-mat-tiers-");
  const traceFile = path.join(dir, "faux-trace.jsonl");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      orchestrator: [
        {
          toolCalls: [
            { name: "propose_subagent", arguments: { subagents: [{ workflow: "one-shot", brief: "The Tier child", tier: "cheap" }] } },
          ],
        },
        {
          toolCalls: [
            { name: "propose_subagent", arguments: { subagents: [{ workflow: "one-shot", brief: "The inheriting child" }] } },
          ],
        },
        // Unknown Tier: a Correction and nothing else.
        {
          toolCalls: [
            { name: "propose_subagent", arguments: { subagents: [{ workflow: "one-shot", brief: "No such Tier", tier: "gold" }] } },
          ],
        },
        // The Tier binds a definition of the wrong Role: a Correction too.
        {
          toolCalls: [
            { name: "propose_subagent", arguments: { subagents: [{ workflow: "one-shot", brief: "Wrong Role", tier: "wrongrole" }] } },
          ],
        },
        {
          toolCalls: [
            {
              name: "submit_result",
              arguments: { summary: "Two children ran", report: "The Tier child and the inheriting child both ran." },
            },
          ],
        },
      ],
      "sa-1.worker": [
        { toolCalls: [{ name: "write_file", arguments: { path: "tier.txt", content: "tier\n" } }] },
        {
          toolCalls: [
            { name: "submit_result", arguments: { summary: "wrote tier.txt", report: "Wrote tier.txt." } },
          ],
        },
      ],
      "sa-1.reviewer": [
        { toolCalls: [{ name: "read_file", arguments: { path: "tier.txt" } }] },
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "tier child accepted" } }] },
      ],
      "sa-2.worker": [
        { toolCalls: [{ name: "write_file", arguments: { path: "inherited.txt", content: "inherited\n" } }] },
        {
          toolCalls: [
            { name: "submit_result", arguments: { summary: "wrote inherited.txt", report: "Wrote inherited.txt." } },
          ],
        },
      ],
      "sa-2.reviewer": [
        { toolCalls: [{ name: "read_file", arguments: { path: "inherited.txt" } }] },
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "inheriting child accepted" } }] },
      ],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "root accepted" } }] }],
    },
  });
  const daemon = await startDaemonProcess({
    env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: traceFile },
  });
  t.after(() => daemon.stop());

  // Three definitions of our own: a worker and two reviewers with markers.
  for (const definition of [
    { id: "cheap-worker", name: "Cheap Worker", role: "worker", body: `You are the cheap worker. ${CHEAP_WORKER}` },
    { id: "loose-reviewer", name: "Loose Reviewer", role: "reviewer", body: `You are the loose reviewer. ${LOOSE_REVIEWER}` },
    { id: "strict-reviewer", name: "Strict Reviewer", role: "reviewer", body: `You are the strict reviewer. ${STRICT_REVIEWER}` },
  ]) {
    const created = await postJson(`${daemon.url}/api/agent-definitions`, daemon.token, definition);
    assert.equal(created.status, 201, `definition: ${JSON.stringify(created.body)}`);
  }

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Run a Tier child and an inheriting child.",
    model: "faux/m1",
    workflow: "multi-task",
    bindings: {
      orchestrator: { definition: "orchestrator" },
      reviewer: { definition: "strict-reviewer" },
    },
    tiers: [
      {
        name: "cheap",
        bindings: {
          worker: { definition: "cheap-worker" },
          reviewer: { definition: "loose-reviewer", model: "faux/m2" },
        },
      },
      { name: "wrongrole", bindings: { worker: { definition: "reviewer" } } },
    ],
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, `launch: ${JSON.stringify(launched.body)}`);
  const session = sessionOf(launched.body);
  assert.deepEqual(session.tiers.map((tier) => tier.name), ["cheap", "wrongrole"]);
  assert.deepEqual(session.tiers[0]?.bindings, {
    worker: { definition: "cheap-worker" },
    reviewer: { definition: "loose-reviewer", model: "faux/m2" },
  });

  const finished = await waitForStatus(daemon, session.id, ["completed", "failed"], 240_000);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);
  // Only the two legal proposals became Subagents; no Checkpoint was frozen
  // for a refused one.
  assert.deepEqual(finished.subagents.map((subagent) => subagent.id), ["sa-1", "sa-2"]);
  assert.equal(finished.subagents.some((subagent) => subagent.brief === "No such Tier"), false);
  assert.equal(finished.subagents.some((subagent) => subagent.brief === "Wrong Role"), false);

  // sa-1 ran on the `cheap` Tier: its worker and reviewer definitions and the
  // reviewer's model came from the Tier.
  const sa1 = finished.subagents[0]!;
  assert.equal(sa1.tier, "cheap");
  assert.deepEqual(
    sa1.bindings.map((binding) => `${binding.slot}=${binding.definition}[${binding.model}]`),
    ["worker=cheap-worker[faux/m1]", "reviewer=loose-reviewer[faux/m2]"],
  );
  assert.deepEqual(
    sa1.agents.map((agent) => `${agent.slot}=${agent.model}`),
    ["sa-1.worker=faux/m1", "sa-1.reviewer=faux/m2"],
  );
  const tierWorker = await transcriptOf(daemon, session.id, "sa-1.worker");
  assert.match(textOf(tierWorker[0] as TranscriptEntry), new RegExp(CHEAP_WORKER));
  const tierReviewer = await transcriptOf(daemon, session.id, "sa-1.reviewer");
  assert.match(textOf(tierReviewer[0] as TranscriptEntry), new RegExp(LOOSE_REVIEWER));
  assert.equal(textOf(tierReviewer[0] as TranscriptEntry).includes(STRICT_REVIEWER), false);
  // The Tier's model really reached the model resolution: the faux trace of
  // the Tier child's reviewer requests model `m2`.
  assert.ok(
    readTrace(traceFile).some((line) => line.slot === "sa-1.reviewer" && line.model === "m2"),
    "the Tier's model was used for the child's reviewer",
  );

  // sa-2 ran without a Tier: the Session's binding for the same Slot id
  // (`reviewer`) was inherited, and the worker fell back to the Workflow's
  // default binding (the bundled `worker` definition).
  const sa2 = finished.subagents[1]!;
  assert.equal(sa2.tier, null);
  assert.deepEqual(
    sa2.bindings.map((binding) => `${binding.slot}=${binding.definition}[${binding.model}]`),
    ["worker=worker[faux/m1]", "reviewer=strict-reviewer[faux/m1]"],
  );
  const inheritedWorker = await transcriptOf(daemon, session.id, "sa-2.worker");
  assert.match(textOf(inheritedWorker[0] as TranscriptEntry), /You are the worker Agent of a Session/);
  const inheritedReviewer = await transcriptOf(daemon, session.id, "sa-2.reviewer");
  assert.match(textOf(inheritedReviewer[0] as TranscriptEntry), new RegExp(STRICT_REVIEWER));

  // The root Session's own reviewer ran with the Session's binding too.
  const rootReviewer = await transcriptOf(daemon, session.id, "reviewer");
  assert.match(textOf(rootReviewer[0] as TranscriptEntry), new RegExp(STRICT_REVIEWER));

  // The two refusals are `Correction:` tool results from the orchestrator's
  // own transcript, and the Session moved on from them.
  const orchestrator = await transcriptOf(daemon, session.id, "orchestrator");
  const refusals = toolResults(orchestrator, "propose_subagent").filter(
    (entry) => (entry.message as { isError?: boolean }).isError === true,
  );
  assert.equal(refusals.length, 2);
  assert.match(textOf(refusals[0] as TranscriptEntry), /^Correction: this Session has no Tier "gold": its Tiers are "cheap", "wrongrole"\./);
  assert.match(textOf(refusals[1] as TranscriptEntry), /^Correction: the Agent definition "reviewer" has the Role reviewer, but the Slot "worker" of the one-shot Workflow requires a worker \(Tier wrongrole\)\./);
});

test("a launch refuses unusable Tiers before anything is created", async (t) => {
  const dir = tempDir(t, "pat-a-mat-tiers-refused-");
  const scriptFile = writeScript(dir, "faux-script.json", { agents: { orchestrator: [], reviewer: [] } });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());

  const base = {
    prompt: "x",
    model: "faux/m1",
    workflow: "multi-task",
    autoApproveFinal: true,
  };
  const cases: Array<[unknown, number, string]> = [
    [[{ name: "Bad Name", bindings: {} }], 400, "invalid_request"],
    [[{ name: "cheap", bindings: {} }, { name: "cheap", bindings: {} }], 400, "invalid_request"],
    [[{ name: "cheap", bindings: { worker: { definition: "nobody" } } }], 400, "unknown_agent_definition"],
    [[{ name: "cheap", bindings: { worker: { environment: "no-such-env" } } }], 400, "unknown_environment"],
    [[{ name: "cheap", bindings: { worker: { skills: ["no-such-skill"] } } }], 400, "unknown_skill"],
    [[{ name: "cheap", bindings: { worker: { model: "not-a-model" } } }], 400, "invalid_request"],
  ];
  for (const [tiers, status, code] of cases) {
    const response = await postJson(`${daemon.url}/api/sessions`, daemon.token, { ...base, tiers });
    assert.equal(response.status, status, `tiers ${JSON.stringify(tiers)}: ${JSON.stringify(response.body)}`);
    assert.equal((response.body as { error?: { code?: string } }).error?.code, code);
  }
  const sessions = await getJson(`${daemon.url}/api/sessions`, daemon.token);
  assert.deepEqual((sessions.body as { sessions: unknown[] }).sessions, [], "no refused launch created a Session");
  assert.deepEqual(
    fs.existsSync(path.join(daemon.home, "sessions")) ? fs.readdirSync(path.join(daemon.home, "sessions")) : [],
    [],
  );
});
