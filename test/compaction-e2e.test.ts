/**
 * Compaction end to end (ticket 26): a real daemon, a real rootless Podman
 * Sandbox and the faux Provider.
 *
 * - A Session whose context crosses the Agent's budget **compacts and
 *   continues**: the model request that followed carried the compacted
 *   context (the faux trace shows it), the Session went on to complete, and
 *   the compaction is recorded with its strategy, its token estimates before
 *   and after, the budget it exceeded and its cost (null: truncation calls no
 *   model);
 * - **the transcript keeps everything**: the entries the request no longer
 *   carried are still in the Agent's JSONL transcript, in order, and the
 *   Session recovers/completes as it always did;
 * - a second compaction is logged separately, with the next ordinal (`seq` 2);
 * - the compaction log is served by the API and the values the daemon logged
 *   are the values the API reports;
 * - a Slot's compaction binding is validated at launch and reported on the
 *   Session.
 *
 * The threshold is deterministic: the faux model's context window is pinned
 * through the Provider metadata API (`PUT /api/providers/faux/models/m1`), so
 * the budget comes from the model's own metadata rather than from real token
 * sizes.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { FactoryStore } from "../src/daemon/store.ts";
import type { Compaction } from "../src/schema.ts";
import { completeSetup, getJson, postJson, putJson, startDaemonProcess, waitFor } from "./helpers/daemon.ts";
import { readTrace, sessionOf, waitForStatus, writeScript } from "./helpers/session.ts";

/** The error an `ApiError` body carries. */
function errorOf(body: unknown): { code: string; message: string } {
  return (body as { error: { code: string; message: string } }).error;
}

/** The pinned window: a 10 000-token prompt budget (12 000 minus a 2 000-token output reserve). */
const CONTEXT_WINDOW = 12_000;
const MAX_OUTPUT = 2000;
const PROMPT_BUDGET = CONTEXT_WINDOW - MAX_OUTPUT;

/**
 * The script: a bash command whose output is far bigger than the budget, a
 * text turn (so the Factory nudges and the Session makes another request) and
 * the submission.
 */
function script(): unknown {
  return {
    agents: {
      worker: [
        { toolCalls: [{ name: "bash", arguments: { command: "seq 1 20000" } }] },
        { text: "Those are the numbers." },
        {
          toolCalls: [
            { name: "submit_result", arguments: { summary: "read the numbers", report: "The numbers are in." } },
          ],
        },
      ],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "fine" } }] }],
    },
  };
}

test("a Session crossing the context threshold compacts, continues, and records the metrics", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-compaction-e2e-"));
  const scriptFile = writeScript(dir, "faux-script.json", script());
  const traceFile = path.join(dir, "trace.jsonl");
  const daemon = await startDaemonProcess({
    env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: traceFile },
  });
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await completeSetup(daemon);
  // Pin the faux model's window: this is the compaction threshold.
  const pinned = await putJson(`${daemon.url}/api/providers/faux/models/m1`, daemon.token, {
    contextWindow: CONTEXT_WINDOW,
    maxTokens: MAX_OUTPUT,
  });
  assert.equal(pinned.status, 200, `could not pin the faux model: ${JSON.stringify(pinned.body)}`);

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Read the numbers and report.",
    model: "faux/m1",
    workflow: "one-shot",
    autoApproveFinal: true,
    bindings: {
      worker: { definition: "worker", compaction: { strategy: "truncation" } },
      reviewer: { definition: "reviewer" },
    },
  });
  assert.equal(launched.status, 201, `the launch failed: ${JSON.stringify(launched.body)}`);
  const session = sessionOf(launched.body);
  assert.deepEqual(
    session.bindings.map((binding) => `${binding.slot}:${binding.compaction.strategy}:${binding.compaction.model ?? "-"}`),
    ["worker:truncation:-", "reviewer:truncation:-"],
    "the Slot's compaction binding is resolved onto the Session",
  );

  const done = await waitForStatus(daemon, session.id, ["completed", "failed", "aborted"]);
  assert.equal(done.status, "completed", `the Session failed: ${done.error ?? ""}`);

  // The compaction log, over the API.
  const listed = await getJson(
    `${daemon.url}/api/sessions/${session.id}/agents/worker/compactions`,
    daemon.token,
  );
  assert.equal(listed.status, 200);
  const compactions = (listed.body as { compactions: Compaction[] }).compactions;
  assert.equal(compactions.length, 2, "two requests were over the budget, and each compacted once");
  assert.deepEqual(
    compactions.map((entry) => entry.seq),
    [1, 2],
    "each compaction has its own ordinal and is logged separately",
  );
  for (const entry of compactions) {
    assert.equal(entry.strategy, "truncation");
    assert.equal(entry.sessionId, session.id);
    assert.equal(entry.slot, "worker");
    assert.equal(entry.budget, PROMPT_BUDGET, "the budget comes from the model's pinned metadata");
    assert.ok(entry.tokensBefore > entry.budget, `${entry.tokensBefore} must be over the budget of ${entry.budget}`);
    assert.ok(entry.tokensAfter <= entry.budget, `${entry.tokensAfter} must fit the budget of ${entry.budget}`);
    assert.equal(entry.overBudget, false);
    assert.equal(entry.compactionModel, null, "the Slot named no compaction model");
    assert.equal(entry.costMicros, null, "truncation calls no model, so it costs nothing");
    assert.equal(entry.usageKey, null);
    assert.equal(entry.id, `cmp_${session.id}_worker_${entry.seq}`);
  }
  assert.equal(compactions[0]?.request, 2, "the first compaction was triggered by the second request");
  assert.equal(compactions[1]?.request, 3);
  assert.match(compactions[0]?.notes ?? "", /^the newest tool output clipped$/);
  assert.match(compactions[1]?.notes ?? "", /^the newest tool output clipped$/, "what fits is not forgotten");
  assert.ok(
    (compactions[1]?.tokensBefore ?? 0) > (compactions[0]?.tokensBefore ?? 0),
    "the conversation had grown again before the second compaction",
  );

  // What the daemon logged is what the API reports (one line per compaction).
  const output = daemon.output();
  for (const entry of compactions) {
    const line = new RegExp(
      `the worker context was compacted with truncation \\(${entry.tokensBefore} -> ${entry.tokensAfter} tokens, budget ${entry.budget}`,
    );
    assert.match(output, line, "the daemon's own log reports the same numbers");
  }

  // The faux trace shows the model request that followed the first compaction:
  // it carried the bootstrap and the last turn — with the huge tool result
  // clipped — and not the whole raw transcript.
  const requests = readTrace(traceFile).filter((line) => line.slot === "worker");
  assert.equal(requests.length, 3, "three model requests: the bash turn, the text turn and the submission");
  const [first, second, third] = requests;
  const roles = (line: (typeof requests)[number]): string[] => line.messages.map((message) => message.role);
  assert.deepEqual(roles(first!), ["system", "user"], "the first request is the bootstrap alone");
  assert.deepEqual(roles(second!), ["system", "user", "assistant", "toolResult"]);
  const secondResult = second!.messages.find((message) => message.role === "toolResult");
  assert.ok(secondResult !== undefined);
  // The last turn's result is kept but clipped (the trace keeps 200 characters).
  assert.match(secondResult.text ?? "", /^1\n2\n3\n/);
  assert.match(secondResult.toolName ?? "", /bash/);
  // The second compaction kept the clipped result: the request fits with it.
  const thirdResult = third!.messages.find((message) => message.role === "toolResult");
  assert.ok(thirdResult !== undefined, "the tool result is still paired with its call");
  assert.equal(thirdResult.text, secondResult.text, "the prefix the Provider has cached is unchanged");
  assert.ok(
    third!.messages.length < 12,
    `the compacted request carried ${third!.messages.length} messages, not the whole transcript`,
  );

  // The transcript keeps everything the compaction dropped from the request.
  const transcript = await getJson(
    `${daemon.url}/api/sessions/${session.id}/agents/worker/transcript?limit=500`,
    daemon.token,
  );
  assert.equal(transcript.status, 200);
  const entries = (transcript.body as { entries: Array<{ role: string; seq: number; message: unknown }> }).entries;
  const resultEntry = entries.find((entry) => entry.role === "toolResult");
  assert.ok(resultEntry !== undefined, "the bash result is in the transcript");
  const resultText = JSON.stringify(resultEntry.message);
  assert.ok(resultText.includes("19999\\n20000"), "the transcript still holds the whole tool output");
  assert.ok(
    resultText.length > 20_000,
    `the transcript's tool result is the full ${resultText.length} characters, not the compacted note`,
  );
  // Every entry is there, in order, numbered without a gap.
  assert.deepEqual(
    entries.map((entry) => entry.seq),
    entries.map((_entry, index) => index + 1),
    "the transcript is complete and append-only",
  );
  assert.ok(
    entries.some((entry) => entry.role === "assistant"),
    "the assistant turns the compaction no longer sent are in the transcript too",
  );

  // Truncation added no model request of its own, so no auxiliary usage row
  // exists: the Session's usage is its Agents' transcript requests only.
  await waitFor(
    "the worker's three usage rows to be recorded",
    async () => {
      const body = await getJson(`${daemon.url}/api/usage`, daemon.token);
      const agentRows = (body.body as { byAgent: Array<{ slot: string; requests: number }> }).byAgent;
      const worker = agentRows.find((row) => row.slot === "worker");
      return worker !== undefined && worker.requests >= 3 ? agentRows : null;
    },
    { timeoutMs: 10_000, intervalMs: 100 },
  );
  const store = new FactoryStore(path.join(daemon.home, "factory.db"));
  t.after(() => store.close());
  assert.deepEqual(
    store.listUsageRecords().filter((row) => row.requestKey.startsWith("aux:")),
    [],
    "no compaction-model usage rows: truncation calls no model",
  );
});

test("a Slot's compaction binding is validated at launch, and the strategies are listed", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-compaction-launch-"));
  const scriptFile = writeScript(dir, "faux-script.json", script());
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await completeSetup(daemon);

  // The strategies this build registers.
  const strategies = await getJson(`${daemon.url}/api/compaction-strategies`, daemon.token);
  assert.equal(strategies.status, 200);
  assert.deepEqual(strategies.body, {
    strategies: [
      {
        name: "truncation",
        description:
          "forget the oldest detail first, only as much as needed: outline old tool output and arguments, then clip the newest output, then drop the oldest messages; calls no model",
        requiresModel: false,
        options: [],
      },
      {
        name: "threshold-summary",
        description:
          "at X% of the context window, summarises the oldest N% of the history into one note with the compaction model " +
          "(X = thresholdPercent, default 80; N = oldestPercent, default 50)",
        requiresModel: true,
        options: [
          {
            name: "thresholdPercent",
            description:
              "X: the share of the model's context window at which summarising starts, in percent; below it the context is left unchanged",
            default: 80,
            min: 1,
            max: 99,
          },
          {
            name: "oldestPercent",
            description:
              "N: the share of the history, counted in tokens from the oldest message, that is summarised into one note; the newest interaction always stays",
            default: 50,
            min: 1,
            max: 99,
          },
        ],
      },
      {
        name: "triage-walk",
        description:
          "the compaction model reads the whole session as a cached prefix and triages windows of about 20 " +
          "interactions: keep, keep-output, summarize (with replacement text) or drop each; truncates the result if " +
          "it is still over budget",
        requiresModel: true,
        options: [
          {
            name: "windowSize",
            description:
              "how many consecutive interactions each compaction-model call is asked about, in history order; the last window may be smaller",
            default: 20,
            min: 1,
            max: 200,
          },
        ],
      },
      {
        name: "handoff-restart",
        description:
          "the Agent writes its own handoff note (with its own model, or the Slot's compaction model) and continues in a " +
          "fresh context of bootstrap + note + Session state; the transcript keeps the whole history",
        requiresModel: false,
        options: [],
      },
    ],
    default: "truncation",
  });
  // Nothing else answers on that path.
  const sub = await getJson(`${daemon.url}/api/compaction-strategies/extra`, daemon.token);
  assert.equal(sub.status, 404);

  const launch = async (compaction: unknown): Promise<{ status: number; body: unknown }> =>
    await postJson(`${daemon.url}/api/sessions`, daemon.token, {
      prompt: "Read the numbers.",
      model: "faux/m1",
      workflow: "one-shot",
      bindings: { worker: { definition: "worker", compaction } },
    });

  // A strategy nothing registered: refused before anything exists. (The
  // SPEC's four strategies are all registered since ticket 29.)
  const unknown = await launch({ strategy: "no-such-strategy" });
  assert.equal(unknown.status, 400);
  assert.equal(errorOf(unknown.body).code, "unknown_compaction_strategy");
  assert.match(errorOf(unknown.body).message, /it registers "truncation"/);
  // A strategy that needs a model and has none.
  const noModel = await launch({ strategy: "threshold-summary" });
  assert.equal(noModel.status, 400);
  assert.equal(errorOf(noModel.body).code, "compaction_model_required");
  // threshold-summary's options are validated at launch too: an out-of-range X
  // or N, or an option no strategy declared, is refused before anything exists.
  for (const options of [{ thresholdPercent: 0 }, { oldestPercent: 100 }, { oldestPercent: 50.5 }, { bogus: 1 }]) {
    const refused = await launch({ strategy: "threshold-summary", model: "faux/m1", options });
    assert.equal(refused.status, 400, `options ${JSON.stringify(options)}`);
    assert.equal(errorOf(refused.body).code, "invalid_compaction_option");
  }
  const truncationOption = await launch({ strategy: "truncation", options: { thresholdPercent: 50 } });
  assert.equal(truncationOption.status, 400);
  assert.equal(errorOf(truncationOption.body).code, "invalid_compaction_option");
  // A compaction model that cannot be resolved.
  const badModel = await launch({ strategy: "truncation", model: "not-a-model" });
  assert.equal(badModel.status, 400);
  assert.equal(errorOf(badModel.body).code, "unsupported_model");
  const unconfigured = await launch({ strategy: "truncation", model: "nosuchprovider/m1" });
  assert.equal(unconfigured.status, 400);
  assert.equal(errorOf(unconfigured.body).code, "provider_not_configured");
  // No Session was created by any of the refusals.
  const sessions = await getJson(`${daemon.url}/api/sessions`, daemon.token);
  assert.deepEqual((sessions.body as { sessions: unknown[] }).sessions, []);

  // A Slot with no compaction binding truncates, and the Session says so.
  const plain = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Read the numbers.",
    model: "faux/m1",
    workflow: "one-shot",
    autoApproveFinal: true,
  });
  assert.equal(plain.status, 201, `the plain launch failed: ${JSON.stringify(plain.body)}`);
  const session = sessionOf(plain.body);
  assert.deepEqual(
    session.bindings.map((binding) => binding.compaction),
    [
      { strategy: "truncation", model: null, options: {} },
      { strategy: "truncation", model: null, options: {} },
    ],
  );
  // The compaction log of an Agent that never compacted is empty, and an
  // unknown Agent is a 404.
  const compactions = await getJson(
    `${daemon.url}/api/sessions/${session.id}/agents/worker/compactions`,
    daemon.token,
  );
  assert.equal(compactions.status, 200);
  assert.deepEqual(compactions.body, { compactions: [] });
  const missing = await getJson(`${daemon.url}/api/sessions/${session.id}/agents/nosuchslot/compactions`, daemon.token);
  assert.equal(missing.status, 404);
  await waitForStatus(daemon, session.id, ["completed", "failed", "aborted"]);
});
