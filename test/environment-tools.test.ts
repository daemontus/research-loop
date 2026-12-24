/** The default Environment's real image has git and gh, as the readiness check sees it. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { PodmanRuntime } from "../src/container/podman.ts";
import { FactoryStore } from "../src/daemon/store.ts";
import { EnvironmentService } from "../src/environments/service.ts";

test("the built default image has git and gh, and an image without them says so", { timeout: 900_000 }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-env-tools-"));
  const store = new FactoryStore(path.join(home, "factory.db"));
  t.after(() => {
    store.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const environments = new EnvironmentService({ home, store, containers: new PodmanRuntime({}) });
  environments.ensureBuiltin();
  assert.equal((await environments.build("default")).error, null);
  assert.deepEqual(await environments.imageTools("default"), { git: true, gh: true });

  environments.create({ id: "bare", name: "Bare", description: "", dockerfile: "FROM debian:stable-slim\nLABEL bare=1\n" });
  assert.equal((await environments.build("bare")).error, null);
  assert.deepEqual(await environments.imageTools("bare"), { git: false, gh: false });
});
