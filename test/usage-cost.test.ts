/**
 * Usage and the cost estimate (ticket 13), as pure logic and as rollups.
 *
 * The first half checks the formula of `src/usage/cost.ts`: each token
 * category, exact decimal arithmetic, the rounding to a whole micro-USD, the
 * cache-price fallback and the unpriced case. The second half records usage
 * through the Factory's store and checks the rollups per Agent, Session,
 * Provider and UTC day — including two Providers with different prices and a
 * request recorded just before and just after midnight UTC — and that a
 * repeated request key changes nothing.
 *
 * The end-to-end half (a real daemon and a real Session) is
 * `test/usage-e2e.test.ts`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Value } from "typebox/value";

import { resolvePaths } from "../src/daemon/paths.ts";
import { FactoryStore, SCHEMA_VERSION } from "../src/daemon/store.ts";
import { UsageReport } from "../src/schema.ts";
import {
  MICROS_PER_USD,
  NO_TOKENS,
  addToUsageTotals,
  effectiveRates,
  emptyUsageTotals,
  estimateCostMicros,
  tokenCountsOf,
  tokenTotal,
  usageTokensOf,
  utcDayOf,
} from "../src/usage/cost.ts";
import { parseFauxScript } from "../src/models/faux.ts";
import { costLabel, formatCostMicros, formatTokens, sumUsage, tokenBreakdown, tokensLabel } from "../web/src/cost.ts";

/** The price the tests price a model at: $3 in, $15 out, $0.30 cache read, $3.75 cache write per million tokens. */
const PRICE = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

function tempStore(t: { after: (fn: () => void) => void }): FactoryStore {
  const root = process.env.PAT_A_MAT_TEST_HOME_ROOT;
  const parent = root !== undefined && root.trim() !== "" ? root : os.tmpdir();
  const home = fs.mkdtempSync(path.join(parent, "pat-a-mat-usage-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = new FactoryStore(resolvePaths(home).database);
  t.after(() => store.close());
  return store;
}

test("the cost of one request is each token count times its price, in exact micro-USD", () => {
  // 1000 * 3 + 200 * 15 + 400 * 0.3 + 40 * 3.75 = 3000 + 3000 + 120 + 150
  assert.equal(estimateCostMicros({ input: 1000, output: 200, cacheRead: 400, cacheWrite: 40 }, PRICE), 6270);
  // One category at a time, with the others zero.
  assert.equal(estimateCostMicros({ ...NO_TOKENS, input: 1_000_000 }, PRICE), 3 * MICROS_PER_USD);
  assert.equal(estimateCostMicros({ ...NO_TOKENS, output: 1_000_000 }, PRICE), 15 * MICROS_PER_USD);
  assert.equal(estimateCostMicros({ ...NO_TOKENS, cacheRead: 1_000_000 }, PRICE), 300_000);
  assert.equal(estimateCostMicros({ ...NO_TOKENS, cacheWrite: 1_000_000 }, PRICE), 3_750_000);
  assert.equal(estimateCostMicros(NO_TOKENS, PRICE), 0, "no tokens cost nothing");
});

test("the estimate is exact decimal arithmetic, rounded to a whole micro-USD with halves away from zero", () => {
  // 1 token at $0.075/M is 0.075 micro-USD: below a half, so it rounds to 0.
  assert.equal(estimateCostMicros({ ...NO_TOKENS, input: 1 }, { input: 0.075, output: 0, cacheRead: 0, cacheWrite: 0 }), 0);
  // 10 tokens at $0.075/M is 0.75 micro-USD: rounds up to 1.
  assert.equal(estimateCostMicros({ ...NO_TOKENS, input: 10 }, { input: 0.075, output: 0, cacheRead: 0, cacheWrite: 0 }), 1);
  // A half rounds away from zero: 5 tokens at $0.1/M is 0.5 micro-USD.
  assert.equal(estimateCostMicros({ ...NO_TOKENS, input: 5 }, { input: 0.1, output: 0, cacheRead: 0, cacheWrite: 0 }), 1);
  // $0.333333/M is not a binary fraction: 3_000_000 tokens at it is 999_999 micro-USD exactly, no float drift.
  assert.equal(
    estimateCostMicros({ ...NO_TOKENS, input: 3_000_000 }, { input: 0.333333, output: 0, cacheRead: 0, cacheWrite: 0 }),
    999_999,
  );
  // A big request does not lose precision: 10 million input + 1 million output at 3/15 is $45 exactly.
  assert.equal(
    estimateCostMicros({ input: 10_000_000, output: 1_000_000, cacheRead: 0, cacheWrite: 0 }, PRICE),
    45 * MICROS_PER_USD,
  );
  // The naive floating-point sum would be 6307.500000000001 micro-USD; the exact sum rounds to 6308.
  assert.equal(
    estimateCostMicros({ input: 1000, output: 200, cacheRead: 400, cacheWrite: 50 }, PRICE),
    6308,
  );
  // A scientific-notation price is read as the decimal it is.
  assert.equal(
    estimateCostMicros({ ...NO_TOKENS, input: 1_000_000 }, { input: 1e-7, output: 0, cacheRead: 0, cacheWrite: 0 }),
    0,
  );
  assert.equal(
    estimateCostMicros({ ...NO_TOKENS, input: 10_000_000 }, { input: 1e-7, output: 0, cacheRead: 0, cacheWrite: 0 }),
    1,
  );
  assert.throws(
    () => estimateCostMicros(NO_TOKENS, { input: -1, output: 0, cacheRead: 0, cacheWrite: 0 }),
    /non-negative/,
  );
});

test("a zero cache price falls back to the input price; a free model costs nothing and is priced", () => {
  // The catalog publishes no cache price for this model: cache tokens are charged as input.
  const rates = effectiveRates({ input: 3, output: 15, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(rates, { input: 3, output: 15, cacheRead: 3, cacheWrite: 3 });
  // 500 cache-read tokens at the input price: 1500 micro-USD, not 0.
  assert.equal(
    estimateCostMicros({ ...NO_TOKENS, cacheRead: 500 }, rates),
    1500,
  );
  // A published cache price is used as published.
  assert.deepEqual(effectiveRates(PRICE), PRICE);
  // A free model: every rate 0, so its requests are priced and cost 0.
  const free = effectiveRates({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.equal(estimateCostMicros({ input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0 }, free), 0);
});

test("token counts are read from a pi-ai usage object, and a missing or zero one is no usage at all", () => {
  assert.deepEqual(
    tokenCountsOf({ input: 10, output: 20, cacheRead: 30, cacheWrite: 40, totalTokens: 100, cost: {} }),
    { input: 10, output: 20, cacheRead: 30, cacheWrite: 40 },
  );
  assert.deepEqual(tokenCountsOf({ input: 10 }), { input: 10, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(tokenCountsOf({ input: -5, output: "x" }), NO_TOKENS, "nonsense counts as no tokens");
  assert.equal(tokenCountsOf(undefined), null);
  assert.equal(tokenCountsOf("usage"), null);
  assert.equal(tokenTotal({ input: 10, output: 20, cacheRead: 30, cacheWrite: 40 }), 100);
  assert.deepEqual(usageTokensOf({ input: 1, output: 2, cacheRead: 3, cacheWrite: 4 }), {
    input: 1,
    output: 2,
    cacheRead: 3,
    cacheWrite: 4,
    total: 10,
  });
  assert.deepEqual(emptyUsageTotals(), {
    requests: 0,
    unpricedRequests: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    costMicros: 0,
  });
});

test("a UTC day is the calendar day of the UTC timestamp: 23:59:59Z and 00:00:00Z are different days", () => {
  assert.equal(utcDayOf("2026-08-12T23:59:59.999Z"), "2026-08-12");
  assert.equal(utcDayOf("2026-08-13T00:00:00.000Z"), "2026-08-13");
  assert.equal(utcDayOf("2026-08-13T01:00:00+02:00"), "2026-08-12", "an offset is brought back to UTC");
  assert.throws(() => utcDayOf("not a timestamp"), /not a timestamp/);
});

test("addToUsageTotals sums requests, counts unpriced ones and adds the stored costs", () => {
  const one = addToUsageTotals(emptyUsageTotals(), { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0 }, 6000);
  assert.deepEqual(one, {
    requests: 1,
    unpricedRequests: 0,
    tokens: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, total: 1200 },
    costMicros: 6000,
  });
  const two = addToUsageTotals(one, { input: 10, output: 0, cacheRead: 0, cacheWrite: 0 }, null);
  assert.equal(two.requests, 2);
  assert.equal(two.unpricedRequests, 1, "an unpriced request is counted but adds no cost");
  assert.equal(two.costMicros, 6000);
});

test("the store records usage, keeps the rates applied and rolls totals up per Agent, Session, Provider and day", (t) => {
  const store = tempStore(t);
  assert.equal(store.schemaVersion(), SCHEMA_VERSION);
  // Migrations 10 and 11 are ticket 14's: retention (archive, finish time,
  // tombstones) and owner notices. Migration 13 is ticket 18's: the resolved
  // per-Slot bindings on a Session. Migration 14 is ticket 19's: the Plan.
  // Migration 15 is ticket 20's: the Tiers, the Subagents and their Agents.
  // Migration 16 is ticket 21's: the Session's Workflow options. Migration 17 is
  // ticket 22's: the tree limits and the token budget. Migration 22 is ticket
  // 30's: Git identities and Projects, and the Project and identity on Session.
  // Migration 23 is ticket 31's: the Bindings (Agent to pull request or issue).
  // Migration 24 is ticket 32's: the planner Session's issue set. Migration 25
  // is ticket 33's: the epic graph on a Session, and the Binding key widened to
  // one Binding per kind per Agent. Migration 26 is ticket 34's: `@mention`
  // commands — the Projects' `replyToMentions`, the record of every mention
  // handled and a human message's origin.
  assert.equal(
    SCHEMA_VERSION,
    29,
    "the usage records are migration 9; retention is 10, notices 11, notifications and recipients 12, " +
      "bindings 13, the Plan 14, Tiers and Subagents 15, Workflow options 16, limits and token budget 17, " +
      "background Jobs 18, waits and wakes 19, the compaction log 20, the compaction options 21, " +
      "Git identities and Projects 22, the GitHub Bindings 23, the issue set 24, the epic graph 25, " +
      "`@mention` commands 26, the poller's cursors 27, the mentions 28, released Bindings 29",
  );
  assert.deepEqual(store.usageTotals(), emptyUsageTotals(), "no requests yet");

  const first = store.recordUsage({
    requestKey: "transcript:e1",
    at: "2026-08-12T23:59:59.000Z",
    sessionId: "ses_a",
    agentId: "agt_a_worker",
    slot: "worker",
    providerId: "anthropic",
    modelId: "claude-x",
    tokensInput: 1000,
    tokensOutput: 200,
    tokensCacheRead: 400,
    tokensCacheWrite: 40,
    price: effectiveRates(PRICE),
    costMicros: estimateCostMicros({ input: 1000, output: 200, cacheRead: 400, cacheWrite: 40 }, PRICE),
  });
  assert.equal(first.recorded, true);
  assert.equal(first.row.day, "2026-08-12");
  assert.equal(first.row.costMicros, 6270);
  assert.deepEqual(first.row.price, effectiveRates(PRICE));

  // A second request, same Session, the other Agent, a minute later — the next UTC day.
  store.recordUsage({
    requestKey: "transcript:e2",
    at: "2026-08-13T00:00:00.000Z",
    sessionId: "ses_a",
    agentId: "agt_a_reviewer",
    slot: "reviewer",
    providerId: "anthropic",
    modelId: "claude-x",
    tokensInput: 500,
    tokensOutput: 100,
    tokensCacheRead: 0,
    tokensCacheWrite: 0,
    price: effectiveRates(PRICE),
    costMicros: estimateCostMicros({ input: 500, output: 100, cacheRead: 0, cacheWrite: 0 }, PRICE),
  });

  // A second Session on another Provider at another price, on the first day.
  const otherPrice = { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 };
  store.recordUsage({
    requestKey: "transcript:e3",
    at: "2026-08-12T10:00:00.000Z",
    sessionId: "ses_b",
    agentId: "agt_b_worker",
    slot: "worker",
    providerId: "local-llama",
    modelId: "llama-3",
    tokensInput: 2000,
    tokensOutput: 0,
    tokensCacheRead: 0,
    tokensCacheWrite: 0,
    price: effectiveRates(otherPrice),
    costMicros: estimateCostMicros({ input: 2000, output: 0, cacheRead: 0, cacheWrite: 0 }, otherPrice),
  });

  // And an unpriced request on a third Provider id: tokens, no cost.
  store.recordUsage({
    requestKey: "transcript:e4",
    at: "2026-08-13T09:00:00.000Z",
    sessionId: "ses_b",
    agentId: "agt_b_reviewer",
    slot: "reviewer",
    providerId: "unpriced-endpoint",
    modelId: "mystery-1",
    tokensInput: 700,
    tokensOutput: 30,
    tokensCacheRead: 0,
    tokensCacheWrite: 0,
    price: null,
    costMicros: null,
  });

  // e1: 6270; e2: 500*3 + 100*15 = 3000; e3: 2000*1 = 2000; e4: unpriced.
  assert.deepEqual(store.usageTotals(), {
    requests: 4,
    unpricedRequests: 1,
    tokens: {
      input: 1000 + 500 + 2000 + 700,
      output: 200 + 100 + 0 + 30,
      cacheRead: 400,
      cacheWrite: 40,
      total: 4200 + 330 + 400 + 40,
    },
    costMicros: 6270 + 3000 + 2000,
  });

  assert.deepEqual(store.usageTotalsByDay(), [
    {
      day: "2026-08-13",
      requests: 2,
      unpricedRequests: 1,
      tokens: { input: 1200, output: 130, cacheRead: 0, cacheWrite: 0, total: 1330 },
      costMicros: 3000,
    },
    {
      day: "2026-08-12",
      requests: 2,
      unpricedRequests: 0,
      tokens: { input: 3000, output: 200, cacheRead: 400, cacheWrite: 40, total: 3640 },
      costMicros: 8270,
    },
  ]);

  assert.deepEqual(
    store.usageTotalsByProvider().map((entry) => [entry.providerId, entry.requests, entry.costMicros]),
    [
      ["anthropic", 2, 9270],
      ["local-llama", 1, 2000],
      ["unpriced-endpoint", 1, 0],
    ],
  );
  assert.equal(store.usageTotalsByProvider()[2]?.unpricedRequests, 1, "the unpriced Provider's request is counted");

  assert.deepEqual(
    store.usageTotalsBySession().map((entry) => [entry.sessionId, entry.requests, entry.costMicros]),
    [
      ["ses_a", 2, 9270],
      ["ses_b", 2, 2000],
    ],
  );
  assert.equal(store.usageTotalsBySession()[1]?.unpricedRequests, 1);

  assert.deepEqual(
    store.usageTotalsByAgent().map((entry) => [entry.sessionId, entry.slot, entry.requests, entry.costMicros]),
    [
      ["ses_a", "reviewer", 1, 3000],
      ["ses_a", "worker", 1, 6270],
      ["ses_b", "reviewer", 1, 0],
      ["ses_b", "worker", 1, 2000],
    ],
  );

  // Per-Session and per-Agent totals for one Session, which is what the
  // Session record and its Agent summaries report.
  assert.deepEqual(store.usageTotalsForSession("ses_a").costMicros, 9270);
  assert.deepEqual(
    [...store.usageTotalsByAgentInSession("ses_a").entries()].map(([agentId, totals]) => [agentId, totals.costMicros]),
    [
      ["agt_a_reviewer", 3000],
      ["agt_a_worker", 6270],
    ],
  );
  assert.deepEqual(store.usageTotalsForSession("ses_unknown"), emptyUsageTotals(), "an unknown Session used nothing");

  const report = store.usageReport();
  assert.ok(Value.Check(UsageReport, report), "the report matches the shared schema");
  assert.deepEqual(report.totals, store.usageTotals());
  assert.equal(report.byAgent.length, 4);
});

test("recording the same request key twice changes nothing", (t) => {
  const store = tempStore(t);
  const record = {
    requestKey: "transcript:e1",
    at: "2026-08-12T12:00:00.000Z",
    sessionId: "ses_a",
    agentId: "agt_a_worker",
    slot: "worker",
    providerId: "anthropic",
    modelId: "claude-x",
    tokensInput: 1000,
    tokensOutput: 200,
    tokensCacheRead: 0,
    tokensCacheWrite: 0,
    price: effectiveRates(PRICE),
    costMicros: estimateCostMicros({ input: 1000, output: 200, cacheRead: 0, cacheWrite: 0 }, PRICE),
  };
  const first = store.recordUsage(record);
  assert.equal(first.recorded, true);
  // A replayed request: the same key, even with other numbers, is the same row.
  const again = store.recordUsage({ ...record, tokensInput: 9_999_999, costMicros: 1 });
  assert.equal(again.recorded, false, "the repeated key is not recorded");
  assert.deepEqual(again.row, first.row, "the recorded row is untouched");
  assert.equal(store.listUsageRecords().length, 1);
  assert.equal(store.usageTotals().requests, 1);
  assert.equal(store.usageTotals().costMicros, 6000);
});

test("a usage record is independent of the Session record: the Session can go and the history stays", (t) => {
  const store = tempStore(t);
  store.createSession({
    id: "ses_gone",
    workflow: "one-shot",
    prompt: "a Session that will be deleted",
    model: "faux/m1",
    autoApproveFinal: true,
    status: "completed",
  });
  store.recordUsage({
    requestKey: "transcript:e1",
    at: "2026-08-12T12:00:00.000Z",
    sessionId: "ses_gone",
    agentId: "agt_1",
    slot: "worker",
    providerId: "faux",
    modelId: "m1",
    tokensInput: 100,
    tokensOutput: 10,
    tokensCacheRead: 0,
    tokensCacheWrite: 0,
    price: PRICE,
    costMicros: 450,
  });
  // Delete the Session row the way ticket 14 will — with foreign keys ON, so
  // a foreign key or an ON DELETE CASCADE on `usage_records` would show up.
  const raw = new DatabaseSync(store.file);
  try {
    raw.exec("PRAGMA foreign_keys = ON;");
    raw.prepare("DELETE FROM sessions WHERE id = ?").run("ses_gone");
  } finally {
    raw.close();
  }
  assert.equal(store.getSession("ses_gone"), null, "the Session record is gone");
  const report = store.usageReport();
  assert.equal(report.totals.requests, 1, "its usage record is still in the history");
  assert.equal(report.totals.costMicros, 450);
  assert.deepEqual(
    report.bySession.map((entry) => [entry.sessionId, entry.costMicros]),
    [["ses_gone", 450]],
    "and still rolls up under the Session id it was made in",
  );
  assert.equal(store.listUsageRecords().length, 1);
});

test("the faux script's usage extension is validated", () => {
  const script = parseFauxScript({
    agents: {
      worker: [
        { text: "hi", usage: { input: 1200, output: 300 } },
        { text: "cached", usage: { input: 10, output: 0, cacheRead: 800, cacheWrite: 100 } },
        "no usage at all",
      ],
    },
  });
  assert.deepEqual(script.agents.worker?.[0]?.usage, { input: 1200, output: 300 });
  assert.deepEqual(script.agents.worker?.[1]?.usage, { input: 10, output: 0, cacheRead: 800, cacheWrite: 100 });
  assert.equal(script.agents.worker?.[2]?.usage, undefined);

  for (const bad of [
    { input: "12", output: 1 },
    { input: 1.5, output: 1 },
    { input: -1, output: 1 },
    { input: 1, output: 1, reasoning: 3 },
    {},
    "1200",
    null,
  ]) {
    assert.throws(
      () => parseFauxScript({ agents: { worker: [{ text: "x", usage: bad }] } }),
      /faux script is invalid/,
      `usage ${JSON.stringify(bad)} is refused`,
    );
  }
});

test("the Dashboard's cost labels keep an unpriced model visible instead of inventing a number", () => {
  // Money reads in dollars with the micro-USD precision kept where it matters.
  assert.equal(formatCostMicros(0), "$0.00");
  assert.equal(formatCostMicros(5250), "$0.00525");
  assert.equal(formatCostMicros(4500), "$0.0045");
  assert.equal(formatCostMicros(3000), "$0.003");
  assert.equal(formatCostMicros(1), "$0.000001");
  assert.equal(formatCostMicros(1_230_000), "$1.23");
  assert.equal(formatCostMicros(45_000_000), "$45.00");

  const priced = { requests: 2, unpricedRequests: 0, tokens: { input: 1200, output: 110, cacheRead: 0, cacheWrite: 0, total: 1310 }, costMicros: 5250 };
  assert.deepEqual(costLabel(priced), { text: "$0.00525", note: null });
  // No requests at all: nothing to say.
  assert.deepEqual(costLabel({ ...priced, requests: 0, unpricedRequests: 0, costMicros: 0 }), {
    text: "—",
    note: "no requests yet",
  });
  // Every request unpriced: a dash and the word unpriced, never a cost.
  assert.deepEqual(costLabel({ ...priced, unpricedRequests: 2, costMicros: 0 }), { text: "—", note: "unpriced" });
  // Some priced, some not: the number is a lower bound and says so.
  assert.deepEqual(costLabel({ ...priced, requests: 3, unpricedRequests: 1 }), {
    text: "$0.00525",
    note: "1 unpriced request not included",
  });
  assert.deepEqual(costLabel({ ...priced, requests: 4, unpricedRequests: 2 }), {
    text: "$0.00525",
    note: "2 unpriced requests not included",
  });

  assert.equal(formatTokens(1310), "1,310");
  assert.equal(tokensLabel(priced), "1,310 tokens");
  assert.equal(tokenBreakdown(priced.tokens), "in 1,200 · out 110 · cache read 0 · cache write 0");

  // The overview's total across the Sessions it lists is the sum of their rollups.
  const summed = sumUsage([priced, { requests: 1, unpricedRequests: 1, tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 }, costMicros: 0 }]);
  assert.deepEqual(summed, {
    requests: 3,
    unpricedRequests: 1,
    tokens: { input: 1210, output: 115, cacheRead: 0, cacheWrite: 0, total: 1325 },
    costMicros: 5250,
  });
  assert.deepEqual(sumUsage([]), {
    requests: 0,
    unpricedRequests: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    costMicros: 0,
  });
});
