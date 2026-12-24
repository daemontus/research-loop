/**
 * Integration Conflict inside a Subagent (ticket 20), end to end with real
 * rootless Podman in an in-process Factory.
 *
 * A test Workflow registered through `FactoryOptions.workflows` has two
 * persistent Slots: each writes the same file and checkpoints; the Workflow
 * then integrates A (applied) and B (a Conflict: B's Checkpoint changes paths
 * A's Layer changed above B's base). Inside a Subagent the Conflict is not
 * fatal: nothing of B's Checkpoint is applied, the Subagent's record says
 * `conflict` with the paths, and the parent orchestrator is told in the
 * message that hands the outcome back. The Session carries on and completes;
 * the Sandbox holds A's version of the file and nothing of B's.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Type } from "typebox";

import { FactoryStore } from "../src/daemon/store.ts";
import { FAUX_SCRIPT_ENV } from "../src/models/faux.ts";
import { Factory } from "../src/sessions/manager.ts";
import type { ControlToolSpec } from "../src/sessions/control-tools.ts";
import type { WorkflowDefinition } from "../src/workflows/types.ts";
import { removeTestHome, waitFor } from "./helpers/daemon.ts";
import { readFlattenedFile, sandboxStack } from "./helpers/sandbox.ts";

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const TOOLS: readonly ControlToolSpec[] = [
  {
    name: "done_a",
    label: "Done A",
    description: "Hand A's work over.",
    roles: ["worker"],
    parameters: Type.Object({ note: Type.String() }),
    accepted: "A's work is handed over.",
  },
  {
    name: "done_b",
    label: "Done B",
    description: "Hand B's work over.",
    roles: ["worker"],
    parameters: Type.Object({ note: Type.String() }),
    accepted: "B's work is handed over.",
  },
];

interface TwoOverlaysData {
  a: string | null;
  b: string | null;
}

/** Two persistent Slots writing the same file; integrating both in order makes the second a Conflict. */
const TWO_OVERLAYS: WorkflowDefinition<TwoOverlaysData> = {
  name: "two-overlays",
  title: "Two-overlays test Workflow: A and B both change shared.txt.",
  slots: [
    { id: "a", role: "worker", name: "A", overlay: "persistent" },
    { id: "b", role: "worker", name: "B", overlay: "persistent" },
  ],
  controlTools: TOOLS,
  defaultBindings: { a: { definition: "worker" }, b: { definition: "worker" } },
  initialState: "a_working",
  initialData: () => ({ a: null, b: null }),
  states: {
    a_working: {
      kind: "agent",
      slot: "a",
      legal: ["done_a"],
      opening: ({ prompt }) => ({ purpose: "task", text: `A: ${prompt}` }),
      transition: async ({ data, host }) => {
        const checkpoint = await host.checkpoint("a", { key: "a:1", label: "A's work" });
        data.a = checkpoint.id;
        return "b_working";
      },
    },
    b_working: {
      kind: "agent",
      slot: "b",
      legal: ["done_b"],
      opening: ({ prompt }) => ({ purpose: "task", text: `B: ${prompt}` }),
      transition: async ({ data, host }) => {
        const checkpoint = await host.checkpoint("b", { key: "b:1", label: "B's work" });
        data.b = checkpoint.id;
        await host.integrate("a");
        await host.integrate("b");
        return "completed";
      },
    },
    completed: { kind: "terminal", outcome: "completed" },
    failed: { kind: "terminal", outcome: "failed" },
    aborted: { kind: "terminal", outcome: "aborted" },
  },
};

function transcriptText(home: string, sessionId: string, agentKey: string): string {
  const file = path.join(home, "sessions", sessionId, "agents", agentKey, "transcript.jsonl");
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => (JSON.parse(line) as { message?: unknown }).message)
    .map((message) => JSON.stringify(message))
    .join("\n");
}

test("an Integration Conflict inside a Subagent is reported to the orchestrator, applies nothing of the conflicting Checkpoint, and the Session completes", async (t) => {
  const dir = tempDir(t, "pat-a-mat-multi-conflict-");
  const home = path.join(dir, "home");
  const scriptFile = path.join(dir, "faux-script.json");
  fs.writeFileSync(
    scriptFile,
    JSON.stringify({
      agents: {
        orchestrator: [
          {
            toolCalls: [
              { name: "propose_subagent", arguments: { subagents: [{ workflow: "two-overlays", brief: "write shared.txt twice" }] } },
            ],
          },
          {
            toolCalls: [
              {
                name: "submit_result",
                arguments: {
                  summary: "A applied, B conflicted",
                  report: "The two-overlays child applied A's shared.txt and reported B's Checkpoint as a Conflict.",
                },
              },
            ],
          },
        ],
        "sa-1.a": [
          { toolCalls: [{ name: "write_file", arguments: { path: "shared.txt", content: "from A\n" } }] },
          { toolCalls: [{ name: "done_a", arguments: { note: "A wrote shared.txt" } }] },
        ],
        "sa-1.b": [
          { toolCalls: [{ name: "write_file", arguments: { path: "shared.txt", content: "from B\n" } }] },
          { toolCalls: [{ name: "done_b", arguments: { note: "B wrote shared.txt" } }] },
        ],
        reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "root accepted" } }] }],
      },
    }),
  );
  const store = new FactoryStore(path.join(home, "factory.db"));
  const logs: string[] = [];
  const factory = new Factory({
    home,
    store,
    env: { ...process.env, [FAUX_SCRIPT_ENV]: scriptFile },
    workflows: [TWO_OVERLAYS],
    log: (line) => logs.push(line),
  });
  t.after(async () => {
    await factory.close();
    store.close();
    removeTestHome(home);
  });
  const launched = await factory.launch({
    prompt: "Run a multi-task Session whose child has an Integration Conflict.",
    model: "faux/m1",
    workflow: "multi-task",
    autoApproveFinal: true,
  });
  const completed = await waitFor(
    "the multi-task Session to complete",
    async () => {
      const row = store.getSession(launched.id);
      if (row === null) return null;
      if (row.status === "failed") throw new Error(`the Session failed: ${row.error ?? ""}\n${logs.join("\n")}`);
      return row.status === "completed" ? row : null;
    },
    { timeoutMs: 120_000, intervalMs: 50 },
  );
  assert.equal(completed.status, "completed");
  const sa1 = factory.getSession(launched.id).subagents[0];
  assert.ok(sa1 !== undefined);
  assert.equal(sa1.workflow, "two-overlays");
  assert.equal(sa1.status, "completed");
  assert.equal(sa1.integration, "conflict", "the child's record says its integration was a Conflict");
  assert.deepEqual(sa1.conflictPaths, ["shared.txt"], "the Conflict names the path both sides changed");
  assert.equal(sa1.checkpoints.length, 2, "both Checkpoints were frozen; only the second was refused");
  assert.equal(sa1.error, null);

  // The orchestrator was told the Conflict and the paths in the message that
  // hands the child's outcome back.
  const orchestrator = transcriptText(home, launched.id, "orchestrator");
  assert.match(orchestrator, /Subagent sa-1 is over \(completed\)/);
  assert.match(orchestrator, /Integration: conflict/);
  assert.match(orchestrator, /its Checkpoint was not applied; both sides changed: shared\.txt/);

  // A's Checkpoint was applied; nothing of B's was. The completed Session's
  // flattened Sandbox holds A's version of the file.
  assert.equal(sandboxStack(home, launched.id).length, 1);
  assert.equal(readFlattenedFile(home, launched.id, "shared.txt"), "from A\n");
  assert.ok(logs.some((line) => /Integration Conflict: the Checkpoint L\d+ changes paths that moved in the Sandbox since its base: shared\.txt/.test(line)));
});
