/**
 * Seam 1, end to end: named Secrets with a real rootless Podman Container and
 * scripted faux turns.
 *
 * What this file proves:
 *
 * - a Session granted a Secret can use it: `echo -n $X | wc -c` gives the
 *   value's length, in the worker's Container and in the reviewer's;
 * - the literal value is redacted from all tool output (`bash`, `read_file`,
 *   `list_dir`, `grep`, output longer than the truncation budget) with a
 *   marker, and it reaches neither the transcript, the faux provider's received
 *   messages, the API, nor the daemon log — a sweep of the whole data directory
 *   finds it only in the secrets file and in the Sandbox file the Agent wrote
 *   it into on purpose;
 * - the value is never in a Container's own environment (`podman inspect`,
 *   `/proc/1/environ`) — only in the environment of the exec that was granted
 *   it — and an ungranted Secret is absent from every exec;
 * - a restart re-injects the Session's grants, and a Secret deleted while the
 *   Session runs stops being injected.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { getJson, postJson, removeTestHome, sendMethod, startDaemonProcess, waitFor, type DaemonHandle } from "./helpers/daemon.ts";
import { containersWithLabel, podman } from "./helpers/podman.ts";
import { readTrace, sessionOf, textOf, toolResults, transcriptOf, waitForStatus, writeScript } from "./helpers/session.ts";

/** The granted Secret's value: 27 characters, and no substring of it is ordinary output. */
const VALUE = "sk-live-OPENALEX-0123456789";
/** A Secret that is stored but never granted to these Sessions. */
const UNGRANTED = "sk-other-UNGRANTED-9876543210";
/** Sentinel credentials the daemon is started with; none may reach a Container. */
const SENTINEL = "sk-sentinel-openai-0123456789";

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Every file under `dir` that holds `value`, leaving out what `skip` names. */
function filesHolding(dir: string, value: string, skip: (relative: string) => boolean): string[] {
  const found: string[] = [];
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const relative = path.relative(dir, full);
      if (skip(relative)) continue;
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (entry.isFile() && fs.readFileSync(full).includes(value)) found.push(relative);
    }
  };
  walk(dir);
  return found;
}

/** The secrets file is where a value belongs; a Sandbox is the Agent's own workspace. */
function outsideSecretsAndSandbox(relative: string): boolean {
  if (relative === "secrets.json") return true;
  return /(^|\/)sandbox(\/|$)/.test(relative);
}

/**
 * A daemon starter for one fixed data directory: the test's `after` hook stops
 * the daemon and only then removes the directory, so a crashed daemon's home
 * can be handed to the next one.
 */
function daemonStarter(
  home: string,
  env: Record<string, string>,
  t: { after: (fn: () => Promise<void> | void) => void },
): () => Promise<DaemonHandle> {
  let current: DaemonHandle | null = null;
  t.after(async () => {
    await current?.stop();
    removeTestHome(home);
  });
  return async () => {
    current = await startDaemonProcess({ home, env });
    return current;
  };
}

async function createSecret(daemon: DaemonHandle, name: string, value: string): Promise<void> {
  const created = await postJson(`${daemon.url}/api/secrets`, daemon.token, { name, value });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(JSON.stringify(created.body).includes(value), false, "creating a Secret never echoes the value");
}

async function launch(daemon: DaemonHandle, secrets: string[]): Promise<string> {
  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Use the granted Secret and report what you find.",
    model: "faux/m1",
    autoApproveFinal: true,
    secrets,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  return sessionOf(launched.body).id;
}

/** Wait until an Agent's transcript holds a tool result the predicate accepts. */
async function waitForToolResult(
  daemon: DaemonHandle,
  sessionId: string,
  slot: string,
  toolName: string,
  predicate: (text: string) => boolean,
  timeoutMs = 60_000,
): Promise<void> {
  await waitFor(
    `a ${toolName} result of ${slot} matching the predicate`,
    async () => {
      const entries = await transcriptOf(daemon, sessionId, slot);
      const match = toolResults(entries, toolName).some((entry) => predicate(textOf(entry)));
      return match ? true : null;
    },
    { timeoutMs, intervalMs: 200 },
  );
}

test("a granted Secret is usable in the Agent's tools, redacted everywhere else, and never in the Container's own environment", async (t) => {
  const dir = tempDir(t, "pat-a-mat-secrets-e2e-");
  const trace = path.join(dir, "trace.jsonl");
  const straddle =
    "head -c 11900 /dev/zero | tr '\\0' a; printf '%s' \"$OPENALEX_KEY\"; head -c 30000 /dev/zero | tr '\\0' b";
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        {
          text: "Inspecting what the granted Secret can do.",
          toolCalls: [
            { name: "bash", arguments: { command: "echo -n $OPENALEX_KEY | wc -c" } },
            { name: "bash", arguments: { command: 'echo "value=$OPENALEX_KEY"; echo "again $OPENALEX_KEY"' } },
            {
              name: "bash",
              arguments: {
                command:
                  'printf \'key=%s\\n\' "$OPENALEX_KEY" > /sandbox/leak.txt; mkdir -p /sandbox/d; ' +
                  'printf x > "/sandbox/d/$OPENALEX_KEY.txt"; echo wrote',
              },
            },
            { name: "bash", arguments: { command: 'echo "--- exec env ---"; env | sort' } },
            {
              name: "bash",
              arguments: { command: 'echo "--- main process env ---"; tr \'\\0\' \'\\n\' < /proc/1/environ | sort' },
            },
            { name: "bash", arguments: { command: "printenv UNGRANTED_KEY > /dev/null; echo rc=$?" } },
            { name: "bash", arguments: { command: straddle } },
          ],
        },
        // The reads come in the next turn (a turn's tool calls run in
        // parallel, ticket 23): the files they read were written above.
        {
          text: "Reading what the bash calls wrote.",
          toolCalls: [
            { name: "read_file", arguments: { path: "leak.txt" } },
            { name: "list_dir", arguments: { path: "d" } },
            { name: "grep", arguments: { pattern: "key=", path: "/sandbox" } },
          ],
        },
        // A slow turn: the test inspects the running Container while the model
        // request is in flight, before this turn's submit_result arrives.
        {
          text: "Waiting before submitting.",
          delayMs: 4000,
          toolCalls: [{ name: "submit_result", arguments: { summary: "used the key", report: "Used it." } }],
        },
      ],
      reviewer: [
        { toolCalls: [{ name: "bash", arguments: { command: "echo -n $OPENALEX_KEY | wc -c" } }] },
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "fine", verification: ["counted the key"] } }] },
      ],
    },
  });
  const daemon = await startDaemonProcess({
    env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: trace, OPENAI_API_KEY: SENTINEL },
  });
  t.after(() => daemon.stop());
  await createSecret(daemon, "OPENALEX_KEY", VALUE);
  await createSecret(daemon, "UNGRANTED_KEY", UNGRANTED);

  const sessionId = await launch(daemon, ["OPENALEX_KEY"]);

  // The worker's first turn runs every tool while its Container is alive; then
  // the slow turn begins, and the test looks inside the Container from outside.
  await waitForToolResult(daemon, sessionId, "worker", "grep", (text) => text.includes("leak.txt"));
  const container = `pat-a-mat-${sessionId}-worker`;
  await waitFor(`the worker's Container ${container} to be running`, async () =>
    (await containersWithLabel(`pat-a-mat.session=${sessionId}`)).includes(container) ? true : null,
  );
  const inspected = await podman(["inspect", container], { timeoutMs: 30_000 });
  assert.equal(inspected.code, 0, inspected.stderr);
  const inspectText = inspected.stdout.toString("utf8");
  assert.equal(inspectText.includes(VALUE), false, "podman inspect of the Container holds no Secret value");
  assert.equal(inspectText.includes("OPENALEX_KEY"), false, "and no granted Secret name");
  assert.equal(inspectText.includes(UNGRANTED), false, "and no ungranted Secret either");
  assert.equal(inspectText.includes(SENTINEL), false, "and no host sentinel");
  const configEnv = await podman(["inspect", "--format", "{{json .Config.Env}}", container], { timeoutMs: 30_000 });
  const configEnvText = configEnv.stdout.toString("utf8");
  assert.equal(configEnvText.includes(VALUE), false, "the Container's Config.Env holds no Secret value");
  assert.equal(configEnvText.includes("OPENALEX_KEY"), false, "nor the granted Secret's name");
  assert.match(configEnvText, /HOME=\/scratch/, "the Container's own env is the Factory's clean one");
  const execIds = await podman(["inspect", "--format", "{{json .ExecIDs}}", container], { timeoutMs: 30_000 });
  assert.equal(execIds.stdout.toString("utf8").trim(), "[]", "podman keeps no exec record that could hold an env");
  const mainEnv = await podman(["exec", container, "bash", "-c", "tr '\\0' '\\n' < /proc/1/environ"], {
    timeoutMs: 30_000,
  });
  assert.equal(mainEnv.code, 0, mainEnv.stderr);
  assert.equal(mainEnv.stdout.toString("utf8").includes(VALUE), false, "/proc/1/environ holds no Secret value");
  assert.equal(mainEnv.stdout.toString("utf8").includes("OPENALEX_KEY"), false, "/proc/1/environ holds no grant");
  assert.equal(mainEnv.stdout.toString("utf8").includes(SENTINEL), false, "/proc/1/environ holds no sentinel");

  // ---- the worker's transcript ------------------------------------------
  const finished = await waitForStatus(daemon, sessionId, ["completed", "failed", "aborted"]);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);
  assert.deepEqual(finished.secrets, ["OPENALEX_KEY"], "the Session lists the granted name");

  const worker = await transcriptOf(daemon, sessionId, "worker");
  const bashResults = toolResults(worker, "bash").map((entry) => textOf(entry));

  // The literal value was reachable: `echo -n $X | wc -c` gives its length.
  assert.ok(
    bashResults.some((text) => text.trim() === String(VALUE.length)),
    `the Agent counted the Secret's characters: ${JSON.stringify(bashResults.map((t) => t.slice(0, 60)))}`,
  );

  // Every occurrence is replaced by a marker, on one line and on several.
  const occurrences = bashResults.find((text) => text.includes("value=")) ?? "";
  assert.equal(occurrences, "value=[REDACTED:OPENALEX_KEY]\nagain [REDACTED:OPENALEX_KEY]\n");

  // The granted Secret is in the exec's environment — as a marker — and the
  // ungranted one is in no environment at all.
  const execEnv = bashResults.find((text) => text.includes("--- exec env ---")) ?? "";
  assert.match(execEnv, /OPENALEX_KEY=\[REDACTED:OPENALEX_KEY\]/, "the exec has the granted Secret, redacted");
  assert.equal(execEnv.includes(UNGRANTED), false, "the ungranted Secret is absent from the exec environment");
  assert.equal(execEnv.includes("UNGRANTED_KEY="), false, "not even its name");
  assert.equal(execEnv.includes(SENTINEL), false, "no host sentinel reaches the exec");
  assert.equal(execEnv.includes("OPENAI_API_KEY"), false, "no host variable reaches the exec");

  // The Container's main process (sleep infinity) has no Secret at all.
  const mainProcessEnv = bashResults.find((text) => text.includes("--- main process env ---")) ?? "";
  assert.match(mainProcessEnv, /HOME=\/scratch/);
  assert.equal(mainProcessEnv.includes("OPENALEX_KEY"), false, "/proc/1/environ holds no grant");
  assert.equal(mainProcessEnv.includes(VALUE), false, "/proc/1/environ holds no value");
  assert.equal(
    bashResults.find((text) => text.trim() === "rc=1"),
    "rc=1\n",
    "printenv of an ungranted Secret finds nothing",
  );

  // Output longer than the truncation budget: the value sits where
  // `truncateMiddle` cuts, and it is redacted before the cut.
  const straddled = bashResults.find((text) => text.startsWith("aaaa")) ?? "";
  assert.ok(straddled.includes("[REDACTED:OPENALEX_KEY]"), "the marker is in the kept head");
  assert.equal(straddled.includes(VALUE), false, "no value in the truncated output");
  assert.equal(straddled.includes("sk-live"), false, "and no fragment of the value at the cut");
  assert.match(straddled, /characters omitted/, "the output really was truncated");

  // read_file, list_dir and grep redact what they read.
  assert.equal(textOf(toolResults(worker, "read_file")[0]!), "1\tkey=[REDACTED:OPENALEX_KEY]");
  assert.equal(textOf(toolResults(worker, "list_dir")[0]!), "[REDACTED:OPENALEX_KEY].txt");
  assert.equal(
    textOf(toolResults(worker, "grep")[0]!),
    "/sandbox/leak.txt:1:key=[REDACTED:OPENALEX_KEY]",
    "a grep match that holds the value is redacted whole",
  );

  // ---- the reviewer -------------------------------------------------------
  // Grants are Session-wide: the reviewer's own Container gets them too.
  const reviewer = await transcriptOf(daemon, sessionId, "reviewer");
  assert.equal(
    textOf(toolResults(reviewer, "bash")[0]!).trim(),
    String(VALUE.length),
    "the reviewer's exec has the granted Secret as well",
  );

  // ---- nothing else holds the value --------------------------------------
  for (const [name, entries] of [
    ["worker", worker],
    ["reviewer", reviewer],
  ] as const) {
    const text = JSON.stringify(entries);
    assert.equal(text.includes(VALUE), false, `the ${name} transcript holds no value`);
    assert.equal(text.includes("sk-live"), false, `the ${name} transcript holds no fragment of it`);
  }
  assert.ok(JSON.stringify(worker).includes("[REDACTED:OPENALEX_KEY]"), "and it does hold the marker");

  // The faux provider's received messages: the tool results it was sent carry
  // the marker, never the value.
  const traceText = fs.readFileSync(trace, "utf8");
  assert.equal(traceText.includes(VALUE), false, "the faux provider never received the value");
  assert.equal(traceText.includes("sk-live"), false, "nor any part of it");
  assert.ok(traceText.includes("[REDACTED:OPENALEX_KEY]"), "the model was sent the marker");
  assert.deepEqual(
    readTrace(trace).filter((line) => line.messages.some((message) => (message.text ?? "").includes("sk-live"))),
    [],
    "no request in the trace carries the value",
  );

  // The API: every response of the Session and of the Secrets list.
  for (const url of [
    `${daemon.url}/api/sessions`,
    `${daemon.url}/api/sessions/${sessionId}`,
    `${daemon.url}/api/secrets`,
    `${daemon.url}/api/secrets/OPENALEX_KEY`,
    `${daemon.url}/api/sessions/${sessionId}/agents/worker/transcript?after=0&limit=500`,
  ]) {
    const response = await getJson(url, daemon.token);
    assert.equal(response.status, 200, url);
    const body = JSON.stringify(response.body);
    assert.equal(body.includes(VALUE), false, `${url} holds no Secret value`);
    assert.equal(body.includes("sk-live"), false, `${url} holds no fragment of it`);
    assert.equal(body.includes(UNGRANTED), false, `${url} holds no other Secret's value`);
  }

  // The daemon's log.
  assert.equal(daemon.output().includes(VALUE), false, "the daemon logged no Secret value");
  assert.equal(daemon.output().includes("sk-live"), false, "the daemon logged no fragment of it");
  assert.match(daemon.output(), /Secrets granted: OPENALEX_KEY/, "the log names the grants, nothing more");

  // A sweep of the whole data directory: the value is in the secrets file and
  // in the Sandbox file the Agent copied it into, and nowhere else.
  assert.deepEqual(filesHolding(daemon.home, VALUE, outsideSecretsAndSandbox), []);
  assert.equal(fs.readFileSync(path.join(daemon.home, "secrets.json"), "utf8").includes(VALUE), true);
  // Everything the sweep found outside the secrets file is inside the
  // Session's Sandbox: the file the Agent copied the value into, and the
  // store's change list that records its name (documented residual channels).
  const otherHits = filesHolding(daemon.home, VALUE, (relative) => relative === "secrets.json");
  assert.ok(
    otherHits.some((hit) => hit.endsWith("leak.txt")),
    `the value the Agent wrote into its Sandbox stays in the Sandbox: ${otherHits.join(", ")}`,
  );
  for (const hit of otherHits) {
    assert.match(hit, /(^|\/)sandbox(\/|$)/, `outside the Sandbox and the secrets file, ${hit} must not hold the value`);
  }
});

test("an ungranted Secret is in no exec environment, and a launch naming an unknown Secret creates nothing", async (t) => {
  const dir = tempDir(t, "pat-a-mat-secrets-ungranted-");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        {
          text: "Checking what this Session was granted.",
          toolCalls: [
            {
              name: "bash",
              arguments: {
                command:
                  'echo "granted=$(echo -n $GRANTED_KEY | wc -c)"; ' +
                  'printenv UNGRANTED_KEY > /dev/null; echo "ungranted_rc=$?"; ' +
                  'echo "ungranted_in_env=$(env | grep -c UNGRANTED_KEY || true)"',
              },
            },
          ],
        },
        { toolCalls: [{ name: "submit_result", arguments: { summary: "checked", report: "Checked." } }] },
      ],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "fine" } }] }],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());
  await createSecret(daemon, "GRANTED_KEY", VALUE);
  await createSecret(daemon, "UNGRANTED_KEY", UNGRANTED);

  // A launch that names a Secret which is not stored is a 400, and nothing is created.
  const refused = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "use a Secret that is not there",
    model: "faux/m1",
    secrets: ["NOT_A_SECRET"],
  });
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.equal((refused.body as { error: { code: string } }).error.code, "unknown_secret");
  assert.equal(JSON.stringify(refused.body).includes(VALUE), false, "the refusal echoes no value");
  assert.deepEqual((await getJson(`${daemon.url}/api/sessions`, daemon.token)).body, { sessions: [] });
  const sessionsDir = path.join(daemon.home, "sessions");
  assert.deepEqual(fs.existsSync(sessionsDir) ? fs.readdirSync(sessionsDir) : [], [], "no Sandbox directory either");

  const sessionId = await launch(daemon, ["GRANTED_KEY"]);
  const finished = await waitForStatus(daemon, sessionId, ["completed", "failed", "aborted"]);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);
  const worker = await transcriptOf(daemon, sessionId, "worker");
  const result = textOf(toolResults(worker, "bash")[0]!).trim();
  assert.equal(
    result,
    `granted=${VALUE.length}\nungranted_rc=1\nungranted_in_env=0`,
    "the granted Secret is there; the ungranted one is in no environment",
  );
  assert.equal(JSON.stringify(worker).includes(UNGRANTED), false);
  assert.equal(JSON.stringify(worker).includes(VALUE), false);
  assert.deepEqual(filesHolding(daemon.home, UNGRANTED, outsideSecretsAndSandbox), []);
});

test("after a crash the restarted Factory re-injects the Session's granted Secrets", async (t) => {
  const dir = tempDir(t, "pat-a-mat-secrets-recovery-");
  const trace = path.join(dir, "trace.jsonl");
  const home = path.join(dir, "home");
  fs.mkdirSync(home);
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        { text: "First look.", toolCalls: [{ name: "bash", arguments: { command: "echo -n $OPENALEX_KEY | wc -c" } }] },
        {
          text: "Second look.",
          delayMs: 3000,
          toolCalls: [{ name: "bash", arguments: { command: "echo -n $OPENALEX_KEY | wc -c" } }],
        },
        { text: "Done.", toolCalls: [{ name: "submit_result", arguments: { summary: "two looks", report: "Two." } }] },
      ],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "fine" } }] }],
    },
  });
  const start = daemonStarter(home, { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: trace }, t);
  const first = await start();
  await createSecret(first, "OPENALEX_KEY", VALUE);
  const sessionId = await launch(first, ["OPENALEX_KEY"]);

  // The worker has used the Secret once and its second request is in its slow
  // turn: a crash now leaves the Session mid-flight.
  await waitFor("the worker's second model request", async () => (readTrace(trace).length >= 2 ? true : null));
  await first.crash();

  // A new daemon on the same data directory resumes the Session; its execs
  // must still get the Secret it was granted.
  const second = await start();
  const resumed = await waitForStatus(second, sessionId, ["completed", "failed", "aborted"], 90_000);
  assert.equal(resumed.status, "completed", `the resumed Session failed: ${resumed.error ?? ""}`);
  assert.deepEqual(resumed.secrets, ["OPENALEX_KEY"], "the grants come back from the Session row");

  const worker = await transcriptOf(second, sessionId, "worker");
  const counts = toolResults(worker, "bash").map((entry) => textOf(entry).trim());
  assert.deepEqual(
    counts,
    [String(VALUE.length), String(VALUE.length)],
    "the exec before the crash and the one after it both had the Secret",
  );
  assert.equal(JSON.stringify(worker).includes(VALUE), false, "no value in the transcript");
  assert.equal(JSON.stringify(worker).includes("sk-live"), false, "no fragment of it either");
  assert.equal(fs.readFileSync(trace, "utf8").includes(VALUE), false, "no value in the faux trace");
  assert.equal(second.output().includes(VALUE), false, "no value in the restarted daemon's log");
  assert.deepEqual(filesHolding(home, VALUE, outsideSecretsAndSandbox), []);
});

test("a Secret deleted while the Session runs is not injected into the next exec, and the grant stays", async (t) => {
  const dir = tempDir(t, "pat-a-mat-secrets-deleted-");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        { text: "Using it once.", toolCalls: [{ name: "bash", arguments: { command: "echo -n $OPENALEX_KEY | wc -c" } }] },
        {
          text: "Using it again.",
          delayMs: 3000,
          toolCalls: [{ name: "bash", arguments: { command: "printenv OPENALEX_KEY; echo rc=$?" } }],
        },
        { text: "Done.", toolCalls: [{ name: "submit_result", arguments: { summary: "used it twice", report: "Two." } }] },
      ],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "fine" } }] }],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());
  await createSecret(daemon, "OPENALEX_KEY", VALUE);
  const sessionId = await launch(daemon, ["OPENALEX_KEY"]);

  // The first exec used the Secret; then the Operator deletes it.
  await waitForToolResult(daemon, sessionId, "worker", "bash", (text) => text.trim() === String(VALUE.length));
  const deleted = await sendMethod(`${daemon.url}/api/secrets/OPENALEX_KEY`, daemon.token, "DELETE");
  assert.equal(deleted.status, 204);

  const finished = await waitForStatus(daemon, sessionId, ["completed", "failed", "aborted"]);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);
  assert.deepEqual(
    finished.secrets,
    ["OPENALEX_KEY"],
    "the grant is a name on the Session and stays after the Secret is deleted",
  );
  const worker = await transcriptOf(daemon, sessionId, "worker");
  const results = toolResults(worker, "bash").map((entry) => textOf(entry).trim());
  assert.deepEqual(
    results,
    [String(VALUE.length), "rc=1"],
    "the same Container's next exec gets no variable for a deleted Secret",
  );
  assert.deepEqual(filesHolding(daemon.home, VALUE, outsideSecretsAndSandbox), [], "the value is gone with the Secret");
});
