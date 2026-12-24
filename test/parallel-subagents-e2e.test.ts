/**
 * Seam 1: parallel Subagents and fast-forward Integration (ticket 21) — a real
 * daemon, real rootless Podman Containers per Agent, and scripted faux turns.
 * Nothing here is mocked except the LLM.
 *
 * - Two Subagents proposed in **one** `propose_subagent` call run at the same
 *   time, each in its own Overlay (their `/sandbox` writes land in different
 *   upper directories, and their Checkpoints name those Overlays), and both are
 *   integrated automatically when their own reviewers accept them.
 * - Both children also build into `target/`, which the repository's
 *   `.gitignore` excludes: their build output never conflicts and is dropped
 *   at Integration — it reaches neither the Layers nor the flattened Sandbox.
 * - Two children editing the same tracked file: the second (in proposal order)
 *   gets a **Conflict**, and the orchestrator is given **both versions**. It
 *   then proposes the bundled integration worker (`tier: "integration"`),
 *   which resolves the file in its own Overlay; its reviewer accepts and its
 *   Checkpoint is integrated.
 * - `orchestratorWrites`: the orchestrator writes in its own Overlay, which no
 *   child sees until it is integrated.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { Session, Subagent, TranscriptEntry } from "../src/schema.ts";
import { getJson, postJson, putJson, startDaemonProcess, waitFor } from "./helpers/daemon.ts";
import { gitIn } from "./helpers/gitfixtures.ts";
import { containersWithLabel } from "./helpers/podman.ts";
import {
  flattenedEntries,
  flattenedHas,
  readFlattenedFile,
  readStoreState,
  sandboxRoot,
} from "./helpers/sandbox.ts";
import {
  maxInFlight,
  sessionOf,
  textOf,
  toolResults,
  transcriptOf,
  traceSpans,
  waitForStatus,
  writeScript,
} from "./helpers/session.ts";

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A host project directory with a git repository and a `.gitignore`, imported as the Sandbox source. */
function makeRepo(dir: string, files: Record<string, string>, gitignore: string): string {
  fs.mkdirSync(dir, { recursive: true });
  for (const [relative, content] of Object.entries(files)) {
    const at = path.join(dir, ...relative.split("/"));
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.writeFileSync(at, content);
  }
  fs.writeFileSync(path.join(dir, ".gitignore"), gitignore);
  gitIn(dir, ["init", "-q", "-b", "main"]);
  gitIn(dir, ["config", "user.email", "fixture@example.invalid"]);
  gitIn(dir, ["config", "user.name", "pat-a-mat test"]);
  gitIn(dir, ["add", "-A"]);
  gitIn(dir, ["commit", "-qm", "seed"]);
  return dir;
}

/**
 * A bash command that blocks until the test writes `/scratch/release` into the
 * Agent's scratch bind mount on the host: the child's worker Container then
 * stays up (and the Subagent live) until the test has seen both Containers,
 * however slow `podman ps` is on the host.
 */
const WAIT_FOR_RELEASE = "i=0; while [ ! -f /scratch/release ]; do i=$((i + 1)); sleep 0.1; done; echo released";

/** Release a child worker waiting in {@link WAIT_FOR_RELEASE} (agent key `sa-1.worker`, ...). */
function releaseChild(daemon: { home: string }, sessionId: string, agentKey: string): void {
  const file = path.join(daemon.home, "sessions", sessionId, "agents", agentKey, "scratch", "release");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "go\n");
}

/** Import `repo` as the Sandbox source: save the Import root in settings, then launch. */
async function allowImportRoot(daemon: { url: string; token: string }, root: string): Promise<void> {
  const saved = await putJson(`${daemon.url}/api/settings`, daemon.token, { importRoots: [root] });
  assert.equal(saved.status, 200, `settings: ${JSON.stringify(saved.body)}`);
}

function subagentOf(session: Session, id: string): Subagent {
  const found = session.subagents.find((entry) => entry.id === id);
  assert.ok(found !== undefined, `the Session has the Subagent ${id}: ${session.subagents.map((s) => s.id).join(", ")}`);
  return found;
}

/** The user (Factory) messages of one transcript, in order. */
function factoryMessages(entries: readonly TranscriptEntry[]): string[] {
  return entries.filter((entry) => entry.role === "user").map((entry) => textOf(entry));
}

/** Poll `check` until it returns a value, or throw. */
async function until<T>(what: string, check: () => T | null | undefined, timeoutMs = 240_000): Promise<T> {
  return await waitFor(what, async () => check() ?? null, { timeoutMs, intervalMs: 25 });
}

test("two parallel Subagents touch disjoint files and build gitignored output: both integrate automatically, no Conflict, and the output is dropped", async (t) => {
  const dir = tempDir(t, "pat-a-mat-parallel-e2e-");
  const roots = path.join(dir, "roots");
  const repo = makeRepo(
    roots,
    { "seed.txt": "seed\n", "target/old.o": "built before\n" },
    "target/\n",
  );
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      orchestrator: [
        {
          toolCalls: [
            {
              name: "propose_subagent",
              arguments: {
                subagents: [
                  { workflow: "one-shot", brief: "Write a.txt and build target/a.o." },
                  { workflow: "one-shot", brief: "Write b.txt and build target/b.o." },
                ],
              },
            },
          ],
        },
        // Both children are over; the read-only orchestrator sees both files.
        { toolCalls: [{ name: "read_file", arguments: { path: "a.txt" } }] },
        { toolCalls: [{ name: "read_file", arguments: { path: "b.txt" } }] },
        {
          toolCalls: [
            {
              name: "submit_result",
              arguments: {
                summary: "a.txt and b.txt written in parallel",
                report: "Two Subagents wrote a.txt and b.txt at the same time; both integrated.",
                artifacts: ["a.txt", "b.txt"],
              },
            },
          ],
        },
      ],
      "sa-1.worker": [
        {
          text: "writing a.txt",
          toolCalls: [{ name: "write_file", arguments: { path: "a.txt", content: "A\n" } }],
          delayMs: 600,
        },
        // The worker then waits in its Container until the test releases it
        // (/scratch/release): both children's worker Containers are up together
        // for as long as the test needs to see them (R3: `podman ps` can take
        // up to ~16 s on a loaded host, and the fixed window was ~1.5 s).
        { toolCalls: [{ name: "bash", arguments: { command: WAIT_FOR_RELEASE, timeoutMs: 600_000 } }] },
        { toolCalls: [{ name: "write_file", arguments: { path: "target/a.o", content: "A object\n" } }] },
        {
          toolCalls: [
            { name: "submit_result", arguments: { summary: "wrote a.txt", report: "a.txt is there.", artifacts: ["a.txt"] } },
          ],
        },
      ],
      "sa-1.reviewer": [
        { toolCalls: [{ name: "read_file", arguments: { path: "a.txt" } }], delayMs: 900 },
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "sa-1 ok", verification: ["read a.txt"] } }] },
      ],
      "sa-2.worker": [
        {
          text: "writing b.txt",
          toolCalls: [{ name: "write_file", arguments: { path: "b.txt", content: "B\n" } }],
          delayMs: 600,
        },
        { toolCalls: [{ name: "bash", arguments: { command: WAIT_FOR_RELEASE, timeoutMs: 600_000 } }] },
        { toolCalls: [{ name: "write_file", arguments: { path: "target/b.o", content: "B object\n" } }] },
        {
          toolCalls: [
            { name: "submit_result", arguments: { summary: "wrote b.txt", report: "b.txt is there.", artifacts: ["b.txt"] } },
          ],
        },
      ],
      "sa-2.reviewer": [
        { toolCalls: [{ name: "read_file", arguments: { path: "b.txt" } }], delayMs: 900 },
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "sa-2 ok", verification: ["read b.txt"] } }] },
      ],
      reviewer: [
        { toolCalls: [{ name: "read_file", arguments: { path: "a.txt" } }] },
        { toolCalls: [{ name: "read_file", arguments: { path: "b.txt" } }] },
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "both files are there", verification: ["read a.txt", "read b.txt"] } }] },
      ],
    },
  });
  const traceFile = path.join(dir, "faux-trace.jsonl");
  const daemon = await startDaemonProcess({
    env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: traceFile },
  });
  t.after(() => daemon.stop());
  await allowImportRoot(daemon, roots);

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Have two Subagents write a.txt and b.txt at the same time.",
    model: "faux/m1",
    workflow: "multi-task",
    autoApproveFinal: true,
    source: { kind: "host-path", path: repo },
  });
  assert.equal(launched.status, 201, `launch: ${JSON.stringify(launched.body)}`);
  const session = sessionOf(launched.body);
  assert.deepEqual(session.options, { orchestratorWrites: false }, "the Workflow's options are recorded with their defaults");

  // While the two children work: each wrote into its OWN Overlay (two
  // different upper directories under the store), at the same time.
  const overlayFile = (overlay: string, file: string): string =>
    path.join(sandboxRoot(daemon.home, session.id), "overlays", overlay, "upper", ...file.split("/"));
  await until("both children's writes to be in their own Overlays at once", () =>
    fs.existsSync(overlayFile("sa-1.worker", "a.txt")) && fs.existsSync(overlayFile("sa-2.worker", "b.txt"))
      ? true
      : null,
  );
  // Neither child's work is in the Sandbox stack yet: integration waits for
  // the batch and for each child's own reviewer.
  assert.equal(fs.existsSync(overlayFile("sa-1.worker", "b.txt")), false, "sa-1's Overlay holds nothing of sa-2's work");
  assert.equal(fs.existsSync(overlayFile("sa-2.worker", "a.txt")), false, "sa-2's Overlay holds nothing of sa-1's work");
  // Both children are live at the same moment and both of their worker
  // Containers exist at once. The workers are blocked in a bash call on
  // /scratch/release, so the window lasts until this test releases them and a
  // slow `podman ps` cannot miss it (R3: 0.1–16 s per call on a loaded host
  // against a ~1.5 s window when the children raced ahead). The condition is
  // one poll: both Subagent records non-terminal AND both worker Containers in
  // one `podman ps`; a terminal Session or a failed child fails at once, since
  // nothing but this test can release the children.
  const label = `pat-a-mat.session=${session.id}`;
  const deadline = Date.now() + 240_000;
  let bothLive = false;
  let containers: string[] = [];
  let lastSeen = "";
  for (;;) {
    const { status, body } = await getJson(`${daemon.url}/api/sessions/${session.id}`, daemon.token);
    if (status !== 200) throw new Error(`the Session ${session.id} could not be read: HTTP ${status}`);
    const current = sessionOf(body);
    const live = current.subagents.filter(
      (entry) => entry.status !== "completed" && entry.status !== "failed" && entry.status !== "aborted",
    );
    const names = await containersWithLabel(label);
    const bothContainers =
      names.some((name) => name.endsWith("-sa-1.worker")) && names.some((name) => name.endsWith("-sa-2.worker"));
    lastSeen =
      `status ${current.status}; subagents ` +
      `${current.subagents.map((entry) => `${entry.id}:${entry.status}`).join(", ") || "none"}; ` +
      `containers ${names.join(", ") || "none"}`;
    if (live.length === 2 && bothContainers) {
      bothLive = true;
      containers = names;
      break;
    }
    if (
      current.status === "completed" ||
      current.status === "failed" ||
      current.status === "aborted" ||
      current.subagents.some((entry) => entry.status === "failed")
    ) {
      throw new Error(
        `the Session ended before both children were seen live with their Containers (${lastSeen})\n${daemon.output()}`,
      );
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out after 240 s waiting for both children and their Containers (${lastSeen})\n${daemon.output()}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(bothLive, true, "both children of the batch were running before either finished");
  assert.ok(
    containers.some((name) => name.endsWith("-sa-1.worker")) && containers.some((name) => name.endsWith("-sa-2.worker")),
    `both children's Containers exist: ${containers.join(", ")}`,
  );
  // Let the workers finish: the blocking bash returns, then each writes its
  // ignored build output and submits.
  releaseChild(daemon, session.id, "sa-1.worker");
  releaseChild(daemon, session.id, "sa-2.worker");

  const finished = await waitForStatus(daemon, session.id, ["completed", "failed"], 240_000);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}\n${daemon.output()}`);

  // Two siblings of one batch, both completed, both integrated.
  assert.deepEqual(finished.subagents.map((entry) => entry.id), ["sa-1", "sa-2"], "ids in proposal order");
  for (const id of ["sa-1", "sa-2"]) {
    const child = subagentOf(finished, id);
    assert.equal(child.parent, null);
    assert.equal(child.depth, 1);
    assert.equal(child.workflow, "one-shot");
    assert.equal(child.status, "completed", `child ${id}: ${child.error ?? ""}`);
    assert.equal(child.integration, "applied", `child ${id} integrated`);
    assert.deepEqual(child.conflictPaths, []);
    assert.equal(child.checkpoints.length, 1);
  }
  // Each child's Checkpoint came from its own Overlay (`origin`), and the two
  // were integrated in proposal order.
  const output = daemon.output();
  assert.match(output, /froze Overlay sa-1\.worker into Checkpoint L\d+/);
  assert.match(output, /froze Overlay sa-2\.worker into Checkpoint L\d+/);
  // (With excluded build output the store logs the filtered copy it made
  // instead of the Checkpoint it was given.)
  const integratedIds = [...output.matchAll(/integrated Checkpoint (L\d+) as (?:the new top Layer|L\d+ without)/g)].map(
    (m) => m[1],
  );
  assert.equal(
    [...output.matchAll(/integrated Checkpoint L\d+ as L\d+ without (\d+) excluded path/g)].length,
    2,
    "each child's gitignored output was dropped at Integration: " + output.split("\n").filter((line) => /integrated Checkpoint/.test(line)).join(" | "),
  );
  assert.ok(
    integratedIds.includes(subagentOf(finished, "sa-1").checkpoints[0] as string),
    `sa-1's Checkpoint was integrated: ${integratedIds.join(", ")}`,
  );
  assert.ok(
    integratedIds.indexOf(subagentOf(finished, "sa-1").checkpoints[0] as string) <
      integratedIds.indexOf(subagentOf(finished, "sa-2").checkpoints[0] as string),
    "sa-1's Checkpoint became a Layer below sa-2's (proposal order)",
  );
  // Concurrency: two model requests of the two children's workers were in
  // flight at the same instant.
  const spans = traceSpans(traceFile);
  assert.ok(
    maxInFlight(spans) >= 2,
    `two requests overlapped (max in flight ${maxInFlight(spans)})`,
  );

  // The flattened Sandbox holds both children's real changes...
  assert.equal(readFlattenedFile(daemon.home, session.id, "a.txt"), "A\n");
  assert.equal(readFlattenedFile(daemon.home, session.id, "b.txt"), "B\n");
  assert.equal(readFlattenedFile(daemon.home, session.id, "seed.txt"), "seed\n");
  // ...and none of their gitignored build output: it was dropped at Integration.
  assert.equal(flattenedHas(daemon.home, session.id, "target/a.o"), false, "sa-1's build output was dropped");
  assert.equal(flattenedHas(daemon.home, session.id, "target/b.o"), false, "sa-2's build output was dropped");
  assert.equal(readFlattenedFile(daemon.home, session.id, "target/old.o"), "built before\n", "the seed's own file stays");
  assert.ok(!flattenedEntries(daemon.home, session.id).some((entry) => entry.endsWith("a.o") || entry.endsWith("b.o")));

  // The orchestrator saw both results; nothing of the gitignored output did.
  const orchestrator = await transcriptOf(daemon, session.id, "orchestrator");
  const openings = factoryMessages(orchestrator);
  assert.match(openings.join("\n"), /## Subagents sa-1, sa-2 are over/);
  const outcomeText = openings.find((text) => text.includes("## Subagents sa-1, sa-2 are over")) ?? "";
  assert.ok(outcomeText.indexOf("sa-1 (") < outcomeText.indexOf("sa-2 ("), "in the order they were proposed");
  assert.match(outcomeText, /Integration: applied[\s\S]*Integration: applied/);
  // (read_file returns line-numbered text: `     1\tA`.)
  const read = toolResults(orchestrator, "read_file").map((entry) => JSON.stringify(entry.message)).join("\n");
  assert.match(read, /1\\tA/, "the orchestrator read a.txt after both children integrated");
  assert.match(read, /1\\tB/, "the orchestrator read b.txt after both children integrated");
});

test("two Subagents editing the same tracked file: the second gets a Conflict, the orchestrator gets both versions, and a bundled integration worker resolves it", async (t) => {
  const dir = tempDir(t, "pat-a-mat-conflict-e2e-");
  const roots = path.join(dir, "roots");
  const repo = makeRepo(roots, { "shared.txt": "seed\n" }, "target/\n");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      orchestrator: [
        {
          toolCalls: [
            {
              name: "propose_subagent",
              arguments: {
                subagents: [
                  { workflow: "one-shot", brief: "Make shared.txt say one." },
                  { workflow: "one-shot", brief: "Make shared.txt say two." },
                ],
              },
            },
          ],
        },
        // The two outcomes are in: sa-2's Checkpoint was not applied and the
        // opening carries both versions. Propose the integration worker.
        {
          toolCalls: [
            {
              name: "propose_subagent",
              arguments: { subagents: [{
                workflow: "one-shot",
                brief:
                  "Resolve the Integration Conflict on shared.txt. The Sandbox as it stands holds `one`. " +
                  "The Subagent's version is `two`. Write both lines into shared.txt.",
                tier: "integration",
              }] },
            },
          ],
        },
        {
          toolCalls: [
            {
              name: "submit_result",
              arguments: {
                summary: "shared.txt resolved and integrated",
                report: "Two children wrote shared.txt; sa-2's Checkpoint conflicted; an integration worker resolved it.",
                artifacts: ["shared.txt"],
              },
            },
          ],
        },
      ],
      // sa-1's worker is the slow one, so sa-2 (the conflicting child) finishes FIRST.
      "sa-1.worker": [
        { text: "writing one", toolCalls: [{ name: "write_file", arguments: { path: "shared.txt", content: "one\n" } }], delayMs: 1800 },
        { toolCalls: [{ name: "submit_result", arguments: { summary: "wrote one", report: "shared.txt now says one." } }] },
      ],
      "sa-1.reviewer": [
        { toolCalls: [{ name: "read_file", arguments: { path: "shared.txt" } }] },
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "sa-1 ok", verification: ["read shared.txt"] } }] },
      ],
      "sa-2.worker": [
        { toolCalls: [{ name: "write_file", arguments: { path: "shared.txt", content: "two\n" } }] },
        { toolCalls: [{ name: "submit_result", arguments: { summary: "wrote two", report: "shared.txt now says two." } }] },
      ],
      "sa-2.reviewer": [
        { toolCalls: [{ name: "read_file", arguments: { path: "shared.txt" } }] },
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "sa-2 ok", verification: ["read shared.txt"] } }] },
      ],
      // The integration worker: the bundled integration-worker definition.
      "sa-3.worker": [
        { toolCalls: [{ name: "read_file", arguments: { path: "shared.txt" } }] },
        { toolCalls: [{ name: "write_file", arguments: { path: "shared.txt", content: "one\ntwo\n" } }] },
        {
          toolCalls: [
            {
              name: "submit_result",
              arguments: { summary: "shared.txt holds both lines", report: "Wrote one and two into shared.txt." },
            },
          ],
        },
      ],
      "sa-3.reviewer": [
        { toolCalls: [{ name: "read_file", arguments: { path: "shared.txt" } }] },
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "sa-3 ok", verification: ["read shared.txt"] } }] },
      ],
      reviewer: [
        { toolCalls: [{ name: "read_file", arguments: { path: "shared.txt" } }] },
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "the resolution is right", verification: ["read shared.txt"] } }] },
      ],
    },
  });
  const traceFile = path.join(dir, "faux-trace.jsonl");
  const daemon = await startDaemonProcess({
    env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: traceFile },
  });
  t.after(() => daemon.stop());
  await allowImportRoot(daemon, roots);

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Have two Subagents edit shared.txt, and resolve the conflict.",
    model: "faux/m1",
    workflow: "multi-task",
    autoApproveFinal: true,
    source: { kind: "host-path", path: repo },
  });
  assert.equal(launched.status, 201, `launch: ${JSON.stringify(launched.body)}`);
  const session = sessionOf(launched.body);

  const finished = await waitForStatus(daemon, session.id, ["completed", "failed"], 300_000);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}\n${daemon.output()}`);

  // sa-1 applied; sa-2 conflicted (proposal order decides, not who finished first).
  assert.deepEqual(finished.subagents.map((entry) => entry.id), ["sa-1", "sa-2", "sa-3"]);
  const sa1 = subagentOf(finished, "sa-1");
  const sa2 = subagentOf(finished, "sa-2");
  const sa3 = subagentOf(finished, "sa-3");
  assert.equal(sa1.integration, "applied");
  assert.equal(sa2.integration, "conflict", "the second child's Checkpoint was not applied");
  assert.deepEqual(sa2.conflictPaths, ["shared.txt"]);
  assert.equal(sa2.status, "completed", "the child itself completed; only its Integration was refused");
  assert.equal(sa2.checkpoints.length, 1);
  // The conflicting child finished before the one that was integrated first:
  // the Layer order is the proposal order, not the finishing order.
  const output = daemon.output();
  assert.ok(
    output.indexOf("Subagent sa-2 completed") < output.indexOf("Subagent sa-1 completed"),
    "sa-2's reviewer accepted before sa-1's (the conflict is not a race)",
  );
  assert.equal(sa3.tier, "integration");
  assert.equal(sa3.workflow, "one-shot");
  assert.equal(sa3.status, "completed", `the integration worker: ${sa3.error ?? ""}`);
  assert.equal(sa3.integration, "applied", "the integration worker's Checkpoint integrated");
  assert.deepEqual(
    sa3.bindings.map((binding) => `${binding.slot}=${binding.definition}`),
    ["worker=integration-worker", "reviewer=reviewer"],
    "the integration Tier binds the worker Slot to the bundled integration worker",
  );

  // The orchestrator was handed BOTH versions of the conflicting path.
  const orchestrator = await transcriptOf(daemon, session.id, "orchestrator");
  const outcomeText = factoryMessages(orchestrator).find((text) => text.includes("## Subagents sa-1, sa-2 are over")) ?? "";
  assert.match(outcomeText, /Integration: conflict/);
  assert.match(outcomeText, /both sides changed: shared\.txt/);
  assert.match(outcomeText, /### Integration Conflict on Checkpoint L\d+/);
  // (The report is indented under the outcome lines it belongs to.)
  assert.match(outcomeText, /The Sandbox as it stands now:\s*```\s*one\s*```/);
  assert.match(outcomeText, /The Subagent's version \(in its Checkpoint\):\s*```\s*two\s*```/);
  assert.match(outcomeText, /Tier `integration`|Tier `?integration/, "the Conflict names the integration worker's Tier");

  // The final file is the integration worker's resolution, in the flattened Sandbox.
  assert.equal(readFlattenedFile(daemon.home, session.id, "shared.txt"), "one\ntwo\n");
  assert.equal(flattenedHas(daemon.home, session.id, "target"), false, "nothing of the excluded output is in the Sandbox");

  // The Conflict report is kept under the Session's data directory (it is
  // what the orchestrator was handed, and what a replayed outcome is handed
  // again), and retention takes it with the rest of the Session.
  const reportDir = path.join(daemon.home, "sessions", session.id, "subagents", "sa-2");
  const reports = fs.readdirSync(reportDir).filter((name) => name.startsWith("conflict-"));
  assert.equal(reports.length, 1, `one Conflict report was written: ${reports.join(", ")}`);
  assert.match(fs.readFileSync(path.join(reportDir, reports[0] as string), "utf8"), /#### shared\.txt/);
  const deleted = await postJson(`${daemon.url}/api/sessions/${session.id}/delete`, daemon.token, {});
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  assert.equal(fs.existsSync(path.join(daemon.home, "sessions", session.id)), false, "delete removed the Session's directory");
});

test("orchestratorWrites: the orchestrator writes in its own Overlay, no child sees it, and it is integrated when the reviewer accepts", async (t) => {
  const dir = tempDir(t, "pat-a-mat-orchestrator-writes-");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      orchestrator: [
        // Writes into its own Overlay — not the Sandbox.
        { toolCalls: [{ name: "write_file", arguments: { path: "orch.txt", content: "from the orchestrator\n" } }] },
        { toolCalls: [{ name: "read_file", arguments: { path: "orch.txt" } }], delayMs: 900 },
        // The child must not see orch.txt: it is not in the Sandbox yet.
        {
          toolCalls: [
            { name: "propose_subagent", arguments: { subagents: [{ workflow: "one-shot", brief: "Write child.txt." }] } },
          ],
        },
        // Its own write is still there after the child integrated its own work.
        { toolCalls: [{ name: "read_file", arguments: { path: "orch.txt" } }] },
        {
          toolCalls: [
            {
              name: "submit_result",
              arguments: {
                summary: "orch.txt and child.txt",
                report: "The orchestrator wrote orch.txt in its own Overlay; a Subagent wrote child.txt.",
                artifacts: ["orch.txt", "child.txt"],
              },
            },
          ],
        },
      ],
      "sa-1.worker": [
        { toolCalls: [{ name: "read_file", arguments: { path: "orch.txt" } }] },
        { toolCalls: [{ name: "write_file", arguments: { path: "child.txt", content: "from the child\n" } }] },
        {
          toolCalls: [
            { name: "submit_result", arguments: { summary: "wrote child.txt", report: "child.txt is there.", artifacts: ["child.txt"] } },
          ],
        },
      ],
      "sa-1.reviewer": [
        { toolCalls: [{ name: "read_file", arguments: { path: "child.txt" } }] },
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "sa-1 ok", verification: ["read child.txt"] } }] },
      ],
      // The Session's reviewer sees the Sandbox stack: the child's integrated
      // work is there, the orchestrator's own Overlay is not yet (it integrates
      // when the reviewer accepts the orchestrator's result).
      reviewer: [
        { toolCalls: [{ name: "read_file", arguments: { path: "child.txt" } }] },
        { toolCalls: [{ name: "read_file", arguments: { path: "orch.txt" } }] },
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "the child's work is in the Sandbox; the orchestrator reports its own file", verification: ["read child.txt"] } }] },
      ],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());

  // An option the Workflow does not declare is a 400 before anything exists.
  const unknown = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "x",
    model: "faux/m1",
    workflow: "multi-task",
    options: { notAnOption: true },
  });
  assert.equal(unknown.status, 400, JSON.stringify(unknown.body));
  assert.equal((unknown.body as { error: { code: string } }).error.code, "invalid_request");
  assert.match(JSON.stringify(unknown.body), /has no option \\"notAnOption\\"/);
  const wrongType = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "x",
    model: "faux/m1",
    workflow: "multi-task",
    options: { orchestratorWrites: "yes" },
  });
  assert.equal(wrongType.status, 400);
  assert.equal(((await getJson(`${daemon.url}/api/sessions`, daemon.token)).body as { sessions: unknown[] }).sessions.length, 0);

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Write orch.txt yourself and have a Subagent write child.txt.",
    model: "faux/m1",
    workflow: "multi-task",
    autoApproveFinal: true,
    options: { orchestratorWrites: true },
  });
  assert.equal(launched.status, 201, `launch: ${JSON.stringify(launched.body)}`);
  const session = sessionOf(launched.body);
  assert.deepEqual(session.options, { orchestratorWrites: true });

  // The orchestrator's write lands in its own Overlay, not in the Sandbox stack.
  const overlayFile = path.join(sandboxRoot(daemon.home, session.id), "overlays", "orchestrator", "upper", "orch.txt");
  await until("the orchestrator's write to be in its own Overlay", () => (fs.existsSync(overlayFile) ? true : null));
  assert.equal(
    fs.existsSync(path.join(sandboxRoot(daemon.home, session.id), "layers")),
    true,
    "the Sandbox store exists",
  );

  const finished = await waitForStatus(daemon, session.id, ["completed", "failed"], 240_000);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}\n${daemon.output()}`);

  // The child never saw the orchestrator's unintegrated write...
  const worker = await transcriptOf(daemon, session.id, "sa-1.worker");
  const childRead = toolResults(worker, "read_file").map((entry) => JSON.stringify(entry.message)).join("\n");
  assert.match(childRead, /Error|not found|No such file|ENOENT/i, `the child's read of orch.txt failed: ${childRead}`);
  assert.ok(!childRead.includes("from the orchestrator"), "the child never saw the orchestrator's file");
  // ...and the orchestrator's own read of it worked.
  const orchestrator = await transcriptOf(daemon, session.id, "orchestrator");
  const orchestratorReads = toolResults(orchestrator, "read_file")
    .map((entry) => JSON.stringify(entry.message))
    .join("\n");
  assert.match(orchestratorReads, /from the orchestrator/, "the orchestrator reads its own Overlay");
  // Its Checkpoint was frozen and integrated on acceptance; the child's was too.
  const output = daemon.output();
  assert.match(output, /froze Overlay orchestrator into Checkpoint L\d+/);
  assert.match(output, /the orchestrator's own Checkpoint was integrated/);
  const sa1 = subagentOf(finished, "sa-1");
  assert.equal(sa1.integration, "applied");
  // Both files are in the flattened Sandbox at the end: child.txt integrated
  // first, orch.txt with the orchestrator's own Checkpoint.
  assert.equal(readFlattenedFile(daemon.home, session.id, "orch.txt"), "from the orchestrator\n");
  assert.equal(readFlattenedFile(daemon.home, session.id, "child.txt"), "from the child\n");
  // The reviewer's view is the Sandbox stack: the child's integrated work is
  // there, the orchestrator's Overlay is not (it is integrated when the
  // reviewer accepts the orchestrator's result, before Final approval).
  const reviewer = await transcriptOf(daemon, session.id, "reviewer");
  const reviewerReads = toolResults(reviewer, "read_file").map((entry) => JSON.stringify(entry.message)).join("\n");
  assert.match(reviewerReads, /from the child/);
  assert.match(reviewerReads, /no such file: orch\.txt/);
  assert.ok(!reviewerReads.includes("from the orchestrator"));
  const task = factoryMessages(orchestrator)[0] ?? "";
  assert.match(task, /orchestratorWrites/);
  assert.match(task, /your own Overlay/);
});

test("orchestratorWrites: a Conflict on the orchestrator's own Checkpoint fails the Session and nothing of its Overlay is applied", async (t) => {
  const dir = tempDir(t, "pat-a-mat-orchestrator-conflict-");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      orchestrator: [
        // The orchestrator writes shared.txt into its OWN Overlay.
        { toolCalls: [{ name: "write_file", arguments: { path: "shared.txt", content: "from the orchestrator\n" } }] },
        // A Subagent then changes the same path and integrates it.
        { toolCalls: [{ name: "propose_subagent", arguments: { subagents: [{ workflow: "one-shot", brief: "Write shared.txt yourself." }] } }] },
        {
          toolCalls: [
            {
              name: "submit_result",
              arguments: { summary: "shared.txt written", report: "The orchestrator wrote shared.txt in its own Overlay." },
            },
          ],
        },
      ],
      "sa-1.worker": [
        { toolCalls: [{ name: "write_file", arguments: { path: "shared.txt", content: "from the child\n" } }] },
        {
          toolCalls: [
            { name: "submit_result", arguments: { summary: "wrote shared.txt", report: "shared.txt now says what the child wrote." } },
          ],
        },
      ],
      "sa-1.reviewer": [
        { toolCalls: [{ name: "read_file", arguments: { path: "shared.txt" } }] },
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "sa-1 ok", verification: ["read shared.txt"] } }] },
      ],
      reviewer: [
        { toolCalls: [{ name: "read_file", arguments: { path: "shared.txt" } }] },
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "the child's work is in the Sandbox", verification: ["read shared.txt"] } }] },
      ],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Write shared.txt and have a Subagent change it too.",
    model: "faux/m1",
    workflow: "multi-task",
    autoApproveFinal: true,
    options: { orchestratorWrites: true },
  });
  assert.equal(launched.status, 201, `launch: ${JSON.stringify(launched.body)}`);
  const session = sessionOf(launched.body);

  const finished = await waitForStatus(daemon, session.id, ["completed", "failed"], 240_000);
  // The orchestrator's own Checkpoint conflicts with the Subagent's change, and
  // at the root of a Session that is fatal: the Session fails naming the path.
  assert.equal(finished.status, "failed", `expected the Session to fail: ${daemon.output()}`);
  assert.match(
    finished.error ?? "",
    /^Integration Conflict: the Checkpoint L\d+ changes paths that moved in the Sandbox since its base: shared\.txt$/,
  );
  assert.match(daemon.output(), /failed: Integration Conflict: the Checkpoint L\d+ changes paths/);
  // The Subagent's own Checkpoint integrated before the orchestrator submitted.
  const sa1 = subagentOf(finished, "sa-1");
  assert.equal(sa1.integration, "applied");
  // The orchestrator's Checkpoint was frozen (its Overlay was complete) but is
  // NOT in the stack: nothing of its Overlay was applied.
  const state = readStoreState(daemon.home, session.id);
  const stack = state.stack ?? [];
  const treeOf = (layerId: string): string =>
    path.join(sandboxRoot(daemon.home, session.id), "layers", layerId, "tree", "shared.txt");
  const stackContents = stack.map((layerId) => (fs.existsSync(treeOf(layerId)) ? fs.readFileSync(treeOf(layerId), "utf8") : null));
  assert.deepEqual(
    stackContents.filter((content) => content !== null),
    ["from the child\n"],
    `the stack holds the Subagent's version and nothing of the orchestrator's: ${JSON.stringify(stackContents)}`,
  );
  const orchestratorLayer = fs
    .readdirSync(path.join(sandboxRoot(daemon.home, session.id), "layers"))
    .filter((layerId) => !stack.includes(layerId))
    .filter((layerId) => fs.existsSync(treeOf(layerId)));
  assert.equal(orchestratorLayer.length, 1, "the orchestrator's Checkpoint exists as a Layer outside the stack");
  assert.equal(fs.readFileSync(treeOf(orchestratorLayer[0] as string), "utf8"), "from the orchestrator\n");
  // The failed Session's Sandbox was never flattened, so the stack is still the
  // base plus the Subagent's Layer: a single flattened Layer would mean
  // something of the orchestrator's Overlay had been combined into it.
  assert.equal(stack.length, 2, `the stack kept the base and the Subagent's Layer only: ${stack.join(", ")}`);
  // A failed Session discards every Overlay: the orchestrator's upper is gone.
  assert.equal(
    fs.existsSync(path.join(sandboxRoot(daemon.home, session.id), "overlays", "orchestrator")),
    false,
    "the orchestrator's Overlay was discarded with the failed Session",
  );
});
