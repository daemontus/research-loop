/** A Container that does not see its Overlay view is refused: work written there would be lost. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { PodmanRuntime } from "../src/container/podman.ts";
import { fuseMechanism, mountView, unmountView } from "../src/sandbox/fuse.ts";

test("a Container whose /sandbox is not the mounted view does not start", async (t) => {
  const mechanism = fuseMechanism();
  if (!mechanism.ok) return t.skip(mechanism.reason ?? "no Overlay mechanism");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-view-check-"));
  const at = (name: string): string => path.join(dir, name);
  fs.mkdirSync(at("lower"));
  mountView([at("lower")], at("upper"), at("work"), at("view"));
  t.after(() => {
    unmountView(at("view"));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  // A podman whose Containers see the host's mounts, where /sandbox is none.
  const calls = at("calls");
  fs.writeFileSync(
    at("podman"),
    `#!/bin/bash\nshift\necho "$1" >> ${calls}\nif [ "$1" = exec ]; then shift 2; exec "$@"; fi\n`,
    { mode: 0o755 },
  );
  const runtime = new PodmanRuntime({ env: { ...process.env, PAT_A_MAT_PODMAN: at("podman") } });
  const make = (sandbox: string) =>
    runtime.create({
      sessionId: "ses_hidden",
      slot: "worker",
      image: "x",
      sandbox: { host: sandbox, readOnly: false },
      scratch: { host: at("scratch") },
    });
  await assert.rejects(make(at("view")).ensureStarted(), /does not see the Overlay view mounted for \/sandbox.*make-rshared/);
  assert.deepEqual(fs.readFileSync(calls, "utf8").split("\n"), ["run", "exec", "rm", ""], "and it is removed");
  await make(at("plain")).ensureStarted();
});
