/**
 * Run the pat-a-mat tests: `node scripts/v2/run-tests.ts [all|unit|e2e] [--list]`.
 *
 * A test file is **e2e** when it starts a daemon, needs Podman or drives a
 * browser, and **unit** otherwise. The split is read from what the file names,
 * so a new test file lands in the right group without a list to maintain. Unit
 * tests skip the global setup, which builds Podman images.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** What only a test that needs Podman, a daemon or a browser names. */
const E2E_MARKS = /\bstartDaemon(Process)?\b|\bPodmanRuntime\b|helpers\/(podman|nested|cli)\.ts|from "playwright"/;

/** A Factory given no Container runtime of the test's own runs real Containers. */
function needsRealThings(source: string): boolean {
  return E2E_MARKS.test(source) || (/\bnew Factory\(/.test(source) && !/\bcontainers\b/.test(source));
}

export type TestGroup = "all" | "unit" | "e2e";

/** The test files of one group, sorted, relative to the repository root. */
export function testFiles(group: TestGroup): string[] {
  return fs
    .readdirSync(path.join(root, "test"))
    .filter((name) => name.endsWith(".test.ts"))
    .sort()
    .map((name) => path.join("test", name))
    .filter((file) => {
      if (group === "all") return true;
      return needsRealThings(fs.readFileSync(path.join(root, file), "utf8")) === (group === "e2e");
    });
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const group = (args.find((arg) => !arg.startsWith("--")) ?? "all") as TestGroup;
  if (!["all", "unit", "e2e"].includes(group)) {
    console.error(`unknown test group ${JSON.stringify(group)}: use all, unit or e2e`);
    process.exit(2);
  }
  const files = testFiles(group);
  if (args.includes("--list")) {
    console.log(files.join("\n"));
  } else {
    const flags = group === "unit" ? [] : ["--test-concurrency=2", "--test-global-setup=test/global-setup.ts"];
    const run = spawnSync(process.execPath, ["--test", ...flags, ...files], { cwd: root, stdio: "inherit" });
    process.exit(run.status ?? 1);
  }
}
