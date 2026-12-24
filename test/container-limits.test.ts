/** The memory, CPU and pids limits of an Agent's Container. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { defaultLimits, limitArgs, resolveLimits, type CgroupSupport } from "../src/container/limits.ts";
import { PodmanRuntime, podmanBinary } from "../src/container/podman.ts";
import type { Environment } from "../src/schema.ts";
import { getJson, postJson, putJson, startDaemonProcess } from "./helpers/daemon.ts";

const GIB = 1024 ** 3;
const DELEGATED: CgroupSupport = { version: "v2", manager: "systemd", rootless: true, controllers: ["cpu", "memory", "pids"] };
const LIMITS = { memoryMb: 2048, cpus: 1.5, pids: 100 };

test("the defaults come from the host and leave room for the Factory", () => {
  assert.deepEqual(defaultLimits({ memoryBytes: 32 * GIB, cpus: 8 }), { memoryMb: 16384, cpus: 7, pids: 4096 });
  assert.deepEqual(defaultLimits({ memoryBytes: GIB / 2, cpus: 1 }), { memoryMb: 512, cpus: 1, pids: 4096 });
  assert.deepEqual(resolveLimits({ memoryMb: null, cpus: 0, pids: 64 }, LIMITS), { memoryMb: 2048, cpus: null, pids: 64 });
});

test("a limit is only asked for where Podman can apply it", () => {
  assert.deepEqual(limitArgs(LIMITS, DELEGATED), {
    args: ["--memory", "2048m", "--cpus", "1.5", "--pids-limit", "100"],
    missing: [],
  });
  assert.deepEqual(limitArgs(LIMITS, { ...DELEGATED, controllers: ["memory", "pids"] }), {
    args: ["--memory", "2048m", "--pids-limit", "100"],
    missing: ["cpu"],
  });
  for (const support of [null, { ...DELEGATED, manager: "cgroupfs" }, { ...DELEGATED, version: "v1" }]) {
    assert.deepEqual(limitArgs(LIMITS, support), { args: [], missing: ["memory", "cpu", "pids"] });
  }
  assert.deepEqual(limitArgs({ memoryMb: null, cpus: null, pids: null }, DELEGATED), {
    args: ["--pids-limit", "-1"],
    missing: [],
  });
});

test("a Container starts with its limits, or without them and one warning", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-limits-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lines: string[] = [];
  const runtime = new PodmanRuntime({ log: (line) => lines.push(line) });
  const { tag } = await runtime.ensureEnvironment(dir);
  const containers = ["a", "b"].map((slot) =>
    runtime.create({
      sessionId: `limits-${process.pid}`,
      slot,
      image: tag,
      sandbox: { host: path.join(dir, slot, "sandbox"), readOnly: false },
      scratch: { host: path.join(dir, slot, "scratch") },
      limits: { memoryMb: 512, cpus: 1, pids: 200 },
    }),
  );
  t.after(async () => {
    for (const container of containers) await container.remove();
  });
  for (const container of containers) await container.ensureStarted();
  const memory = execFileSync(podmanBinary(process.env), [
    "inspect",
    "--format",
    "{{.HostConfig.Memory}}",
    containers[0]?.name as string,
  ]);
  const warnings = lines.filter((line) => line.startsWith("WARNING: Containers run WITHOUT a limit"));
  if (memory.toString().trim() === "0") assert.equal(warnings.length, 1, lines.join("\n"));
  else assert.equal(Number(memory.toString()), 512 * 1024 * 1024);
});

test("an Environment records its limits; null is the default and 0 is none", async (t) => {
  const daemon = await startDaemonProcess();
  t.after(() => daemon.stop());
  const api = `${daemon.url}/api/environments`;
  const list = (await getJson(api, daemon.token)).body as { defaultLimits: unknown };
  assert.deepEqual(list.defaultLimits, defaultLimits());
  const created = await postJson(api, daemon.token, { id: "big", name: "Big", limits: { memoryMb: 8192 } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.deepEqual((created.body as Environment).limits, { memoryMb: 8192, cpus: null, pids: null });
  const changed = await putJson(`${api}/big`, daemon.token, { limits: { cpus: 0 } });
  assert.deepEqual((changed.body as Environment).limits, { memoryMb: 8192, cpus: 0, pids: null });
  const reset = await putJson(`${api}/big`, daemon.token, { limits: { memoryMb: null } });
  assert.deepEqual((reset.body as Environment).limits, { memoryMb: null, cpus: 0, pids: null });
  for (const limits of [{ memoryMb: 1 }, { cpus: -1 }, { pids: 1.5 }, { disk: 1 }]) {
    assert.equal((await putJson(`${api}/big`, daemon.token, { limits })).status, 400, JSON.stringify(limits));
  }
});
