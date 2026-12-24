/**
 * The Dashboard forms' drafts: what a Project or a Slot binding looks like
 * while it is edited, and what saving it sends.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Project, WorkflowInfo } from "../src/schema.ts";
import {
  bindingsOf,
  EMPTY_PROJECT_DRAFT,
  limitsDraftOf,
  limitsOf,
  projectChangesOf,
  projectDraftOf,
  projectRequestOf,
  slotDraftsOf,
  tokenBudgetOf,
} from "../web/src/forms/draft.ts";

const WORKFLOW: WorkflowInfo = {
  name: "multi-task",
  title: "Multi-task",
  slots: [
    { id: "orchestrator", role: "orchestrator", name: "Orchestrator" },
    { id: "reviewer", role: "reviewer", name: "Reviewer" },
  ],
  defaultBindings: {},
  options: [
    { name: "orchestratorWrites", type: "boolean", default: false, description: "", slots: ["orchestrator"] },
  ],
};

const ONE_SHOT: WorkflowInfo = {
  name: "one-shot",
  title: "One-shot",
  slots: [
    { id: "worker", role: "worker", name: "Worker" },
    { id: "reviewer", role: "reviewer", name: "Reviewer" },
  ],
  defaultBindings: {},
  options: [],
};

/** A Project that uses everything the API lets one hold. */
const PROJECT: Project = {
  id: "widget",
  name: "Widgets",
  repo: { url: "https://github.com/example/widgets", branch: null },
  environment: "rust",
  workflow: "multi-task",
  model: "faux/m1",
  bindings: {
    orchestrator: {
      definition: "orchestrator",
      skills: ["reporting"],
      compaction: { strategy: "threshold-summary", model: "faux/m2", options: { thresholdPercent: 60 } },
    },
    reviewer: { definition: "reviewer", skills: [] },
  },
  skills: ["reporting"],
  secrets: ["PROJECT_KEY"],
  identity: "bot",
  recipients: ["a@example.com"],
  allowlist: ["octocat"],
  replyToMentions: true,
  options: { orchestratorWrites: true },
  limits: { maxDepth: 3, maxTotalSpawned: null },
  tokenBudget: 5000,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

test("saving a Project nobody changed sends nothing, whatever it holds", () => {
  assert.deepEqual(projectChangesOf(PROJECT, projectDraftOf(PROJECT), WORKFLOW), {});
  // The Workflow list may not have loaded: still nothing.
  assert.deepEqual(projectChangesOf(PROJECT, projectDraftOf(PROJECT), null), {});
});

test("an edit sends that field alone, and a cleared field is an explicit null", () => {
  const draft = projectDraftOf(PROJECT);
  assert.deepEqual(projectChangesOf(PROJECT, { ...draft, name: "Gadgets" }, WORKFLOW), { name: "Gadgets" });
  assert.deepEqual(projectChangesOf(PROJECT, { ...draft, tokenBudget: "", model: "", identity: "" }, WORKFLOW), {
    tokenBudget: null,
    model: null,
    identity: null,
  });
  const limits = { ...draft.limits, maxTotalSpawned: { text: "", unlimited: false } };
  assert.deepEqual(projectChangesOf(PROJECT, { ...draft, limits }, WORKFLOW), { limits: { maxDepth: 3 } });
});

test("changing one Slot keeps the other Slots' bindings and its own other fields", () => {
  const draft = projectDraftOf(PROJECT);
  const slots = { ...draft.slots, reviewer: { ...draft.slots.reviewer!, model: "faux/m3" } };
  assert.deepEqual(projectChangesOf(PROJECT, { ...draft, slots }, WORKFLOW), {
    bindings: {
      orchestrator: PROJECT.bindings.orchestrator,
      reviewer: { definition: "reviewer", model: "faux/m3", skills: [] },
    },
  });
});

test("another Workflow drops the bindings and options it does not have", () => {
  const draft = { ...projectDraftOf(PROJECT), workflow: "one-shot" };
  assert.deepEqual(projectChangesOf(PROJECT, draft, ONE_SHOT), {
    workflow: "one-shot",
    bindings: { reviewer: PROJECT.bindings.reviewer },
    options: {},
  });
});

test("a new Project's request names every cleared field", () => {
  const request = projectRequestOf({ ...EMPTY_PROJECT_DRAFT, repoUrl: " /srv/repo.git " }, ONE_SHOT);
  assert.deepEqual(request.repo, { url: "/srv/repo.git", branch: null });
  assert.equal(request.tokenBudget, null);
  assert.deepEqual(request.limits, {});
  assert.deepEqual(request.bindings, {});
});

test("a launch keeps a Project's compaction options in the bindings it sends", () => {
  assert.deepEqual(bindingsOf(slotDraftsOf(PROJECT.bindings), WORKFLOW).orchestrator, PROJECT.bindings.orchestrator);
});

test("limits and budgets are whole numbers, unlimited or empty", () => {
  const draft = limitsDraftOf({ maxDepth: null });
  assert.deepEqual(limitsOf(draft), { maxDepth: null });
  assert.throws(
    () => limitsOf({ ...draft, maxDepth: { text: "1.5", unlimited: false } }),
    /max Subagent depth must be a whole number of at least 1, or unlimited/,
  );
  assert.equal(tokenBudgetOf(" "), null);
  assert.throws(() => tokenBudgetOf("0"), /token budget must be a whole number/);
});
