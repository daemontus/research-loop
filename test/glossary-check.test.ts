/**
 * The vocabulary check (`scripts/v2/check-glossary.sh`, added in R1) is a
 * check that must not rot: it has to pass on this repository and it has to
 * fail on a line that breaks the glossary.
 *
 * Both directions are asserted, because a check that always exits 0 would be
 * worse than no check at all: the second half points the script at a file
 * written in the temp folder that holds two avoided terms and expects exit
 * code 1, the offending file, line number and pattern on stdout.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { REPO_ROOT } from "./helpers/daemon.ts";

const SCRIPT = path.join(REPO_ROOT, "scripts", "v2", "check-glossary.sh");

function run(targets: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync("bash", [SCRIPT, ...targets], { cwd: REPO_ROOT, encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test("the repository uses the glossary's terms: scripts/v2/check-glossary.sh exits 0", () => {
  const result = run([]);
  assert.equal(result.status, 0, `check-glossary.sh found avoided terms:\n${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /check-glossary: \d+ files checked, no avoided term found/);
  // Non-vacuous: it really scanned the code and the docs, not an empty list.
  const files = Number(/check-glossary: (\d+) files checked/.exec(result.stdout)?.[1] ?? "0");
  assert.ok(files > 100, `the check scanned ${files} files`);
});

test("the glossary check reports the offending file, line and term, and exits non-zero", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-glossary-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const offending = path.join(dir, "offending.md");
  // The line is built from pieces so that this test file itself contains no
  // avoided term: the repository scan above reads it too.
  const line = "The control " + "plane keeps a " + ["white", "list"].join("") + " of users.";
  fs.writeFileSync(offending, ["# Notes", "", line, "Nothing else is wrong here."].join("\n"));
  const result = run([offending]);
  assert.equal(result.status, 1, `an avoided term must fail the check:\n${result.stdout}`);
  const lines = result.stdout.trimEnd().split("\n");
  assert.equal(lines.length, 2, `one line per offending pattern:\n${result.stdout}`);
  for (const line of lines) {
    assert.ok(line.startsWith(`${offending}:3: `), `the file and line are named: ${line}`);
  }
  assert.match(lines[0] ?? "", /control\[- \]plane/);
  assert.match(lines[1] ?? "", new RegExp(["white", "list"].join("")));
  assert.equal(result.stdout.includes("Nothing else is wrong here."), false, "a clean line is not reported");
});
