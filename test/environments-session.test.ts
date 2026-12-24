/**
 * Seam 1: a Session runs in the Environment it was launched in (ticket 08).
 *
 * The test creates an Environment from a minimal Dockerfile through the API,
 * builds it (watching the build log stream), launches a one-shot Session in it
 * and checks that the Environment's agent-facing description is in both Agents'
 * system prompts, that the Agent's tools work inside that Container, that the
 * harness `rg` is mounted read-only and is what the `grep` tool uses, and that
 * the Session completes.
 *
 * The second test switches the harness helpers off (`PAT_A_MAT_HELPERS=none`)
 * and checks that `grep` falls back to the daemon-side walker and still works.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { getJson, postJson, sendMethod, startDaemonProcess, type DaemonHandle } from "./helpers/daemon.ts";
import { waitForNoContainers } from "./helpers/podman.ts";
import { flattenedHas, readFlattenedFile } from "./helpers/sandbox.ts";
import {
  sessionOf,
  textOf,
  toolResults,
  transcriptOf,
  waitForStatus,
  writeScript,
} from "./helpers/session.ts";

const DESCRIPTION = "A distinctive Environment description: carrot-9127, with /sandbox/target as the Cache path.";
// Its own content every run: the host may still hold the image of an earlier one.
const DOCKERFILE = `FROM debian:stable-slim\nRUN echo mini-${Date.now()} > /etc/pat-a-mat-environment\n`;

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Create an Environment and build it, returning its id, image and build log. */
async function buildEnvironment(
  daemon: DaemonHandle,
  environment: { id: string; name: string; dockerfile: string; description: string; cachePaths?: string[] },
): Promise<{ image: string; log: string }> {
  const created = await postJson(`${daemon.url}/api/environments`, daemon.token, environment);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const response = await fetch(`${daemon.url}/api/environments/${environment.id}/build`, {
    method: "POST",
    headers: { Authorization: `Bearer ${daemon.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  const log = await response.text();
  assert.equal(response.status, 200);
  const built = await getJson(`${daemon.url}/api/environments/${environment.id}`, daemon.token);
  const record = built.body as { built: boolean; image: string | null; buildError: string | null };
  assert.equal(record.built, true, `the build failed: ${log}`);
  assert.ok(record.image !== null);
  return { image: record.image, log };
}

test("a Session runs in the Environment it was launched in", async (t) => {
  const dir = tempDir(t, "pat-a-mat-env-session-");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        {
          text: "Looking around the Environment.",
          toolCalls: [
            {
              name: "bash",
              arguments: {
                command:
                  "rg --version | head -1; " +
                  "[ -w /usr/local/lib/pat-a-mat/bin/rg ] && echo helper-writable || echo helper-readonly; " +
                  "printf 'needle in a hidden file\\n' > /sandbox/.hidden.txt; " +
                  "printf 'a visible line\\n' > /sandbox/visible.txt",
              },
            },
          ],
        },
        // `needle` is only in a hidden file: ripgrep skips hidden files, the
        // daemon-side walker does not — this is how the test tells which of
        // the two `grep` paths ran.
        { toolCalls: [{ name: "grep", arguments: { pattern: "needle", path: "/sandbox" } }] },
        { toolCalls: [{ name: "grep", arguments: { pattern: "visible", path: "/sandbox" } }] },
        { toolCalls: [{ name: "write_file", arguments: { path: "notes.txt", content: "hello from mini\n" } }] },
        {
          text: "Submitting.",
          toolCalls: [{ name: "submit_result", arguments: { summary: "wrote notes.txt", report: "Wrote notes.txt." } }],
        },
      ],
      reviewer: [
        { toolCalls: [{ name: "read_file", arguments: { path: "notes.txt" } }] },
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "good", verification: ["read notes.txt"] } }] },
      ],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());

  const built = await buildEnvironment(daemon, {
    id: "mini",
    name: "Mini",
    dockerfile: DOCKERFILE,
    description: DESCRIPTION,
    cachePaths: ["/sandbox/target"],
  });
  assert.match(built.log, /\[pat-a-mat\] built /, "the build log was streamed to the end");

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Write notes.txt.",
    model: "faux/m1",
    environment: "mini",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  assert.equal(session.environment, "mini", "the Session records the Environment it runs in");
  assert.equal(session.image, built.image, "the Session records the image it runs in");

  const finished = await waitForStatus(daemon, session.id, ["completed", "failed"]);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);
  assert.equal(finished.environment, "mini");

  // The agent-facing description is in the system prompt of both Agents.
  for (const slot of ["worker", "reviewer"]) {
    const entries = await transcriptOf(daemon, session.id, slot);
    const first = entries[0];
    assert.ok(first !== undefined);
    assert.equal(first.source, "system-prompt");
    assert.equal(first.role, "system");
    const prompt = textOf(first);
    assert.ok(prompt.includes(DESCRIPTION), `the ${slot} system prompt carries the Environment description`);
    assert.match(prompt, /## Environment/);
    assert.match(prompt, /- \/sandbox\/target/, "the Cache path is in the system prompt");
  }

  // The worker's tools ran inside the Environment's Container.
  const worker = await transcriptOf(daemon, session.id, "worker");
  const bash = toolResults(worker, "bash")[0];
  assert.ok(bash !== undefined);
  const bashText = textOf(bash);
  assert.match(bashText, /ripgrep 15\./, "the harness ripgrep runs inside the Container");
  assert.match(bashText, /helper-readonly/, "the helper directory is mounted read-only");

  const greps = toolResults(worker, "grep").map((entry) => textOf(entry));
  assert.equal(greps.length, 2);
  assert.match(greps[0] ?? "", /no matches for "needle"/, "ripgrep ran inside the Container and skipped the hidden file");
  assert.match(greps[1] ?? "", /\/sandbox\/visible\.txt:1:a visible line/, "a normal match still works");
  assert.match(daemon.output(), /grep: ripgrep is available in pat-a-mat-/, "the daemon log says which path grep took");

  // A normal file write through the tools works, and the Sandbox has it.
  assert.equal(readFlattenedFile(daemon.home, session.id, "notes.txt"), "hello from mini\n");
  assert.equal(flattenedHas(daemon.home, session.id, "target"), false, "the Cache path mount point is not in the Sandbox");

  // Nothing is left running.
  await waitForNoContainers(`pat-a-mat.session=${session.id}`);
});

test("deleting an Environment that a running Session uses is refused; the image stays", async (t) => {
  const dir = tempDir(t, "pat-a-mat-env-delete-");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        { toolCalls: [{ name: "write_file", arguments: { path: "notes.txt", content: "one\n" } }] },
        { toolCalls: [{ name: "submit_result", arguments: { summary: "wrote", report: "Wrote notes.txt." } }] },
      ],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "fine" } }] }],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());

  const built = await buildEnvironment(daemon, {
    id: "keeper",
    name: "Keeper",
    dockerfile: "FROM debian:stable-slim\nRUN echo keeper > /etc/pat-a-mat-environment\n",
    description: "An Environment that is deleted after its Session ends.",
  });

  // No auto-approval: the Session waits for the Operator and is still running.
  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Write notes.txt.",
    model: "faux/m1",
    environment: "keeper",
    autoApproveFinal: false,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  const waiting = await waitForStatus(daemon, session.id, ["awaiting_final_approval", "failed"]);
  assert.equal(waiting.status, "awaiting_final_approval", `the Session failed: ${waiting.error ?? ""}`);

  // The Environment is in use: deleting it is a 409 and changes nothing.
  const refused = await sendMethod(`${daemon.url}/api/environments/keeper`, daemon.token, "DELETE");
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal((refused.body as { error: { code: string } }).error.code, "invalid_state");
  assert.equal((await getJson(`${daemon.url}/api/environments/keeper`, daemon.token)).status, 200);

  // The Session still finishes in it.
  const approved = await postJson(`${daemon.url}/api/sessions/${session.id}/final-approval`, daemon.token, {});
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(sessionOf(approved.body).status, "completed");

  // Now it can be deleted, and the image the Session ran in stays in Podman.
  const deleted = await sendMethod(`${daemon.url}/api/environments/keeper`, daemon.token, "DELETE");
  assert.equal(deleted.status, 204);
  assert.equal((await getJson(`${daemon.url}/api/environments/keeper`, daemon.token)).status, 404);
  const images = await podmanImages();
  assert.ok(images.includes(built.image), `the image ${built.image} is still in Podman's store: ${images.join(", ")}`);
  // And the Session that ran in it is untouched by the deletion.
  const after = sessionOf((await getJson(`${daemon.url}/api/sessions/${session.id}`, daemon.token)).body);
  assert.equal(after.status, "completed");
  assert.equal(after.environment, "keeper");
});

/** Every image reference Podman knows, as `repository:tag`. */
async function podmanImages(): Promise<string[]> {
  const { podman } = await import("./helpers/podman.ts");
  const listed = await podman(["images", "--format", "{{.Repository}}:{{.Tag}}"]);
  return listed.stdout
    .toString("utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

test("without the harness helpers the grep tool falls back to the daemon-side walker", async (t) => {
  const dir = tempDir(t, "pat-a-mat-env-nohelpers-");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        {
          toolCalls: [
            {
              name: "bash",
              arguments: { command: "printf 'needle in a hidden file\\n' > /sandbox/.hidden.txt; command -v rg || echo no-rg" },
            },
          ],
        },
        { toolCalls: [{ name: "grep", arguments: { pattern: "needle", path: "/sandbox" } }] },
        { toolCalls: [{ name: "submit_result", arguments: { summary: "checked grep", report: "grep works." } }] },
      ],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "fine" } }] }],
    },
  });
  const daemon = await startDaemonProcess({
    env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_HELPERS: "none" },
  });
  t.after(() => daemon.stop());

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Check grep.",
    model: "faux/m1",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  const finished = await waitForStatus(daemon, session.id, ["completed", "failed"]);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);

  const worker = await transcriptOf(daemon, session.id, "worker");
  assert.match(textOf(toolResults(worker, "bash")[0] as never), /no-rg/, "no helper rg is mounted");
  const grep = toolResults(worker, "grep")[0];
  assert.ok(grep !== undefined);
  assert.match(
    textOf(grep),
    /\/sandbox\/\.hidden\.txt:1:needle in a hidden file/,
    "the daemon-side walker found the match in the default Environment",
  );
  assert.doesNotMatch(daemon.output(), /ripgrep is available/);
});
