/**
 * An exec that times out, is aborted or passes the output cap leaves nothing
 * running in its Container, on the real Podman; a background Job and a command
 * running beside it are untouched, and the main process reaps what is left.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { PodmanRuntime } from "../src/container/podman.ts";
import type { Container } from "../src/container/types.ts";
import { DEFAULT_BASH_TIMEOUT_MS, makeGenericTools } from "../src/tools/generic.ts";

/** The command lines of every process of the Container that run `sleep <seconds>`; zombies are listed apart. */
async function processes(container: Container, seconds: string): Promise<{ running: number; zombies: number }> {
  const script =
    'n=0; z=0; for d in /proc/[0-9]*; do ' +
    'cmd=$(tr "\\0" " " < $d/cmdline 2>/dev/null); [ "$cmd" = "sleep $1 " ] && n=$((n+1)); ' +
    'case "$(cat $d/stat 2>/dev/null)" in *") Z "*) z=$((z+1));; esac; done; echo "$n $z"';
  const result = await container.exec(["bash", "-c", script, "count", seconds]);
  const [running, zombies] = result.stdout.toString("utf8").trim().split(" ").map(Number);
  return { running: running ?? -1, zombies: zombies ?? -1 };
}

async function until(what: string, check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`never happened: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

test("a stopped exec leaves nothing running in the Container", { timeout: 300_000 }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-exec-cleanup-"));
  const runtime = new PodmanRuntime();
  const image = await runtime.ensureEnvironment(home);
  const container = runtime.create({
    sessionId: `ses_cleanup${process.pid}`,
    slot: "worker",
    image: image.tag,
    sandbox: { host: path.join(home, "sandbox"), readOnly: false },
    scratch: { host: path.join(home, "scratch") },
  });
  t.after(async () => {
    await container.remove();
    fs.rmSync(home, { recursive: true, force: true });
  });
  await container.ensureStarted();

  // A Job, and a foreground command that runs beside the ones that are stopped.
  await container.execDetached?.(["bash", "-c", "sleep 7001"]);
  const beside = container.exec(["bash", "-lc", "sleep 7002 & sleep 12; kill %1; echo beside"]);

  // One child stays in the command's session, one leaves it, one ignores SIGTERM.
  const tree = (n: number): string =>
    `sleep ${n} & setsid sleep ${n} & (trap '' TERM; sleep ${n}; sleep ${n}) & echo started; wait`;

  await t.test("on a timeout", async () => {
    const result = await container.exec(["bash", "-lc", tree(7003)], { timeoutMs: 1500 });
    assert.equal(result.timedOut, true);
    assert.match(result.stdout.toString("utf8"), /started/);
    assert.equal((await processes(container, "7003")).running, 0);
  });

  await t.test("on an abort", async () => {
    const controller = new AbortController();
    const pending = container.exec(["bash", "-lc", tree(7004)], { signal: controller.signal });
    await until("the command runs", async () => (await processes(container, "7004")).running === 3);
    controller.abort();
    assert.equal((await pending).aborted, true);
    assert.equal((await processes(container, "7004")).running, 0);
  });

  await t.test("on the output cap", async () => {
    const result = await container.exec(["bash", "-lc", `sleep 7005 & yes`], { maxOutputBytes: 64 * 1024 });
    assert.equal(result.truncated, true);
    assert.equal((await processes(container, "7005")).running, 0);
  });

  await t.test("the Job and the command beside them ran on, and no zombie is left", async () => {
    assert.equal((await processes(container, "7001")).running, 1);
    assert.equal((await beside).stdout.toString("utf8").trim(), "beside");
    await until("every orphan is reaped", async () => (await processes(container, "7003")).zombies === 0);
  });
});

test("the bash tool's timeout message points to background Jobs", async () => {
  assert.ok(DEFAULT_BASH_TIMEOUT_MS >= 600_000);
  const container = {
    name: "stub",
    mounts: [],
    view: { sandbox: "/host/sandbox", scratch: "/host/scratch" },
    ensureStarted: async () => {},
    remove: async () => {},
    exec: async () => ({
      exitCode: null,
      stdout: Buffer.from("Compiling a v0.1.0\n"),
      stderr: "",
      timedOut: true,
      truncated: false,
      aborted: false,
      spawnError: null,
    }),
  } satisfies Container;
  const run = async (background: boolean): Promise<string> => {
    const tools = makeGenericTools({ container, ...(background ? { background: async () => "job-1" } : {}) });
    const bash = tools.find((tool) => tool.name === "bash");
    const result = await bash?.execute("call-1", { command: "cargo build", timeoutMs: 5 });
    const block = result?.content[0];
    return block?.type === "text" ? block.text : "";
  };
  assert.match(await run(true), /^command timed out after 5ms and was stopped.*`background: true`.*\nCompiling a/s);
  assert.doesNotMatch(await run(false), /background/);
});
