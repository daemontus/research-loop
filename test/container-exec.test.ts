/** A Container's commands: the image's own PATH, and a Container that stopped underneath its Agent. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { PodmanRuntime, podmanBinary } from "../src/container/podman.ts";
import type { Container } from "../src/container/types.ts";
import { prepareHarnessHelpers } from "../src/environments/harness-helpers.ts";
import { makeGenericTools } from "../src/tools/generic.ts";
import { tinyPng } from "./helpers/png.ts";

const podman = (...args: string[]): string => execFileSync(podmanBinary(process.env), args, { stdio: "pipe" }).toString().trim();

async function setup(t: TestContext): Promise<{ runtime: PodmanRuntime; image: string; dir: string; make: (slot: string, image: string) => Container }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-exec-"));
  const runtime = new PodmanRuntime({ log: () => {} });
  const { tag } = await runtime.ensureEnvironment(dir);
  const helpers = prepareHarnessHelpers(dir);
  const made: Container[] = [];
  t.after(async () => {
    for (const container of made) await container.remove();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const make = (slot: string, image: string): Container => {
    const container = runtime.create({
      sessionId: `exec-${process.pid}`,
      slot,
      image,
      sandbox: { host: path.join(dir, slot, "sandbox"), readOnly: false },
      scratch: { host: path.join(dir, slot, "scratch") },
      ...(helpers === null ? {} : { helpers: { host: helpers.dir } }),
    });
    made.push(container);
    return container;
  };
  return { runtime, image: tag, dir, make };
}

const out = async (container: Container, command: string): Promise<string> => {
  const result = await container.exec(["bash", "-lc", command]);
  assert.equal(result.exitCode, 0, result.stderr);
  return result.stdout.toString("utf8").trim();
};

test("what an image puts on PATH is found by every command", async (t) => {
  const { image, make } = await setup(t);
  const first = make("base", image);
  await first.ensureStarted();
  podman("exec", first.name, "bash", "-c", "mkdir -p /opt/tool/bin; printf '#!/bin/bash\\necho found\\n' > /opt/tool/bin/mytool; chmod +x /opt/tool/bin/mytool");
  const withTool = podman("commit", "--quiet", "--change", "ENV PATH=/opt/tool/bin:/usr/bin:/bin", first.name).split("\n").at(-1) as string;
  t.after(() => podman("rmi", "-f", withTool));
  const container = make("tool", withTool);
  assert.equal(await out(container, "mytool"), "found");
  assert.match(await out(container, "command -v rg"), /pat-a-mat/);
  assert.match(await out(container, "echo $PATH"), /^\/usr\/local\/lib\/pat-a-mat\/bin:\/opt\/tool\/bin:/);
});

test("a Container that stopped is started again, and is not taken for a running one", async (t) => {
  const { runtime, image, make } = await setup(t);
  const container = make("worker", image);
  assert.equal(await out(container, "echo work > /sandbox/file; echo one"), "one");
  assert.equal(await runtime.containerRunning(container.name), true);
  podman("stop", "-t", "0", container.name);
  assert.equal(await runtime.containerRunning(container.name), false, "it still exists, but nothing runs in it");
  assert.equal(await make("worker", image).adoptExisting?.(), false);
  assert.equal(await out(container, "cat /sandbox/file"), "work");
  assert.equal(await make("worker", image).adoptExisting?.(), true);
});

test("read_image goes by the file's bytes, not its name", async (t) => {
  const { image, dir, make } = await setup(t);
  const container = make("worker", image);
  await container.ensureStarted();
  const sandbox = path.join(dir, "worker", "sandbox");
  fs.writeFileSync(path.join(sandbox, "a.jpg"), tinyPng());
  fs.writeFileSync(path.join(sandbox, "empty.png"), "");
  fs.writeFileSync(path.join(sandbox, "page.png"), "<html>not found</html>");
  const tool = makeGenericTools({ container }).find((candidate) => candidate.name === "read_image");
  const read = async (file: string) => await tool?.execute("call", { path: file });
  assert.equal(((await read("a.jpg"))?.content[1] as { mimeType?: string }).mimeType, "image/png");
  await assert.rejects(read("empty.png"), /is not a PNG, JPEG, GIF or WebP image \(0 bytes\)/);
  await assert.rejects(read("page.png"), /is not a PNG/);
});
