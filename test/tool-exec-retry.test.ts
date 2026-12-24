/**
 * The generic tools' silent-exec retry (R3).
 *
 * Podman under heavy host load has returned exit code 1 with **no output at
 * all** for an exec whose command really ran and really failed — the exit code
 * came back, the shell's own error message was lost. The Factory's own file
 * operations are idempotent (`stat`, `cat`, `ls`, `mkdir && cat >` the same
 * bytes), so one silent failure is run once more; `bash` is never retried
 * (an Agent's command may have side effects).
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Container, ExecOptions, ExecResult } from "../src/container/types.ts";
import { makeGenericTools } from "../src/tools/generic.ts";

type Reply = (argv: string[], options: ExecOptions) => ExecResult | Promise<ExecResult>;

function result(partial: Partial<ExecResult> = {}): ExecResult {
  return {
    exitCode: 0,
    stdout: Buffer.alloc(0),
    stderr: "",
    timedOut: false,
    truncated: false,
    aborted: false,
    spawnError: null,
    ...partial,
  };
}

interface Scripted {
  container: Container;
  calls: Array<{ argv: string[]; options: ExecOptions }>;
}

/** A Container whose execs answer from `replies` (the last one repeats). */
function scriptedContainer(replies: Reply[]): Scripted {
  const calls: Array<{ argv: string[]; options: ExecOptions }> = [];
  let index = 0;
  const container: Container = {
    name: "pat-a-mat-ses_1-worker",
    mounts: [
      { container: "/sandbox", host: "/host/sandbox", readOnly: true },
      { container: "/scratch", host: "/host/scratch", readOnly: false },
    ],
    view: { sandbox: "/host/sandbox", scratch: "/host/scratch" },
    ensureStarted: async (): Promise<void> => {},
    exec: async (argv: string[], options: ExecOptions = {}): Promise<ExecResult> => {
      calls.push({ argv, options });
      const reply = replies[Math.min(index, replies.length - 1)] as Reply;
      index += 1;
      return await reply(argv, options);
    },
    remove: async (): Promise<void> => {},
  };
  return { container, calls };
}

function toolNamed(container: Container, name: string): {
  execute: (id: string, params: unknown) => Promise<unknown>;
} {
  const found = makeGenericTools({ container }).find((tool) => tool.name === name);
  assert.ok(found !== undefined, `the generic tools include ${name}`);
  return found as unknown as { execute: (id: string, params: unknown) => Promise<unknown> };
}

function textOf(body: unknown): string {
  const content = (body as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  return content.map((block) => block.text ?? "").join("\n");
}

test("write_file retries a silent exec failure once, so the Agent sees the shell's real error", async () => {
  const silent = result({ exitCode: 1 });
  const readOnly = result({
    exitCode: 1,
    stderr: "bash: line 1: /sandbox/hack.txt: Read-only file system\n",
  });
  const { container, calls } = scriptedContainer([() => silent, () => readOnly]);
  const write = toolNamed(container, "write_file");
  await assert.rejects(
    () => write.execute("call-1", { path: "hack.txt", content: "nope\n" }),
    /could not write hack\.txt: .*Read-only file system/,
    "the second exec's message reaches the Agent instead of a bare exit code",
  );
  assert.equal(calls.length, 2, "the idempotent exec ran once more after the silent failure");
  for (const call of calls) {
    assert.deepEqual(call.argv.slice(0, 2), ["bash", "-c"]);
    assert.equal(call.argv[call.argv.length - 1], "/sandbox/hack.txt");
    assert.equal(call.options.stdin, "nope\n", "the same bytes were written again");
  }
});

test("a silent failure that clears on the retry succeeds, and a clean success is not retried", async () => {
  const { container, calls } = scriptedContainer([
    () => result({ exitCode: 1 }),
    () => result(),
    () => result(),
  ]);
  const write = toolNamed(container, "write_file");
  const wrote = await write.execute("call-1", { path: "ok.txt", content: "hello\n" });
  assert.match(textOf(wrote), /wrote ok\.txt \(6 bytes\)/);
  assert.equal(calls.length, 2);
  const again = await write.execute("call-2", { path: "ok.txt", content: "hello\n" });
  assert.match(textOf(again), /wrote ok\.txt/);
  assert.equal(calls.length, 3, "a successful exec runs exactly once");
});

test("read_file and list_dir retry a silent failure of their read execs", async () => {
  // The first exec says what the path is and then fails without a word.
  const readScript = scriptedContainer([
    () => result({ exitCode: 1, stdout: Buffer.from("f 6\n") }),
    () => result({ stdout: Buffer.from("f 6\nhello\n") }),
  ]);
  const read = toolNamed(readScript.container, "read_file");
  const readBody = await read.execute("call-1", { path: "a.txt" });
  assert.match(textOf(readBody), /1\thello/);
  assert.equal(readScript.calls.length, 2, "one exec, and its retry");

  const listScript = scriptedContainer([
    () => result({ exitCode: 1 }),
    () => result({ stdout: Buffer.from("d 0\na.txt\nb.txt\n") }),
  ]);
  const list = toolNamed(listScript.container, "list_dir");
  const listBody = await list.execute("call-1", { path: "." });
  assert.equal(textOf(listBody), "a.txt\nb.txt");
  assert.equal(listScript.calls.length, 2);
});

test("grep without a match is not a silent failure, and an edit takes two execs", async () => {
  const none = scriptedContainer([() => result({ exitCode: 1, stdout: Buffer.from("d 0\n") })]);
  await toolNamed(none.container, "grep").execute("call-1", { pattern: "nothing" });
  assert.equal(none.calls.length, 1);

  const edit = scriptedContainer([() => result({ stdout: Buffer.from("f 6\nhello\n") }), () => result()]);
  await toolNamed(edit.container, "edit_file").execute("call-1", { path: "a.txt", oldString: "hello", newString: "bye" });
  assert.equal(edit.calls.length, 2);
  assert.equal(edit.calls[1]?.options.stdin, "bye\n");
});

test("edit_file refuses a file that is not UTF-8 instead of damaging it", async () => {
  const latin1 = Buffer.concat([Buffer.from("f 5\n"), Buffer.from("caf\xe9\n", "latin1")]);
  const { container, calls } = scriptedContainer([() => result({ stdout: latin1 })]);
  const edit = toolNamed(container, "edit_file");
  await assert.rejects(
    () => edit.execute("call-1", { path: "a.txt", oldString: "caf", newString: "x" }),
    /not valid UTF-8/,
  );
  assert.equal(calls.length, 1, "nothing was written");
});

test("probe's own exit code 2 (not there) is not a silent failure and is not retried", async () => {
  const { container, calls } = scriptedContainer([() => result({ exitCode: 2 })]);
  const read = toolNamed(container, "read_file");
  await assert.rejects(() => read.execute("call-1", { path: "missing.txt" }), /no such file: missing\.txt/);
  assert.equal(calls.length, 1, "the probe's exit 2 answered the question the first time");
});

test("bash is never retried: a silent exit 1 runs the Agent's command exactly once", async () => {
  const { container, calls } = scriptedContainer([() => result({ exitCode: 1 })]);
  const bash = toolNamed(container, "bash");
  const body = await bash.execute("call-1", { command: "do-something-once" });
  assert.match(textOf(body), /command failed: exit code 1/);
  assert.equal(calls.length, 1, "an Agent's command must not run twice");
  assert.deepEqual(calls[0]?.argv, ["bash", "-lc", "do-something-once"]);
});
