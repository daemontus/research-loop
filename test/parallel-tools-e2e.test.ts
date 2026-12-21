/**
 * Seam 1: parallel tool calls in a real daemon with rootless Podman
 * Containers and scripted faux turns (ticket 23).
 *
 * One Session proves the whole of it:
 *
 * - three `bash` calls in ONE assistant turn each sleep 2 s and finish well
 *   under 6 s; every one of them saw the other two in flight (they announce
 *   themselves with a file in /scratch and wait for all three announcements
 *   before they sleep), and each turn's timestamps show the three overlapping;
 * - their tool results are recorded in call order, each paired to its own
 *   tool call id, whatever order they complete in;
 * - mixed tools in one turn (write_file, read_file, a failing read_file, bash)
 *   all report a result, the failure included, and the turn carries on;
 * - bash's remembered working directory under concurrency: each call of the
 *   turn runs in the directory remembered when it starts, and the last one in
 *   call order that names `cwd` is what later turns remember;
 * - a Control tool beside a generic call is refused with a `Correction:` and
 *   changes nothing (the generic call still runs); two Control tools in one
 *   turn are both refused with a `Correction:` and nothing is accepted; a lone
 *   Control tool works.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { TranscriptEntry } from "../src/schema.ts";
import { postJson, startDaemonProcess } from "./helpers/daemon.ts";
import {
  isErrorResult,
  readTrace,
  sessionOf,
  textOf,
  toolCallsOf,
  transcriptOf,
  waitForStatus,
  writeScript,
} from "./helpers/session.ts";
import { containersWithLabel } from "./helpers/podman.ts";

const FAUX_SCRIPT_ENV = "PAT_A_MAT_FAUX_SCRIPT";
const FAUX_TRACE_ENV = "PAT_A_MAT_FAUX_TRACE";

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** The command of one of the three parallel bash calls: announce, wait for all three, sleep 2 s. */
function sleepingCall(n: number): string {
  return [
    `log=/scratch/par-${n}.log`,
    `echo "n=${n} start $(date +%s%3N)" > "$log"`,
    `touch /scratch/started-${n}`,
    "i=0",
    "while [ $i -lt 100 ]; do",
    "  if [ -f /scratch/started-1 ] && [ -f /scratch/started-2 ] && [ -f /scratch/started-3 ]; then break; fi",
    "  i=$((i + 1))",
    "  sleep 0.05",
    "done",
    "if [ -f /scratch/started-1 ] && [ -f /scratch/started-2 ] && [ -f /scratch/started-3 ]; then seen=all; else seen=missing; fi",
    `echo "saw $seen $(date +%s%3N)" >> "$log"`,
    "sleep 2",
    `echo "end $(date +%s%3N)" >> "$log"`,
    `cat "$log"`,
  ].join("\n");
}

/** One parallel bash call's own timestamps, from its output. */
function parseSleepingCall(text: string): { n: number; saw: string; start: number; end: number } {
  const match = /n=(\d+) start (\d+)\nsaw (all|missing) (\d+)\nend (\d+)/.exec(text);
  assert.ok(match !== null, `a sleeping call's output: ${JSON.stringify(text)}`);
  return { n: Number(match[1]), saw: match[3] as string, start: Number(match[2]), end: Number(match[5]) };
}

/** Tool results by the id of the call they answer. */
function resultsByCallId(entries: readonly TranscriptEntry[]): Map<string, TranscriptEntry> {
  const out = new Map<string, TranscriptEntry>();
  for (const entry of entries) {
    if (entry.role !== "toolResult") continue;
    const id = (entry.message as { toolCallId?: string }).toolCallId;
    if (typeof id === "string") out.set(id, entry);
  }
  return out;
}

/** The index of the assistant entry that holds a tool call with this id. */
function assistantIndexOf(entries: readonly TranscriptEntry[], callId: string): number {
  const index = entries.findIndex(
    (entry) => entry.role === "assistant" && toolCallsOf(entry).some((call) => call.id === callId),
  );
  assert.ok(index >= 0, `an assistant entry with the tool call ${callId}`);
  return index;
}

/** Assert that `callIds` are the assistant turn's calls and their results follow in call order. */
function assertTurnResultsInCallOrder(entries: readonly TranscriptEntry[], callIds: readonly string[]): void {
  const at = assistantIndexOf(entries, callIds[0] as string);
  assert.deepEqual(
    toolCallsOf(entries[at] as TranscriptEntry).map((call) => call.id),
    [...callIds],
    "the assistant turn makes exactly these calls, in this order",
  );
  const results = entries.slice(at + 1, at + 1 + callIds.length);
  assert.deepEqual(
    results.map((entry) => [entry.role, (entry.message as { toolCallId?: string }).toolCallId]),
    callIds.map((id) => ["toolResult", id]),
    "the turn's tool results are recorded in call order, paired to their calls",
  );
}

test("a turn's tool calls run in parallel: three 2 s bash calls overlap, results stay paired, mixed and failing tools report, Control tools alone", async (t) => {
  const dir = tempDir(t, "pat-a-mat-parallel-e2e-");
  const trace = path.join(dir, "trace.jsonl");
  const workerTurns = [
    // 1: warm the Container up (its lazy start is not part of the timing).
    { toolCalls: [{ id: "warm-1", name: "bash", arguments: { command: "echo warm" } }] },
    // 2: the parallel proof: three 2 s sleeps in ONE turn, each announcing
    // itself and waiting until all three are in flight before it sleeps.
    {
      text: "Three commands at once.",
      toolCalls: [
        { id: "par-1", name: "bash", arguments: { command: sleepingCall(1) } },
        { id: "par-2", name: "bash", arguments: { command: sleepingCall(2) } },
        { id: "par-3", name: "bash", arguments: { command: sleepingCall(3) } },
      ],
    },
    // 3: mixed tools in one turn, with one that fails. The read of the log is
    // of a file an earlier TURN wrote; nothing in a turn depends on something
    // else in the same turn.
    {
      toolCalls: [
        { id: "mix-1", name: "write_file", arguments: { path: "docs/a.txt", content: "alpha\n" } },
        { id: "mix-2", name: "write_file", arguments: { path: "other/b.txt", content: "beta\n" } },
        { id: "mix-3", name: "write_file", arguments: { path: "new.txt", content: "fresh\n" } },
        { id: "mix-4", name: "read_file", arguments: { path: "/scratch/par-1.log" } },
        { id: "mix-5", name: "read_file", arguments: { path: "missing.txt" } },
        { id: "mix-6", name: "bash", arguments: { command: "sleep 1; echo from-bash" } },
      ],
    },
    // 4: the remembered cwd under concurrency.
    {
      toolCalls: [
        { id: "cwd-1", name: "bash", arguments: { command: "pwd", cwd: "docs" } },
        { id: "cwd-2", name: "bash", arguments: { command: "pwd" } },
        { id: "cwd-3", name: "bash", arguments: { command: "pwd", cwd: "other" } },
      ],
    },
    // 5: what the remembered cwd is now: the last call in call order that set it.
    { toolCalls: [{ id: "cwd-4", name: "bash", arguments: { command: "pwd" } }] },
    // 6: a Control tool beside a generic call: the Control tool is refused, the
    // bash call still runs, nothing is submitted.
    {
      toolCalls: [
        { id: "ctrl-1", name: "submit_result", arguments: { summary: "too early", report: "Submitted beside a bash call." } },
        { id: "ctrl-2", name: "bash", arguments: { command: "echo beside-the-control-tool" } },
      ],
    },
    // 7: the lone Control tool (the answer to the Factory's nudge) is accepted.
    {
      toolCalls: [
        {
          id: "ctrl-3",
          name: "submit_result",
          arguments: { summary: "wrote new.txt", report: "Wrote new.txt, docs/a.txt and other/b.txt in /sandbox." },
        },
      ],
    },
  ];
  const reviewerTurns = [
    // 1: two Control tools in one turn: both refused, nothing accepted.
    {
      toolCalls: [
        { id: "rev-1", name: "accept_result", arguments: { feedback: "accepting", verification: [] } },
        {
          id: "rev-2",
          name: "request_result_changes",
          arguments: { feedback: "changing", required: ["change something"] },
        },
      ],
    },
    // 2: a Control tool beside a read: the read runs, the Control tool is refused.
    {
      toolCalls: [
        { id: "rev-3", name: "read_file", arguments: { path: "new.txt" } },
        { id: "rev-4", name: "accept_result", arguments: { feedback: "accepted beside a read", verification: [] } },
      ],
    },
    // 3: the lone Control tool is accepted.
    {
      toolCalls: [{ id: "rev-5", name: "accept_result", arguments: { feedback: "good", verification: ["read new.txt"] } }],
    },
  ];
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: { worker: workerTurns, reviewer: reviewerTurns },
  });
  const daemon = await startDaemonProcess({
    env: { [FAUX_SCRIPT_ENV]: scriptFile, [FAUX_TRACE_ENV]: trace },
  });
  t.after(() => daemon.stop());

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Prove that one turn's tool calls run in parallel.",
    model: "faux/m1",
  });
  assert.equal(launched.status, 201, `launch: ${JSON.stringify(launched.body)}`);
  const session = sessionOf(launched.body);

  const awaiting = await waitForStatus(daemon, session.id, ["awaiting_final_approval", "failed"]);
  assert.equal(awaiting.status, "awaiting_final_approval", `the Session failed: ${awaiting.error ?? ""}`);
  const approved = await postJson(`${daemon.url}/api/sessions/${session.id}/final-approval`, daemon.token, {});
  assert.equal(approved.status, 200, `Final approval: ${JSON.stringify(approved.body)}`);
  const finished = await waitForStatus(daemon, session.id, ["completed", "failed", "aborted"]);
  assert.equal(finished.status, "completed", `the Session ended ${finished.status}: ${finished.error ?? ""}`);
  assert.equal(finished.error, null);

  // ---- the worker's transcript -------------------------------------------
  const worker = await transcriptOf(daemon, session.id, "worker");
  const results = resultsByCallId(worker);

  // Turn 1 warmed the Container; turn 2 is the three parallel sleeps.
  assertTurnResultsInCallOrder(worker, ["warm-1"]);
  assert.equal(textOf(results.get("warm-1") as TranscriptEntry).trim(), "warm");
  assertTurnResultsInCallOrder(worker, ["par-1", "par-2", "par-3"]);
  const calls = ["par-1", "par-2", "par-3"].map((id, index) =>
    parseSleepingCall(textOf(results.get(id) as TranscriptEntry)),
  );
  assert.deepEqual(calls.map((call) => call.n), [1, 2, 3], "each result carries its own call's output");
  for (const call of calls) {
    assert.equal(call.saw, "all", `call ${call.n} saw the other two in flight while it ran`);
    assert.ok(call.end - call.start >= 2000, `call ${call.n} slept 2 s: ${call.end - call.start} ms`);
  }
  const firstStart = Math.min(...calls.map((call) => call.start));
  const lastEnd = Math.max(...calls.map((call) => call.end));
  const earliestEnd = Math.min(...calls.map((call) => call.end));
  const latestStart = Math.max(...calls.map((call) => call.start));
  assert.ok(latestStart < earliestEnd, `all three calls were in flight at once: starts ${JSON.stringify(calls.map((c) => c.start - firstStart))}, ends ${JSON.stringify(calls.map((c) => c.end - firstStart))}`);
  const insideSpan = lastEnd - firstStart;

  // The daemon-side measure of the turn: from the assistant message to the
  // last tool result recorded. Sequential execution would take at least 6 s.
  const parAssistant = worker[assistantIndexOf(worker, "par-1")] as TranscriptEntry;
  const parLastResult = results.get("par-3") as TranscriptEntry;
  const turnWallMs = Date.parse(parLastResult.at) - Date.parse(parAssistant.at);
  t.diagnostic(
    `parallel bash turn: three 2 s calls, in-container span ${insideSpan} ms, daemon turn wall ${turnWallMs} ms`,
  );
  assert.ok(
    turnWallMs < 5000,
    `the three 2 s calls finished in one turn in ${turnWallMs} ms, well under the 6 s sequential would take`,
  );
  assert.ok(insideSpan < 4500, `the three commands overlapped for ${insideSpan} ms, not 3 x 2 s`);

  // Turn 3: mixed tools, one of them failing.
  assertTurnResultsInCallOrder(worker, ["mix-1", "mix-2", "mix-3", "mix-4", "mix-5", "mix-6"]);
  assert.equal(textOf(results.get("mix-1") as TranscriptEntry), "wrote docs/a.txt (6 bytes)");
  assert.equal(textOf(results.get("mix-2") as TranscriptEntry), "wrote other/b.txt (5 bytes)");
  assert.equal(textOf(results.get("mix-3") as TranscriptEntry), "wrote new.txt (6 bytes)");
  assert.match(textOf(results.get("mix-4") as TranscriptEntry), /n=1 start \d+/);
  assert.equal(isErrorResult(results.get("mix-5") as TranscriptEntry), true, "the missing read is an error result");
  assert.match(textOf(results.get("mix-5") as TranscriptEntry), /no such file: missing\.txt/);
  assert.equal(isErrorResult(results.get("mix-6") as TranscriptEntry), false);
  assert.equal(textOf(results.get("mix-6") as TranscriptEntry).trim(), "from-bash");
  const mixAssistant = worker[assistantIndexOf(worker, "mix-1")] as TranscriptEntry;
  const mixWallMs = Date.parse((results.get("mix-6") as TranscriptEntry).at) - Date.parse(mixAssistant.at);
  t.diagnostic(`mixed turn (one bash sleep 1 + writes/reads incl. a failure): ${mixWallMs} ms`);
  assert.ok(mixWallMs < 5000, `the mixed turn kept going after the failing tool (${mixWallMs} ms)`);

  // Turn 4 and 5: the remembered working directory under concurrency.
  assertTurnResultsInCallOrder(worker, ["cwd-1", "cwd-2", "cwd-3"]);
  assert.deepEqual(
    ["cwd-1", "cwd-2", "cwd-3"].map((id) => textOf(results.get(id) as TranscriptEntry).trim()),
    ["/sandbox/docs", "/sandbox/docs", "/sandbox/other"],
    "each call runs in the directory remembered when it starts; the last call in call order that set cwd wins",
  );
  assertTurnResultsInCallOrder(worker, ["cwd-4"]);
  assert.equal(textOf(results.get("cwd-4") as TranscriptEntry).trim(), "/sandbox/other");

  // Turn 6: a Control tool beside a generic call.
  assertTurnResultsInCallOrder(worker, ["ctrl-1", "ctrl-2"]);
  const mixedControl = results.get("ctrl-1") as TranscriptEntry;
  assert.equal(isErrorResult(mixedControl), true);
  assert.match(
    textOf(mixedControl),
    /^Correction: a control tool must be the only tool call in its turn, and this turn calls 2 tools\. Nothing changed/,
  );
  assert.equal(
    textOf(results.get("ctrl-2") as TranscriptEntry).trim(),
    "beside-the-control-tool",
    "the generic call beside the refused Control tool still ran",
  );
  assert.deepEqual(
    worker.filter((entry) => entry.role === "user").map((entry) => entry.purpose),
    ["task"],
    "the mixed turn was not a handoff: the model's next request in the same run called the lone control tool",
  );

  // Turn 7: the lone Control tool was accepted, and the reviewer started.
  const submitted = results.get("ctrl-3") as TranscriptEntry;
  assert.equal(isErrorResult(submitted), false);
  assert.match(textOf(submitted), /submitted to the reviewer/);

  // ---- the reviewer's transcript -----------------------------------------
  const reviewer = await transcriptOf(daemon, session.id, "reviewer");
  const reviewerResults = resultsByCallId(reviewer);
  assertTurnResultsInCallOrder(reviewer, ["rev-1", "rev-2"]);
  for (const id of ["rev-1", "rev-2"]) {
    const entry = reviewerResults.get(id) as TranscriptEntry;
    assert.equal(isErrorResult(entry), true, `${id} was refused`);
    assert.match(
      textOf(entry),
      /^Correction: a control tool must be the only tool call in its turn, and this turn calls 2 tools\./,
      "two Control tools in one turn are both refused",
    );
  }
  assertTurnResultsInCallOrder(reviewer, ["rev-3", "rev-4"]);
  assert.equal(textOf(reviewerResults.get("rev-3") as TranscriptEntry), "1\tfresh", "the read beside the Control tool ran");
  assert.equal(isErrorResult(reviewerResults.get("rev-4") as TranscriptEntry), true);
  assert.match(
    textOf(reviewerResults.get("rev-4") as TranscriptEntry),
    /^Correction: a control tool must be the only tool call in its turn, and this turn calls 2 tools\./,
  );
  const accepted = reviewerResults.get("rev-5") as TranscriptEntry;
  assert.equal(isErrorResult(accepted), false);
  assert.match(textOf(accepted), /Result accepted/);
  assert.deepEqual(
    reviewer.filter((entry) => entry.role === "user").map((entry) => entry.purpose),
    ["review"],
    "neither refused turn accepted anything: the reviewer's next requests in the same run saw the Corrections",
  );

  // Both Agents are done, the Containers are gone, and the Session used the
  // scripted turns exactly once (no turn was consumed by a hidden retry).
  assert.deepEqual(
    finished.agents.map((agent) => `${agent.slot}:${agent.status}`),
    ["worker:done", "reviewer:done"],
  );
  assert.equal(readTrace(trace).filter((line) => line.slot === "worker").length, 7, "worker turns answered once each");
  assert.equal(readTrace(trace).filter((line) => line.slot === "reviewer").length, 3, "reviewer turns answered once each");
  assert.deepEqual(await containersWithLabel(`pat-a-mat.session=${session.id}`), [], "the Containers were removed");
});
