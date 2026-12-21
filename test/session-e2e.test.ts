/**
 * Seam 1: the daemon API, a real rootless Podman Container per Agent, and
 * scripted faux turns. Nothing here is mocked except the LLM.
 *
 * The main test walks a one-shot Session through the whole path: the worker
 * works in its Overlay in its Container, an illegal control tool gets a
 * correction, the reviewer inspects a fresh Review view of the worker's
 * Checkpoint (its writes there are discarded, its Notes persist across rounds),
 * its turn that ends without a control tool is nudged, it asks for changes,
 * the worker fixes and resubmits, the reviewer accepts, the Operator gives
 * Final approval, and the Session completes with a flattened Sandbox. It also
 * proves that no API key reaches a Container and that the worker cannot reach
 * the reviewer's Notes.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Value } from "typebox/value";

import {
  ApiError,
  Session as SessionSchema,
  TranscriptEntry,
  TranscriptPage,
  type Session,
} from "../src/schema.ts";
import { getJson, postJson, sendMethod, startDaemonProcess, waitFor, type DaemonHandle } from "./helpers/daemon.ts";
import { tinyPng } from "./helpers/png.ts";
import { containersWithLabel } from "./helpers/podman.ts";
import {
  flattenedHas,
  readFlattenedFile,
  reviewerNotesDir,
  sandboxStack,
  fuseMountsUnder,
} from "./helpers/sandbox.ts";

/** Sentinel credentials the daemon is started with; none may reach a Container. */
const SENTINELS: Record<string, string> = {
  OPENAI_API_KEY: "sk-sentinel-openai-0123456789",
  ANTHROPIC_API_KEY: "sk-ant-sentinel-0123456789",
  PAT_A_MAT_TOKEN: "pat_sentinel-factory-token-0123456789",
};

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeScript(dir: string, name: string, script: unknown): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(script, null, 2));
  return file;
}

/** Text blocks of a transcript entry's message. */
function textOf(entry: TranscriptEntry): string {
  const message = entry.message as { content?: unknown };
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .map((block: { type?: string; text?: string }) => (block.type === "text" && typeof block.text === "string" ? block.text : ""))
    .filter((text: string) => text !== "")
    .join("\n");
}

/** The whole transcript of one Agent, page by page, checking every page and entry against the schemas. */
async function transcriptOf(daemon: DaemonHandle, sessionId: string, slot: string): Promise<TranscriptEntry[]> {
  const entries: TranscriptEntry[] = [];
  let after = 0;
  for (;;) {
    const { status, body } = await getJson(
      `${daemon.url}/api/sessions/${sessionId}/agents/${slot}/transcript?after=${after}&limit=3`,
      daemon.token,
    );
    assert.equal(status, 200, `transcript page: ${JSON.stringify(body)}`);
    assert.ok(Value.Check(TranscriptPage, body), "the page matches the shared schema");
    const page = body as TranscriptPage;
    assert.ok(page.entries.length <= 3, "a page never exceeds its limit");
    for (const entry of page.entries) {
      assert.ok(Value.Check(TranscriptEntry, entry), `entry matches the shared schema: ${JSON.stringify(entry)}`);
    }
    entries.push(...page.entries);
    if (page.nextCursor === null) break;
    after = Number(page.nextCursor);
    assert.ok(after > 0, "the cursor advances");
  }
  assert.deepEqual(
    entries.map((entry) => entry.seq),
    entries.map((_, index) => index + 1),
    "the transcript is complete and gapless",
  );
  return entries;
}

/** Tool result entries for one tool, in order. */
function toolResults(entries: readonly TranscriptEntry[], toolName: string): TranscriptEntry[] {
  return entries.filter((entry) => entry.role === "toolResult" && (entry.message as { toolName?: string }).toolName === toolName);
}

function isErrorResult(entry: TranscriptEntry): boolean {
  return (entry.message as { isError?: boolean }).isError === true;
}

function sessionOf(body: unknown): Session {
  assert.ok(Value.Check(SessionSchema, body), `a Session body: ${JSON.stringify(body)}`);
  return body as Session;
}

async function waitForStatus(daemon: DaemonHandle, sessionId: string, statuses: string[]): Promise<Session> {
  return await waitFor(`Session ${sessionId} to be ${statuses.join(" or ")}`, async () => {
    const { status, body } = await getJson(`${daemon.url}/api/sessions/${sessionId}`, daemon.token);
    if (status !== 200) return null;
    const session = sessionOf(body);
    return statuses.includes(session.status) ? session : null;
  });
}

test("a one-shot Session runs end to end: tools in Containers, corrections, a nudge, review rounds and Final approval", async (t) => {
  const dir = tempDir(t, "pat-a-mat-e2e-");
  const png = tinyPng().toString("base64");

  const workerTurns = [
    // 1: write files, make an image in scratch, look at the working directory
    {
      text: "I will write the notes and a short plan, then look around.",
      toolCalls: [
        { name: "write_file", arguments: { path: "notes.txt", content: "hello\n" } },
        { name: "write_file", arguments: { path: "docs/plan.md", content: "line one\nline two\nline three\nline four\n" } },
        {
          name: "bash",
          arguments: {
            command: `mkdir -p /scratch && printf '%s' '${png}' | base64 -d > /scratch/shot.png && stat -c %s /scratch/shot.png`,
          },
        },
        { name: "bash", arguments: { command: "pwd" } },
      ],
    },
    // 2: the remembered cwd, a read range, a listing, a grep and an image
    {
      toolCalls: [
        { name: "bash", arguments: { command: "pwd", cwd: "docs" } },
        { name: "bash", arguments: { command: "pwd" } },
        { name: "read_file", arguments: { path: "docs/plan.md", offset: 2, limit: 2 } },
        { name: "list_dir", arguments: { path: "." } },
        { name: "grep", arguments: { pattern: "line t", path: "docs", glob: "*.md" } },
        { name: "read_image", arguments: { path: "/scratch/shot.png" } },
      ],
    },
    // 3: what the Container's environment is, and a look at the notes
    {
      toolCalls: [
        {
          name: "bash",
          arguments: { command: "env | sort; echo '--- main process ---'; tr '\\0' '\\n' < /proc/1/environ | sort" },
        },
        { name: "read_file", arguments: { path: "notes.txt" } },
      ],
    },
    // 4: an illegal control tool — the reviewer's accept_result
    { toolCalls: [{ name: "accept_result", arguments: { feedback: "looks fine to me", verification: [] } }] },
    // 5: submit, with `artifacts` arriving as a JSON string (the ported recovery)
    {
      text: "The notes are written. Submitting them.",
      toolCalls: [
        {
          name: "submit_result",
          arguments: {
            summary: "wrote notes.txt",
            report: "Wrote notes.txt and docs/plan.md in /sandbox and checked them with read_file and grep.",
            artifacts: '["notes.txt","docs/plan.md"]',
          },
        },
      ],
    },
    // 6: the reviewer asked for changes; fix the notes. The worker cannot
    // reach the reviewer's Notes, and the notes.txt it edits is still its own
    // "hello" (the reviewer's tampering in its Review view was discarded). A
    // turn's tool calls run in parallel (ticket 23), so the read-back of the
    // edited file is its own turn: a read beside its write would race it.
    {
      toolCalls: [
        { name: "edit_file", arguments: { path: "notes.txt", oldString: "hello", newString: "hello world" } },
        { name: "read_file", arguments: { path: "/notes/session-notes.txt" } },
      ],
    },
    {
      toolCalls: [{ name: "read_file", arguments: { path: "notes.txt" } }],
    },
    // 7: resubmit
    {
      toolCalls: [
        {
          name: "submit_result",
          arguments: {
            summary: "notes.txt now says hello world",
            report: "notes.txt reads 'hello world' now.",
            artifacts: ["notes.txt"],
          },
        },
      ],
    },
  ];

  const reviewerTurns = [
    // round 1: inspect the result
    {
      toolCalls: [
        { name: "read_file", arguments: { path: "notes.txt" } },
        { name: "list_dir", arguments: { path: "." } },
        { name: "grep", arguments: { pattern: "hello", path: "." } },
      ],
    },
    // The reviewer works in a fresh Review view: writes there succeed inside
    // the view (and vanish with it), its Notes persist across rounds and its
    // own /scratch is writable. The read-back of the file it wrote is its own
    // turn: a turn's tool calls run in parallel (ticket 23).
    {
      toolCalls: [
        { name: "write_file", arguments: { path: "sneaky.txt", content: "written in the Review view, discarded with it\n" } },
        { name: "write_file", arguments: { path: "notes.txt", content: "reviewer tampered with notes\n" } },
        { name: "bash", arguments: { command: "touch /sandbox/sneaky2; echo \"exit=$?\"" } },
        { name: "bash", arguments: { command: "echo 'round one note' > /notes/check.txt && cat /notes/check.txt" } },
        { name: "bash", arguments: { command: "echo reviewer note > /scratch/review.txt && cat /scratch/review.txt" } },
      ],
    },
    {
      toolCalls: [{ name: "read_file", arguments: { path: "notes.txt" } }],
    },
    // a turn that ends without a control tool: the Factory nudges
    { text: "Let me think about whether this is good enough." },
    // answer the nudge
    {
      toolCalls: [
        {
          name: "request_result_changes",
          arguments: {
            feedback: "notes.txt says only hello.",
            required: ["notes.txt must say hello world"],
          },
        },
      ],
    },
    // round 2: the fresh Review view shows the worker's fix and the Notes
    // kept from round 1; a control tool beside other calls is not allowed
    {
      toolCalls: [
        { name: "read_file", arguments: { path: "notes.txt" } },
        { name: "read_file", arguments: { path: "/notes/check.txt" } },
        { name: "accept_result", arguments: { feedback: "good", verification: ["read notes.txt"] } },
      ],
    },
    // retry the control tool on its own
    {
      toolCalls: [
        {
          name: "accept_result",
          arguments: { feedback: "notes.txt says hello world", verification: ["read notes.txt"] },
        },
      ],
    },
  ];

  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: { worker: workerTurns, reviewer: reviewerTurns },
  });
  const daemon = await startDaemonProcess({ env: { ...SENTINELS, PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Write notes.txt with a greeting, and a short plan in docs/plan.md.",
    model: "faux/m1",
  });
  assert.equal(launched.status, 201, `launch: ${JSON.stringify(launched.body)}`);
  const session = sessionOf(launched.body);
  assert.equal(session.status, "worker_working");
  assert.equal(session.workflow, "one-shot");
  assert.equal(session.autoApproveFinal, false);
  assert.deepEqual(
    session.agents.map((agent) => `${agent.slot}:${agent.role}`),
    ["worker:worker", "reviewer:reviewer"],
  );

  // The Session waits for Final approval after the reviewer accepts.
  const awaiting = await waitForStatus(daemon, session.id, ["awaiting_final_approval", "failed"]);
  assert.equal(awaiting.status, "awaiting_final_approval", `the Session failed: ${awaiting.error ?? ""}`);

  // Final approval through the API completes it.
  const approved = await postJson(`${daemon.url}/api/sessions/${session.id}/final-approval`, daemon.token, {});
  assert.equal(approved.status, 200, `Final approval: ${JSON.stringify(approved.body)}`);
  assert.equal(sessionOf(approved.body).status, "completed");

  const finished = await waitForStatus(daemon, session.id, ["completed"]);
  assert.equal(finished.status, "completed");
  assert.equal(finished.error, null);
  assert.deepEqual(
    finished.agents.map((agent) => `${agent.slot}:${agent.status}`),
    ["worker:done", "reviewer:done"],
  );

  // ---- the worker's transcript -------------------------------------------
  const worker = await transcriptOf(daemon, session.id, "worker");
  assert.equal(worker[0]?.role, "system");
  assert.equal(worker[0]?.source, "system-prompt");
  assert.match(textOf(worker[0] as TranscriptEntry), /You are the worker Agent/);
  assert.deepEqual(
    worker.filter((entry) => entry.role === "user").map((entry) => entry.purpose),
    ["task", "changes-requested"],
    "the Factory sent the task, then the reviewer's required changes",
  );
  assert.match(textOf(worker[1] as TranscriptEntry), /## Task\nWrite notes\.txt with a greeting/);

  const writes = toolResults(worker, "write_file");
  assert.equal(writes.length, 2);
  assert.deepEqual(
    writes.map((entry) => textOf(entry)),
    ["wrote notes.txt (6 bytes)", "wrote docs/plan.md (39 bytes)"],
  );
  const bashResults = toolResults(worker, "bash").map((entry) => textOf(entry).trim());
  assert.deepEqual(
    bashResults.slice(0, 4),
    ["69", "/sandbox", "/sandbox/docs", "/sandbox/docs"],
    "stat, pwd, the `cwd` parameter moving the shell, then the remembered cwd",
  );

  const reads = toolResults(worker, "read_file").map((entry) => textOf(entry));
  assert.ok(reads.includes("2\tline two\n3\tline three\n[lines 2-3 of 4; continue with offset=4]"), JSON.stringify(reads));
  assert.ok(reads.includes("1\thello"), "read_file numbers the lines of notes.txt");
  assert.ok(reads.includes("1\thello world"));
  const notesAttempt = toolResults(worker, "read_file").find((entry) => isErrorResult(entry)) as TranscriptEntry;
  assert.equal(isErrorResult(notesAttempt), true, "the worker cannot reach the reviewer's Notes");
  assert.match(textOf(notesAttempt), /path escapes the Container view: \/notes\/session-notes\.txt/);
  assert.equal(textOf(toolResults(worker, "list_dir")[0] as TranscriptEntry), "docs/\nnotes.txt");
  assert.equal(
    textOf(toolResults(worker, "grep")[0] as TranscriptEntry),
    "docs/plan.md:2:line two\ndocs/plan.md:3:line three",
  );
  assert.equal(textOf(toolResults(worker, "edit_file")[0] as TranscriptEntry), "edited notes.txt (1 replacement at line 1)");

  const image = toolResults(worker, "read_image")[0] as TranscriptEntry;
  assert.match(textOf(image), /^Image \/scratch\/shot\.png \(\d+ bytes, image\/png\)$/);
  const imageBlocks = (image.message as { content: Array<{ type: string; mimeType?: string; data?: string }> }).content;
  assert.equal(imageBlocks[0]?.type, "text");
  assert.deepEqual(
    imageBlocks.slice(1).map((block) => [block.type, block.mimeType]),
    [["image", "image/png"]],
    "read_image returns the image as an image block for the model",
  );
  assert.equal(imageBlocks[1]?.data, png, "the base64 image survives the round trip out of the Container");

  // The illegal control tool: a correction, no state change.
  const misuse = toolResults(worker, "accept_result")[0] as TranscriptEntry;
  assert.equal(isErrorResult(misuse), true);
  assert.match(textOf(misuse), /Correction: accept_result belongs to the reviewer Role; you are the worker\./);
  assert.match(textOf(misuse), /Nothing changed/);
  // Ticket 10 added the worker's skill proposal to the legal list.
  assert.match(textOf(misuse), /Legal control tools for you now: submit_result, propose_skill_install\./);

  // The ported JSON-argument recovery: `artifacts` arrived as a string and was repaired.
  const submissions = toolResults(worker, "submit_result");
  assert.equal(submissions.length, 2);
  assert.equal(isErrorResult(submissions[0] as TranscriptEntry), false, "submit_result accepted the stringified array");
  assert.match(textOf(submissions[0] as TranscriptEntry), /submitted to the reviewer/);

  // ---- the reviewer's transcript -----------------------------------------
  const reviewer = await transcriptOf(daemon, session.id, "reviewer");
  assert.equal(reviewer[0]?.role, "system");
  assert.match(textOf(reviewer[0] as TranscriptEntry), /You are the reviewer Agent/);
  assert.deepEqual(
    reviewer.filter((entry) => entry.role === "user").map((entry) => entry.purpose),
    ["review", "nudge", "review"],
    "the review request, the nudge, then the next round's review request",
  );
  assert.match(textOf(reviewer[1] as TranscriptEntry), /## Task \(what the Operator asked for\)/);
  assert.match(textOf(reviewer[1] as TranscriptEntry), /- Artifacts: notes\.txt, docs\/plan\.md/, "the recovered artifacts reach the reviewer");
  const nudge = reviewer.filter((entry) => entry.purpose === "nudge")[0] as TranscriptEntry;
  assert.match(textOf(nudge), /You ended your turn without calling a control tool/);
  assert.match(textOf(nudge), /Call exactly one control tool now: accept_result or request_result_changes/);

  // The reviewer works in a fresh Review view: its writes succeed inside that
  // view and are discarded with it; its Notes persist across rounds; its own
  // scratch is writable.
  const sneaky = toolResults(reviewer, "write_file")[0] as TranscriptEntry;
  assert.equal(isErrorResult(sneaky), false, "a reviewer can write inside its Review view");
  assert.match(textOf(sneaky), /wrote sneaky\.txt \(\d+ bytes\)/);
  const reviewerReads = toolResults(reviewer, "read_file").map((entry) => textOf(entry));
  assert.equal(reviewerReads[0], "1\thello", "round 1 sees the submitted notes.txt");
  assert.equal(reviewerReads[1], "1\treviewer tampered with notes", "the reviewer's write is visible in its own view");
  assert.equal(
    reviewerReads[2],
    "1\thello world",
    "round 2's fresh Review view shows the worker's fix, not round 1's tampering",
  );
  assert.equal(reviewerReads[3], "1\tround one note", "the reviewer's Notes persisted from round 1 to round 2");
  const reviewerBash = toolResults(reviewer, "bash").map((entry) => textOf(entry).trim());
  assert.ok(reviewerBash.includes("exit=0"), `touch in the Review view succeeds there: ${JSON.stringify(reviewerBash)}`);
  assert.ok(reviewerBash.includes("round one note"), "the reviewer wrote to and read from its Notes");
  assert.ok(reviewerBash.includes("reviewer note"), "the reviewer's own /scratch is writable");

  // A control tool beside other tool calls gets a correction; alone, it works.
  const accepts = toolResults(reviewer, "accept_result");
  assert.equal(accepts.length, 2, "the accept_result beside other tools, then the standalone one");
  assert.equal(isErrorResult(accepts[0] as TranscriptEntry), true);
  assert.match(
    textOf(accepts[0] as TranscriptEntry),
    /Correction: a control tool must be the only tool call in its turn, and this turn calls 3 tools\./,
  );
  assert.match(textOf(accepts[0] as TranscriptEntry), /Nothing changed/);
  assert.equal(isErrorResult(accepts[1] as TranscriptEntry), false);
  assert.match(textOf(accepts[1] as TranscriptEntry), /Result accepted/);

  // ---- no API key reaches a Container ------------------------------------
  const environment = bashResults.find((text) => text.includes("PATH=")) ?? "";
  assert.ok(environment !== "", "the worker dumped its Container environment");
  assert.match(environment, /HOME=\/scratch/);
  assert.match(environment, /--- main process ---/, "and the main process's environment too");
  for (const [name, value] of Object.entries(SENTINELS)) {
    const key = name === "PAT_A_MAT_TOKEN" ? "PAT_A_MAT_TOKEN" : name;
    assert.ok(!environment.includes(key), `${key} is not in the Container's environment`);
    assert.ok(!environment.includes(value), `the value of ${key} is not in the Container's environment`);
  }

  // ---- the Sandbox on disk: one flattened Layer the Session's Sandbox holds --
  // The worker's work is in the flattened Sandbox, flattened and with no full
  // copies; the reviewer's writes to its Review view never landed and its
  // Notes are gone after acceptance.
  const stack = sandboxStack(daemon.home, session.id);
  assert.equal(stack.length, 1, `the completed Sandbox is one flattened Layer (got ${JSON.stringify(stack)})`);
  assert.equal(readFlattenedFile(daemon.home, session.id, "notes.txt"), "hello world\n");
  assert.equal(
    readFlattenedFile(daemon.home, session.id, "docs/plan.md"),
    "line one\nline two\nline three\nline four\n",
  );
  assert.equal(flattenedHas(daemon.home, session.id, "sneaky.txt"), false, "the reviewer's write never landed");
  assert.equal(flattenedHas(daemon.home, session.id, "sneaky2"), false);
  assert.equal(flattenedHas(daemon.home, session.id, "notes"), false, "the Notes are not part of the Sandbox");
  assert.equal(
    fs.existsSync(reviewerNotesDir(daemon.home, session.id)),
    false,
    "the reviewer's Notes were deleted when the worker was accepted",
  );
  assert.deepEqual(fuseMountsUnder(daemon.home), [], "no view mount is left after the Session completed");
  assert.equal(
    fs.readFileSync(path.join(daemon.home, "sessions", session.id, "agents", "reviewer", "scratch", "review.txt"), "utf8"),
    "reviewer note\n",
  );

  // ---- transcripts hold no secrets, and the Containers are gone -----------
  for (const slot of ["worker", "reviewer"]) {
    const file = path.join(daemon.home, "sessions", session.id, "agents", slot, "transcript.jsonl");
    const text = fs.readFileSync(file, "utf8");
    assert.equal(text.trimEnd().split("\n").length, (slot === "worker" ? worker : reviewer).length, "one line per entry");
    for (const [name, value] of Object.entries(SENTINELS)) {
      assert.ok(!text.includes(value), `the ${slot} transcript holds no ${name} value`);
      assert.ok(!text.includes(name), `the ${slot} transcript does not even name ${name}`);
    }
  }
  assert.deepEqual(await containersWithLabel(`pat-a-mat.session=${session.id}`), [], "the Containers were removed");
});

test("the autoApproveFinal launch flag completes a Session without waiting for Final approval", async (t) => {
  const dir = tempDir(t, "pat-a-mat-e2e-");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        {
          toolCalls: [
            { name: "submit_result", arguments: { summary: "nothing to do", report: "The task needed no work." } },
          ],
        },
      ],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "agreed, nothing to do" } }] }],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Do nothing at all.",
    model: "faux/m1",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  assert.equal(session.autoApproveFinal, true);

  const finished = await waitForStatus(daemon, session.id, ["completed", "failed", "awaiting_final_approval"]);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);
  assert.equal(finished.status === "completed" && finished.agents.every((agent) => agent.status === "done"), true);
  assert.deepEqual(await containersWithLabel(`pat-a-mat.session=${session.id}`), []);

  // A completed Session cannot be approved again.
  const again = await postJson(`${daemon.url}/api/sessions/${session.id}/final-approval`, daemon.token, {});
  assert.equal(again.status, 409);
  assert.equal((again.body as { error: { code: string } }).error.code, "invalid_state");
});

test("a Session fails with a clear error when its Agent never hands over, or the script runs out", async (t) => {
  const dir = tempDir(t, "pat-a-mat-e2e-");
  const scriptFile = writeScript(dir, "faux-script.json", { agents: { worker: [], reviewer: [] } });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());

  // Four turns that never call a control tool: nudged three times, then failed.
  writeScript(dir, "faux-script.json", {
    agents: {
      worker: ["one", "two", "three", "four", "five"],
      reviewer: ["unused"],
    },
  });
  const stuck = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Never hand over.",
    model: "faux/m1",
  });
  assert.equal(stuck.status, 201);
  const stuckSession = await waitForStatus(daemon, sessionOf(stuck.body).id, ["failed", "completed"]);
  assert.equal(stuckSession.status, "failed");
  assert.match(stuckSession.error ?? "", /worker ended 4 turns without calling a control tool/);
  assert.match(stuckSession.error ?? "", /legal control tools: submit_result/);
  const stuckTranscript = await transcriptOf(daemon, stuckSession.id, "worker");
  assert.equal(stuckTranscript.filter((entry) => entry.purpose === "nudge").length, 3, "three nudges were injected");
  assert.equal(stuckTranscript.filter((entry) => entry.role === "assistant").length, 4, "and four turns answered");
  const nudge = stuckTranscript.filter((entry) => entry.purpose === "nudge")[0] as TranscriptEntry;
  assert.match(textOf(nudge), /state: worker_working/);

  // A failed Session cannot be approved.
  const approveFailed = await postJson(`${daemon.url}/api/sessions/${stuckSession.id}/final-approval`, daemon.token, {});
  assert.equal(approveFailed.status, 409);
  assert.equal((approveFailed.body as { error: { code: string } }).error.code, "invalid_state");
  await waitFor("the Containers of a failed Session to be removed", async () => {
    const left = await containersWithLabel(`pat-a-mat.session=${stuckSession.id}`);
    return left.length === 0 ? true : null;
  });

  // A script that runs out of turns fails the Session with the faux provider's message.
  writeScript(dir, "faux-script.json", { agents: { worker: ["only one turn"], reviewer: ["unused"] } });
  const exhausted = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Run out of turns.",
    model: "faux/m1",
  });
  assert.equal(exhausted.status, 201);
  const exhaustedSession = await waitForStatus(daemon, sessionOf(exhausted.body).id, ["failed", "completed"]);
  assert.equal(exhaustedSession.status, "failed");
  assert.match(exhaustedSession.error ?? "", /No more faux responses queued/);
});

test("the REST API rejects invalid requests, unknown ids and wrong methods", async (t) => {
  const daemon = await startDaemonProcess();
  t.after(() => daemon.stop());

  interface Failure {
    status: number;
    code: string;
    message: string;
  }
  async function expectFailure(
    response: { status: number; body: unknown },
    status: number,
    code: string,
  ): Promise<Failure> {
    assert.equal(response.status, status, `expected ${status} ${code}: ${JSON.stringify(response.body)}`);
    const body = response.body as { error?: { code?: string; message?: string } };
    assert.equal(body.error?.code, code, `the error code: ${JSON.stringify(response.body)}`);
    assert.ok(Value.Check(ApiError, response.body), "every failure uses the ApiError body");
    return { status, code: body.error?.code ?? "", message: body.error?.message ?? "" };
  }

  // Auth first: no token at all.
  await expectFailure(await postJson(`${daemon.url}/api/sessions`, undefined, { prompt: "x", model: "faux/m1" }), 401, "unauthorized");

  // The body is not JSON.
  await expectFailure(await postJson(`${daemon.url}/api/sessions`, daemon.token, "{ not json"), 400, "invalid_json");
  // The body does not match LaunchSessionRequest.
  const missing = await expectFailure(await postJson(`${daemon.url}/api/sessions`, daemon.token, {}), 400, "invalid_request");
  assert.match(missing.message, /prompt/);
  await expectFailure(await postJson(`${daemon.url}/api/sessions`, daemon.token, { prompt: "", model: "faux/m1" }), 400, "invalid_request");
  await expectFailure(await postJson(`${daemon.url}/api/sessions`, daemon.token, { prompt: "x", model: "" }), 400, "invalid_request");
  await expectFailure(
    await postJson(`${daemon.url}/api/sessions`, daemon.token, { prompt: "x", model: "faux/m1", extra: true }),
    400,
    "invalid_request",
  );
  await expectFailure(
    await postJson(`${daemon.url}/api/sessions`, daemon.token, { prompt: "x", model: "faux/m1", workflow: "planned" }),
    400,
    "invalid_request",
  );

  // The model string: a Provider that is not configured is refused before any
  // request could be made (ticket 05 replaced "this build has no Providers"),
  // and the faux Provider needs a script.
  const other = await expectFailure(
    await postJson(`${daemon.url}/api/sessions`, daemon.token, { prompt: "x", model: "anthropic/claude-sonnet" }),
    400,
    "provider_not_configured",
  );
  assert.match(other.message, /anthropic/);
  assert.match(other.message, /not configured/);
  await expectFailure(
    await postJson(`${daemon.url}/api/sessions`, daemon.token, { prompt: "x", model: "no-slash" }),
    400,
    "unsupported_model",
  );
  const noScript = await expectFailure(
    await postJson(`${daemon.url}/api/sessions`, daemon.token, { prompt: "x", model: "faux/m1" }),
    400,
    "faux_script_missing",
  );
  assert.match(noScript.message, /PAT_A_MAT_FAUX_SCRIPT/);

  // Nothing was stored by any of those attempts.
  const listed = await getJson(`${daemon.url}/api/sessions`, daemon.token);
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body, { sessions: [] });

  // Unknown ids and slots are 404s.
  await expectFailure(await getJson(`${daemon.url}/api/sessions/ses_nope`, daemon.token), 404, "not_found");
  await expectFailure(
    await postJson(`${daemon.url}/api/sessions/ses_nope/final-approval`, daemon.token, {}),
    404,
    "not_found",
  );
  await expectFailure(
    await getJson(`${daemon.url}/api/sessions/ses_nope/agents/worker/transcript`, daemon.token),
    404,
    "not_found",
  );

  // Wrong methods are 405s, not 404s.
  await expectFailure(await sendMethod(`${daemon.url}/api/sessions`, daemon.token, "DELETE"), 405, "method_not_allowed");
  await expectFailure(await sendMethod(`${daemon.url}/api/sessions/ses_nope`, daemon.token, "PATCH"), 405, "method_not_allowed");
  await expectFailure(
    await sendMethod(`${daemon.url}/api/sessions/ses_nope/final-approval`, daemon.token, "GET"),
    405,
    "method_not_allowed",
  );
  await expectFailure(await sendMethod(`${daemon.url}/api/health`, daemon.token, "POST"), 405, "method_not_allowed");

  // The final approval body is validated too.
  const badBody = await postJson(`${daemon.url}/api/sessions/ses_nope/final-approval`, daemon.token, { note: 42 });
  await expectFailure(badBody, 400, "invalid_request");
});
