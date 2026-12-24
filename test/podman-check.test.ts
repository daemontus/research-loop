/** What the Podman check says about hosts these tests do not run on. */
import assert from "node:assert/strict";
import { test } from "node:test";

import { checkPodman, type PodmanProbeOptions } from "../src/setup/podman-check.ts";

const HOST: PodmanProbeOptions = {
  env: {},
  uid: 1000,
  home: "/home/op",
  pathDirs: [],
  exists: () => true,
  writable: () => true,
  readFile: () => null,
  run: async () => ({ code: 0, stdout: "podman version 5.4.2\n", stderr: "" }),
};

test("on macOS the check fails and says that the daemon must run on Linux", async () => {
  const report = await checkPodman({ ...HOST, platform: "darwin" });
  assert.equal(report.ok, false);
  const platform = report.checks[0];
  assert.equal(platform?.name, "platform");
  assert.equal(platform?.ok, false);
  assert.match(platform?.detail ?? "", /runs on macOS, but it can only run Sessions on Linux/);
  assert.match(platform?.remediation ?? "", /Linux virtual machine/);
  assert.deepEqual(report.checks.map((check) => check.name), ["platform", "podman", "rootless", "storage"]);
});

test("missing cgroup delegation is a warning, not a failure", async () => {
  const controllers = "/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/cgroup.controllers";
  const limits = async (text: string | null): Promise<{ ok: boolean; detail: string } | undefined> => {
    const readFile = (file: string): string | null => (file === controllers ? text : null);
    const report = await checkPodman({ ...HOST, platform: "linux", readFile });
    return report.checks.find((check) => check.name === "limits");
  };
  assert.doesNotMatch((await limits("cpuset cpu io memory pids\n"))?.detail ?? "WARNING", /WARNING/);
  const partly = await limits("memory pids\n");
  assert.equal(partly?.ok, true);
  assert.match(partly?.detail ?? "", /WARNING: Containers run without a limit on cpu: .*Delegate=/);
  assert.match((await limits(null))?.detail ?? "", /memory, cpu, pids/);
});
