/**
 * The pure parts of the generic tools: path resolution inside the Container
 * view, output shaping, the grep walker and the ripgrep JSON parser.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { resolveAgentPath } from "../src/tools/paths.ts";
import { globToRegExp, matchLimit, parseRipgrepJson, ripgrepArgs, walkGrep } from "../src/tools/grep.ts";
import { formatLineRange, truncateMiddle } from "../src/tools/output.ts";

const VIEW = { sandbox: "/host/sessions/ses_1/sandbox", scratch: "/host/sessions/ses_1/agents/worker/scratch" };

test("paths resolve inside /sandbox and /scratch and nowhere else", () => {
  assert.deepEqual(resolveAgentPath(VIEW, undefined), {
    container: "/sandbox",
    host: "/host/sessions/ses_1/sandbox",
    root: "/sandbox",
    relative: "",
  });
  assert.deepEqual(resolveAgentPath(VIEW, "notes/a.txt"), {
    container: "/sandbox/notes/a.txt",
    host: "/host/sessions/ses_1/sandbox/notes/a.txt",
    root: "/sandbox",
    relative: "notes/a.txt",
  });
  // Agents sometimes write `sandbox/...` even though they are inside it.
  assert.equal(resolveAgentPath(VIEW, "sandbox/x.txt").container, "/sandbox/x.txt");
  assert.equal(resolveAgentPath(VIEW, "./x.txt").container, "/sandbox/x.txt");
  assert.equal(resolveAgentPath(VIEW, "/sandbox/a/b").host, "/host/sessions/ses_1/sandbox/a/b");
  assert.deepEqual(resolveAgentPath(VIEW, "/scratch/log.txt"), {
    container: "/scratch/log.txt",
    host: "/host/sessions/ses_1/agents/worker/scratch/log.txt",
    root: "/scratch",
    relative: "log.txt",
  });

  assert.throws(() => resolveAgentPath(VIEW, "/etc/passwd"), /escapes the Container view/);
  assert.throws(() => resolveAgentPath(VIEW, "../../secrets"), /escapes the Container view/);
  assert.throws(() => resolveAgentPath(VIEW, "/sandbox/../scratch/../etc"), /escapes the Container view/);
});

test("read_file formats numbered lines, offsets, budgets and the continue note", () => {
  const content = ["alpha", "beta", "gamma", "delta"].join("\n");
  assert.equal(formatLineRange("f.txt", content, {}).text, "1\talpha\n2\tbeta\n3\tgamma\n4\tdelta");
  // A trailing newline does not start another line.
  assert.equal(formatLineRange("f.txt", `${content}\n`, {}).text, "1\talpha\n2\tbeta\n3\tgamma\n4\tdelta");
  assert.equal(formatLineRange("f.txt", content, { offset: 2, limit: 2 }).text, "2\tbeta\n3\tgamma\n[lines 2-3 of 4; continue with offset=4]");
  assert.equal(formatLineRange("f.txt", "", {}).text, "(empty file)");
  assert.equal(formatLineRange("f.txt", content, { offset: 99 }).text, "[f.txt has 4 lines; offset 99 is past the end]");
  // A tiny budget stops at a line boundary and says where to continue.
  const cut = formatLineRange("f.txt", content, { maxChars: 20 }).text;
  assert.match(cut, /continue with offset=3/);
  assert.ok(cut.length < 60);
  // Minified lines are shortened.
  const long = formatLineRange("m.js", "x".repeat(5000), {}).text;
  assert.match(long, /\[line truncated; 5000 chars\]/);
});

test("long tool output is cut in the middle", () => {
  const text = `${"a".repeat(100)}${"b".repeat(1000)}${"c".repeat(100)}`;
  const cut = truncateMiddle(text, 200);
  assert.ok(cut.startsWith("a".repeat(60)));
  assert.ok(cut.endsWith("c".repeat(60)));
  assert.match(cut, /characters omitted/);
  assert.equal(truncateMiddle("short", 200), "short");
});

test("the grep walker searches a directory, honours globs and limits", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-grep-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "node_modules"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "a.ts"), "const needle = 1;\nconst other = 2;\nneedle again\n");
  fs.writeFileSync(path.join(dir, "src", "b.md"), "a needle in markdown\n");
  fs.writeFileSync(path.join(dir, "node_modules", "dep.js"), "needle in a dependency\n");
  fs.writeFileSync(path.join(dir, "binary.bin"), Buffer.from([0, 1, 2, 110, 101, 101, 100, 108, 101]));
  fs.symlinkSync("/etc/hostname", path.join(dir, "link.txt"));

  const all = walkGrep(dir, { pattern: "needle" }, 100);
  assert.deepEqual(
    all.matches.map((match) => `${match.file}:${match.line}`),
    ["src/a.ts:1", "src/a.ts:3", "src/b.md:1"],
  );
  assert.ok(!all.matches.some((match) => match.file.includes("node_modules")), "skips dependency dirs");
  assert.ok(!all.matches.some((match) => match.file.includes("binary")), "skips binary files");
  assert.ok(!all.matches.some((match) => match.file.includes("link")), "skips symlinks");

  const tsOnly = walkGrep(dir, { pattern: "needle", glob: "*.ts" }, 100);
  assert.deepEqual(
    tsOnly.matches.map((match) => match.file),
    ["src/a.ts", "src/a.ts"],
  );

  const caseInsensitive = walkGrep(dir, { pattern: "NEEDLE", ignoreCase: true }, 100);
  assert.equal(caseInsensitive.matches.length, 3);
  const literal = walkGrep(dir, { pattern: "needle (", fixedStrings: true }, 100);
  assert.equal(literal.matches.length, 0);
  assert.throws(() => walkGrep(dir, { pattern: "(", ignoreCase: false }, 100), /invalid pattern/);

  const limited = walkGrep(dir, { pattern: "needle" }, 1);
  assert.equal(limited.matches.length, 1);
  assert.equal(limited.more, true);

  const single = walkGrep(path.join(dir, "src", "b.md"), { pattern: "needle" }, 100);
  assert.deepEqual(single.matches, [{ file: "", line: 1, text: "a needle in markdown" }]);
});

test("ripgrep JSON output is parsed into the same matches", () => {
  const json = [
    JSON.stringify({
      type: "match",
      data: { path: { text: "/sandbox/src/a.ts" }, line_number: 3, lines: { text: "needle again\n" } },
    }),
    JSON.stringify({ type: "begin", data: { path: { text: "/sandbox/src/a.ts" } } }),
    "not json at all",
    JSON.stringify({
      type: "match",
      data: { path: { text: "/sandbox/src/a.ts" }, line_number: 7, lines: { text: "last needle" } },
    }),
  ].join("\n");
  assert.deepEqual(parseRipgrepJson(json, "/sandbox/src/a.ts"), [
    { file: "", line: 3, text: "needle again" },
    { file: "", line: 7, text: "last needle" },
  ]);
  assert.deepEqual(parseRipgrepJson(json, "/sandbox"), [
    { file: "src/a.ts", line: 3, text: "needle again" },
    { file: "src/a.ts", line: 7, text: "last needle" },
  ]);
  assert.deepEqual(ripgrepArgs({ pattern: "x", ignoreCase: true, glob: "*.ts" }, "/sandbox"), [
    "--json",
    "--no-config",
    "--ignore-case",
    "--glob",
    "*.ts",
    "--regexp",
    "x",
    "--",
    "/sandbox",
  ]);
});

test("glob and match-limit helpers behave like v1's", () => {
  assert.ok(globToRegExp("*.ts").test("a.ts"));
  assert.ok(!globToRegExp("*.ts").test("a.js"));
  assert.ok(globToRegExp("*.{ts,tsx}").test("a.tsx"));
  assert.equal(matchLimit(undefined), 100);
  assert.equal(matchLimit(10000), 500);
  assert.equal(matchLimit(0), 100);
});
