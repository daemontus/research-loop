/** An accepted Agent's Cache paths become a generation the Agents after it start from. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { fuseMechanism, unmountViewsUnder } from "../src/sandbox/fuse.ts";
import { MAX_GENERATION_DEPTH, SessionCaches } from "../src/sessions/caches.ts";
import { postJson, startDaemonProcess } from "./helpers/daemon.ts";
import { sessionOf, textOf, toolResults, transcriptOf, waitForStatus, writeScript } from "./helpers/session.ts";

function tempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-generations-"));
  t.after(() => {
    unmountViewsUnder(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function newCaches(t: TestContext): { home: string; caches: SessionCaches } | null {
  const mechanism = fuseMechanism();
  if (!mechanism.ok) {
    t.skip(mechanism.reason ?? "no Overlay mechanism");
    return null;
  }
  const home = tempDir(t);
  return { home, caches: new SessionCaches({ home, sessionId: "s", cachePaths: ["/sandbox/target"] }) };
}

const PATHS = ["/sandbox/target"];

test("a promoted cache is the lower one of later Agents, and each still writes only its own", async (t) => {
  const made = newCaches(t);
  if (made === null) return;
  const { home, caches } = made;
  const open = (slot: string, stack: string[] | null, image = "img"): string =>
    caches.openAgent(slot, PATHS, { image, stack }).views[0] as string;
  const list = (view: string): string[] => fs.readdirSync(view).sort();

  const first = open("first", ["base"]);
  const beside = open("beside", ["base"]);
  fs.writeFileSync(path.join(first, "a.o"), "1");
  await caches.promote("first", ["base", "l1"]);
  assert.deepEqual(list(first), ["a.o"], "the Agent that gave it still sees it");
  assert.deepEqual(list(beside), [], "an Agent already running does not");

  const second = open("second", ["base", "l1", "l2"]);
  assert.deepEqual(list(second), ["a.o"]);
  fs.writeFileSync(path.join(second, "a.o"), "2");
  fs.writeFileSync(path.join(second, "b.o"), "2");
  assert.equal(fs.readFileSync(path.join(first, "a.o"), "utf8"), "1", "a lower directory never changes");

  // Not for a stack without the accepted work, nor for another image.
  assert.deepEqual(list(open("old", ["base"])), []);
  assert.deepEqual(list(open("other", ["base", "l1"], "img2")), []);
  assert.deepEqual(list(open("unknown", null)), []);

  await caches.promote("second", ["base", "l1", "l2"]);
  // A new run of the Session reads the generations back.
  const again = new SessionCaches({ home, sessionId: "s", cachePaths: PATHS });
  const third = again.openAgent("third", PATHS, { image: "img", stack: ["base", "l1", "l2"] }).views[0] as string;
  assert.deepEqual(list(third), ["a.o", "b.o"]);
  assert.equal(fs.readFileSync(path.join(third, "a.o"), "utf8"), "2");
});

test("an Agent whose view moves to another stack loses the output it can no longer trust", (t) => {
  const made = newCaches(t);
  if (made === null) return;
  const { caches } = made;
  const view = caches.openAgent("reviewer", PATHS, { image: "img", stack: null }).views[0] as string;
  const file = path.join(view, "a.o");
  caches.showStack("reviewer", ["base", "cp1"], { grows: true });
  fs.writeFileSync(file, "1");
  caches.showStack("reviewer", ["base", "cp1"]);
  assert.ok(fs.existsSync(file), "the same stack keeps it");
  caches.showStack("reviewer", ["base", "cp1", "cp2"], { grows: true });
  assert.ok(fs.existsSync(file), "the next review round keeps it");
  caches.showStack("reviewer", ["base", "cp1", "cp2", "x"]);
  assert.ok(!fs.existsSync(file), "a stack that grew by work made beside it does not");
  fs.writeFileSync(file, "2");
  caches.showStack("reviewer", ["base"], { grows: true });
  assert.ok(!fs.existsSync(file), "nor does one that lost a Layer");
});

test("many generations are merged into one directory, deletions included", async (t) => {
  const made = newCaches(t);
  if (made === null) return;
  const { home, caches } = made;
  const stack = ["base"];
  for (let round = 0; round <= MAX_GENERATION_DEPTH; round += 1) {
    const view = caches.openAgent(`w${round}`, PATHS, { image: "img", stack }).views[0] as string;
    fs.writeFileSync(path.join(view, `${round}.o`), String(round));
    if (round > 0) fs.rmSync(path.join(view, `${round - 1}.o`));
    stack.push(`l${round}`);
    await caches.promote(`w${round}`, stack);
  }
  const file = path.join(home, "sessions", "s", "caches", "shared", "generations.json");
  const saved = JSON.parse(fs.readFileSync(file, "utf8")) as { img: { layers: Record<string, string[]> } };
  assert.equal(saved.img.layers["/sandbox/target"]?.length, 1);
  const view = caches.openAgent("last", PATHS, { image: "img", stack }).views[0] as string;
  assert.deepEqual(fs.readdirSync(view), [`${MAX_GENERATION_DEPTH}.o`]);
});

test("a Subagent starts from the build output of the one accepted before it", async (t) => {
  const dir = tempDir(t);
  const call = (name: string, args: Record<string, unknown>) => ({ toolCalls: [{ name, arguments: args }] });
  const propose = (brief: string) => call("propose_subagent", { subagents: [{ workflow: "one-shot", brief }] });
  const submit = call("submit_result", { summary: "done", report: "Done.", artifacts: [] });
  const accept = call("accept_result", { feedback: "good", verification: ["looked"] });
  const look = call("bash", { command: "echo [$(ls -A /sandbox/target)]" });
  const script = writeScript(dir, "faux-script.json", {
    agents: {
      orchestrator: [propose("first"), propose("second"), submit],
      "sa-1.worker": [
        call("bash", { command: "echo out > /sandbox/target/a.o; echo src > /sandbox/a.txt" }),
        submit,
      ],
      "sa-1.reviewer": [look, accept],
      "sa-2.worker": [look, call("bash", { command: "echo src > /sandbox/b.txt" }), submit],
      "sa-2.reviewer": [look, accept],
      reviewer: [look, accept],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: script } });
  t.after(() => daemon.stop());
  const created = await postJson(`${daemon.url}/api/environments`, daemon.token, {
    id: "cached",
    name: "Cached",
    dockerfile: "FROM debian:stable-slim\nRUN echo generations > /etc/pat-a-mat-environment\n",
    description: "An Environment with a Cache path.",
    cachePaths: PATHS,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const built = await fetch(`${daemon.url}/api/environments/cached/build`, {
    method: "POST",
    headers: { Authorization: `Bearer ${daemon.token}`, "Content-Type": "application/json" },
    body: "{}",
  });
  await built.text();
  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Build twice.",
    model: "faux/m1",
    workflow: "multi-task",
    environment: "cached",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const { id } = sessionOf(launched.body);
  const finished = await waitForStatus(daemon, id, ["completed", "failed"], 240_000);
  assert.equal(finished.status, "completed", finished.error ?? "");

  const seen = async (slot: string): Promise<string | undefined> => {
    const result = toolResults(await transcriptOf(daemon, id, slot), "bash")[0];
    return result === undefined ? undefined : textOf(result).trim();
  };
  assert.equal(await seen("sa-1.reviewer"), "[]", "before acceptance the output is the worker's own");
  assert.equal(await seen("sa-2.worker"), "[a.o]");
  assert.equal(await seen("sa-2.reviewer"), "[a.o]");
  assert.equal(await seen("reviewer"), "[a.o]");
  assert.equal(fs.existsSync(path.join(daemon.home, "sessions", id, "caches")), false, "gone with the Session");
});
