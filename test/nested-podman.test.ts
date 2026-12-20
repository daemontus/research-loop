/**
 * Nested rootless Podman (ticket 08): with the Environment's flag on, an Agent
 * can run `podman run` inside its Container — rootless, and with no privileged
 * mode and no host socket. With the flag off, nothing of that setup is added,
 * so the same image cannot run a Container.
 *
 * The Environment image here is `localhost/pat-a-mat/nested-base:1`, which the
 * test run's global setup builds once: Debian with Podman, fuse-overlayfs and
 * nftables, and the `hello-world` image saved inside it. The test itself never
 * touches the network.
 *
 * The flags the Factory adds for a nested-Podman Environment are measured and
 * documented in `src/container/podman.ts` (`NESTED_PODMAN_ARGS`): `/dev/fuse`,
 * `--security-opt unmask=ALL`, `--cap-add SYS_ADMIN`, `--cap-add NET_ADMIN`
 * and a `containers.conf` drop-in that runs inner containers without cgroups.
 * `HostConfig.Privileged` stays false, and the test asserts it.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { NESTED_PODMAN_CONFIG, PodmanRuntime } from "../src/container/podman.ts";
import type { ContainerSpec } from "../src/container/types.ts";
import { nestedPodmanConfigFile } from "../src/environments/harness-helpers.ts";
import { getJson, postJson, startDaemonProcess } from "./helpers/daemon.ts";
import { INNER_HELLO_WORLD_TAR, NESTED_BASE_IMAGE } from "./helpers/nested.ts";
import { podman } from "./helpers/podman.ts";
import { readFlattenedFile } from "./helpers/sandbox.ts";
import { sessionOf, textOf, toolResults, transcriptOf, waitForStatus, writeScript } from "./helpers/session.ts";

/** Load the inner image and run it: the whole point of the nested-Podman flag. */
const INNER_RUN = `podman load -i ${INNER_HELLO_WORLD_TAR} >/dev/null && podman run --rm hello-world`;

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * What Podman itself says about a Container: whether it is privileged, what
 * capabilities it was given, and the arguments it was created with. Podman
 * 4.9 keeps `--device` in `Config.CreateCommand` rather than in `HostConfig`,
 * so the devices are checked inside the Container (see `hasFuseDevice`).
 */
async function inspectContainer(name: string): Promise<{
  privileged: boolean;
  capAdd: string[];
  securityOpt: string[];
  args: string[];
}> {
  const inspected = await podman([
    "inspect",
    name,
    "--format",
    "{{.HostConfig.Privileged}}|{{json .HostConfig.CapAdd}}|{{json .HostConfig.SecurityOpt}}|{{json .Config.CreateCommand}}",
  ]);
  assert.equal(inspected.code, 0, `podman inspect ${name}: ${inspected.stderr}`);
  const [privileged, capAdd, securityOpt, args] = inspected.stdout.toString("utf8").trim().split("|");
  return {
    privileged: privileged === "true",
    capAdd: JSON.parse(capAdd ?? "[]") as string[],
    securityOpt: JSON.parse(securityOpt ?? "[]") as string[],
    args: JSON.parse(args ?? "[]") as string[],
  };
}

/** Does the Container see a `/dev/fuse` device? */
async function hasFuseDevice(container: { exec: (argv: string[]) => Promise<{ stdout: Buffer }> }): Promise<boolean> {
  const result = await container.exec(["bash", "-c", "[ -e /dev/fuse ] && echo yes || echo no"]);
  return result.stdout.toString("utf8").trim() === "yes";
}

test("a Container of a nested-Podman Environment is not privileged and runs podman", async (t) => {
  const home = tempDir(t, "pat-a-mat-nested-home-");
  const runtime = new PodmanRuntime({ log: () => {} });
  const nestedConfig = nestedPodmanConfigFile(home, NESTED_PODMAN_CONFIG);

  const spec = (id: string): ContainerSpec => {
    const sandbox = path.join(home, id, "sandbox");
    const scratch = path.join(home, id, "scratch");
    fs.mkdirSync(sandbox, { recursive: true });
    fs.mkdirSync(scratch, { recursive: true });
    return {
      sessionId: id,
      slot: "worker",
      image: NESTED_BASE_IMAGE,
      sandbox: { host: sandbox, readOnly: false },
      scratch: { host: scratch },
      nestedPodman: { config: nestedConfig },
    };
  };

  // With the flag on: no privileged mode, `/dev/fuse` as a device, and the
  // inner Podman runs a Container.
  const on = runtime.create(spec("ses_nested_on"));
  t.after(() => on.remove());
  await on.ensureStarted();
  const onInfo = await inspectContainer(on.name);
  assert.equal(onInfo.privileged, false, "the outer Container is not privileged");
  assert.ok(
    !onInfo.args.includes("--privileged"),
    `no --privileged flag on the Container: ${onInfo.args.join(" ")}`,
  );
  assert.deepEqual(
    [...onInfo.capAdd].sort(),
    ["CAP_NET_ADMIN", "CAP_SYS_ADMIN"],
    "only the two capabilities nested Podman needs",
  );
  assert.deepEqual(onInfo.securityOpt, ["unmask=all"]);
  assert.equal(await hasFuseDevice(on), true, "the Container has /dev/fuse");
  const ran = await on.exec(["bash", "-lc", INNER_RUN], { timeoutMs: 180_000 });
  assert.equal(ran.exitCode, 0, `nested podman failed: ${ran.stdout.toString("utf8")} ${ran.stderr}`);
  assert.match(ran.stdout.toString("utf8"), /Hello from Docker!/);
  assert.match(
    ran.stdout.toString("utf8"),
    /This message shows that your installation appears to be working correctly/,
  );
});

test("a Session in a nested-Podman Environment runs podman; with the flag off the same image cannot", async (t) => {
  const dir = tempDir(t, "pat-a-mat-nested-session-");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        { text: "Trying nested Podman.", toolCalls: [{ name: "bash", arguments: { command: INNER_RUN }, timeoutMs: 180_000 }] },
        { toolCalls: [{ name: "write_file", arguments: { path: "notes.txt", content: "ran a container\n" } }] },
        { toolCalls: [{ name: "submit_result", arguments: { summary: "ran a container", report: "podman run worked." } }] },
      ],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "good" } }] }],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());

  // An Environment built from the prebuilt Podman base image: no network needed.
  const created = await postJson(`${daemon.url}/api/environments`, daemon.token, {
    id: "podman",
    name: "Podman",
    dockerfile: `FROM ${NESTED_BASE_IMAGE}\n`,
    description: "An Environment that can run containers of its own.",
    nestedPodman: true,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const build = await fetch(`${daemon.url}/api/environments/podman/build`, {
    method: "POST",
    headers: { Authorization: `Bearer ${daemon.token}`, "Content-Type": "application/json" },
    body: "{}",
  });
  const log = await build.text();
  assert.equal(build.status, 200);
  const record = (await getJson(`${daemon.url}/api/environments/podman`, daemon.token)).body as { built: boolean };
  assert.equal(record.built, true, `the build failed: ${log}`);

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Run a container.",
    model: "faux/m1",
    environment: "podman",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  const finished = await waitForStatus(daemon, session.id, ["completed", "failed"]);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);

  const worker = await transcriptOf(daemon, session.id, "worker");
  const ran = toolResults(worker, "bash")[0];
  assert.ok(ran !== undefined);
  const output = textOf(ran);
  assert.match(output, /Hello from Docker!/, `nested podman did not run a Container: ${output}`);
  const prompt = textOf(worker[0] as never);
  assert.match(prompt, /Nested Podman: available in this Container/, "the Agent is told nested Podman is on");
  assert.equal(readFlattenedFile(daemon.home, session.id, "notes.txt"), "ran a container\n");

  // The flag off, the same Dockerfile and the same image: no nested Podman.
  const off = await fetch(`${daemon.url}/api/environments/podman`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${daemon.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ nestedPodman: false }),
  });
  assert.equal(off.status, 200);
  assert.equal(((await off.json()) as { built: boolean }).built, true, "the image still matches the Dockerfile");
  writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        {
          text: "Trying nested Podman without the flag.",
          toolCalls: [
            {
              name: "bash",
              arguments: {
                command:
                  `[ -e /dev/fuse ] && echo has-fuse || echo no-fuse; ` +
                  `podman load -i ${INNER_HELLO_WORLD_TAR} >/dev/null 2>&1; ` +
                  "podman run --rm hello-world 2>&1 | tail -2",
              },
            },
          ],
        },
        { toolCalls: [{ name: "submit_result", arguments: { summary: "checked", report: "Nested Podman is off." } }] },
      ],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "good" } }] }],
    },
  });
  const second = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Check nested Podman is off.",
    model: "faux/m1",
    environment: "podman",
    autoApproveFinal: true,
  });
  assert.equal(second.status, 201, JSON.stringify(second.body));
  const secondSession = sessionOf(second.body);
  const finishedSecond = await waitForStatus(daemon, secondSession.id, ["completed", "failed"]);
  assert.equal(finishedSecond.status, "completed", `the Session failed: ${finishedSecond.error ?? ""}`);
  const secondWorker = await transcriptOf(daemon, secondSession.id, "worker");
  const checked = toolResults(secondWorker, "bash")[0];
  assert.ok(checked !== undefined);
  const checkedText = textOf(checked);
  assert.match(checkedText, /no-fuse/, "no /dev/fuse when the flag is off");
  assert.doesNotMatch(checkedText, /Hello from Docker!/, "the inner podman cannot run a Container");
  assert.match(checkedText, /error|Error|cannot|mount|denied/, `podman failed with a message: ${checkedText}`);
  assert.doesNotMatch(textOf(secondWorker[0] as never), /Nested Podman: available/);
});
