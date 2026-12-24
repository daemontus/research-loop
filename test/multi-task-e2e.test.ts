/**
 * Seam 1: the multi-task Workflow end to end (ticket 20) — a real daemon,
 * real rootless Podman Containers per Agent, and scripted faux turns. Nothing
 * here is mocked except the LLM.
 *
 * An orchestrator delegates to a one-shot child (`sa-1`, its own worker and a
 * fresh reviewer) and then to a nested multi-task child (`sa-2`), whose own
 * orchestrator delegates to a one-shot grandchild (`sa-2-1`, its own worker
 * and another fresh reviewer). Every child's Checkpoint is integrated when its
 * own reviewer accepts, the Session completes through Final approval, and the
 * Subagent tree on the Session records the parents, depths, results,
 * verdicts and integration outcomes.
 *
 * On the way it proves the two guarantees the ticket names: the parent's
 * reviewer sees only each child's report and verdict (an internal sentinel
 * string of the child workers never reaches the orchestrator or any parent
 * reviewer), and every reviewer is a fresh Agent with its own transcript.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { Session, Subagent, TranscriptEntry } from "../src/schema.ts";
import { MAX_NUDGES } from "../src/workflows/engine.ts";
import { getJson, postJson, putJson, removeTestHome, startDaemonProcess, waitFor } from "./helpers/daemon.ts";
import { containersWithLabel } from "./helpers/podman.ts";
import { flattenedHas, readFlattenedFile, readStoreState, sandboxRoot, sandboxStack } from "./helpers/sandbox.ts";
import { readTrace, sessionOf, textOf, toolResults, transcriptOf, waitForStatus, writeScript } from "./helpers/session.ts";

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const SENTINEL = "INTERNAL-SENTINEL-not-in-any-report";

/** The Subagent with the given id, or a failed assertion. */
function subagentOf(session: Session, id: string): Subagent {
  const found = session.subagents.find((entry) => entry.id === id);
  assert.ok(found !== undefined, `the Session has the Subagent ${id}: ${session.subagents.map((s) => s.id).join(", ")}`);
  return found;
}

/** All the text of a transcript: every message the Agent saw or produced. */
function transcriptText(entries: readonly TranscriptEntry[]): string {
  return entries.map((entry) => JSON.stringify(entry.message)).join("\n");
}

test("a multi-task Session delegates to a one-shot child and a nested multi-task child; each has its own reviewer, results integrate and the tree is on the Session", async (t) => {
  const dir = tempDir(t, "pat-a-mat-multi-e2e-");

  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      // The Session's own orchestrator.
      orchestrator: [
        {
          toolCalls: [
            {
              name: "propose_subagent",
              arguments: { subagents: [{ workflow: "one-shot", brief: "Write /sandbox/notes.txt containing one line: one." }] },
            },
          ],
        },
        // After the one-shot child integrated, the read-only orchestrator
        // reads the child's file in its fresh read-only view.
        { toolCalls: [{ name: "read_file", arguments: { path: "notes.txt" } }] },
        {
          toolCalls: [
            {
              name: "propose_subagent",
              arguments: { subagents: [{
                workflow: "multi-task",
                brief: "Nested: have a Subagent write /sandbox/extra.txt containing extra.",
              }] },
            },
          ],
        },
        {
          toolCalls: [
            {
              name: "submit_result",
              arguments: {
                summary: "Both files written",
                report: "notes.txt and extra.txt are in /sandbox, produced by two Subagents.",
                artifacts: ["notes.txt", "extra.txt"],
              },
            },
          ],
        },
      ],
      // sa-1's worker: its own instance script; the sentinel is in a turn's
      // text and in a tool result's path-visible output, never in its report.
      "sa-1.worker": [
        {
          text: `${SENTINEL} (sa-1 worker thinking out loud)`,
          toolCalls: [{ name: "write_file", arguments: { path: "notes.txt", content: "one\n" } }],
        },
        {
          toolCalls: [
            {
              name: "submit_result",
              arguments: {
                summary: "Wrote notes.txt",
                report: "Wrote /sandbox/notes.txt with one line.",
                artifacts: ["notes.txt"],
              },
            },
          ],
        },
      ],
      "sa-1.reviewer": [
        { toolCalls: [{ name: "read_file", arguments: { path: "notes.txt" } }] },
        {
          toolCalls: [
            {
              name: "accept_result",
              arguments: { feedback: "VERDICT-SA1 notes.txt has one line", verification: ["read notes.txt"] },
            },
          ],
        },
      ],
      // The nested multi-task child's own orchestrator.
      "sa-2.orchestrator": [
        {
          toolCalls: [
            {
              name: "propose_subagent",
              arguments: { subagents: [{ workflow: "one-shot", brief: "Write /sandbox/extra.txt containing extra." }] },
            },
          ],
        },
        {
          toolCalls: [
            {
              name: "submit_result",
              arguments: {
                summary: "extra.txt written",
                report: "The nested Subagent wrote /sandbox/extra.txt.",
                artifacts: ["extra.txt"],
              },
            },
          ],
        },
      ],
      // sa-2-1's worker and reviewer use the Slot keys (the fallback): every
      // Agent in those Slots gets the same scripted turns from its own start.
      worker: [
        {
          text: `${SENTINEL} (sa-2-1 worker thinking out loud)`,
          toolCalls: [{ name: "write_file", arguments: { path: "extra.txt", content: "extra\n" } }],
        },
        {
          toolCalls: [
            {
              name: "submit_result",
              arguments: {
                summary: "Wrote extra.txt",
                report: "Wrote /sandbox/extra.txt.",
                artifacts: ["extra.txt"],
              },
            },
          ],
        },
      ],
      "sa-2-1.reviewer": [
        { toolCalls: [{ name: "read_file", arguments: { path: "extra.txt" } }] },
        {
          toolCalls: [
            {
              name: "accept_result",
              arguments: { feedback: "VERDICT-SA21 extra.txt is there", verification: ["read extra.txt"] },
            },
          ],
        },
      ],
      "sa-2.reviewer": [
        { toolCalls: [{ name: "read_file", arguments: { path: "extra.txt" } }] },
        {
          toolCalls: [
            {
              name: "accept_result",
              arguments: { feedback: "VERDICT-SA2 extra.txt is there", verification: ["read extra.txt"] },
            },
          ],
        },
      ],
      // The Session's own reviewer.
      reviewer: [
        { toolCalls: [{ name: "read_file", arguments: { path: "notes.txt" } }] },
        { toolCalls: [{ name: "read_file", arguments: { path: "extra.txt" } }] },
        {
          toolCalls: [
            {
              name: "accept_result",
              arguments: { feedback: "VERDICT-ROOT both files are there", verification: ["read notes.txt", "read extra.txt"] },
            },
          ],
        },
      ],
    },
  });
  const traceFile = path.join(dir, "faux-trace.jsonl");
  const daemon = await startDaemonProcess({
    env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: traceFile },
  });
  t.after(() => daemon.stop());

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Write notes.txt and extra.txt using Subagents.",
    model: "faux/m1",
    workflow: "multi-task",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, `launch: ${JSON.stringify(launched.body)}`);
  const session = sessionOf(launched.body);
  assert.equal(session.workflow, "multi-task");
  assert.equal(session.status, "orchestrator_working");
  assert.deepEqual(session.subagents, []);
  assert.deepEqual(
    session.agents.map((agent) => `${agent.slot}:${agent.role}:${agent.model}`),
    ["orchestrator:orchestrator:faux/m1", "reviewer:reviewer:faux/m1"],
  );

  const finished = await waitForStatus(daemon, session.id, ["completed", "failed"], 240_000);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);

  // The Subagent tree: sa-1 and sa-2 children of the Session's orchestrator,
  // sa-2-1 a child of sa-2. Reports, verdicts, Checkpoints and integration.
  assert.deepEqual(
    finished.subagents.map((subagent) => `${subagent.id}<-${subagent.parent ?? "root"}:${subagent.workflow}:d${subagent.depth}`),
    ["sa-1<-root:one-shot:d1", "sa-2<-root:multi-task:d1", "sa-2-1<-sa-2:one-shot:d2"],
  );
  const sa1 = subagentOf(finished, "sa-1");
  assert.equal(sa1.status, "completed");
  assert.equal(sa1.tier, null);
  assert.equal(sa1.error, null);
  assert.equal(sa1.result?.report, "Wrote /sandbox/notes.txt with one line.");
  assert.equal(sa1.result?.summary, "Wrote notes.txt");
  assert.deepEqual(sa1.result?.artifacts, ["notes.txt"]);
  assert.equal(sa1.verdict, "VERDICT-SA1 notes.txt has one line");
  assert.equal(sa1.integration, "applied");
  assert.deepEqual(sa1.conflictPaths, []);
  assert.equal(sa1.checkpoints.length, 1, "the one-shot child froze one Checkpoint");
  assert.match(sa1.brief, /notes\.txt/);
  assert.deepEqual(
    sa1.agents.map((agent) => `${agent.slot}:${agent.role}:${agent.model}:${agent.status}`),
    ["sa-1.worker:worker:faux/m1:done", "sa-1.reviewer:reviewer:faux/m1:done"],
  );
  assert.deepEqual(
    sa1.bindings.map((binding) => `${binding.slot}=${binding.definition}`),
    ["worker=worker", "reviewer=reviewer"],
  );

  const sa2 = subagentOf(finished, "sa-2");
  assert.equal(sa2.status, "completed");
  assert.equal(sa2.workflow, "multi-task");
  assert.equal(sa2.result?.summary, "extra.txt written");
  assert.equal(sa2.verdict, "VERDICT-SA2 extra.txt is there");
  assert.equal(sa2.error, null);
  assert.deepEqual(
    sa2.agents.map((agent) => `${agent.slot}:${agent.role}:${agent.status}`),
    ["sa-2.orchestrator:orchestrator:done", "sa-2.reviewer:reviewer:done"],
  );
  assert.deepEqual(sa2.bindings.map((binding) => binding.slot), ["orchestrator", "reviewer"]);

  const sa21 = subagentOf(finished, "sa-2-1");
  assert.equal(sa21.status, "completed");
  assert.equal(sa21.parent, "sa-2");
  assert.equal(sa21.depth, 2);
  assert.equal(sa21.result?.report, "Wrote /sandbox/extra.txt.");
  assert.equal(sa21.verdict, "VERDICT-SA21 extra.txt is there");
  assert.equal(sa21.integration, "applied");
  assert.equal(sa21.checkpoints.length, 1);
  assert.deepEqual(
    sa21.agents.map((agent) => `${agent.slot}:${agent.role}:${agent.status}`),
    ["sa-2-1.worker:worker:done", "sa-2-1.reviewer:reviewer:done"],
  );

  // Every Agent has its own transcript under its own Agent id; every reviewer
  // is a fresh Agent instance with its own id and its own accepted verdict.
  const agentKeys = ["orchestrator", "reviewer", "sa-1.worker", "sa-1.reviewer", "sa-2.orchestrator", "sa-2.reviewer", "sa-2-1.worker", "sa-2-1.reviewer"];
  const transcripts = new Map<string, TranscriptEntry[]>();
  for (const key of agentKeys) {
    const entries = await transcriptOf(daemon, session.id, key);
    assert.ok(entries.length > 0, `the transcript of ${key} has entries`);
    assert.ok(entries.every((entry) => entry.slot === key), `every ${key} entry carries its Agent id`);
    transcripts.set(key, entries);
  }
  const reviewerIds = new Set<string>();
  for (const subagent of finished.subagents) {
    const reviewer = subagent.agents.find((agent) => agent.role === "reviewer");
    assert.ok(reviewer !== undefined, `${subagent.id} has its own reviewer`);
    assert.equal(reviewer.slot, `${subagent.id}.reviewer`);
    reviewerIds.add(reviewer.id);
  }
  reviewerIds.add(finished.agents.find((agent) => agent.slot === "reviewer")?.id ?? "");
  assert.equal(reviewerIds.size, 4, "four distinct reviewers: root, sa-1, sa-2 and sa-2-1");
  for (const key of ["sa-1.reviewer", "sa-2.reviewer", "sa-2-1.reviewer", "reviewer"]) {
    const entries = transcripts.get(key) as TranscriptEntry[];
    assert.equal(entries[0]?.source, "system-prompt");
    assert.match(textOf(entries[0] as TranscriptEntry), /You are the reviewer Agent of a Session/);
    const accepted = toolResults(entries, "accept_result").filter(
      (entry) => (entry.message as { isError?: boolean }).isError !== true,
    );
    assert.equal(accepted.length, 1, `${key} accepted exactly once`);
  }
  // Each nested Agent has its own directory, and the Agent rows' ids are
  // distinct from the top-level Slots'.
  for (const key of agentKeys) {
    assert.ok(fs.existsSync(path.join(daemon.home, "sessions", session.id, "agents", key, "transcript.jsonl")));
  }

  // The parent reviewer sees only the children's reports and verdicts: the
  // sentinel lives in the child workers' own transcripts and nowhere else.
  for (const key of ["sa-1.worker", "sa-2-1.worker"]) {
    assert.ok(transcriptText(transcripts.get(key) as TranscriptEntry[]).includes(SENTINEL), `${key} has the sentinel`);
  }
  for (const key of ["orchestrator", "reviewer", "sa-2.orchestrator", "sa-2.reviewer"]) {
    assert.equal(
      transcriptText(transcripts.get(key) as TranscriptEntry[]).includes(SENTINEL),
      false,
      `${key} must never see the child workers' internal text`,
    );
  }
  const rootReviewerTrace = readTrace(traceFile).filter((line) => line.slot === "reviewer");
  assert.ok(rootReviewerTrace.length >= 2, "the root reviewer made its requests");
  assert.equal(
    JSON.stringify(rootReviewerTrace).includes(SENTINEL),
    false,
    "the sentinel never reached the parent reviewer's model context",
  );
  // ... and it does see each child's report and verdict, beside its prompt.
  const rootReviewOpening = (transcripts.get("reviewer") as TranscriptEntry[]).find(
    (entry) => entry.role === "user" && entry.purpose === "review",
  );
  assert.ok(rootReviewOpening !== undefined, "the reviewer was opened by the Factory");
  const openingText = textOf(rootReviewOpening);
  assert.match(openingText, /Write notes\.txt and extra\.txt using Subagents\./);
  assert.match(openingText, /Wrote \/sandbox\/notes\.txt with one line\./);
  assert.match(openingText, /VERDICT-SA1 notes\.txt has one line/);
  assert.match(openingText, /The nested Subagent wrote \/sandbox\/extra\.txt\./);
  assert.match(openingText, /VERDICT-SA2 extra\.txt is there/);
  assert.match(openingText, /sa-1 \(one-shot, depth 1\): completed/);
  assert.match(openingText, /sa-2 \(multi-task, depth 1\): completed/);
  // The root reviewer sees its own children (sa-1 and sa-2) and nothing of a
  // grandchild: sa-2-1's report and verdict belong to sa-2's reviewer.
  assert.equal(openingText.includes("VERDICT-SA21"), false, "a grandchild's verdict is not in the root reviewer's prompt");
  assert.equal(
    openingText.includes("Wrote /sandbox/extra.txt."),
    false,
    "a grandchild's report is not in the root reviewer's prompt",
  );
  // The nested multi-task child's own reviewer did see its child (sa-2-1).
  const sa2ReviewOpening = (transcripts.get("sa-2.reviewer") as TranscriptEntry[]).find(
    (entry) => entry.role === "user" && entry.purpose === "review",
  );
  assert.ok(sa2ReviewOpening !== undefined);
  const sa2ReviewText = textOf(sa2ReviewOpening);
  assert.match(sa2ReviewText, /Nested: have a Subagent write \/sandbox\/extra\.txt containing extra\./);
  assert.match(sa2ReviewText, /Wrote \/sandbox\/extra\.txt\./);
  assert.match(sa2ReviewText, /VERDICT-SA21 extra\.txt is there/);
  assert.equal(sa2ReviewText.includes(SENTINEL), false);

  // The orchestrator got each Subagent's outcome back on its next turn, and
  // its read-only view of the Sandbox showed the integrated results.
  const orchestratorOpenings = (transcripts.get("orchestrator") as TranscriptEntry[]).filter(
    (entry) => entry.role === "user" && entry.source === "factory",
  );
  assert.deepEqual(
    orchestratorOpenings.map((entry) => entry.purpose),
    ["task", "subagent-result", "subagent-result"],
  );
  assert.match(textOf(orchestratorOpenings[1] as TranscriptEntry), /Subagent sa-1 is over \(completed\)/);
  assert.match(textOf(orchestratorOpenings[1] as TranscriptEntry), /VERDICT-SA1 notes\.txt has one line/);
  assert.match(textOf(orchestratorOpenings[1] as TranscriptEntry), /Integration: applied/);
  assert.match(textOf(orchestratorOpenings[2] as TranscriptEntry), /Subagent sa-2 is over \(completed\)/);
  // The orchestrator's read-only view showed the child's integrated result:
  // its read_file after the child's acceptance returned notes.txt's content.
  const orchestratorReads = toolResults(transcripts.get("orchestrator") as TranscriptEntry[], "read_file").filter(
    (entry) => (entry.message as { isError?: boolean }).isError !== true,
  );
  assert.equal(orchestratorReads.length, 1, "the orchestrator read the integrated child result once");
  assert.match(textOf(orchestratorReads[0] as TranscriptEntry), /one/);

  // The reviewer inspected the integrated Sandbox: both children's files are
  // there in its read-only view.
  const rootReads = toolResults(transcripts.get("reviewer") as TranscriptEntry[], "read_file").filter(
    (entry) => (entry.message as { isError?: boolean }).isError !== true,
  );
  assert.equal(rootReads.length, 2);
  assert.match(textOf(rootReads[0] as TranscriptEntry), /one/);
  assert.match(textOf(rootReads[1] as TranscriptEntry), /extra/);

  // Every nested Agent's model requests are its own usage rows, rolled up per
  // Agent (ticket 13) under its Agent id.
  const usage = await getJson(`${daemon.url}/api/usage`, daemon.token);
  assert.equal(usage.status, 200);
  const usageAgents = (usage.body as { byAgent: Array<{ sessionId: string; slot: string; requests: number }> }).byAgent.filter(
    (row) => row.sessionId === session.id,
  );
  const usedSlots = usageAgents.filter((row) => row.requests > 0).map((row) => row.slot);
  for (const slot of ["orchestrator", "reviewer", "sa-1.worker", "sa-1.reviewer", "sa-2.orchestrator", "sa-2-1.worker", "sa-2-1.reviewer"]) {
    assert.ok(usedSlots.includes(slot), `usage rows exist for ${slot}: ${usedSlots.join(", ")}`);
  }

  // Results were integrated fast-forward, then flattened: the completed
  // Session's Sandbox is one Layer holding both children's files.
  assert.equal(sandboxStack(daemon.home, session.id).length, 1, "the completed Session's stack is one flattened Layer");
  assert.equal(readFlattenedFile(daemon.home, session.id, "notes.txt"), "one\n");
  assert.equal(readFlattenedFile(daemon.home, session.id, "extra.txt"), "extra\n");
  const state = readStoreState(daemon.home, session.id) as { layers?: Record<string, { kind?: string }> };
  assert.equal(
    Object.values(state.layers ?? {}).filter((layer) => layer.kind === "checkpoint").length,
    0,
    "the Checkpoints were integrated and flattened",
  );

  await waitFor("the Session's Containers to be gone", async () =>
    (await containersWithLabel(`pat-a-mat.session=${session.id}`)).length === 0 ? true : null,
  );
});

test("the orchestrator is read-only: it reads the Sandbox, and neither write_file nor bash can change it, whatever its definition allows", async (t) => {
  const dir = tempDir(t, "pat-a-mat-multi-ro-");
  const roots = path.join(dir, "roots");
  const project = path.join(roots, "project");
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, "seed.txt"), "hello from the host\n");

  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      orchestrator: [
        // A custom orchestrator definition allows write_file and bash; the
        // read-only view must refuse the write both ways.
        { toolCalls: [{ name: "write_file", arguments: { path: "hack.txt", content: "nope\n" } }] },
        { toolCalls: [{ name: "bash", arguments: { command: "echo hi > /sandbox/shell.txt" } }] },
        { toolCalls: [{ name: "read_file", arguments: { path: "seed.txt" } }] },
        {
          toolCalls: [
            {
              name: "submit_result",
              arguments: {
                summary: "Read the seed, could not write",
                report: "Read seed.txt; write_file and bash were refused by the read-only Sandbox.",
              },
            },
          ],
        },
      ],
      reviewer: [
        { toolCalls: [{ name: "read_file", arguments: { path: "seed.txt" } }] },
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "read-only held" } }] },
      ],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());

  const settings = await putJson(`${daemon.url}/api/settings`, daemon.token, { importRoots: [roots] });
  assert.equal(settings.status, 200, `settings: ${JSON.stringify(settings.body)}`);
  const definition = await postJson(`${daemon.url}/api/agent-definitions`, daemon.token, {
    id: "writer-orchestrator",
    name: "Writer Orchestrator",
    role: "orchestrator",
    allowedTools: ["bash", "list_dir", "read_file", "write_file", "edit_file", "grep"],
    body: "You are a test orchestrator with every generic tool, in a read-only Sandbox.",
  });
  assert.equal(definition.status, 201, `definition: ${JSON.stringify(definition.body)}`);

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Read the seed file; do not change anything.",
    model: "faux/m1",
    workflow: "multi-task",
    bindings: {
      orchestrator: { definition: "writer-orchestrator" },
      reviewer: { definition: "reviewer" },
    },
    source: { kind: "host-path", path: project },
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, `launch: ${JSON.stringify(launched.body)}`);
  const session = sessionOf(launched.body);
  const finished = await waitForStatus(daemon, session.id, ["completed", "failed"], 240_000);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);

  const entries = await transcriptOf(daemon, session.id, "orchestrator");
  // The orchestrator's system prompt is the custom definition's: the whole
  // generic tool set was offered, so the read-only mount is what refused it.
  const offeredTools = JSON.stringify(entries[0]?.message);
  for (const tool of ["write_file", "bash", "edit_file"]) {
    assert.ok(offeredTools.includes(`"${tool}"`) || offeredTools.includes(tool), `the ${tool} tool was declared`);
  }
  const write = toolResults(entries, "write_file")[0];
  assert.ok(write !== undefined, "the write_file call has a result");
  assert.equal((write.message as { isError?: boolean }).isError, true, "write_file failed");
  assert.match(textOf(write), /Read-only file system/);
  const shell = toolResults(entries, "bash")[0];
  assert.ok(shell !== undefined, "the bash call has a result");
  assert.match(textOf(shell), /command failed/);
  assert.match(textOf(shell), /Read-only file system/);
  const read = toolResults(entries, "read_file")[0];
  assert.ok(read !== undefined);
  assert.notEqual((read.message as { isError?: boolean }).isError, true, "reading the Sandbox works");
  assert.match(textOf(read), /hello from the host/);
  // The orchestrator's own view was a throw-away read-only view: nothing it
  // tried entered the Sandbox, and the Session completed with only the seed.
  assert.equal(readFlattenedFile(daemon.home, session.id, "seed.txt"), "hello from the host\n");
  assert.equal(flattenedHas(daemon.home, session.id, "hack.txt"), false, "the refused write_file changed nothing");
  assert.equal(flattenedHas(daemon.home, session.id, "shell.txt"), false, "the refused bash write changed nothing");
  assert.equal(
    fs.existsSync(path.join(sandboxRoot(daemon.home, session.id), "overlays", "orchestrator-readonly")),
    false,
    "the read-only view was discarded with its phase",
  );
});

test("a Subagent that fails does not fail the Session: the orchestrator is told why and the tree records it", async (t) => {
  const dir = tempDir(t, "pat-a-mat-multi-fail-");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      orchestrator: [
        {
          toolCalls: [
            { name: "propose_subagent", arguments: { subagents: [{ workflow: "one-shot", brief: "This child will never call a control tool." }] } },
          ],
        },
        {
          toolCalls: [
            {
              name: "submit_result",
              arguments: {
                summary: "Carried on after the child failed",
                report: "The one-shot child failed; the Session continues and reports it.",
              },
            },
          ],
        },
      ],
      "sa-1.worker": [
        // One write, then it only ends its turns: a Subagent that is stuck
        // fails, and its parent decides what to do about it.
        { toolCalls: [{ name: "write_file", arguments: { path: "partial.txt", content: "half\n" } }] },
        ...Array.from({ length: MAX_NUDGES + 2 }, () => ({ text: "I think it is fine." })),
      ],
      "sa-1.reviewer": [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "never reached" } }] }],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "accepted after the child failed" } }] }],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Run a child that fails, then report.",
    model: "faux/m1",
    workflow: "multi-task",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, `launch: ${JSON.stringify(launched.body)}`);
  const session = sessionOf(launched.body);
  const finished = await waitForStatus(daemon, session.id, ["completed", "failed"], 240_000);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);

  const sa1 = subagentOf(finished, "sa-1");
  assert.equal(sa1.status, "failed");
  assert.equal(sa1.result, null);
  assert.equal(sa1.verdict, null);
  assert.equal(sa1.integration, "none");
  assert.match(sa1.error ?? "", /control tool/);
  assert.deepEqual(
    sa1.agents.map((agent) => `${agent.slot}:${agent.status}`),
    ["sa-1.worker:failed", "sa-1.reviewer:failed"],
  );

  // The orchestrator was told the child failed and why, and carried on.
  const entries = await transcriptOf(daemon, session.id, "orchestrator");
  const outcomeOpening = entries.find((entry) => entry.role === "user" && entry.purpose === "subagent-result");
  assert.ok(outcomeOpening !== undefined);
  const text = textOf(outcomeOpening);
  assert.match(text, /## Subagent sa-1 is over \(failed\)/);
  assert.match(text, /Why it did not complete: /);
  // The child's half-written file stayed in its discarded Overlay: it was
  // never accepted, so nothing was integrated.
  assert.equal(sandboxStack(daemon.home, session.id).length, 1, "the completed Session's stack is one flattened Layer");
  assert.equal(flattenedHas(daemon.home, session.id, "partial.txt"), false, "the failed child's work was never integrated");
});

/** The transcript lines of one Agent, read from the data directory's JSONL. */
function transcriptLines(home: string, sessionId: string, agentKey: string): TranscriptEntry[] {
  const file = path.join(home, "sessions", sessionId, "agents", agentKey, "transcript.jsonl");
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as TranscriptEntry);
}

test("a daemon killed with SIGKILL in the middle of a Subagent resumes the child once and the parent carries on", async (t) => {
  const dir = tempDir(t, "pat-a-mat-multi-crash-");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-multi-crash-home-"));
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      orchestrator: [
        {
          toolCalls: [
            { name: "propose_subagent", arguments: { subagents: [{ workflow: "one-shot", brief: "a child that crashes in review" }] } },
          ],
        },
        {
          toolCalls: [
            { name: "submit_result", arguments: { summary: "parent done", report: "Done after the recovered child." } },
          ],
        },
      ],
      "sa-1.worker": [
        { toolCalls: [{ name: "submit_result", arguments: { summary: "child work", report: "The child's report." } }] },
      ],
      // The child's reviewer is mid-turn when the daemon is killed; both turns
      // make the same call, so whichever turn the resumed Agent lands on fits.
      "sa-1.reviewer": [
        { text: "checking slowly", toolCalls: [{ name: "accept_result", arguments: { feedback: "child verdict" } }], delayMs: 1500 },
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "child verdict" } }] },
      ],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "root ok" } }] }],
    },
  });
  const env = { PAT_A_MAT_FAUX_SCRIPT: scriptFile };
  let daemon: Awaited<ReturnType<typeof startDaemonProcess>> | null = null;
  t.after(async () => {
    await daemon?.stop();
    removeTestHome(home);
  });
  daemon = await startDaemonProcess({ home, env });

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Run a multi-task Session with a child that is interrupted in review.",
    model: "faux/m1",
    workflow: "multi-task",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, `launch: ${JSON.stringify(launched.body)}`);
  const session = sessionOf(launched.body);

  // Wait until the child is in its reviewer's phase: its Checkpoint is frozen
  // and the reviewer's slow turn is in flight.
  const live = daemon;
  const midChild = await waitFor(
    "the Subagent sa-1 to reach its reviewer's phase",
    async () => {
      const response = await fetch(`${live.url}/api/sessions/${session.id}`, {
        headers: { Authorization: `Bearer ${live.token}` },
      });
      const body = sessionOf(await response.json());
      if (body.status === "failed") throw new Error(`the Session failed: ${body.error ?? ""}`);
      return body.subagents[0]?.status === "reviewer_reviewing" ? body : null;
    },
    { timeoutMs: 120_000, intervalMs: 20 },
  );
  const sa1Before = midChild.subagents[0];
  assert.ok(sa1Before !== undefined);
  assert.equal(sa1Before.id, "sa-1");
  assert.equal(sa1Before.checkpoints.length, 1, "the child's Checkpoint was frozen before the crash");
  assert.deepEqual(sa1Before.agents.map((agent) => `${agent.slot}:${agent.id}`), [
    `sa-1.worker:${sa1Before.agents[0]?.id ?? ""}`,
    `sa-1.reviewer:${sa1Before.agents[1]?.id ?? ""}`,
  ]);
  await live.crash();

  // A fresh daemon on the same data directory picks the Session and its
  // Subagent up.
  const restarted = await startDaemonProcess({ home, env });
  daemon = restarted;
  const finished = await waitForStatus(restarted, session.id, ["completed", "failed"], 240_000);
  assert.equal(finished.status, "completed", `the recovered Session failed: ${finished.error ?? ""}`);
  assert.equal(finished.subagents.length, 1, "the replay did not spawn a second Subagent");
  const sa1 = finished.subagents[0] as Subagent;
  assert.equal(sa1.id, "sa-1");
  assert.equal(sa1.status, "completed");
  assert.equal(sa1.result?.report, "The child's report.");
  assert.equal(sa1.verdict, "child verdict");
  assert.equal(sa1.integration, "applied");
  assert.deepEqual(sa1.checkpoints, sa1Before.checkpoints, "the same Checkpoint, frozen once");
  assert.deepEqual(
    sa1.agents.map((agent) => `${agent.slot}:${agent.id}`),
    sa1Before.agents.map((agent) => `${agent.slot}:${agent.id}`),
    "the nested Agent rows kept their ids across the restart",
  );

  // No transcript turn was repeated: the child worker submitted once, its
  // reviewer accepted once, the orchestrator proposed and submitted once each
  // and the root reviewer accepted once.
  const assistantCount = (key: string): number =>
    transcriptLines(restarted.home, session.id, key).filter((entry) => entry.role === "assistant").length;
  const acceptedCount = (key: string, tool: string): number =>
    transcriptLines(restarted.home, session.id, key).filter((entry) => {
      const message = entry.message as { toolName?: string; isError?: boolean };
      return entry.role === "toolResult" && message.toolName === tool && message.isError !== true;
    }).length;
  assert.equal(assistantCount("sa-1.worker"), 1);
  assert.equal(acceptedCount("sa-1.worker", "submit_result"), 1);
  assert.equal(acceptedCount("sa-1.reviewer", "accept_result"), 1);
  assert.equal(assistantCount("orchestrator"), 2);
  assert.equal(assistantCount("reviewer"), 1);
  assert.equal(sandboxStack(restarted.home, session.id).length, 1, "the completed Session's stack is one flattened Layer");
  await waitFor("the Session's Containers to be gone", async () =>
    (await containersWithLabel(`pat-a-mat.session=${session.id}`)).length === 0 ? true : null,
  );
});

test("a crafted Agent id in the transcript and message routes is refused and never becomes a path", async (t) => {
  const dir = tempDir(t, "pat-a-mat-agent-id-");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      orchestrator: [{ toolCalls: [{ name: "submit_result", arguments: { summary: "s", report: "r" } }] }],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "ok" } }] }],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());
  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Quick Session for the Agent id check.",
    model: "faux/m1",
    workflow: "multi-task",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);

  // A bare `..` is normalised away by the HTTP client before it is sent, so
  // it lands on no route at all (404); every other crafted id reaches the
  // handler and is refused as `400 invalid_request`.
  for (const crafted of ["..%2Fetc", "sa-1%2Fworker", "a..b", ".hidden", "with%20space", "x%5Cy"]) {
    const transcript = await getJson(
      `${daemon.url}/api/sessions/${session.id}/agents/${crafted}/transcript`,
      daemon.token,
    );
    assert.equal(transcript.status, 400, `transcript of ${crafted}: ${JSON.stringify(transcript.body)}`);
    assert.equal((transcript.body as { error?: { code?: string } }).error?.code, "invalid_request");
    const message = await postJson(
      `${daemon.url}/api/sessions/${session.id}/agents/${crafted}/messages`,
      daemon.token,
      { text: "hi" },
    );
    assert.equal(message.status, 400, `message to ${crafted}: ${JSON.stringify(message.body)}`);
    assert.equal((message.body as { error?: { code?: string } }).error?.code, "invalid_request");
  }
  const dotdot = await getJson(`${daemon.url}/api/sessions/${session.id}/agents/../transcript`, daemon.token);
  assert.ok([400, 404].includes(dotdot.status), "a bare `..` is refused too");
  // An unknown but well-formed Agent id is a plain 404.
  const missing = await getJson(`${daemon.url}/api/sessions/${session.id}/agents/sa-9.worker/transcript`, daemon.token);
  assert.equal(missing.status, 404);
});
