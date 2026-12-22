/**
 * The planner Workflow through a real Factory (ticket 32), without Podman: the
 * scripted faux turns only call control tools, so the Sandbox store, SQLite,
 * the transcripts, the Agent definitions and the generic engine are the real
 * ones while no Container ever starts.
 *
 * It proves:
 *
 * - a Project whose Workflow is `planner` is accepted, and a planner Session
 *   launched in it resolves the two Slots (the bundled `planner` definition —
 *   which allows `bash` for `gh` — and the bundled `reviewer`), gets the
 *   bundled `github` skill and its identity's token Secret;
 * - a planner Session with no Git identity is refused at launch
 *   (`400 identity_required`), before a Session, a Sandbox or an Agent exists;
 * - the Session's `issueSet` moves with the Workflow: a draft per chunk,
 *   `in_review`, `changes_requested` after the reviewer sends it back, the
 *   approved version the reviewer named, and only then `created` with the
 *   numbers the planner reported. **No issue is `created` before the
 *   reviewer's approval**;
 * - an illegal chunk (an unknown `dependsOn`) is a `Correction:` tool result and
 *   changes nothing at all;
 * - the planner's creation opening is in the transcript and carries the recipe
 *   the planner runs with `gh`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { ContainerRuntime } from "../src/container/types.ts";
import type { FactoryEventSink } from "../src/daemon/events.ts";
import { FactoryStore } from "../src/daemon/store.ts";
import { FactoryError } from "../src/errors.ts";
import { FAUX_SCRIPT_ENV } from "../src/models/faux.ts";
import type { Session, TranscriptEntry } from "../src/schema.ts";
import { Factory } from "../src/sessions/manager.ts";
import {
  ADD_ISSUES,
  APPROVE_ISSUE_SET,
  BEGIN_ISSUE_SET,
  ISSUES_CREATED,
  PLANNER_WORKFLOW,
  REQUEST_ISSUE_CHANGES,
  SUBMIT_ISSUE_SET,
} from "../src/workflows/planner.ts";
import { removeTestHome, waitFor } from "./helpers/daemon.ts";

const TOKEN = "ghp_T32plannerFactoryToken0123456789ab";

/** A Container runtime that never starts a Container: the turns only call control tools. */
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
    throw new Error("the planner Workflow's control-tool turns start no Container");
  },
  removeSessionContainers: async () => [],
};

interface Snapshot {
  status: string;
  issueSetStatus: string | null;
  /** Every issue of the set with the number it had (null while it was not created). */
  issues: string;
}

interface Sink extends FactoryEventSink {
  sessions: Snapshot[];
  entries: TranscriptEntry[];
}

function recordingSink(): Sink {
  const sessions: Snapshot[] = [];
  const entries: TranscriptEntry[] = [];
  const snap = (session: Session): Snapshot => ({
    status: session.status,
    issueSetStatus: session.issueSet?.status ?? null,
    issues: (session.issueSet?.issues ?? []).map((issue) => `${issue.id}:${issue.created?.number ?? "-"}`).join(","),
  });
  return {
    sessions,
    entries,
    sessionChanged: (session) => {
      sessions.push(snap(session));
    },
    transcriptEntry: (entry) => {
      entries.push(entry);
    },
    transcriptDelta: () => {},
    sessionRemoved: () => {},
    notice: () => {},
    notification: () => {},
    jobUpdated: () => {},
    compaction: () => {},
  };
}

function textOf(entry: TranscriptEntry): string {
  const message = entry.message as { content?: unknown };
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .map((block: { type?: string; text?: string }) =>
      block.type === "text" && typeof block.text === "string" ? block.text : "",
    )
    .filter((text: string) => text !== "")
    .join("\n");
}

const I1 = {
  id: "i1",
  title: "Add the layered store",
  description: "Build the Layer store.",
  acceptanceCriteria: ["a Layer is written once"],
  labels: ["store"],
};
const I2 = {
  id: "i2",
  title: "Freeze a Checkpoint",
  description: "Turn an Overlay into a Checkpoint Layer.",
  acceptanceCriteria: ["a Checkpoint is a delta Layer"],
  labels: ["store"],
  dependsOn: ["i1"],
};
const I3 = {
  id: "i3",
  title: "Integrate a Checkpoint",
  description: "Append a Checkpoint to the stack fast-forward.",
  acceptanceCriteria: ["an overlapping change is a Conflict"],
  dependsOn: ["i2"],
};

async function expectRejection(action: () => Promise<unknown> | unknown, status: number, code: string): Promise<string> {
  let caught: unknown = null;
  try {
    await action();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof FactoryError, `expected ${status} ${code}, got ${String(caught)}`);
  assert.equal(caught.status, status);
  assert.equal(caught.code, code);
  return caught.message;
}

test("a planner Session is refused without a Git identity, and a Project whose Workflow is planner is accepted", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-planner-factory-"));
  const home = path.join(dir, "home");
  const store = new FactoryStore(path.join(home, "factory.db"));
  const scriptFile = path.join(dir, "faux-script.json");
  fs.writeFileSync(scriptFile, JSON.stringify({ agents: { planner: [], reviewer: [] } }));
  const factory = new Factory({
    home,
    store,
    env: { ...process.env, [FAUX_SCRIPT_ENV]: scriptFile },
    containers: fakeRuntime,
  });
  t.after(async () => {
    await factory.close();
    store.close();
    removeTestHome(home);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // No identity: the planner could not create a single issue, so the launch is
  // refused before anything exists.
  const message = await expectRejection(
    () =>
      factory.launch({
        prompt: "turn this goal into GitHub issues",
        model: "faux/m1",
        workflow: PLANNER_WORKFLOW,
        source: { kind: "empty" },
      }),
    400,
    "identity_required",
  );
  assert.match(message, /the planner Workflow creates GitHub issues as the Session's Git identity/);
  assert.equal(store.listSessions().length, 0, "the refused launch created no Session");

  // The identity and a Project whose Workflow is `planner`: both are accepted.
  const identity = factory.gitIdentities.create({ login: "pat-a-mat-bot", token: TOKEN });
  const project = factory.projects.create({
    id: "planner-project",
    name: "Planner project",
    repo: { url: "https://github.com/example/project", branch: "main" },
    workflow: PLANNER_WORKFLOW,
    model: "faux/m1",
    identity: identity.id,
    recipients: ["owner@example.com"],
  });
  assert.equal(project.workflow, PLANNER_WORKFLOW);
  // A launch in the Project gets the planner Workflow from it, and its defaults.
  const listed = factory.projects.list();
  assert.equal(listed.length, 1);
  const launched = await factory.launch({
    project: "planner-project",
    prompt: "turn this goal into GitHub issues",
    source: { kind: "empty" },
    autoApproveFinal: true,
  });
  assert.equal(launched.workflow, PLANNER_WORKFLOW);
  assert.equal(launched.identity, identity.id);
  assert.deepEqual(
    launched.bindings.map((binding) => `${binding.slot}:${binding.role}:${binding.definition}`),
    ["planner:planner:planner", "reviewer:reviewer:reviewer"],
  );
  assert.deepEqual(
    launched.bindings[0]?.allowedTools,
    ["list_dir", "read_file", "grep", "read_image", "bash"],
    "the bundled planner allows bash for gh (ticket 32)",
  );
  assert.deepEqual(
    launched.skills.map((skill) => skill.name),
    ["github"],
    "a Session with an identity carries the bundled github skill",
  );
  assert.ok(launched.secrets.includes("GH_TOKEN"), "the identity's token is granted to the Session");
  assert.equal(JSON.stringify(launched).includes(TOKEN), false, "the Session record holds no token");
});

test("the planner Session: a changes round creates nothing, the approved set is created, and the issueSet moves with it", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-planner-factory-"));
  const home = path.join(dir, "home");
  const store = new FactoryStore(path.join(home, "factory.db"));
  const scriptFile = path.join(dir, "faux-script.json");
  fs.writeFileSync(
    scriptFile,
    JSON.stringify({
      agents: {
        planner: [
          // Version 1: an illegal chunk first (i2 is blocked by an issue that does
          // not exist), then two issues, then the submission.
          { toolCalls: [{ name: BEGIN_ISSUE_SET, arguments: { epic: "m3-github", title: "M3: GitHub", summary: "The layering." } }] },
          {
            toolCalls: [
              { name: ADD_ISSUES, arguments: { issues: [{ ...I1, id: "i1" }, { ...I2, dependsOn: ["i9"] }] } },
            ],
          },
          { toolCalls: [{ name: ADD_ISSUES, arguments: { issues: [I1, I2] } }] },
          { toolCalls: [{ name: SUBMIT_ISSUE_SET, arguments: { note: "two slices" } }] },
          // Version 2, after the reviewer's changes: the set is started over.
          { toolCalls: [{ name: BEGIN_ISSUE_SET, arguments: { epic: "m3-github", title: "M3: GitHub", summary: "The layering." } }] },
          { toolCalls: [{ name: ADD_ISSUES, arguments: { issues: [I1, I2, I3] } }] },
          { toolCalls: [{ name: SUBMIT_ISSUE_SET, arguments: {} }] },
          // The creation phase.
          {
            toolCalls: [
              {
                name: ISSUES_CREATED,
                arguments: {
                  issues: [
                    { id: "i1", number: 1 },
                    { id: "i2", number: 2 },
                    { id: "i3", number: 3 },
                  ],
                },
              },
            ],
          },
        ],
        reviewer: [
          {
            toolCalls: [
              {
                name: REQUEST_ISSUE_CHANGES,
                arguments: { feedback: "nothing integrates a Checkpoint", required: ["add an issue for Integration"] },
              },
            ],
          },
          { toolCalls: [{ name: APPROVE_ISSUE_SET, arguments: { version: 2, feedback: "the slices land one by one" } }] },
        ],
      },
    }),
  );
  const sink = recordingSink();
  const logs: string[] = [];
  const factory = new Factory({
    home,
    store,
    env: { ...process.env, [FAUX_SCRIPT_ENV]: scriptFile },
    containers: fakeRuntime,
    events: sink,
    log: (line) => logs.push(line),
  });
  t.after(async () => {
    await factory.close();
    store.close();
    removeTestHome(home);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const identity = factory.gitIdentities.create({ login: "pat-a-mat-bot", token: TOKEN });

  const launched = await factory.launch({
    prompt: "turn M3 into GitHub issues",
    model: "faux/m1",
    workflow: PLANNER_WORKFLOW,
    identity: identity.id,
    source: { kind: "empty" },
    autoApproveFinal: true,
  });
  assert.equal(launched.issueSet, null, "a fresh planner Session has no issue set yet");
  const session = await waitFor(
    "the planner Session to complete",
    async () => {
      const row = store.getSession(launched.id);
      if (row === null) return null;
      if (row.status === "failed") throw new Error(`the Session failed: ${row.error ?? ""}\n${logs.join("\n")}`);
      return row.status === "completed" || row.status === "aborted" ? row : null;
    },
    { timeoutMs: 60_000, intervalMs: 20 },
  );
  assert.equal(session.status, "completed", `the Session completed: ${String(session.error)}`);

  // The issue set as the store holds it now.
  const issueSet = session.issueSet;
  assert.ok(issueSet !== null);
  assert.equal(issueSet.status, "created");
  assert.equal(issueSet.version, 2);
  assert.equal(issueSet.epic, "m3-github");
  assert.deepEqual(
    issueSet.issues.map((issue) => `${issue.id}:${issue.created?.number}`),
    ["i1:1", "i2:2", "i3:3"],
  );
  assert.deepEqual(issueSet.issues[1]?.dependsOn, ["i1"]);
  assert.deepEqual(issueSet.issues[1]?.labels, ["store"]);

  // **Nothing was created before the reviewer approved the set**: the Session's
  // issue set moved none → draft → in_review → changes_requested → draft →
  // in_review → approved → created, and no issue had a number until the
  // approval had moved the Session into the creation phase.
  const key = (snapshot: Snapshot): string =>
    `${snapshot.status}/${snapshot.issueSetStatus ?? "none"}/${snapshot.issues}`;
  const snapshots = sink.sessions.filter(
    (snapshot, index, all) => index === 0 || key(snapshot) !== key(all[index - 1] as Snapshot),
  );
  assert.deepEqual(
    snapshots.map((snapshot) => `${snapshot.issueSetStatus ?? "none"}:${snapshot.issues}`).filter(
      (value, index, all) => index === 0 || value.split(":")[0] !== all[index - 1]?.split(":")[0],
    ),
    [
      "none:",
      "draft:",
      "in_review:i1:-,i2:-",
      "changes_requested:i1:-,i2:-",
      "draft:",
      "in_review:i1:-,i2:-,i3:-",
      "approved:i1:-,i2:-,i3:-",
      "created:i1:1,i2:2,i3:3",
    ],
  );
  for (const snapshot of snapshots) {
    if (snapshot.issues.includes(":1") || snapshot.issues.includes(":2") || snapshot.issues.includes(":3")) {
      assert.equal(snapshot.issueSetStatus, "created", "an issue only has a number once the set is created");
      assert.ok(
        snapshot.status === "planner_creating" || snapshot.status === "completed",
        `no issue has a number outside the creation phase (status ${snapshot.status})`,
      );
    }
  }

  // The transcripts: the planner was asked for tracer-bullet slices and told
  // that nothing is created until the reviewer approves; the refusal of the
  // unknown dependency was a `Correction:` and changed nothing; the reviewer
  // read the set in dependency order; the creation opening is the recipe.
  const plannerMessages = sink.entries.filter((entry) => entry.slot === "planner" && entry.role === "user");
  const purposes = plannerMessages.map((entry) => entry.purpose);
  assert.deepEqual(purposes, [
    "issues",
    "issues",
    "issues",
    "issues",
    "issues",
    "issues",
    "issue-creation",
  ]);
  assert.match(textOf(plannerMessages[0] as TranscriptEntry), /tracer-bullet slice/);
  assert.match(textOf(plannerMessages[0] as TranscriptEntry), /Nothing is created on GitHub until the reviewer approves it/);
  assert.match(textOf(plannerMessages[3] as TranscriptEntry), /The reviewer requested changes to your issue set/);
  assert.match(textOf(plannerMessages[3] as TranscriptEntry), /Nothing was created on GitHub/);
  const creation = textOf(plannerMessages[6] as TranscriptEntry);
  assert.match(creation, /The reviewer approved issue set version 2: 3 issue\(s\)/);
  assert.match(creation, /gh issue create --repo "\$repo"/);
  assert.match(creation, /dependencies\/blocked_by/);
  assert.match(creation, /--jq \.id/);
  assert.match(creation, /gh label create 'epic\/m3-github' --force --repo "\$repo"/);

  const corrections = sink.entries.filter(
    (entry) => entry.role === "toolResult" && textOf(entry).startsWith("Correction:"),
  );
  assert.equal(corrections.length, 1, `exactly one refused call: ${corrections.map(textOf).join("\n")}`);
  assert.match(textOf(corrections[0] as TranscriptEntry), /is blocked by "i9", which is not an issue of the set/);

  const reviewerMessages = sink.entries.filter((entry) => entry.slot === "reviewer" && entry.role === "user");
  assert.deepEqual(reviewerMessages.map((entry) => entry.purpose), ["issue-review", "issue-review"]);
  assert.match(textOf(reviewerMessages[0] as TranscriptEntry), /## The issue set \(round 1\)/);
  assert.match(textOf(reviewerMessages[0] as TranscriptEntry), /#### i1 — Add the layered store/);
  assert.match(textOf(reviewerMessages[1] as TranscriptEntry), /#### i3 — Integrate a Checkpoint/);
  assert.ok(
    textOf(reviewerMessages[1] as TranscriptEntry).indexOf("#### i2") <
      textOf(reviewerMessages[1] as TranscriptEntry).indexOf("#### i3"),
    "the reviewer reads the set in dependency order",
  );

  // The daemon log tells the story, and never holds the token.
  const log = logs.join("\n");
  assert.match(log, /the planner began issue set version 1 for the epic "M3: GitHub" \(labels epic, epic\/m3-github\)/);
  assert.match(log, /the planner submitted the issue set \(version 1, 2 issues\)/);
  assert.match(log, /the reviewer requested changes to the issue set \(round 1\); nothing was created/);
  assert.match(log, /the reviewer approved issue set version 2 \(3 issues: i1, i2, i3\)/);
  assert.match(log, /the planner created 3 issue\(s\) for the epic "M3: GitHub": #1 i1, #2 i2, #3 i3/);
  assert.equal(log.includes(TOKEN), false, "no log line holds the token");
  assert.equal(JSON.stringify(sink.entries).includes(TOKEN), false, "no transcript entry holds the token");
});
