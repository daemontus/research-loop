import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { CLI, REPO_ROOT } from "./helpers/daemon.ts";

const PACKAGE_VERSION = (
  JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as { version: string }
).version;

function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { cwd: REPO_ROOT, timeout: 20_000 }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
      resolve({ code, stdout, stderr });
    });
  });
}

test("pat-a-mat --help explains serve and the token", async () => {
  const { code, stdout } = await runCli(["--help"]);
  assert.equal(code, 0);
  assert.match(stdout, /Usage:\n\s+pat-a-mat serve/);
  assert.match(stdout, /--home <dir>/);
  assert.match(stdout, /--port <n>/);
  assert.match(stdout, /--host <addr>/);
  assert.match(stdout, /PAT_A_MAT_HOME/);
  assert.match(stdout, /Authorization: Bearer/);
});

test("pat-a-mat --version prints the package version", async () => {
  const { code, stdout } = await runCli(["--version"]);
  assert.equal(code, 0);
  assert.equal(stdout.trim(), PACKAGE_VERSION);
});

test("serve --help prints the usage without starting a daemon", async () => {
  const { code, stdout } = await runCli(["serve", "--help"]);
  assert.equal(code, 0);
  assert.match(stdout, /serve options:/);
});

test("an unknown command fails with exit code 2 and prints the usage", async () => {
  const { code, stderr } = await runCli(["frobnicate"]);
  assert.equal(code, 2);
  assert.match(stderr, /unknown command: frobnicate/);
  assert.match(stderr, /Usage:/);
});

test("an invalid port is refused", async () => {
  const { code, stderr } = await runCli(["serve", "--port", "seventy"]);
  assert.equal(code, 2);
  assert.match(stderr, /invalid port: seventy/);
});
