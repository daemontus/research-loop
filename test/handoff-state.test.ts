/**
 * The Session state a `handoff-restart` Compaction puts into its fresh context
 * (ticket 29): `renderHandoffState`.
 *
 * A pure renderer with one documented line per fact, so the format a model
 * reads and a test matches is pinned here rather than inferred from a daemon
 * run. The fixture is a `Session`-shaped object carrying only the fields the
 * renderer reads (its `plan`, `subagents`, `usage` and `tokenBudget` branches).
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Session } from "../src/schema.ts";
import { renderHandoffState } from "../src/sessions/handoff-state.ts";

const AT = "2026-05-01T12:34:56.789Z";

/** A Session record as the renderer reads it (the rest of `Session` is not consulted). */
function sessionOf(extra: Partial<Session> = {}): Session {
  return {
    id: "ses_abc123",
    workflow: "one-shot",
    status: "worker_working",
    paused: false,
    plan: null,
    subagents: [],
    tokenBudget: null,
    usage: {
      requests: 3,
      unpricedRequests: 0,
      tokens: { input: 8000, output: 2000, cacheRead: 2000, cacheWrite: 345, total: 12345 },
      costMicros: 700,
    },
    ...extra,
  } as unknown as Session;
}

test("one line per fact, in the documented order, with `plan: none` and no budget", () => {
  const state = renderHandoffState({
    session: sessionOf(),
    slot: "worker",
    role: "worker",
    agentId: "agt_1234",
    at: AT,
  });
  assert.equal(
    state,
    [
      "workflow: one-shot",
      "session: ses_abc123",
      "status: worker_working (paused: no)",
      "agent: worker, role worker, agent agt_1234",
      "plan: none",
      "subagents: none",
      "usage: 12345 tokens, 700 micro-USD",
      "token budget: none",
      `at: ${AT}`,
    ].join("\n"),
  );
  // Every line is `key: value`; `at` is last so a test can ignore it.
  assert.deepEqual(
    state.split("\n").map((line) => line.slice(0, line.indexOf(":"))),
    ["workflow", "session", "status", "agent", "plan", "subagents", "usage", "token budget", "at"],
  );
});

test("a Plan, Subagents, a token budget and a pause are all rendered", () => {
  const state = renderHandoffState({
    session: sessionOf({
      status: "worker_task",
      paused: true,
      tokenBudget: 50_000,
      plan: {
        version: 2,
        status: "approved",
        title: "Write the notes",
        summary: "two tasks",
        tasks: [
          {
            id: "t1",
            title: "First",
            description: "d",
            acceptanceCriteria: ["c"],
            status: "done",
          },
          {
            id: "t2",
            title: "Second",
            description: "d",
            acceptanceCriteria: ["c"],
            status: "in_progress",
          },
          {
            id: "t3",
            title: "Third",
            description: "d",
            acceptanceCriteria: ["c"],
            status: "pending",
          },
        ],
      },
      subagents: [
        { id: "sa-1", status: "completed" },
        { id: "sa-2", status: "working" },
        { id: "sa-3", status: "completed" },
      ] as Session["subagents"],
    }),
    slot: "sa-2.worker",
    role: "worker",
    agentId: null,
    at: AT,
  });
  const lines = state.split("\n");
  assert.equal(lines[2], "status: worker_task (paused: yes)");
  assert.equal(lines[3], "agent: sa-2.worker, role worker", "an Agent with no row id says so by leaving it out");
  assert.equal(
    lines[4],
    'plan: approved, version 2, "Write the notes": 1 of 3 tasks done (t1 done, t2 in_progress, t3 pending)',
  );
  assert.equal(lines[5], "subagents: 3 (2 completed, 1 working)", "counted by status, in the order they appear");
  assert.equal(lines[6], "usage: 12345 tokens, 700 micro-USD");
  assert.equal(lines[7], "token budget: 50000 tokens (12345 used)");
  assert.equal(lines[8], `at: ${AT}`);
  // Nothing in the state is a Secret value or a name: the renderer never reads them.
  assert.equal(/secret|token:/i.test(state.replace("token budget", "").replace("12345 tokens", "")), false);
});
