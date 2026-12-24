/**
 * What `pat-a-mat launch` sends for a Project, a Git identity and an epic, and
 * what `pat-a-mat show` prints, against a stub of the daemon's API.
 */
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";

import { runCli, type CliResult } from "./helpers/cli.ts";

const SESSION = {
  id: "ses_0123456789ab",
  workflow: "one-shot",
  prompt: "Fix the bug\nand test it",
  model: "faux/m1",
  project: "widget",
  identity: null,
  status: "failed",
  paused: false,
  pauseReason: null,
  archived: false,
  environment: "default",
  error: "the Provider refused the key",
  usage: { requests: 0, tokens: { total: 0 }, costMicros: 0, unpricedRequests: 0 },
  createdAt: "2026-01-01T00:00:00.000Z",
  finishedAt: "2026-01-01T00:01:00.000Z",
  epic: null,
  plan: { tasks: [{ id: "t1", title: "Write it", status: "done" }] },
  subagents: [],
  agents: [{ slot: "worker", status: "idle", model: "faux/m1", usage: { tokens: { total: 7 } } }],
};

/** A stub Factory: it keeps every launch's body and answers with `session`. */
async function stub(t: TestContext, session: object = SESSION) {
  const launches: Array<Record<string, unknown>> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const url = req.url ?? "";
      let body: unknown = session;
      if (req.method === "POST") launches.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      else if (url === "/api/sessions") body = { sessions: [session] };
      else if (url.startsWith("/api/bindings?sessionId=")) {
        body = { bindings: [{ kind: "pr", number: 5, state: "open", url: "https://github.com/example/widgets/pull/5" }] };
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const env = {
    PAT_A_MAT_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    PAT_A_MAT_TOKEN: "stub-token",
  };
  const run = (...args: string[]): Promise<CliResult> => runCli(args, { env });
  return { launches, run };
}

test("a launch in a Project sends only what the command line names", async (t) => {
  const { launches, run } = await stub(t);
  for (const args of [
    ["--project", "widget"],
    ["--project", "widget", "--identity", "bot", "--model", "faux/m1"],
    ["--project", "widget", "--no-identity", "--source", "empty"],
    ["--model", "faux/m1"],
  ]) {
    const result = await run("launch", "--prompt", "x", ...args);
    assert.equal(result.code, 0, result.stderr);
  }
  assert.deepEqual(launches, [
    { prompt: "x", project: "widget" },
    { prompt: "x", project: "widget", identity: "bot", model: "faux/m1" },
    { prompt: "x", project: "widget", identity: null, source: { kind: "empty" } },
    { prompt: "x", model: "faux/m1", source: { kind: "empty" } },
  ]);
});

test("--epic runs the multi-task Workflow unless another is named", async (t) => {
  const { launches, run } = await stub(t);
  await run("launch", "--prompt", "x", "--project", "widget", "--epic", "m3");
  await run("launch", "--prompt", "x", "--project", "widget", "--epic", "m3", "--workflow", "one-shot");
  assert.deepEqual(launches, [
    { prompt: "x", project: "widget", workflow: "multi-task", epic: "m3" },
    { prompt: "x", project: "widget", workflow: "one-shot", epic: "m3" },
  ]);
});

test("show prints a Session's state, its Agents, Plan and pull requests, and why it failed", async (t) => {
  const { run } = await stub(t);
  const shown = await run("show", "ses_01");
  assert.equal(shown.code, 0, shown.stderr);
  const lines = shown.stdout.trimEnd().split("\n");
  for (const line of [
    "session: ses_0123456789ab",
    "status: failed",
    "project: widget",
    "prompt: Fix the bug",
    "agent worker: idle, faux/m1, 7 tokens",
    "task t1: done, Write it",
    "pull request #5: open, https://github.com/example/widgets/pull/5",
  ]) {
    assert.ok(lines.includes(line), `${line}\n---\n${shown.stdout}`);
  }
  assert.ok(!shown.stdout.includes("identity:"), "a fact with no value is left out");
  assert.equal(lines.at(-1), "error: the Provider refused the key");

  const json = JSON.parse((await run("show", "ses_01", "--json")).stdout) as { session: object; bindings: object[] };
  assert.deepEqual(json.session, SESSION);
  assert.equal(json.bindings.length, 1);
});

test("show says why the Factory paused a Session and what to do", async (t) => {
  const { run } = await stub(t, { ...SESSION, status: "running", error: null, paused: true, pauseReason: "token_budget" });
  const shown = await run("show", "ses_01");
  assert.match(shown.stdout, /^paused: yes \(token_budget\)$/m);
  assert.match(shown.stdout, /^blocked: the Session reached its token budget\. Raise its token budget/m);
});
