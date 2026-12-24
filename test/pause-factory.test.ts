/**
 * What a Session does when it cannot go on by itself: it pauses, says why, and
 * continues from the same place when the Operator resumes it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { FactoryStore, SessionRow } from "../src/daemon/store.ts";
import { MAX_NUDGES } from "../src/workflows/engine.ts";
import { waitFor } from "./helpers/daemon.ts";
import { harness, textOf, transcriptLines } from "./helpers/factory.ts";

const REFUSED = { stopReason: "error", errorMessage: "401 invalid api key" };
const SUBMIT = { toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "Done." } }] };
const LAUNCH = { prompt: "Do the task.", model: "faux/m1", autoApproveFinal: true };

const until = (store: FactoryStore, id: string, what: string, test: (row: SessionRow) => boolean): Promise<SessionRow> =>
  waitFor(
    `the Session to be ${what}`,
    async () => {
      const row = store.getSession(id);
      return row !== null && test(row) ? row : null;
    },
    { timeoutMs: 20_000, intervalMs: 10 },
  );
const pausedAs = (reason: string) => (row: SessionRow): boolean => row.paused && row.pauseReason === reason;
const completed = (row: SessionRow): boolean => row.status === "completed";

test("a Provider that refuses pauses the Session, and a resume makes the same request again", async (t) => {
  const h = harness(t, [REFUSED, SUBMIT]);
  const factory = h.factory();
  const { id } = await factory.launch(LAUNCH);
  const row = await until(h.store, id, "paused", pausedAs("provider_unavailable"));
  assert.match(row.pauseDetail ?? "", /401 invalid api key/);
  assert.notEqual(row.status, "failed");
  await factory.resume(id);
  const done = await until(h.store, id, "completed", completed);
  assert.equal(done.pauseDetail, null);
  assert.equal(
    transcriptLines(h.home, id, "worker").some((entry) => entry.purpose === "nudge"),
    false,
    "the Agent is not told off for the Provider's failure",
  );
});

test("a Session paused by its Provider stays paused across a restart, and resumes", async (t) => {
  const h = harness(t, [REFUSED, SUBMIT]);
  const { id } = await h.factory().launch(LAUNCH);
  await until(h.store, id, "paused", pausedAs("provider_unavailable"));
  const second = await h.restart();
  await second.recover();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(pausedAs("provider_unavailable")(h.store.getSession(id) as SessionRow), true);
  await second.resume(id);
  await until(h.store, id, "completed", completed);
});

test("an Agent that keeps ending its turn without a control tool pauses the Session, and gets fresh nudges after", async (t) => {
  const idle = { text: "All good, I think." };
  const h = harness(t, [...Array.from({ length: MAX_NUDGES + 2 }, () => idle), SUBMIT]);
  const factory = h.factory();
  const { id } = await factory.launch(LAUNCH);
  await until(h.store, id, "paused", pausedAs("agent_stuck"));
  await factory.resume(id);
  await until(h.store, id, "completed", completed);
  assert.ok(transcriptLines(h.home, id, "worker").filter((entry) => entry.purpose === "nudge").length > MAX_NUDGES);
});

test("a wait for something that cannot happen is refused, and says what to do instead", async (t) => {
  const h = harness(t, [
    { toolCalls: [{ name: "wait", arguments: { for: ["job_completed", "child_finished", "github_review"] } }] },
    SUBMIT,
  ]);
  const { id } = await h.factory().launch(LAUNCH);
  await until(h.store, id, "completed", completed);
  const refusal = transcriptLines(h.home, id, "worker").find((entry) => entry.role === "toolResult");
  assert.ok(refusal !== undefined);
  assert.match(textOf(refusal), /no background Job running/);
  assert.match(textOf(refusal), /no Subagent running/);
  assert.match(textOf(refusal), /`watch` first/);
});

test("a reviewer reasons and a worker does not, unless the launch says otherwise", async (t) => {
  const h = harness(t, [SUBMIT]);
  const factory = h.factory();
  const levels = async (bindings?: Parameters<typeof factory.launch>[0]["bindings"]): Promise<Record<string, string>> => {
    const session = await factory.launch({ ...LAUNCH, ...(bindings === undefined ? {} : { bindings }) });
    return Object.fromEntries(session.bindings.map((entry) => [entry.slot, entry.reasoning]));
  };
  assert.deepEqual(await levels(), { worker: "off", reviewer: "high" });
  assert.deepEqual(await levels({ worker: { definition: "worker", reasoning: "low" } }), { worker: "low", reviewer: "high" });
});
