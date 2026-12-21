/**
 * Seam 1: the planned one-shot Workflow end to end (ticket 19) — a real daemon,
 * real rootless Podman Containers per Agent, and scripted faux turns. Nothing
 * here is mocked except the LLM.
 *
 * The worker submits a Plan in three chunks (`begin_plan`, two `add_plan_tasks`
 * calls, `submit_plan`); the reviewer approves it; the worker carries out two
 * tasks in its Overlay in its Container, the reviewer inspects a fresh Review
 * view of each task's Checkpoint and approves it; the worker proposes one Plan
 * amendment (modifying the pending task) and the reviewer approves it; and the
 * Session completes through the Final approval the launch auto-approved.
 *
 * On the way it proves the two refusals the ticket asks for — a task completed
 * out of order, and an amendment of a finished task — change **nothing**: the
 * Plan is the same, no Checkpoint is frozen, the reviewer is not asked and the
 * Session's usage does not move. The transcript carries the `Correction:`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { TranscriptEntry } from "../src/schema.ts";
import { postJson, startDaemonProcess, waitFor } from "./helpers/daemon.ts";
import { containersWithLabel } from "./helpers/podman.ts";
import { readFlattenedFile, readStoreState, sandboxStack } from "./helpers/sandbox.ts";
import { isErrorResult, sessionOf, textOf, toolResults, transcriptOf, waitForStatus, writeScript } from "./helpers/session.ts";

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const T1 = {
  id: "t1",
  title: "Write notes.txt",
  description: "Create /sandbox/notes.txt with a first line.",
  acceptanceCriteria: ["notes.txt exists in /sandbox", "it starts with `line one`"],
};
const T2 = {
  id: "t2",
  title: "Extend notes.txt",
  description: "Append a second line to notes.txt.",
  acceptanceCriteria: ["notes.txt has a second line `line two`"],
};

/** The nth entry of a list, which the test has already checked is long enough. */
function at<T>(list: readonly T[], index: number): T {
  const entry = list[index];
  assert.ok(entry !== undefined, `the list has an entry ${index}`);
  return entry;
}

/** The Checkpoint ids the daemon's log says were frozen, in order. */
function frozenCheckpoints(output: string): string[] {
  const ids: string[] = [];
  for (const line of output.split("\n")) {
    const match = /froze Checkpoint (L\d+)/.exec(line);
    if (match !== null) ids.push(match[1] as string);
  }
  return ids;
}

/** How many Checkpoint Layers the Session's Sandbox store holds right now. */
function checkpointLayers(home: string, sessionId: string): number {
  const state = readStoreState(home, sessionId) as { layers?: Record<string, { kind?: string }> };
  return Object.values(state.layers ?? {}).filter((layer) => layer.kind === "checkpoint").length;
}

test("a planned one-shot Session runs end to end: a Plan in three chunks, two tasks, one amendment, completion", async (t) => {
  const dir = tempDir(t, "pat-a-mat-planned-e2e-");

  const workerTurns = [
    // 1: the Plan's first chunk — its title and summary.
    { toolCalls: [{ name: "begin_plan", arguments: { title: "Ship the notes", summary: "Write notes.txt, then extend it." } }] },
    // 2: the second chunk — the first task.
    { toolCalls: [{ name: "add_plan_tasks", arguments: { tasks: [T1] } }] },
    // 3: the third chunk — the second task.
    { toolCalls: [{ name: "add_plan_tasks", arguments: { tasks: [T2] } }] },
    // 4: hand the Plan to the reviewer.
    { toolCalls: [{ name: "submit_plan", arguments: { note: "two tasks, in order" } }] },
    // 5: the Plan is approved: do task t1 in the worker's Overlay.
    { toolCalls: [{ name: "write_file", arguments: { path: "notes.txt", content: "line one\n" } }] },
    // 6: an out-of-order completion — t2 is not the task the worker is on.
    { toolCalls: [{ name: "complete_task", arguments: { taskId: "t2", summary: "too early", report: "Skipped t1." } }] },
    // 7: complete the task it is on.
    {
      toolCalls: [
        {
          name: "complete_task",
          arguments: {
            taskId: "t1",
            summary: "Created notes.txt",
            report: "Wrote /sandbox/notes.txt with line one and read it back.",
            artifacts: ["notes.txt"],
          },
        },
      ],
    },
    // 8: task t2 — write the second line, then propose the amendment.
    { toolCalls: [{ name: "write_file", arguments: { path: "notes.txt", content: "line one\nline two\n" } }] },
    {
      toolCalls: [
        {
          name: "propose_plan_amendment",
          arguments: {
            reason: "task t2 should also be verified with a third line",
            operations: [
              {
                op: "modify",
                taskId: "t2",
                description: "Append a second line and check that notes.txt has both lines.",
                acceptanceCriteria: ["notes.txt has a second line `line two`", "notes.txt has two lines"],
              },
            ],
          },
        },
      ],
    },
    // 9: the amendment is approved; an amendment of the finished task t1 is
    // refused and changes nothing.
    {
      toolCalls: [
        {
          name: "propose_plan_amendment",
          arguments: {
            reason: "t1 should be reworded",
            operations: [{ op: "modify", taskId: "t1", title: "Write notes.txt (reworded)" }],
          },
        },
      ],
    },
    // 10: complete t2.
    {
      toolCalls: [
        {
          name: "complete_task",
          arguments: {
            taskId: "t2",
            summary: "Extended notes.txt",
            report: "Appended line two and checked that notes.txt has both lines.",
            artifacts: ["notes.txt"],
          },
        },
      ],
    },
  ];

  const reviewerTurns = [
    // The Plan, round 1: it is text, not the Sandbox.
    { toolCalls: [{ name: "approve_plan", arguments: { feedback: "two clear tasks, in order" } }] },
    // Task t1: read the file in the Review view of the Checkpoint.
    { toolCalls: [{ name: "read_file", arguments: { path: "notes.txt" } }] },
    { toolCalls: [{ name: "approve_task", arguments: { taskId: "t1", feedback: "line one is there", verification: ["read notes.txt"] } }] },
    // The amendment.
    { toolCalls: [{ name: "approve_amendment", arguments: { note: "checking the two lines is worth it" } }] },
    // Task t2: read the amended task's result.
    { toolCalls: [{ name: "read_file", arguments: { path: "notes.txt" } }] },
    { toolCalls: [{ name: "approve_task", arguments: { taskId: "t2", feedback: "both lines are there", verification: ["read notes.txt"] } }] },
  ];

  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: { worker: workerTurns, reviewer: reviewerTurns },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Write notes.txt with a first line, then extend it with a second.",
    model: "faux/m1",
    workflow: "planned-one-shot",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, `launch: ${JSON.stringify(launched.body)}`);
  const session = sessionOf(launched.body);
  assert.equal(session.workflow, "planned-one-shot");
  assert.equal(session.status, "worker_planning");
  assert.equal(session.plan, null, "no Plan before the worker's first begin_plan");
  assert.deepEqual(
    session.bindings.map((binding) => `${binding.slot}=${binding.definition}[${binding.model}]`),
    ["worker=worker[faux/m1]", "reviewer=reviewer[faux/m1]"],
  );

  const finished = await waitForStatus(daemon, session.id, ["completed", "failed"], 240_000);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);

  // The Plan: approved, version 2 (one approved amendment), both tasks done,
  // and the amendment's description and criteria in place.
  assert.deepEqual(finished.plan, {
    version: 2,
    status: "approved",
    title: "Ship the notes",
    summary: "Write notes.txt, then extend it.",
    tasks: [
      { ...T1, status: "done" },
      {
        id: "t2",
        title: "Extend notes.txt",
        description: "Append a second line and check that notes.txt has both lines.",
        acceptanceCriteria: ["notes.txt has a second line `line two`", "notes.txt has two lines"],
        status: "done",
      },
    ],
  });

  // The worker's transcript: three chunks, one submission, two completions,
  // two amendments (one approved, one refused) — and the refusals as
  // `Correction:` tool results, with nothing else changed.
  const worker = await transcriptOf(daemon, session.id, "worker");
  const accepted = (tool: string): number =>
    toolResults(worker, tool).filter((entry) => !isErrorResult(entry)).length;
  assert.equal(accepted("begin_plan"), 1);
  assert.equal(accepted("add_plan_tasks"), 2, "two add_plan_tasks calls: three chunks in all");
  assert.equal(accepted("submit_plan"), 1);
  assert.equal(accepted("complete_task"), 2);
  assert.equal(accepted("propose_plan_amendment"), 1, "only the amendment of the pending task was accepted");

  const outOfOrder = toolResults(worker, "complete_task").find((entry) => isErrorResult(entry));
  assert.ok(outOfOrder !== undefined, "the out-of-order completion got a Correction");
  assert.match(
    textOf(outOfOrder),
    /^Correction: task "t2" is not the task you are on: the Plan's tasks are carried out in order, and task "t1" is not done yet\. Nothing changed, and the Session has not moved on\./,
  );
  const finishedTask = toolResults(worker, "propose_plan_amendment").find((entry) => isErrorResult(entry));
  assert.ok(finishedTask !== undefined, "the amendment of a finished task got a Correction");
  assert.match(
    textOf(finishedTask),
    /^Correction: task "t1" is done: a Plan amendment may not change or remove a finished task\. Nothing changed, and the Session has not moved on\./,
  );
  // The Plan was not changed by either refusal: it has one amendment's version.
  assert.equal(finished.plan?.version, 2);

  // The openings the worker was sent: the Plan phase in three visits, then the
  // tasks in order.
  const workerOpenings = worker.filter((entry) => entry.role === "user" && entry.source === "factory");
  assert.deepEqual(
    workerOpenings.map((entry) => entry.purpose),
    ["plan", "plan", "plan", "plan", "task", "task", "task"],
    "four Plan openings (the three chunks and the submit) and three task openings",
  );
  assert.match(textOf(at(workerOpenings, 1)), /The Plan so far:/);
  assert.match(textOf(at(workerOpenings, 4)), /The reviewer approved your Plan\./);
  assert.match(textOf(at(workerOpenings, 5)), /You are on the next task of the Plan\./);
  assert.match(textOf(at(workerOpenings, 6)), /The reviewer approved your Plan amendment:/);

  // The reviewer: the Plan, two tasks (each in a fresh Review view of that
  // task's Checkpoint) and the amendment.
  const reviewer = await transcriptOf(daemon, session.id, "reviewer");
  const reviewerOpenings = reviewer.filter((entry) => entry.role === "user" && entry.source === "factory");
  assert.deepEqual(
    reviewerOpenings.map((entry) => entry.purpose),
    ["plan-review", "task-review", "amendment-review", "task-review"],
  );
  assert.match(textOf(at(reviewerOpenings, 0)), /## The Plan \(round 1\)/);
  assert.match(textOf(at(reviewerOpenings, 0)), /1\. t1 — Write notes\.txt \[pending\]/);
  assert.match(textOf(at(reviewerOpenings, 1)), /## Task under review: t1 — Write notes\.txt \(round 1\)/);
  assert.match(textOf(at(reviewerOpenings, 2)), /## A Plan amendment \(round 1\)/);
  assert.match(textOf(at(reviewerOpenings, 2)), /## The Plan if you approve/);
  assert.match(textOf(at(reviewerOpenings, 3)), /## Task under review: t2 — Extend notes\.txt \(round 1\)/);
  assert.match(textOf(at(reviewerOpenings, 3)), /- notes\.txt has two lines/);

  // The reviewer read the worker's work inside each Review view: the tool
  // results carry the file the worker wrote for that task.
  const reads = toolResults(reviewer, "read_file").filter((entry) => !isErrorResult(entry));
  assert.equal(reads.length, 2, "one read per task review");
  assert.match(textOf(at(reads, 0)), /line one/);
  assert.equal(textOf(at(reads, 0)).includes("line two"), false, "task t1's Checkpoint does not hold task t2's line");
  assert.match(textOf(at(reads, 1)), /line two/);

  // Two Checkpoints were frozen (one per completion), then integrated
  // fast-forward and flattened into the one Layer the Sandbox keeps.
  assert.equal(sandboxStack(daemon.home, session.id).length, 1, "the completed Session's stack is one flattened Layer");
  assert.equal(readFlattenedFile(daemon.home, session.id, "notes.txt"), "line one\nline two\n");
  assert.equal(checkpointLayers(daemon.home, session.id), 0, "the Checkpoints were integrated and flattened");
  // Two completions froze two Checkpoints: the log says so, and no refusal
  // froze a third.
  assert.equal(frozenCheckpoints(daemon.output()).length, 2, "one Checkpoint per completed task");

  // The Session's Containers are gone and nothing was left running.
  await waitFor("the Session's Containers to be gone", async () =>
    (await containersWithLabel(`pat-a-mat.session=${session.id}`)).length === 0 ? true : null,
  );
});

test("an out-of-order completion and an amendment of a finished task change nothing at all", async (t) => {
  const dir = tempDir(t, "pat-a-mat-planned-refusals-");
  // The worker tries both refusals and then carries on with the Plan it has:
  // neither refusal may change the Plan, freeze a Checkpoint, ask the reviewer
  // or cost an extra model request.
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        { toolCalls: [{ name: "begin_plan", arguments: { title: "Ship the notes", summary: "Two tasks." } }] },
        { toolCalls: [{ name: "add_plan_tasks", arguments: { tasks: [T1, T2] } }] },
        { toolCalls: [{ name: "submit_plan", arguments: {} }] },
        // Task t1: write the file, then try to complete t2 first.
        { toolCalls: [{ name: "write_file", arguments: { path: "notes.txt", content: "line one\n" } }] },
        { toolCalls: [{ name: "complete_task", arguments: { taskId: "t2", summary: "too early", report: "Skipped t1." } }] },
        // The refusal came back; complete the task the worker is on.
        {
          toolCalls: [
            {
              name: "complete_task",
              arguments: { taskId: "t1", summary: "Created notes.txt", report: "Wrote notes.txt.", artifacts: ["notes.txt"] },
            },
          ],
        },
        // Task t2: try to amend the finished task t1.
        {
          toolCalls: [
            {
              name: "propose_plan_amendment",
              arguments: {
                reason: "t1 should be reworded",
                operations: [{ op: "modify", taskId: "t1", title: "Write notes.txt (reworded)" }],
              },
            },
          ],
        },
        // Then complete t2 properly.
        {
          toolCalls: [
            {
              name: "complete_task",
              arguments: { taskId: "t2", summary: "Extended notes.txt", report: "Appended line two.", artifacts: ["notes.txt"] },
            },
          ],
        },
      ],
      reviewer: [
        { toolCalls: [{ name: "approve_plan", arguments: { feedback: "clear" } }] },
        { toolCalls: [{ name: "approve_task", arguments: { taskId: "t1", feedback: "ok" } }] },
        { toolCalls: [{ name: "approve_task", arguments: { taskId: "t2", feedback: "ok" } }] },
      ],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Write notes.txt, then extend it.",
    model: "faux/m1",
    workflow: "planned-one-shot",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);

  const finished = await waitForStatus(daemon, session.id, ["completed", "failed"], 240_000);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);
  // Neither refusal changed the Plan: no amendment was applied, so the version
  // is still 1 and both tasks are the ones the worker submitted.
  assert.equal(finished.plan?.version, 1, "a refused amendment leaves the Plan's version alone");
  assert.deepEqual(finished.plan?.tasks, [
    { ...T1, status: "done" },
    { ...T2, status: "done" },
  ]);

  const worker = await transcriptOf(daemon, session.id, "worker");
  const reviewer = await transcriptOf(daemon, session.id, "reviewer");
  // Each refusal is one `Correction:` tool result, and each tool was accepted
  // exactly once afterwards: the refusals froze nothing and asked nobody.
  const outOfOrder = toolResults(worker, "complete_task").filter(isErrorResult);
  assert.equal(outOfOrder.length, 1);
  assert.match(textOf(at(outOfOrder, 0)), /^Correction: task "t2" is not the task you are on/);
  const refusedAmendment = toolResults(worker, "propose_plan_amendment").filter(isErrorResult);
  assert.equal(refusedAmendment.length, 1);
  assert.match(
    textOf(at(refusedAmendment, 0)),
    /^Correction: task "t1" is done: a Plan amendment may not change or remove a finished task\./,
  );
  assert.equal(toolResults(worker, "propose_plan_amendment").length, 1, "no amendment reached the reviewer");
  assert.equal(toolResults(worker, "complete_task").length, 3, "two accepted completions and the one refusal");
  // The reviewer was asked about the Plan and the two tasks, and nothing else:
  // no review round was consumed by a refusal.
  const reviewerOpenings = reviewer.filter((entry) => entry.role === "user" && entry.source === "factory");
  assert.deepEqual(
    reviewerOpenings.map((entry) => entry.purpose),
    ["plan-review", "task-review", "task-review"],
  );
  assert.equal(toolResults(reviewer, "approve_task").filter((entry) => !isErrorResult(entry)).length, 2);

  // No Checkpoint was frozen for a refusal: two completions, two Checkpoints.
  assert.equal(frozenCheckpoints(daemon.output()).length, 2, "one Checkpoint per accepted completion");
  assert.equal(sandboxStack(daemon.home, session.id).length, 1, "the Sandbox ends as one flattened Layer");

  // The refusals cost no extra request either: the worker made one model
  // request per scripted turn (8), the reviewer one per turn of its own (3).
  // A refusal is answered inside the same phase, by the next scripted turn.
  const assistantTurns = (entries: readonly TranscriptEntry[]): number =>
    entries.filter((entry) => entry.role === "assistant").length;
  assert.equal(assistantTurns(worker), 8);
  assert.equal(assistantTurns(reviewer), 3);
  assert.equal(finished.usage.requests, 11, "the Session's requests are exactly its turns");
});
