/**
 * Tree limits and the token budget (ticket 22), without Podman.
 *
 * What this file proves:
 *
 * - a launch's `limits` and `tokenBudget` are resolved before anything exists:
 *   defaults when omitted, `null` for unlimited, and a `400 invalid_request`
 *   for anything else (leaving no Session and no Sandbox behind);
 * - `subagentLimitRefusal` counts what the docs say it counts — depth (the
 *   Session's own run is 0), concurrent active Agents (working or queued across
 *   the tree, not counting the run proposing, one per proposed Subagent) and
 *   total spawned (every Subagent record at every level) — with a boundary
 *   test per limit and a test that `null` disables each check;
 * - the engine counts a run's review rejections and acts at the cap: the
 *   Session's own run calls `reviewRejectionLimit`, a Subagent's run fails with
 *   the reason, and `null` (unlimited) never does;
 * - an in-process Factory refuses an over-limit `propose_subagent` with an
 *   actionable `Correction:` and creates nothing, allows the same proposal when
 *   the limit is unlimited, keeps the limits across a restart, and enforces
 *   them again on the resumed run;
 * - the token budget pauses the Session with `pauseReason: "token_budget"`,
 *   raises one `session_blocked` notification (however the usage arrives), stops
 *   further model requests, clears when the budget is raised and blocks again
 *   when the raised budget is crossed.
 */
import assert from "node:assert/strict";
import { Type } from "typebox";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { ContainerRuntime } from "../src/container/types.ts";
import { FactoryStore } from "../src/daemon/store.ts";
import { FactoryError } from "../src/errors.ts";
import { FAUX_SCRIPT_ENV, FAUX_TRACE_ENV } from "../src/models/faux.ts";
import type { Handoff } from "../src/sessions/control-tools.ts";
import {
  childDepthOf,
  normalizeSessionLimits,
  resolveSessionLimits,
  resolveTokenBudget,
  subagentLimitRefusal,
} from "../src/sessions/limits.ts";
import { Factory } from "../src/sessions/manager.ts";
import { DEFAULT_SESSION_LIMITS, type Session, type SessionLimits } from "../src/schema.ts";
import type { PhaseRequest, ReviewRejectionBlock, WorkflowEngineHost } from "../src/workflows/engine.ts";
import { runWorkflow } from "../src/workflows/engine.ts";
import { EPIC_ISSUE_DEFINITION } from "../src/workflows/epic-issue.ts";
import { MULTI_TASK_DEFINITION } from "../src/workflows/multi-task.ts";
import { ONE_SHOT_DEFINITION } from "../src/workflows/one-shot.ts";
import { PLANNED_ONE_SHOT_DEFINITION } from "../src/workflows/planned-one-shot.ts";
import { PLANNER_DEFINITION } from "../src/workflows/planner.ts";
import type { WorkflowDefinition } from "../src/workflows/types.ts";
import { removeTestHome, waitFor } from "./helpers/daemon.ts";
import { readTrace } from "./helpers/session.ts";

function handoff(tool: string, params: Record<string, unknown>): Handoff {
  return { tool, params, at: "2026-01-01T00:00:00.000Z" };
}

// ---------------------------------------------------------------------------
// Resolving a launch's limits and budget
// ---------------------------------------------------------------------------

test("resolveSessionLimits: omitted fields take the daemon's defaults, null is unlimited, everything else is refused", () => {
  const defaults = resolveSessionLimits(undefined);
  assert.deepEqual(defaults, { ok: true, limits: { ...DEFAULT_SESSION_LIMITS } });
  assert.deepEqual(DEFAULT_SESSION_LIMITS, {
    maxDepth: 6,
    maxConcurrentActiveAgents: 16,
    maxTotalSpawned: null,
    maxReviewRejections: 5,
  });

  assert.deepEqual(resolveSessionLimits({}), { ok: true, limits: { ...DEFAULT_SESSION_LIMITS } });
  assert.deepEqual(resolveSessionLimits({ maxDepth: 2 }), {
    ok: true,
    limits: { ...DEFAULT_SESSION_LIMITS, maxDepth: 2 },
  });
  // `null` is the unlimited marker, for every limit.
  assert.deepEqual(
    resolveSessionLimits({
      maxDepth: null,
      maxConcurrentActiveAgents: null,
      maxTotalSpawned: null,
      maxReviewRejections: null,
    }),
    { ok: true, limits: { maxDepth: null, maxConcurrentActiveAgents: null, maxTotalSpawned: null, maxReviewRejections: null } },
  );
  assert.deepEqual(resolveSessionLimits({ maxTotalSpawned: 12, maxReviewRejections: 3 }), {
    ok: true,
    limits: { maxDepth: 6, maxConcurrentActiveAgents: 16, maxTotalSpawned: 12, maxReviewRejections: 3 },
  });
  // The bounds themselves are accepted.
  assert.deepEqual(resolveSessionLimits({ maxDepth: 1, maxConcurrentActiveAgents: 1000, maxTotalSpawned: 100_000, maxReviewRejections: 1000 }), {
    ok: true,
    limits: { maxDepth: 1, maxConcurrentActiveAgents: 1000, maxTotalSpawned: 100_000, maxReviewRejections: 1000 },
  });

  const reasonOf = (request: Record<string, unknown>): string => {
    const outcome = resolveSessionLimits(request as Parameters<typeof resolveSessionLimits>[0]);
    assert.equal(outcome.ok, false, `expected a refusal for ${JSON.stringify(request)}`);
    return outcome.ok ? "" : outcome.reason;
  };
  // 0 is not a limit: v1 wrote 0 for unlimited, here that is null.
  assert.match(reasonOf({ maxDepth: 0 }), /limits\.maxDepth.*between 1 and 32.*0 is not a limit — use null for unlimited/);
  assert.match(reasonOf({ maxDepth: -1 }), /limits\.maxDepth/);
  assert.match(reasonOf({ maxDepth: 1.5 }), /limits\.maxDepth.*whole number/);
  assert.match(reasonOf({ maxDepth: 33 }), /limits\.maxDepth.*between 1 and 32/);
  assert.match(reasonOf({ maxConcurrentActiveAgents: 0 }), /limits\.maxConcurrentActiveAgents/);
  assert.match(reasonOf({ maxConcurrentActiveAgents: 1001 }), /limits\.maxConcurrentActiveAgents.*between 1 and 1000/);
  assert.match(reasonOf({ maxTotalSpawned: 0 }), /limits\.maxTotalSpawned/);
  assert.match(reasonOf({ maxReviewRejections: "3" }), /limits\.maxReviewRejections.*whole number/);
});

test("resolveTokenBudget: absent or null is no budget, a positive whole number is the budget, anything else is refused", () => {
  assert.deepEqual(resolveTokenBudget(undefined), { ok: true, tokenBudget: null });
  assert.deepEqual(resolveTokenBudget(null), { ok: true, tokenBudget: null });
  assert.deepEqual(resolveTokenBudget(1), { ok: true, tokenBudget: 1 });
  assert.deepEqual(resolveTokenBudget(250_000), { ok: true, tokenBudget: 250_000 });
  for (const bad of [0, -5, 1.5, Number.NaN, "100", 1_000_000_000_001]) {
    const outcome = resolveTokenBudget(bad);
    assert.equal(outcome.ok, false, `expected a refusal for ${String(bad)}`);
    assert.match(outcome.ok ? "" : outcome.reason, /tokenBudget/);
  }
});

test("normalizeSessionLimits repairs a stored value field by field to the defaults", () => {
  assert.deepEqual(normalizeSessionLimits(undefined), { ...DEFAULT_SESSION_LIMITS });
  assert.deepEqual(normalizeSessionLimits({}), { ...DEFAULT_SESSION_LIMITS });
  assert.deepEqual(normalizeSessionLimits({ maxDepth: 3, maxTotalSpawned: null }), {
    ...DEFAULT_SESSION_LIMITS,
    maxDepth: 3,
    maxTotalSpawned: null,
  });
  // Unusable fields fall back to the default; `null` stays unlimited.
  assert.deepEqual(normalizeSessionLimits({ maxDepth: 0, maxConcurrentActiveAgents: null, maxTotalSpawned: "x" }), {
    ...DEFAULT_SESSION_LIMITS,
    maxConcurrentActiveAgents: null,
  });
});

// ---------------------------------------------------------------------------
// What each limit counts, at the boundary value
// ---------------------------------------------------------------------------

test("maxDepth: a child is depth 1, a grandchild depth 2; null allows any depth", () => {
  const limits = (maxDepth: number | null): SessionLimits => ({ ...DEFAULT_SESSION_LIMITS, maxDepth });
  assert.equal(childDepthOf(0), 1);
  const counts = { activeAgents: 0, spawned: 0, proposed: 1 };

  // Limit 1: the Session's own run (depth 0) may propose (depth 1); a Subagent
  // (depth 1) may not propose (depth 2 would exceed it).
  assert.equal(subagentLimitRefusal({ limits: limits(1), parentDepth: 0, ...counts }), null);
  const refused = subagentLimitRefusal({ limits: limits(1), parentDepth: 1, ...counts });
  assert.ok(refused !== null);
  assert.match(refused, /depth 2/);
  assert.match(refused, /maxDepth limit of 1/);
  assert.match(refused, /this run is at depth 1/);
  assert.match(refused, /Do the work in this run instead/, "an action the orchestrator can take");

  // Limit 2: depth 2 is allowed, depth 3 is not.
  assert.equal(subagentLimitRefusal({ limits: limits(2), parentDepth: 1, ...counts }), null);
  assert.match(subagentLimitRefusal({ limits: limits(2), parentDepth: 2, ...counts }) ?? "", /depth 3.*maxDepth limit of 2/);
  // The default of 6 allows depth 6 and refuses depth 7.
  const six = limits(6);
  assert.equal(subagentLimitRefusal({ limits: six, parentDepth: 5, ...counts }), null);
  assert.match(subagentLimitRefusal({ limits: six, parentDepth: 6, ...counts }) ?? "", /depth 7.*maxDepth limit of 6/);
  // Unlimited: no depth is refused.
  assert.equal(subagentLimitRefusal({ limits: limits(null), parentDepth: 40, ...counts }), null);
});

test("maxConcurrentActiveAgents: active Agents plus one per proposed Subagent; null allows any number", () => {
  const limits = (maxConcurrentActiveAgents: number | null): SessionLimits => ({
    ...DEFAULT_SESSION_LIMITS,
    maxDepth: null,
    maxConcurrentActiveAgents,
  });
  const base = { parentDepth: 0, spawned: 0 };

  // Limit 1: one proposal with nothing else running is fine; two at once is not.
  assert.equal(subagentLimitRefusal({ limits: limits(1), ...base, activeAgents: 0, proposed: 1 }), null);
  const two = subagentLimitRefusal({ limits: limits(1), ...base, activeAgents: 0, proposed: 2 });
  assert.ok(two !== null);
  assert.match(two, /2 concurrent active Agents/);
  assert.match(two, /maxConcurrentActiveAgents limit of 1/);
  assert.match(two, /no other Agent is working, plus 2 proposed/);
  assert.match(two, /Propose at most 1 Subagent\(s\) at a time/);
  // One more while another Agent is already working crosses it too.
  const busy = subagentLimitRefusal({ limits: limits(1), ...base, activeAgents: 1, proposed: 1 });
  assert.ok(busy !== null);
  assert.match(busy, /1 other Agent\(s\) are working/);
  assert.match(busy, /Wait for another Subagent to finish/);

  // Limit 3: 2 active + 1 proposed is allowed (3), 2 + 2 is not (4).
  assert.equal(subagentLimitRefusal({ limits: limits(3), ...base, activeAgents: 2, proposed: 1 }), null);
  assert.match(subagentLimitRefusal({ limits: limits(3), ...base, activeAgents: 2, proposed: 2 }) ?? "", /would make 4/);
  // The default of 16 allows a batch of 8 beside 8 active Agents, not 9.
  assert.equal(subagentLimitRefusal({ limits: { ...DEFAULT_SESSION_LIMITS, maxDepth: null }, ...base, activeAgents: 8, proposed: 8 }), null);
  assert.match(subagentLimitRefusal({ limits: { ...DEFAULT_SESSION_LIMITS, maxDepth: null }, ...base, activeAgents: 8, proposed: 9 }) ?? "", /limit of 16/);
  // Unlimited: 64 active Agents and a batch of 8 are fine.
  assert.equal(subagentLimitRefusal({ limits: limits(null), ...base, activeAgents: 64, proposed: 8 }), null);
});

test("maxTotalSpawned: Subagent records at every level plus the proposal; null (the default) allows any number", () => {
  const limits = (maxTotalSpawned: number | null): SessionLimits => ({
    ...DEFAULT_SESSION_LIMITS,
    maxDepth: null,
    maxConcurrentActiveAgents: null,
    maxTotalSpawned,
  });
  const base = { parentDepth: 0, activeAgents: 0 };

  // Limit 2: the second Subagent is allowed, the third is not.
  assert.equal(subagentLimitRefusal({ limits: limits(2), ...base, spawned: 1, proposed: 1 }), null);
  const third = subagentLimitRefusal({ limits: limits(2), ...base, spawned: 2, proposed: 1 });
  assert.ok(third !== null);
  assert.match(third, /bring this Session to 3 Subagents spawned/);
  assert.match(third, /maxTotalSpawned limit of 2/);
  assert.match(third, /2 already spawned/);
  assert.match(third, /Do the rest of the work in this run/, "an action the orchestrator can take");
  // A batch counts as the Subagents it names.
  assert.equal(subagentLimitRefusal({ limits: limits(5), ...base, spawned: 2, proposed: 3 }), null);
  assert.match(subagentLimitRefusal({ limits: limits(5), ...base, spawned: 2, proposed: 4 }) ?? "", /this proposal of 4 Subagents.*to 6 Subagents spawned/);
  // Unlimited: no count is refused.
  assert.equal(subagentLimitRefusal({ limits: limits(null), ...base, spawned: 9999, proposed: 8 }), null);
  // The default is unlimited.
  assert.equal(subagentLimitRefusal({ limits: { ...DEFAULT_SESSION_LIMITS, maxDepth: null }, ...base, spawned: 9999, proposed: 8 }), null);
});

// ---------------------------------------------------------------------------
// The engine's review-rejection cap
// ---------------------------------------------------------------------------

/** A fake host for the one-shot Workflow: its handoffs, limits and what it was asked. */
function oneShotHost(options: {
  handoffs: Record<string, Handoff>;
  limits?: Partial<SessionLimits>;
  subagentId?: string | null;
}): {
  host: WorkflowEngineHost<unknown>;
  phases: PhaseRequest[];
  blocks: ReviewRejectionBlock[];
  effects: string[];
} {
  const phases: PhaseRequest[] = [];
  const blocks: ReviewRejectionBlock[] = [];
  const effects: string[] = [];
  const limits: SessionLimits = { ...DEFAULT_SESSION_LIMITS, ...options.limits };
  const host: WorkflowEngineHost<unknown> = {
    prompt: "the prompt",
    autoApproveFinal: true,
    subagentId: options.subagentId ?? null,
    data: () => null,
    runPhase: async (request) => {
      phases.push(request);
      const found = options.handoffs[`${request.state}:${request.slot}:${request.round}`];
      if (found === undefined) throw new Error(`the fake host has no handoff for ${request.state}:${request.slot}:${request.round}`);
      return found;
    },
    setStatus: () => {},
    awaitFinalApproval: async () => {},
    blockForReviewRejectionLimit: (detail) => {
      blocks.push(detail);
    },
    log: () => {},
    effects: {
      options: {},
      limits,
      log: () => {},
      checkpoint: async () => {
        effects.push("checkpoint");
        return { id: "L0001" };
      },
      integrate: async (slot) => {
        effects.push(`integrate ${slot}`);
      },
      deleteNotes: async (name) => {
        effects.push(`deleteNotes ${name}`);
      },
      installSkill: async () => ({ ok: true, name: "s", description: "d" }),
      runningSubagents: () => [],
      savePlan: async () => {},
      issue: null,
      saveIssueSet: async () => {},
      epic: { graph: () => null, validateStart: () => null, bindingOf: () => null },
      skillLookup: () => ({ library: null, inSession: false }),
      validateSkillProposal: () => null,
      validateSubagentProposal: () => null,
      runSubagent: async () => {
        throw new Error("no Subagents in this test");
      },
      runSubagents: async () => {
        throw new Error("no Subagents in this test");
      },
      startSubagents: () => {
        throw new Error("no Subagents in this test");
      },
      subagentOutcomes: () => [],
    },
  };
  return { host, phases, blocks, effects };
}

/** A one-shot run whose reviewer asks for changes `rejections` times, then accepts. */
function oneShotRejectHandoffs(rejections: number): Record<string, Handoff> {
  const handoffs: Record<string, Handoff> = {};
  for (let round = 1; round <= rejections; round += 1) {
    handoffs[`worker_working:worker:${round}`] = handoff("submit_result", {
      summary: `attempt ${round}`,
      report: "the report",
      artifacts: [],
    });
    handoffs[`reviewer_reviewing:reviewer:${round}`] = handoff("request_result_changes", {
      feedback: "not yet",
      required: ["do it again"],
    });
  }
  handoffs[`worker_working:worker:${rejections + 1}`] = handoff("submit_result", {
    summary: "finally",
    report: "the report",
    artifacts: [],
  });
  handoffs[`reviewer_reviewing:reviewer:${rejections + 1}`] = handoff("accept_result", { feedback: "good" });
  return handoffs;
}

test("the engine counts a run's review rejections against maxReviewRejections: the Session's own run blocks at the cap", async () => {
  // Limit 2: the first rejection goes back to the worker, the second blocks.
  const capped = oneShotHost({ handoffs: oneShotRejectHandoffs(3), limits: { maxReviewRejections: 2 } });
  const result = await runWorkflow(ONE_SHOT_DEFINITION as WorkflowDefinition<unknown>, capped.host);
  assert.equal(result.outcome, "completed", "the run goes on after the block: the Operator resumes it");
  assert.deepEqual(capped.blocks, [
    { item: "the work", rejections: 2, total: 2, limit: 2, tool: "request_result_changes" },
    { item: "the work", rejections: 3, total: 3, limit: 2, tool: "request_result_changes" },
  ]);
  // Every rejection past the limit blocks again (the Operator's resume does
  // not reset the count).
  assert.equal(capped.phases.filter((phase) => phase.state === "reviewer_reviewing").length, 4);

  // Limit 3: nothing blocks before the third rejection.
  const atThree = oneShotHost({ handoffs: oneShotRejectHandoffs(2), limits: { maxReviewRejections: 3 } });
  await runWorkflow(ONE_SHOT_DEFINITION as WorkflowDefinition<unknown>, atThree.host);
  assert.deepEqual(atThree.blocks, [], "two rejections are under a limit of 3");

  // Unlimited: three rejections, no block at all.
  const unlimited = oneShotHost({ handoffs: oneShotRejectHandoffs(3), limits: { maxReviewRejections: null } });
  await runWorkflow(ONE_SHOT_DEFINITION as WorkflowDefinition<unknown>, unlimited.host);
  assert.deepEqual(unlimited.blocks, []);
  // The default (no limit named) asks the Operator at the fifth.
  const byDefault = oneShotHost({ handoffs: oneShotRejectHandoffs(5) });
  await runWorkflow(ONE_SHOT_DEFINITION as WorkflowDefinition<unknown>, byDefault.host);
  assert.deepEqual(byDefault.blocks.map((block) => block.rejections), [5]);
});

test("a Subagent's run fails at the review-rejection cap instead of blocking the Session, and nothing of that rejection is carried on", async () => {
  const child = oneShotHost({
    handoffs: oneShotRejectHandoffs(2),
    limits: { maxReviewRejections: 1 },
    subagentId: "sa-1",
  });
  const result = await runWorkflow(ONE_SHOT_DEFINITION as WorkflowDefinition<unknown>, child.host);
  assert.equal(result.outcome, "failed");
  assert.match(result.message ?? "", /request_result_changes 1 time\(s\), reaching this Session's maxReviewRejections limit of 1/);
  assert.deepEqual(child.blocks, [], "a child run never blocks the Session");
  // The rejection's transition did not run: the run stopped at the first
  // reviewer rejection, and the worker was not asked for another round.
  assert.equal(child.phases.filter((phase) => phase.state === "worker_working").length, 1);
  assert.equal(child.phases.filter((phase) => phase.state === "reviewer_reviewing").length, 1);

  // Unlimited: the child runs on to completion like any other.
  const unlimited = oneShotHost({
    handoffs: oneShotRejectHandoffs(2),
    limits: { maxReviewRejections: null },
    subagentId: "sa-1",
  });
  const ok = await runWorkflow(ONE_SHOT_DEFINITION as WorkflowDefinition<unknown>, unlimited.host);
  assert.equal(ok.outcome, "completed");
});

test("the engine's limit is the only one: a Workflow has no round guard of its own", async () => {
  for (const maxReviewRejections of [30, null]) {
    const many = oneShotHost({ handoffs: oneShotRejectHandoffs(26), limits: { maxReviewRejections } });
    const result = await runWorkflow(ONE_SHOT_DEFINITION as WorkflowDefinition<unknown>, many.host);
    assert.equal(result.outcome, "completed");
    assert.equal(many.blocks.length, 0);
  }
});

test("every tool that turns down reviewed work is marked, and asks for at least one change when it asks for changes", () => {
  const rejecting = new Set<string>();
  for (const workflow of [
    ONE_SHOT_DEFINITION,
    PLANNED_ONE_SHOT_DEFINITION,
    PLANNER_DEFINITION,
    EPIC_ISSUE_DEFINITION,
    MULTI_TASK_DEFINITION,
  ]) {
    for (const tool of workflow.controlTools) {
      assert.equal(tool.reviewRejection === true, /^(request_.*_changes|reject_.*)$/.test(tool.name), tool.name);
      if (tool.reviewRejection !== true) continue;
      rejecting.add(tool.name);
      const required = (tool.parameters.properties as Record<string, { minItems?: number }>).required;
      if (tool.name.startsWith("request_")) assert.equal(required?.minItems, 1, `${workflow.name}: ${tool.name}`);
    }
  }
  assert.deepEqual([...rejecting].sort(), [
    "reject_amendment",
    "reject_skill_install",
    "request_issue_changes",
    "request_plan_changes",
    "request_result_changes",
    "request_task_changes",
  ]);
});

// ---------------------------------------------------------------------------
// An in-process Factory: the limits at the proposal point
// ---------------------------------------------------------------------------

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
    throw new Error("these tests only call control tools: no Container may start");
  },
  removeSessionContainers: async () => [],
};

interface Fixture {
  dir: string;
  home: string;
  scriptFile: string;
  traceFile: string;
  logs: string[];
  env: NodeJS.ProcessEnv;
  store: FactoryStore;
  cleanup: () => void;
}

function fixture(t: { after: (fn: () => void) => void }, prefix: string, script: unknown): Fixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const home = path.join(dir, "home");
  const scriptFile = path.join(dir, "faux-script.json");
  const traceFile = path.join(dir, "faux-trace.jsonl");
  fs.writeFileSync(scriptFile, JSON.stringify(script));
  const logs: string[] = [];
  const store = new FactoryStore(path.join(home, "factory.db"));
  const cleanup = (): void => {
    try {
      store.close();
    } catch {
      // already closed
    }
    removeTestHome(home);
    removeTestHome(dir);
  };
  t.after(cleanup);
  return {
    dir,
    home,
    scriptFile,
    traceFile,
    logs,
    store,
    cleanup,
    env: { ...process.env, [FAUX_SCRIPT_ENV]: scriptFile, [FAUX_TRACE_ENV]: traceFile },
  };
}

/** A faux script: one turn per Agent key, each calling one control tool. */
function scriptOf(agents: Record<string, Array<{ tool: string; args: Record<string, unknown> }>>): unknown {
  const out: Record<string, unknown[]> = {};
  for (const [key, turns] of Object.entries(agents)) {
    out[key] = turns.map((turn) => ({ text: `${key} calls ${turn.tool}`, toolCalls: [{ name: turn.tool, arguments: turn.args }] }));
  }
  return { agents: out };
}

function transcriptEntries(home: string, sessionId: string, agentKey: string): Array<{
  role?: string;
  message?: { content?: unknown; isError?: boolean };
}> {
  const file = path.join(home, "sessions", sessionId, "agents", agentKey, "transcript.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as { role?: string; message?: { content?: unknown; isError?: boolean } });
}

/** Every `Correction:` a tool returned to one Agent, as text. */
function correctionsOf(home: string, sessionId: string, agentKey: string): string[] {
  const out: string[] = [];
  for (const entry of transcriptEntries(home, sessionId, agentKey)) {
    const content = entry.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content as Array<{ type?: string; text?: string }>) {
      if (block.type === "text" && typeof block.text === "string" && block.text.startsWith("Correction:")) {
        out.push(block.text);
      }
    }
  }
  return out;
}

async function completed(fix: Fixture, store: FactoryStore, sessionId: string, timeoutMs = 60_000): Promise<void> {
  await waitFor(
    `Session ${sessionId} to complete`,
    async () => {
      const row = store.getSession(sessionId);
      if (row === null) return null;
      if (row.status === "failed") throw new Error(`the Session failed: ${row.error ?? ""}\n${fix.logs.join("\n")}`);
      if (row.status === "aborted") throw new Error(`the Session was aborted\n${fix.logs.join("\n")}`);
      return row.status === "completed" ? row : null;
    },
    { timeoutMs, intervalMs: 20 },
  );
}

test("a launch's limits and token budget are validated before anything exists, and stored on the Session", async (t) => {
  const fix = fixture(
    t,
    "pat-a-mat-limits-launch-",
    scriptOf({
      worker: [{ tool: "submit_result", args: { summary: "s", report: "r" } }],
      orchestrator: [{ tool: "submit_result", args: { summary: "s", report: "r" } }],
      reviewer: [{ tool: "accept_result", args: { feedback: "ok" } }],
    }),
  );
  const factory = new Factory({ home: fix.home, store: fix.store, env: fix.env, containers: fakeRuntime, log: (line) => fix.logs.push(line) });
  t.after(async () => {
    await factory.close();
    fix.cleanup();
  });

  const refuse = async (request: Record<string, unknown>): Promise<FactoryError> => {
    try {
      await factory.launch({ prompt: "p", model: "faux/m1", ...request } as Parameters<Factory["launch"]>[0]);
    } catch (error) {
      assert.ok(error instanceof FactoryError, `expected a FactoryError, got ${String(error)}`);
      return error;
    }
    throw new Error(`the launch ${JSON.stringify(request)} was not refused`);
  };
  for (const request of [
    { limits: { maxDepth: 0 } },
    { limits: { maxDepth: 1.5 } },
    { limits: { maxDepth: 33 } },
    { limits: { maxConcurrentActiveAgents: 0 } },
    { limits: { maxTotalSpawned: -2 } },
    { limits: { maxReviewRejections: 0 } },
    { tokenBudget: 0 },
    { tokenBudget: -1 },
    { tokenBudget: 2.5 },
  ]) {
    const error = await refuse(request);
    assert.equal(error.status, 400, `400 for ${JSON.stringify(request)}`);
    assert.equal(error.code, "invalid_request");
  }
  assert.equal(fix.store.listSessions().length, 0, "no Session was created by a refused launch");
  const sessionDirs = fs.existsSync(path.join(fix.home, "sessions")) ? fs.readdirSync(path.join(fix.home, "sessions")) : [];
  assert.deepEqual(sessionDirs, [], "no Sandbox, no Session directory and no consumed upload");

  // A valid launch stores the effective limits: the defaults where it named
  // none, null where it named unlimited.
  const defaults = await factory.launch({ prompt: "defaults", model: "faux/m1", workflow: "multi-task", autoApproveFinal: true });
  assert.deepEqual(defaults.limits, { ...DEFAULT_SESSION_LIMITS });
  assert.equal(defaults.tokenBudget, null);

  const chosen = await factory.launch({
    prompt: "chosen",
    model: "faux/m1",
    workflow: "multi-task",
    autoApproveFinal: true,
    limits: { maxDepth: null, maxTotalSpawned: 4, maxConcurrentActiveAgents: 2 },
    tokenBudget: 5000,
  });
  assert.deepEqual(chosen.limits, {
    maxDepth: null,
    maxConcurrentActiveAgents: 2,
    maxTotalSpawned: 4,
    maxReviewRejections: 5,
  });
  assert.equal(chosen.tokenBudget, 5000);
});

test("maxDepth: a Subagent's own Subagent is refused at depth 1 with an actionable Correction, and allowed when unlimited", async (t) => {
  // The root orchestrator proposes a multi-task child; that child's
  // orchestrator proposes a one-shot grandchild and is refused (limit 1) or
  // allowed (unlimited).
  const nestedScript = (withGrandchild: boolean): unknown =>
    scriptOf({
      orchestrator: [
        { tool: "propose_subagent", args: { subagents: [{ workflow: "multi-task", brief: "the child" }] } },
        { tool: "submit_result", args: { summary: "root done", report: "the child did it" } },
      ],
      "sa-1.orchestrator": [
        { tool: "propose_subagent", args: { subagents: [{ workflow: "one-shot", brief: "the grandchild" }] } },
        { tool: "submit_result", args: { summary: "child done", report: "the grandchild did it" } },
      ],
      "sa-1.reviewer": [{ tool: "accept_result", args: { feedback: "child accepted" } }],
      reviewer: [{ tool: "accept_result", args: { feedback: "root accepted" } }],
      ...(withGrandchild
        ? {
            "sa-1-1.worker": [{ tool: "submit_result", args: { summary: "grandchild done", report: "it is done" } }],
            "sa-1-1.reviewer": [{ tool: "accept_result", args: { feedback: "grandchild accepted" } }],
          }
        : {}),
    });

  // -- limit 1: the grandchild (depth 2) is refused --------------------------
  const fix = fixture(t, "pat-a-mat-limits-depth-", nestedScript(false));
  const factory = new Factory({ home: fix.home, store: fix.store, env: fix.env, containers: fakeRuntime, log: (line) => fix.logs.push(line) });
  t.after(async () => {
    await factory.close();
    fix.cleanup();
  });
  const session = await factory.launch({
    prompt: "delegate",
    model: "faux/m1",
    workflow: "multi-task",
    autoApproveFinal: true,
    limits: { maxDepth: 1 },
  });
  await completed(fix, fix.store, session.id);
  const after = factory.getSession(session.id);
  assert.deepEqual(after.subagents.map((entry) => entry.id), ["sa-1"], "the grandchild was never created");
  assert.equal(after.subagents[0]?.depth, 1, "the child is at depth 1");
  const corrections = correctionsOf(fix.home, session.id, "sa-1.orchestrator");
  assert.equal(corrections.length, 1, `one Correction to the child orchestrator: ${JSON.stringify(corrections)}`);
  assert.match(corrections[0] ?? "", /^Correction: this Subagent would be at depth 2, over this Session's maxDepth limit of 1/);
  assert.match(corrections[0] ?? "", /this run is at depth 1/);
  assert.match(corrections[0] ?? "", /Do the work in this run instead of delegating it further/);
  assert.match(corrections[0] ?? "", /Nothing changed, and the Session has not moved on/);
  // The child went on to submit its own result: the refusal cost it one turn, no more.
  assert.equal(after.subagents[0]?.status, "completed");

  // -- unlimited: the same script reaches depth 2 ----------------------------
  const open = fixture(t, "pat-a-mat-limits-depth-open-", nestedScript(true));
  const openFactory = new Factory({ home: open.home, store: open.store, env: open.env, containers: fakeRuntime, log: (line) => open.logs.push(line) });
  t.after(async () => {
    await openFactory.close();
    open.cleanup();
  });
  const openSession = await openFactory.launch({
    prompt: "delegate",
    model: "faux/m1",
    workflow: "multi-task",
    autoApproveFinal: true,
    limits: { maxDepth: null },
  });
  await completed(open, open.store, openSession.id);
  const openAfter = openFactory.getSession(openSession.id);
  assert.deepEqual(openAfter.subagents.map((entry) => entry.id).sort(), ["sa-1", "sa-1-1"], "depth 2 is allowed with maxDepth: null");
  assert.equal(openAfter.subagents.find((entry) => entry.id === "sa-1-1")?.depth, 2);
  assert.deepEqual(correctionsOf(open.home, openSession.id, "sa-1.orchestrator"), [], "no depth refusal at all");
});

test("maxTotalSpawned: a proposal past the total is refused and nothing is created; unlimited (the default) allows it", async (t) => {
  const twoChildren = scriptOf({
    orchestrator: [
      { tool: "propose_subagent", args: { subagents: [{ workflow: "one-shot", brief: "first" }] } },
      { tool: "propose_subagent", args: { subagents: [{ workflow: "one-shot", brief: "second" }] } },
      { tool: "submit_result", args: { summary: "done", report: "one child did it" } },
    ],
    "sa-1.worker": [{ tool: "submit_result", args: { summary: "a done", report: "a" } }],
    "sa-1.reviewer": [{ tool: "accept_result", args: { feedback: "a is fine" } }],
    reviewer: [{ tool: "accept_result", args: { feedback: "root accepted" } }],
  });

  // -- limit 1: the second Subagent is refused -------------------------------
  const fix = fixture(t, "pat-a-mat-limits-total-", twoChildren);
  const factory = new Factory({ home: fix.home, store: fix.store, env: fix.env, containers: fakeRuntime, log: (line) => fix.logs.push(line) });
  t.after(async () => {
    await factory.close();
    fix.cleanup();
  });
  const session = await factory.launch({
    prompt: "delegate twice",
    model: "faux/m1",
    workflow: "multi-task",
    autoApproveFinal: true,
    limits: { maxTotalSpawned: 1 },
  });
  await completed(fix, fix.store, session.id);
  assert.deepEqual(factory.getSession(session.id).subagents.map((entry) => entry.id), ["sa-1"]);
  const corrections = correctionsOf(fix.home, session.id, "orchestrator");
  assert.equal(corrections.length, 1, JSON.stringify(corrections));
  assert.match(corrections[0] ?? "", /^Correction: this Subagent would bring this Session to 2 Subagents spawned, over its maxTotalSpawned limit of 1 \(1 already spawned\)/);
  assert.match(corrections[0] ?? "", /Do the rest of the work in this run, or finish with what the Subagents produced/);
  assert.equal(fs.existsSync(path.join(fix.home, "sessions", session.id, "agents", "sa-2.worker")), false, "no Agent of the refused Subagent was opened");

  // -- unlimited: both children run -----------------------------------------
  const open = fixture(
    t,
    "pat-a-mat-limits-total-open-",
    scriptOf({
      orchestrator: [
        { tool: "propose_subagent", args: { subagents: [{ workflow: "one-shot", brief: "first" }] } },
        { tool: "propose_subagent", args: { subagents: [{ workflow: "one-shot", brief: "second" }] } },
        { tool: "submit_result", args: { summary: "done", report: "two children did it" } },
      ],
      "sa-1.worker": [{ tool: "submit_result", args: { summary: "a done", report: "a" } }],
      "sa-1.reviewer": [{ tool: "accept_result", args: { feedback: "a is fine" } }],
      "sa-2.worker": [{ tool: "submit_result", args: { summary: "b done", report: "b" } }],
      "sa-2.reviewer": [{ tool: "accept_result", args: { feedback: "b is fine" } }],
      reviewer: [{ tool: "accept_result", args: { feedback: "root accepted" } }],
    }),
  );
  const openFactory = new Factory({ home: open.home, store: open.store, env: open.env, containers: fakeRuntime, log: (line) => open.logs.push(line) });
  t.after(async () => {
    await openFactory.close();
    open.cleanup();
  });
  const openSession = await openFactory.launch({
    prompt: "delegate twice",
    model: "faux/m1",
    workflow: "multi-task",
    autoApproveFinal: true,
    limits: { maxTotalSpawned: null },
  });
  await completed(open, open.store, openSession.id);
  assert.deepEqual(openFactory.getSession(openSession.id).subagents.map((entry) => entry.id), ["sa-1", "sa-2"]);
  assert.deepEqual(correctionsOf(open.home, openSession.id, "orchestrator"), []);
});

test("maxConcurrentActiveAgents: a batch bigger than the limit is refused with an actionable Correction; unlimited allows it", async (t) => {
  // Two proposals in one call with nothing else running crosses a limit of 1;
  // a single proposal then fits. With the limit unlimited the batch runs.
  const batchFirst = (twoChildren: boolean): unknown =>
    scriptOf({
      orchestrator: [
        {
          tool: "propose_subagent",
          args: {
            subagents: [
              { workflow: "one-shot", brief: "a" },
              { workflow: "one-shot", brief: "b" },
            ],
          },
        },
        ...(twoChildren
          ? [{ tool: "submit_result" as const, args: { summary: "both", report: "both done" } }]
          : [
              { tool: "propose_subagent" as const, args: { subagents: [{ workflow: "one-shot", brief: "just one" }] } },
              { tool: "submit_result" as const, args: { summary: "one", report: "one done" } },
            ]),
      ],
      "sa-1.worker": [{ tool: "submit_result", args: { summary: "a done", report: "a" } }],
      "sa-1.reviewer": [{ tool: "accept_result", args: { feedback: "a is fine" } }],
      ...(twoChildren
        ? {
            "sa-2.worker": [{ tool: "submit_result", args: { summary: "b done", report: "b" } }],
            "sa-2.reviewer": [{ tool: "accept_result", args: { feedback: "b is fine" } }],
          }
        : {}),
      reviewer: [{ tool: "accept_result", args: { feedback: "root accepted" } }],
    });

  const fix = fixture(t, "pat-a-mat-limits-concurrency-", batchFirst(false));
  const factory = new Factory({ home: fix.home, store: fix.store, env: fix.env, containers: fakeRuntime, log: (line) => fix.logs.push(line) });
  t.after(async () => {
    await factory.close();
    fix.cleanup();
  });
  const session = await factory.launch({
    prompt: "delegate a batch",
    model: "faux/m1",
    workflow: "multi-task",
    autoApproveFinal: true,
    limits: { maxConcurrentActiveAgents: 1 },
  });
  await completed(fix, fix.store, session.id);
  assert.deepEqual(factory.getSession(session.id).subagents.map((entry) => entry.id), ["sa-1"], "only the single Subagent ran");
  const corrections = correctionsOf(fix.home, session.id, "orchestrator");
  assert.equal(corrections.length, 1, JSON.stringify(corrections));
  assert.match(corrections[0] ?? "", /^Correction: this proposal of 2 Subagents would make 2 concurrent active Agents/);
  assert.match(corrections[0] ?? "", /no other Agent is working, plus 2 proposed/);
  assert.match(corrections[0] ?? "", /maxConcurrentActiveAgents limit of 1/);
  assert.match(corrections[0] ?? "", /Propose at most 1 Subagent\(s\) at a time/);

  // -- unlimited: the batch of two runs --------------------------------------
  const open = fixture(t, "pat-a-mat-limits-concurrency-open-", batchFirst(true));
  const openFactory = new Factory({ home: open.home, store: open.store, env: open.env, containers: fakeRuntime, log: (line) => open.logs.push(line) });
  t.after(async () => {
    await openFactory.close();
    open.cleanup();
  });
  const openSession = await openFactory.launch({
    prompt: "delegate a batch",
    model: "faux/m1",
    workflow: "multi-task",
    autoApproveFinal: true,
    limits: { maxConcurrentActiveAgents: null },
  });
  await completed(open, open.store, openSession.id);
  assert.deepEqual(openFactory.getSession(openSession.id).subagents.map((entry) => entry.id), ["sa-1", "sa-2"]);
  assert.deepEqual(correctionsOf(open.home, openSession.id, "orchestrator"), []);
});

test("the limits are persisted on the Session and enforced again after a daemon restart", async (t) => {
  // The orchestrator proposes one Subagent, and proposes another one when the
  // first is over. maxTotalSpawned is 1: the second proposal must be refused —
  // before and after the restart. The child's worker is slow enough that the
  // Factory is closed while the child is still running.
  const fix = fixture(
    t,
    "pat-a-mat-limits-recovery-",
    scriptOf({
      orchestrator: [
        { tool: "propose_subagent", args: { subagents: [{ workflow: "one-shot", brief: "first" }] } },
        { tool: "propose_subagent", args: { subagents: [{ workflow: "one-shot", brief: "second" }] } },
        { tool: "submit_result", args: { summary: "done", report: "one child did it" } },
      ],
      "sa-1.worker": [{ tool: "submit_result", args: { summary: "a done", report: "a" } }],
      "sa-1.reviewer": [{ tool: "accept_result", args: { feedback: "a is fine" } }],
      reviewer: [{ tool: "accept_result", args: { feedback: "root accepted" } }],
    }),
  );

  const limits: SessionLimits = {
    maxDepth: 3,
    maxConcurrentActiveAgents: 4,
    maxTotalSpawned: 1,
    maxReviewRejections: 5,
  };
  const first = new Factory({ home: fix.home, store: fix.store, env: fix.env, containers: fakeRuntime, log: (line) => fix.logs.push(line) });
  const launched = await first.launch({
    prompt: "delegate once",
    model: "faux/m1",
    workflow: "multi-task",
    autoApproveFinal: true,
    limits,
  });
  // Stop the Factory once the Subagent exists (it is in flight, or finished).
  await waitFor(
    "the Subagent to be recorded",
    async () => (fix.store.getSession(launched.id)?.subagents.length === 1 ? true : null),
    { timeoutMs: 30_000, intervalMs: 10 },
  );
  await first.close();

  // A second Factory on the same data directory resumes the Session with the
  // limits it was launched with.
  const logsAfter: string[] = [];
  const second = new Factory({ home: fix.home, store: fix.store, env: fix.env, containers: fakeRuntime, log: (line) => logsAfter.push(line) });
  t.after(async () => {
    await second.close();
    fix.cleanup();
  });
  await second.recover();
  assert.deepEqual(fix.store.getSession(launched.id)?.limits, limits, "the limits survive the restart");
  await waitFor(
    "the resumed Session to complete",
    async () => {
      const row = fix.store.getSession(launched.id);
      if (row === null) return null;
      if (row.status === "failed") throw new Error(`the Session failed: ${row.error ?? ""}\n${logsAfter.join("\n")}`);
      return row.status === "completed" ? row : null;
    },
    { timeoutMs: 60_000, intervalMs: 20 },
  );
  const resumed = second.getSession(launched.id);
  assert.deepEqual(resumed.subagents.map((entry) => entry.id), ["sa-1"], "the resumed run refused the second Subagent too");
  const corrections = correctionsOf(fix.home, launched.id, "orchestrator");
  assert.equal(corrections.length, 1, `one Correction, in the resumed run: ${JSON.stringify(corrections)}`);
  assert.match(corrections[0] ?? "", /maxTotalSpawned limit of 1/);
});

// ---------------------------------------------------------------------------
// The token budget
// ---------------------------------------------------------------------------

/** A one-shot script whose turns each report 60 tokens: worker submits, reviewer asks for changes, worker again, reviewer accepts. */
function budgetScript(): unknown {
  const usage = { input: 40, output: 20 };
  return {
    agents: {
      worker: [
        { text: "submitting", toolCalls: [{ name: "submit_result", arguments: { summary: "first", report: "r" } }], usage },
        { text: "submitting again", toolCalls: [{ name: "submit_result", arguments: { summary: "second", report: "r" } }], usage },
        { text: "submitting a third time", toolCalls: [{ name: "submit_result", arguments: { summary: "third", report: "r" } }], usage },
        { text: "submitting a fourth time", toolCalls: [{ name: "submit_result", arguments: { summary: "fourth", report: "r" } }], usage },
      ],
      reviewer: [
        {
          text: "asking for changes",
          toolCalls: [{ name: "request_result_changes", arguments: { feedback: "not yet", required: ["more"] } }],
          usage,
        },
        { text: "accepting", toolCalls: [{ name: "accept_result", arguments: { feedback: "good" } }], usage },
        { text: "accepting again", toolCalls: [{ name: "accept_result", arguments: { feedback: "good" } }], usage },
        { text: "accepting a third time", toolCalls: [{ name: "accept_result", arguments: { feedback: "good" } }], usage },
      ],
    },
  };
}

function tokenTotalOf(session: Session): number {
  return session.usage.tokens.total;
}

async function pausedOnBudget(fix: Fixture, store: FactoryStore, sessionId: string): Promise<void> {
  await waitFor(
    "the Session to be blocked on its token budget",
    async () => {
      const row = store.getSession(sessionId);
      if (row === null) return null;
      if (row.status === "failed") throw new Error(`the Session failed: ${row.error ?? ""}\n${fix.logs.join("\n")}`);
      return row.paused && row.pauseReason === "token_budget" ? row : null;
    },
    { timeoutMs: 60_000, intervalMs: 20 },
  );
}

test("an exhausted token budget blocks the Session once, stops further model requests, and raising the budget lets it finish", async (t) => {
  const fix = fixture(t, "pat-a-mat-budget-", budgetScript());
  const factory = new Factory({ home: fix.home, store: fix.store, env: fix.env, containers: fakeRuntime, log: (line) => fix.logs.push(line) });
  t.after(async () => {
    await factory.close();
    fix.cleanup();
  });
  const launched = await factory.launch({ prompt: "spend tokens", model: "faux/m1", autoApproveFinal: true, tokenBudget: 100 });
  assert.equal(launched.tokenBudget, 100);
  await pausedOnBudget(fix, fix.store, launched.id);

  const blocked = factory.getSession(launched.id);
  assert.equal(blocked.paused, true);
  assert.equal(blocked.pauseReason, "token_budget");
  assert.equal(blocked.status, "worker_working", "the rejection sent the run back to the worker, where the gate holds it");
  const used = tokenTotalOf(blocked);
  assert.ok(used >= 100, `the usage total crossed the budget: ${used}`);
  assert.equal(readTrace(fix.traceFile).length, 2, "two model requests were made; the third waits at the pause gate");
  // The needs-you inbox lists the blocked Session, derived from the pause.
  const blockedItem = factory.inbox().items.find((item) => item.id === `blocked:${launched.id}`);
  assert.ok(blockedItem !== undefined, `a blocked inbox item: ${JSON.stringify(factory.inbox().items.map((item) => item.id))}`);
  assert.match(blockedItem.text, /reached its token budget/);
  assert.match(blockedItem.text, /Raise its token budget/);
  // One notification, to the Session's own recipients (not owner-only), naming the numbers.
  const notifications = factory.notificationList({ sessionId: launched.id }).filter((entry) => entry.kind === "session_blocked");
  assert.equal(notifications.length, 1);
  assert.match(notifications[0]?.message ?? "", new RegExp(`has used ${used} tokens, reaching its token budget of 100`));
  // Without the Operator's own address configured a Session has no recipients
  // to email, so the delivery is recorded as skipped (ticket 15); the e2e
  // checks that the email goes to the Session's recipients.
  assert.equal(notifications[0]?.delivery.status, "skipped");

  // A blocked Session cannot be resumed while the budget is exhausted: it
  // would make one more request past the budget.
  await assert.rejects(
    () => factory.resume(launched.id),
    (error: unknown) => error instanceof FactoryError && error.status === 409 && error.code === "invalid_state",
  );

  // Raising the budget above the used total clears the block and the Session carries on.
  const raised = factory.setTokenBudget(launched.id, 1000);
  assert.equal(raised.paused, false);
  assert.equal(raised.pauseReason, null);
  assert.equal(raised.tokenBudget, 1000);
  assert.equal(
    factory.inbox().items.some((item) => item.id === `blocked:${launched.id}`),
    false,
    "the inbox item clears with the block",
  );
  await completed(fix, fix.store, launched.id);
  const finished = factory.getSession(launched.id);
  assert.equal(finished.status, "completed");
  assert.ok(tokenTotalOf(finished) >= 180, `the Session went on spending after the raise: ${tokenTotalOf(finished)}`);
  assert.equal(
    factory.notificationList({ sessionId: launched.id }).filter((entry) => entry.kind === "session_blocked").length,
    1,
    "no second block while the Session stays under its raised budget",
  );
});

test("crossing a raised budget blocks again, and an unlimited or omitted budget never blocks", async (t) => {
  // -- crossing the raised budget again -------------------------------------
  const fix = fixture(t, "pat-a-mat-budget-again-", budgetScript());
  const factory = new Factory({ home: fix.home, store: fix.store, env: fix.env, containers: fakeRuntime, log: (line) => fix.logs.push(line) });
  t.after(async () => {
    await factory.close();
    fix.cleanup();
  });
  const launched = await factory.launch({ prompt: "spend tokens", model: "faux/m1", autoApproveFinal: true, tokenBudget: 100 });
  await pausedOnBudget(fix, fix.store, launched.id);
  const used = tokenTotalOf(factory.getSession(launched.id));
  // Raise it to just above what the Session has used: the next request crosses it again.
  const raised = factory.setTokenBudget(launched.id, used + 1);
  assert.equal(raised.paused, false);
  await pausedOnBudget(fix, fix.store, launched.id);
  const again = factory.getSession(launched.id);
  assert.equal(again.paused, true, "the raised budget was crossed too");
  const blocks = factory.notificationList({ sessionId: launched.id }).filter((entry) => entry.kind === "session_blocked");
  assert.equal(blocks.length, 2, "a second crossing is a second notification");
  assert.notEqual(blocks[0]?.id, blocks[1]?.id, "the second crossing has a dedupe key of its own");
  assert.notEqual(blocks[0]?.message, blocks[1]?.message, "each names the budget and the tokens used at its crossing");
  // Removing the budget altogether lets it finish.
  factory.setTokenBudget(launched.id, null);
  await completed(fix, fix.store, launched.id);
  assert.equal(factory.getSession(launched.id).status, "completed");

  // -- no budget at all: it completes and is never blocked -------------------
  const free = fixture(t, "pat-a-mat-budget-none-", budgetScript());
  const freeFactory = new Factory({ home: free.home, store: free.store, env: free.env, containers: fakeRuntime, log: (line) => free.logs.push(line) });
  t.after(async () => {
    await freeFactory.close();
    free.cleanup();
  });
  const noBudget = await freeFactory.launch({ prompt: "spend tokens", model: "faux/m1", autoApproveFinal: true });
  assert.equal(noBudget.tokenBudget, null);
  await completed(free, free.store, noBudget.id);
  const done = freeFactory.getSession(noBudget.id);
  assert.equal(done.status, "completed");
  assert.equal(done.paused, false);
  assert.equal(done.pauseReason, null);
  assert.ok(tokenTotalOf(done) >= 180, `it really spent tokens: ${tokenTotalOf(done)}`);
  assert.equal(
    freeFactory.notificationList({ sessionId: noBudget.id }).filter((entry) => entry.kind === "session_blocked").length,
    0,
  );
});

test("the budget check is idempotent: two usage records arriving together give one pause and one notification", async (t) => {
  const fix = fixture(t, "pat-a-mat-budget-once-", {
    agents: {
      // A slow first turn: the Session is mid-request while the two usage
      // records below arrive (they are what two Agents finishing at the same
      // moment look like on the event loop).
      worker: [
        {
          text: "thinking",
          delayMs: 400,
          usage: { input: 1 },
          toolCalls: [{ name: "submit_result", arguments: { summary: "s", report: "r" } }],
        },
      ],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "ok" } }] }],
    },
  });
  const factory = new Factory({ home: fix.home, store: fix.store, env: fix.env, containers: fakeRuntime, log: (line) => fix.logs.push(line) });
  t.after(async () => {
    await factory.close();
    fix.cleanup();
  });
  const session = await factory.launch({ prompt: "spend tokens", model: "faux/m1", autoApproveFinal: true, tokenBudget: 100 });
  await waitFor("the Session to be running", async () => (fix.store.getSession(session.id)?.status === "worker_working" ? true : null), {
    timeoutMs: 30_000,
    intervalMs: 5,
  });
  const tokens = { input: 60, output: 0, cacheRead: 0, cacheWrite: 0 };
  const first = factory.recordUsage({ requestKey: "aux:1", sessionId: session.id, providerId: "faux", modelId: "m1", tokens });
  const second = factory.recordUsage({ requestKey: "aux:2", sessionId: session.id, providerId: "faux", modelId: "m1", tokens });
  assert.equal(first?.recorded, true);
  assert.equal(second?.recorded, true);
  const row = fix.store.getSession(session.id);
  assert.equal(row?.paused, true, "blocked");
  assert.equal(row?.pauseReason, "token_budget");
  const blocks = factory.notificationList({ sessionId: session.id }).filter((entry) => entry.kind === "session_blocked");
  assert.equal(blocks.length, 1, `one block for both records: ${JSON.stringify(blocks.map((entry) => entry.message))}`);
  // A repeated key is not a new record: it changes nothing and blocks nothing more.
  const repeated = factory.recordUsage({ requestKey: "aux:1", sessionId: session.id, providerId: "faux", modelId: "m1", tokens });
  assert.equal(repeated?.recorded, false);
  assert.equal(factory.notificationList({ sessionId: session.id }).filter((entry) => entry.kind === "session_blocked").length, 1);
});

test("a budget that runs out during an Operator's pause leaves the pause the Operator's, and a resume is refused until it is raised", async (t) => {
  const fix = fixture(t, "pat-a-mat-budget-operator-", budgetScript());
  const factory = new Factory({ home: fix.home, store: fix.store, env: fix.env, containers: fakeRuntime, log: (line) => fix.logs.push(line) });
  t.after(async () => {
    await factory.close();
    fix.cleanup();
  });
  const { id } = await factory.launch({ prompt: "spend tokens", model: "faux/m1", autoApproveFinal: true, tokenBudget: 1000 });
  await factory.pause(id);
  const tokens = { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 };
  factory.recordUsage({ requestKey: "aux:1", sessionId: id, providerId: "faux", modelId: "m1", tokens });
  assert.equal(factory.getSession(id).pauseReason, "operator");
  const raised = factory.setTokenBudget(id, 1500);
  assert.deepEqual([raised.paused, raised.pauseReason], [true, "operator"], "only the Operator ends their own pause");

  factory.recordUsage({ requestKey: "aux:2", sessionId: id, providerId: "faux", modelId: "m1", tokens });
  await assert.rejects(
    () => factory.resume(id),
    (error: unknown) => error instanceof FactoryError && error.code === "invalid_state" && /token budget/.test(error.message),
  );
  assert.equal(factory.getSession(id).pauseReason, "token_budget", "the Operator wants it to run: only the budget holds it");
  assert.equal(factory.setTokenBudget(id, 100_000).paused, false);
  await completed(fix, fix.store, id);
});

test("the token budget is per Session and survives a restart: a paused Session stays paused, with no new model request", async (t) => {
  const fix = fixture(t, "pat-a-mat-budget-restart-", budgetScript());
  const first = new Factory({ home: fix.home, store: fix.store, env: fix.env, containers: fakeRuntime, log: (line) => fix.logs.push(line) });
  const launched = await first.launch({ prompt: "spend tokens", model: "faux/m1", autoApproveFinal: true, tokenBudget: 100 });
  await pausedOnBudget(fix, fix.store, launched.id);
  const requestsBefore = readTrace(fix.traceFile).length;
  await first.close();

  const second = new Factory({ home: fix.home, store: fix.store, env: fix.env, containers: fakeRuntime, log: (line) => fix.logs.push(line) });
  t.after(async () => {
    await second.close();
    fix.cleanup();
  });
  await second.recover();
  const recovered = second.getSession(launched.id);
  assert.equal(recovered.paused, true, "the pause is durable");
  assert.equal(recovered.pauseReason, "token_budget");
  assert.equal(recovered.tokenBudget, 100);
  // Nothing was asked of a model: the recovered run parks at the pause gate.
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(readTrace(fix.traceFile).length, requestsBefore, "a recovered paused Session makes no model request");
  assert.equal(fix.store.getSession(launched.id)?.paused, true);
  // Raising the budget after the restart lets it finish.
  second.setTokenBudget(launched.id, 10_000);
  await waitFor(
    "the Session to complete after the raise",
    async () => {
      const row = fix.store.getSession(launched.id);
      if (row === null) return null;
      if (row.status === "failed") throw new Error(`the Session failed: ${row.error ?? ""}`);
      return row.status === "completed" ? row : null;
    },
    { timeoutMs: 60_000, intervalMs: 20 },
  );
});

test("a Session's review-rejection limit blocks its own run for the Operator, and resuming lets it go on", async (t) => {
  // The reviewer asks for changes twice, then accepts; maxReviewRejections is 2,
  // so the second rejection blocks the Session instead of looping on.
  const fix = fixture(t, "pat-a-mat-review-limit-", {
    agents: {
      worker: [
        { text: "first attempt", toolCalls: [{ name: "submit_result", arguments: { summary: "first", report: "r" } }] },
        { text: "second attempt", toolCalls: [{ name: "submit_result", arguments: { summary: "second", report: "r" } }] },
        { text: "third attempt", toolCalls: [{ name: "submit_result", arguments: { summary: "third", report: "r" } }] },
      ],
      reviewer: [
        { text: "no", toolCalls: [{ name: "request_result_changes", arguments: { feedback: "not yet", required: ["more"] } }] },
        { text: "no again", toolCalls: [{ name: "request_result_changes", arguments: { feedback: "still not", required: ["even more"] } }] },
        { text: "yes", toolCalls: [{ name: "accept_result", arguments: { feedback: "good" } }] },
      ],
    },
  });
  const factory = new Factory({ home: fix.home, store: fix.store, env: fix.env, containers: fakeRuntime, log: (line) => fix.logs.push(line) });
  t.after(async () => {
    await factory.close();
    fix.cleanup();
  });
  const launched = await factory.launch({
    prompt: "iterate",
    model: "faux/m1",
    autoApproveFinal: true,
    workflow: "one-shot",
    limits: { maxReviewRejections: 2 },
  });
  await waitFor(
    "the Session to be blocked on its review-rejection limit",
    async () => {
      const row = fix.store.getSession(launched.id);
      if (row === null) return null;
      if (row.status === "failed") throw new Error(`the Session failed: ${row.error ?? ""}\n${fix.logs.join("\n")}`);
      return row.paused && row.pauseReason === "review_limit" ? row : null;
    },
    { timeoutMs: 60_000, intervalMs: 20 },
  );
  const blocked = factory.getSession(launched.id);
  assert.equal(blocked.pauseReason, "review_limit");
  assert.equal(blocked.status, "worker_working", "the second rejection sent the run back to the worker, parked at the gate");
  assert.equal(readTrace(fix.traceFile).length, 4, "two rounds, then the worker's third request waits at the gate");
  const item = factory.inbox().items.find((entry) => entry.id === `blocked:${launched.id}`);
  assert.ok(item !== undefined, "the needs-you inbox lists it");
  assert.match(item.text, /reviewer rejected the work as often as the Session's review-rejection limit allows/);
  const blocks = factory.notificationList({ sessionId: launched.id }).filter((entry) => entry.kind === "session_blocked");
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0]?.kind, "session_blocked");
  assert.match(blocks[0]?.message ?? "", /rejected the work 2 time\(s\) with request_result_changes, reaching this Session's maxReviewRejections limit of 2/);

  // Resuming lets the work go on; the reviewer accepts and the Session completes.
  await factory.resume(launched.id);
  await completed(fix, fix.store, launched.id);
  assert.equal(factory.getSession(launched.id).status, "completed");
  assert.equal(
    factory.notificationList({ sessionId: launched.id }).filter((entry) => entry.kind === "session_blocked").length,
    1,
    "no further block once the reviewer accepted",
  );
});

test("a Subagent's run that reaches the review-rejection limit fails, and its parent orchestrator is told why", async (t) => {
  const fix = fixture(t, "pat-a-mat-review-limit-child-", {
    agents: {
      orchestrator: [
        { toolCalls: [{ name: "propose_subagent", arguments: { subagents: [{ workflow: "one-shot", brief: "the child" }] } }] },
        { toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "the child failed" } }] },
      ],
      "sa-1.worker": [{ toolCalls: [{ name: "submit_result", arguments: { summary: "s", report: "r" } }] }],
      "sa-1.reviewer": [
        { toolCalls: [{ name: "request_result_changes", arguments: { feedback: "no", required: ["more"] } }] },
        { toolCalls: [{ name: "request_result_changes", arguments: { feedback: "no", required: ["more"] } }] },
      ],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "root accepted" } }] }],
    },
  });
  const factory = new Factory({ home: fix.home, store: fix.store, env: fix.env, containers: fakeRuntime, log: (line) => fix.logs.push(line) });
  t.after(async () => {
    await factory.close();
    fix.cleanup();
  });
  const launched = await factory.launch({
    prompt: "delegate",
    model: "faux/m1",
    workflow: "multi-task",
    autoApproveFinal: true,
    limits: { maxReviewRejections: 1 },
  });
  await completed(fix, fix.store, launched.id);
  const session = factory.getSession(launched.id);
  assert.equal(session.status, "completed", "the Session is not blocked: the child's run ended");
  assert.equal(session.paused, false);
  assert.equal(session.subagents.length, 1);
  assert.equal(session.subagents[0]?.status, "failed");
  assert.match(
    session.subagents[0]?.error ?? "",
    /request_result_changes 1 time\(s\), reaching this Session's maxReviewRejections limit of 1/,
  );
  // The orchestrator was told the outcome and why.
  const openings = transcriptEntries(fix.home, launched.id, "orchestrator")
    .map((entry) => entry.message?.content)
    .filter((content): content is Array<{ type?: string; text?: string }> => Array.isArray(content))
    .flat()
    .map((block) => (typeof block.text === "string" ? block.text : ""))
    .join("\n");
  assert.match(openings, /Subagent sa-1 is over \(failed\)/);
  assert.match(openings, /Why it did not complete: .*maxReviewRejections limit of 1/);
  assert.equal(
    factory.notificationList({ sessionId: launched.id }).filter((entry) => entry.kind === "session_blocked").length,
    0,
    "a child run at the cap does not block the Session",
  );
});

test("a review-rejection block is not re-applied by a replay: a resumed Session that restarts goes on", async (t) => {
  const fix = fixture(t, "pat-a-mat-review-limit-restart-", {
    agents: {
      // The turns after the restart point appear twice: whether the request
      // that was in flight when the Factory stopped was recorded decides which
      // faux turn the resumed Agent takes, and both must lead to the same end.
      worker: [
        { text: "first attempt", toolCalls: [{ name: "submit_result", arguments: { summary: "first", report: "r" } }] },
        { text: "second attempt", toolCalls: [{ name: "submit_result", arguments: { summary: "second", report: "r" } }] },
        { text: "second attempt", toolCalls: [{ name: "submit_result", arguments: { summary: "second", report: "r" } }] },
      ],
      reviewer: [
        { text: "no", toolCalls: [{ name: "request_result_changes", arguments: { feedback: "not yet", required: ["more"] } }] },
        { text: "yes", toolCalls: [{ name: "accept_result", arguments: { feedback: "good" } }] },
        { text: "yes", toolCalls: [{ name: "accept_result", arguments: { feedback: "good" } }] },
      ],
    },
  });
  const first = new Factory({ home: fix.home, store: fix.store, env: fix.env, containers: fakeRuntime, log: (line) => fix.logs.push(line) });
  const launched = await first.launch({
    prompt: "iterate once",
    model: "faux/m1",
    autoApproveFinal: true,
    workflow: "one-shot",
    limits: { maxReviewRejections: 1 },
  });
  await waitFor(
    "the Session to be blocked on its review-rejection limit",
    async () => {
      const row = fix.store.getSession(launched.id);
      return row !== null && row.paused && row.pauseReason === "review_limit" ? row : null;
    },
    { timeoutMs: 60_000, intervalMs: 20 },
  );
  // The Operator resumes it, and the Factory stops before the run goes on.
  await first.resume(launched.id);
  await first.close();

  const logsAfter: string[] = [];
  const second = new Factory({ home: fix.home, store: fix.store, env: fix.env, containers: fakeRuntime, log: (line) => logsAfter.push(line) });
  t.after(async () => {
    await second.close();
    fix.cleanup();
  });
  await second.recover();
  await waitFor(
    "the resumed Session to complete",
    async () => {
      const row = fix.store.getSession(launched.id);
      if (row === null) return null;
      if (row.status === "failed") throw new Error(`the Session failed: ${row.error ?? ""}\n${logsAfter.join("\n")}`);
      return row.status === "completed" ? row : null;
    },
    { timeoutMs: 60_000, intervalMs: 20 },
  );
  const done = second.getSession(launched.id);
  assert.equal(done.status, "completed");
  assert.equal(done.paused, false, "the replayed rejection did not block the resumed Session again");
});

test("the Factory's own check at the spawn point refuses a Workflow that spawns without validating", async (t) => {
  // The built-in Workflows validate a proposal before they spawn anything. A
  // Workflow that calls `host.runSubagents` on its own — this one does — is
  // held by the Factory's second check in `#runSubagents`: the spawn is refused
  // with the same reason, and the transition's throw fails the Session.
  const spawner: WorkflowDefinition<{ spawned: string[] }> = {
    name: "spawner",
    title: "Spawner: spawns two Subagents without validating them.",
    slots: [{ id: "worker", role: "worker", name: "Worker", overlay: "scratch" }],
    controlTools: [
      {
        name: "spawn_two",
        label: "Spawn Two",
        description: "Spawn two Subagents at once.",
        roles: ["worker"],
        parameters: Type.Object({}),
        accepted: "Spawning.",
      },
    ],
    defaultBindings: { worker: { definition: "worker" } },
    initialState: "worker_working",
    initialData: () => ({ spawned: [] }),
    states: {
      worker_working: {
        kind: "agent",
        slot: "worker",
        legal: ["spawn_two"],
        opening: ({ prompt }) => ({ purpose: "task", text: prompt }),
        transition: async ({ data, host }) => {
          const outcomes = await host.runSubagents([
            { key: "1", workflow: "one-shot", brief: "a" },
            { key: "2", workflow: "one-shot", brief: "b" },
          ]);
          data.spawned = outcomes.map((outcome) => outcome.id);
          return "completed";
        },
      },
      completed: { kind: "terminal", outcome: "completed" },
      failed: { kind: "terminal", outcome: "failed" },
      aborted: { kind: "terminal", outcome: "aborted" },
    },
  };
  const script = scriptOf({
    worker: [{ tool: "spawn_two", args: {} }],
    "sa-1.worker": [{ tool: "submit_result", args: { summary: "a done", report: "a" } }],
    "sa-1.reviewer": [{ tool: "accept_result", args: { feedback: "a is fine" } }],
    "sa-2.worker": [{ tool: "submit_result", args: { summary: "b done", report: "b" } }],
    "sa-2.reviewer": [{ tool: "accept_result", args: { feedback: "b is fine" } }],
  });

  // Limit 1: spawning two at once is refused and nothing is created.
  const fix = fixture(t, "pat-a-mat-limits-spawner-", script);
  const factory = new Factory({
    home: fix.home,
    store: fix.store,
    env: fix.env,
    containers: fakeRuntime,
    workflows: [spawner],
    log: (line) => fix.logs.push(line),
  });
  t.after(async () => {
    await factory.close();
    fix.cleanup();
  });
  const refused = await factory.launch({
    prompt: "spawn two",
    model: "faux/m1",
    workflow: "spawner" as never,
    autoApproveFinal: true,
    limits: { maxTotalSpawned: 1 },
  });
  await waitFor(
    "the Session to fail on the refused spawn",
    async () => {
      const row = fix.store.getSession(refused.id);
      return row !== null && row.status === "failed" ? row : null;
    },
    { timeoutMs: 30_000, intervalMs: 20 },
  );
  const failed = factory.getSession(refused.id);
  assert.match(failed.error ?? "", /^this proposal of 2 Subagents would bring this Session to 2 Subagents spawned, over its maxTotalSpawned limit of 1/);
  assert.deepEqual(fix.store.getSession(refused.id)?.subagents, [], "nothing was created for the refused spawn");

  // The same Workflow with room for both spawns both.
  const room = fixture(t, "pat-a-mat-limits-spawner-room-", script);
  const openFactory = new Factory({
    home: room.home,
    store: room.store,
    env: room.env,
    containers: fakeRuntime,
    workflows: [spawner],
    log: (line) => room.logs.push(line),
  });
  t.after(async () => {
    await openFactory.close();
    room.cleanup();
  });
  const ok = await openFactory.launch({
    prompt: "spawn two",
    model: "faux/m1",
    workflow: "spawner" as never,
    autoApproveFinal: true,
    limits: { maxTotalSpawned: 2 },
  });
  await waitFor(
    "the Session to complete",
    async () => {
      const row = room.store.getSession(ok.id);
      if (row === null) return null;
      if (row.status === "failed") throw new Error(`the Session failed: ${row.error ?? ""}`);
      return row.status === "completed" ? row : null;
    },
    { timeoutMs: 60_000, intervalMs: 20 },
  );
  assert.deepEqual(openFactory.getSession(ok.id).subagents.map((entry) => entry.id), ["sa-1", "sa-2"]);
});

