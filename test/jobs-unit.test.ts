/**
 * Background Jobs without a Container (ticket 24): the Job model and its store
 * rows, the log reader's caps and formats, the completion message, the watcher
 * that notices a Job's end, and the Job tools' own validation.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Value } from "typebox/value";

import { FactoryStore, SCHEMA_VERSION } from "../src/daemon/store.ts";
import {
  DEFAULT_JOB_TAIL_LINES,
  JOB_RANGE_READ_BYTES,
  JOB_TAIL_READ_BYTES,
  MAX_JOB_OUTPUT_LINES,
  commandExcerpt,
  formatJobOutput,
  jobCompletionMessage,
  jobFiles,
  jobLogPath,
  jobRunnerArgv,
  jobStatusText,
  readExitCode,
  readJobLog,
  readJobPid,
} from "../src/jobs/jobs.ts";
import { JobWatcher, type WatchedJob } from "../src/jobs/watcher.ts";
import { Job as JobSchema, TranscriptPurpose } from "../src/schema.ts";
import { Redactor } from "../src/secrets/redact.ts";
import { makeJobTools, type JobToolAgent } from "../src/tools/jobs.ts";

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const root = process.env.PAT_A_MAT_TEST_HOME_ROOT;
  const parent = root !== undefined && root.trim() !== "" ? root : os.tmpdir();
  const dir = fs.mkdtempSync(path.join(parent, prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A log file holding `lines` numbered lines (`line 1`, `line 2`, …). */
function writeLog(file: string, lines: number): void {
  const parts: string[] = [];
  for (let index = 1; index <= lines; index += 1) parts.push(`line ${index}\n`);
  fs.writeFileSync(file, parts.join(""));
}

test("the store records Jobs, numbers them per Agent, finishes them once and keeps pending notices", (t) => {
  const dir = tempDir(t, "pat-a-mat-jobs-store-");
  const store = new FactoryStore(path.join(dir, "factory.db"));
  t.after(() => store.close());
  assert.equal(
    SCHEMA_VERSION,
    29,
    "the Jobs migration is schema version 18; waits and wakes are 19; the compaction log is 20; the compaction options " +
      "are 21; Git identities and Projects are 22; Bindings are 23; the issue set is 24; the epic graph is 25; " +
      "`@mention` commands are 26; the poller's cursors are 27; the mentions are 28; released Bindings are 29",
  );
  const session = store.createSession({
    id: "s1",
    workflow: "one-shot",
    prompt: "p",
    model: "faux/m1",
    autoApproveFinal: true,
    status: "working",
    environment: "default",
    image: null,
    secrets: [],
    skills: [],
  });
  assert.equal(session.id, "s1");

  // Ids are per Agent: the worker's first Job is job-1, another Agent's too.
  assert.equal(store.nextJobId("s1", "worker"), "job-1");
  const first = store.createJob({
    sessionId: "s1",
    slot: "worker",
    id: "job-1",
    command: "echo one",
    cwd: "/sandbox",
    startedAt: "2026-01-01T00:00:00.000Z",
    mountPaths: ["/tmp/view"],
    slotOverlay: "persistent",
  });
  assert.equal(first.status, "running");
  assert.equal(first.exitCode, null);
  assert.equal(first.noticeAt, null);
  assert.deepEqual(first.mountPaths, ["/tmp/view"]);
  assert.equal(store.nextJobId("s1", "worker"), "job-2");
  assert.equal(store.nextJobId("s1", "reviewer"), "job-1", "Job ids are per Agent");
  assert.equal(store.nextJobId("s1", "sa-1.worker"), "job-1", "a Subagent's Agent has its own ids");

  assert.deepEqual(
    store.listRunningJobs("s1").map((row) => row.id),
    ["job-1"],
    "a new Job is running",
  );
  // A Job is finished once: a second finish (a race) changes nothing.
  const finished = store.finishJob("s1", "worker", "job-1", {
    status: "failed",
    exitCode: 7,
    finishedAt: "2026-01-01T00:00:01.000Z",
  });
  assert.equal(finished?.status, "failed");
  assert.equal(finished?.exitCode, 7);
  assert.deepEqual(store.listRunningJobs("s1"), []);
  const again = store.finishJob("s1", "worker", "job-1", {
    status: "killed",
    exitCode: 143,
    finishedAt: "2026-01-01T00:00:02.000Z",
  });
  assert.equal(again?.status, "failed", "a finished Job is never rewritten");
  assert.equal(again?.exitCode, 7);

  // A finished Job's completion message is pending until it is marked delivered.
  assert.deepEqual(
    store.pendingJobNotices("s1", "worker").map((row) => row.id),
    ["job-1"],
  );
  store.markJobNoticeDelivered("s1", "worker", "job-1", "2026-01-01T00:00:03.000Z");
  assert.deepEqual(store.pendingJobNotices("s1", "worker"), []);
  assert.equal(store.getJob("s1", "worker", "job-1")?.noticeAt, "2026-01-01T00:00:03.000Z");
  // Marking twice never moves the time.
  store.markJobNoticeDelivered("s1", "worker", "job-1", "2026-01-01T00:00:09.000Z");
  assert.equal(store.getJob("s1", "worker", "job-1")?.noticeAt, "2026-01-01T00:00:03.000Z");

  // A killed Job never produces a completion message; an interrupted one does.
  store.createJob({
    sessionId: "s1",
    slot: "worker",
    id: "job-2",
    command: "sleep 120",
    cwd: "/sandbox",
    startedAt: "2026-01-01T00:00:04.000Z",
    mountPaths: [],
    slotOverlay: "persistent",
  });
  store.finishJob("s1", "worker", "job-2", { status: "killed", exitCode: 143, finishedAt: "2026-01-01T00:00:05.000Z" });
  store.createJob({
    sessionId: "s1",
    slot: "worker",
    id: "job-3",
    command: "long",
    cwd: "/sandbox",
    startedAt: "2026-01-01T00:00:06.000Z",
    mountPaths: [],
    slotOverlay: "scratch",
  });
  store.finishJob("s1", "worker", "job-3", { status: "interrupted", exitCode: null, finishedAt: "2026-01-01T00:00:07.000Z" });
  assert.deepEqual(
    store.pendingJobNotices("s1", "worker").map((row) => row.id),
    ["job-3"],
    "a killed Job has no completion message; an interrupted one has",
  );
  // A Job of another Agent is not in this Agent's pending list.
  assert.deepEqual(store.pendingJobNotices("s1", "reviewer"), []);
  // A deleted Job row (a detached exec that never started).
  store.createJob({
    sessionId: "s1",
    slot: "worker",
    id: "job-4",
    command: "never",
    cwd: "/sandbox",
    startedAt: "2026-01-01T00:00:08.000Z",
    mountPaths: [],
    slotOverlay: "persistent",
  });
  store.deleteJob("s1", "worker", "job-4");
  assert.equal(store.getJob("s1", "worker", "job-4"), null);
  assert.deepEqual(
    store.listJobs("s1", "worker").map((row) => row.id),
    ["job-1", "job-2", "job-3"],
    "oldest first",
  );
  // A Session's Jobs go with it.
  store.deleteSession("s1");
  assert.deepEqual(store.listJobs("s1"), []);
});

test("a Job's files live in the Agent's scratch space and its exit code is read from the exit file", (t) => {
  const home = tempDir(t, "pat-a-mat-jobs-files-");
  const files = jobFiles(home, "sess-1", "sa-1.worker", "job-2");
  assert.equal(files.dir, path.join(home, "sessions", "sess-1", "agents", "sa-1.worker", "scratch", "jobs"));
  assert.equal(files.log, path.join(files.dir, "job-2.log"));
  assert.equal(files.exitFile, path.join(files.dir, "job-2.exit"));
  assert.equal(files.pidFile, path.join(files.dir, "job-2.pid"));
  assert.equal(jobLogPath("job-2"), "/scratch/jobs/job-2.log", "the same log inside the Container");

  fs.mkdirSync(files.dir, { recursive: true });
  assert.equal(readExitCode(files.exitFile), null, "no exit file: the Job has not ended");
  fs.writeFileSync(files.exitFile, "7\n");
  assert.equal(readExitCode(files.exitFile), 7);
  fs.writeFileSync(files.exitFile, "\n");
  assert.equal(readExitCode(files.exitFile), null, "an empty exit file is not an exit code");
  assert.equal(readJobPid(files.pidFile), null);
  fs.writeFileSync(files.pidFile, "42\n");
  assert.equal(readJobPid(files.pidFile), 42);
  fs.writeFileSync(files.pidFile, "0\n");
  assert.equal(readJobPid(files.pidFile), null, "pid 0 is no pid");

  // The runner is started with the log, the exit file, the pid file, the cwd and the command.
  const argv = jobRunnerArgv({
    log: "/scratch/jobs/job-2.log",
    exitFile: "/scratch/jobs/job-2.exit",
    pidFile: "/scratch/jobs/job-2.pid",
    cwd: "/sandbox",
    command: "echo hi; exit 7",
  });
  assert.deepEqual(argv.slice(0, 3), ["bash", "-c", argv[2]], "the script is one argument (`bash -c`)");
  assert.deepEqual(argv.slice(3), [
    "pat-a-mat",
    "/scratch/jobs/job-2.log",
    "/scratch/jobs/job-2.exit",
    "/scratch/jobs/job-2.pid",
    "/sandbox",
    "echo hi; exit 7",
  ]);
  assert.match(String(argv[2]), /set -m/, "the command runs in its own process group");
});

test("job_output reads a tail or a line range and never loads a big log whole", (t) => {
  const dir = tempDir(t, "pat-a-mat-jobs-log-");
  const log = path.join(dir, "job-1.log");
  assert.equal(readJobLog(log), null, "no log file yet");

  writeLog(log, 5);
  const tail = readJobLog(log, { tail: 2 });
  assert.deepEqual(tail?.lines, ["line 4", "line 5"]);
  assert.equal(tail?.more, true, "the log holds more lines than the tail");
  assert.equal(tail?.bytes, 35);
  // The default tail is 50 lines and there are only 5.
  const all = readJobLog(log);
  assert.deepEqual(all?.lines, ["line 1", "line 2", "line 3", "line 4", "line 5"]);
  assert.equal(all?.more, false);
  assert.equal(DEFAULT_JOB_TAIL_LINES, 50);
  // A range is 1-based and inclusive, and its lines are numbered in the text.
  const range = readJobLog(log, { from: 2, to: 3 });
  assert.deepEqual(range?.lines, ["line 2", "line 3"]);
  assert.equal(range?.firstLine, 2);
  const text = formatJobOutput({ id: "job-1", status: "exited", exitCode: 0, logPath: "/scratch/jobs/job-1.log" }, { from: 2, to: 3 }, range);
  assert.match(text, /lines 2-3 of \/scratch\/jobs\/job-1\.log/, "the header says which lines these are");
  assert.match(text, /\n2\tline 2\n3\tline 3\n/, "a range is numbered <line>\\t<text>");
  assert.match(text, /more of the log follows/, "the note says the log goes on");
  // A range past the end of the log is empty, not an error.
  const beyond = readJobLog(log, { from: 9, to: 12 });
  assert.deepEqual(beyond?.lines, []);
  assert.match(
    formatJobOutput({ id: "job-1", status: "exited", exitCode: 0, logPath: "/x" }, { from: 9, to: 12 }, beyond),
    /no lines there: the log has fewer lines than that/,
  );
  // A tail's text is unnumbered and says how many lines it holds.
  const tailText = formatJobOutput({ id: "job-1", status: "failed", exitCode: 7, logPath: "/scratch/jobs/job-1.log" }, { tail: 2 }, tail);
  assert.match(tailText, /last 2 lines of \/scratch\/jobs\/job-1\.log/);
  assert.match(tailText, /\nline 4\nline 5\n/);
  assert.match(tailText, /the log holds more lines above these/);
  // No log yet: a plain sentence, not a throw.
  assert.match(
    formatJobOutput({ id: "job-1", status: "running", exitCode: null, logPath: "/x" }, {}, null),
    /has not written any output yet/,
  );

  // Big log: 400 000 lines, ~3.4 MB. A tail reads only the end of it; a range only the start.
  const big = path.join(dir, "big.log");
  writeLog(big, 400_000);
  const size = fs.statSync(big).size;
  assert.ok(size > JOB_TAIL_READ_BYTES && size > JOB_RANGE_READ_BYTES, "the log is bigger than both read caps");
  const started = Date.now();
  const bigTail = readJobLog(big, { tail: 2 });
  assert.deepEqual(bigTail?.lines, ["line 399999", "line 400000"]);
  assert.equal(bigTail?.bytes, size);
  // The first line of a chunk cut in the middle of a line is dropped, never half-shown.
  assert.ok(bigTail?.lines.every((line) => /^line \d+$/.test(line)));
  assert.ok(Date.now() - started < 2_000, "a tail of a big log is quick");
  // A tail asks for at most 500 lines.
  const capped = readJobLog(big, { tail: 10_000 });
  assert.equal(capped?.lines.length, MAX_JOB_OUTPUT_LINES);
  assert.equal(capped?.lines.at(-1), "line 400000");
  // A range is served from the first 1 MiB: line 1-3 is there; a line past it is not.
  const bigRange = readJobLog(big, { from: 399_999, to: 400_000 });
  assert.deepEqual(bigRange?.lines, [], "a range is served from the first 1 MiB of the log only");
  assert.equal(bigRange?.more, true);
  const firstRange = readJobLog(big, { from: 1, to: 3 });
  assert.deepEqual(firstRange?.lines, ["line 1", "line 2", "line 3"]);
  assert.equal(firstRange?.more, true);
  // A range asks for at most 500 lines, even when it names more.
  const wideRange = readJobLog(big, { from: 1, to: 100_000 });
  assert.equal(wideRange?.lines.length, MAX_JOB_OUTPUT_LINES);
  assert.equal(wideRange?.more, true);
  // CRLF line endings are cleaned for the model.
  const crlf = path.join(dir, "crlf.log");
  fs.writeFileSync(crlf, "a\r\nb\r\n");
  assert.deepEqual(readJobLog(crlf, { tail: 2 })?.lines, ["a", "b"]);
  // An empty log is empty, not an error.
  const empty = path.join(dir, "empty.log");
  fs.writeFileSync(empty, "");
  assert.deepEqual(readJobLog(empty, { tail: 2 })?.lines, []);
  assert.match(
    formatJobOutput({ id: "job-1", status: "running", exitCode: null, logPath: "/x" }, { tail: 2 }, readJobLog(empty, { tail: 2 })),
    /the log has no output yet/,
  );
});

test("the completion message names the Job, its command, its status and its exit code", () => {
  const finished = jobCompletionMessage({
    id: "job-1",
    command: "sh -c 'echo one; sleep 1.5; echo two; exit 7'",
    status: "failed",
    exitCode: 7,
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:01.500Z",
    logPath: "/scratch/jobs/job-1.log",
  });
  assert.match(finished, /Background job job-1 finished: status failed, exit code 7\./);
  assert.match(finished, /Command: sh -c 'echo one; sleep 1\.5; echo two; exit 7', ran for 1\.5 s/);
  assert.match(finished, /\/scratch\/jobs\/job-1\.log/);
  assert.match(finished, /job_output \{"job_id": "job-1"\}/, "it points at job_output");
  assert.doesNotMatch(finished, /one\ntwo|echoed output/, "it carries no output itself");

  const clean = jobCompletionMessage({
    id: "job-2",
    command: "true",
    status: "exited",
    exitCode: 0,
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:00.100Z",
    logPath: "/scratch/jobs/job-2.log",
  });
  assert.match(clean, /status exited, exit code 0/);

  const lost = jobCompletionMessage({
    id: "job-3",
    command: "make test",
    status: "interrupted",
    exitCode: null,
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:05.000Z",
    logPath: "/scratch/jobs/job-3.log",
  });
  assert.match(lost, /Background job job-3 was interrupted: its Container was removed before the command finished/);
  assert.match(lost, /there is no exit code/);
  assert.match(lost, /make test/);

  assert.equal(commandExcerpt("a\n b\t c"), "a b c");
  assert.equal(commandExcerpt(`x${"y".repeat(200)}`).length, 120);
  assert.equal(jobStatusText({ status: "running", exitCode: null }), "running");
  assert.equal(jobStatusText({ status: "failed", exitCode: 7 }), "failed (exit code 7)");
  assert.equal(jobStatusText({ status: "interrupted", exitCode: null }), "interrupted");
  assert.ok(Value.Check(TranscriptPurpose, "job-completed"), "job-completed is a transcript purpose");
});

test("the Job schema holds what the API, the store and the tools report", (t) => {
  const dir = tempDir(t, "pat-a-mat-jobs-schema-");
  const store = new FactoryStore(path.join(dir, "factory.db"));
  t.after(() => store.close());
  store.createSession({
    id: "s1",
    workflow: "one-shot",
    prompt: "p",
    model: "faux/m1",
    autoApproveFinal: true,
    status: "working",
    environment: "default",
    image: null,
    secrets: [],
    skills: [],
  });
  const row = store.createJob({
    sessionId: "s1",
    slot: "worker",
    id: "job-1",
    command: "sleep 1",
    cwd: "/sandbox",
    startedAt: "2026-01-01T00:00:00.000Z",
    mountPaths: [],
    slotOverlay: "persistent",
  });
  const job = {
    id: row.id,
    sessionId: row.sessionId,
    slot: row.slot,
    command: row.command,
    cwd: row.cwd,
    status: row.status,
    exitCode: row.exitCode,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    logPath: jobLogPath(row.id),
    completionDelivered: row.noticeAt !== null,
  };
  assert.ok(Value.Check(JobSchema, job), `a Job body: ${JSON.stringify(job)}`);
  // A finished Job with an exit code and a delivered notice.
  const done = { ...job, status: "failed", exitCode: 7, finishedAt: "2026-01-01T00:00:02.000Z", completionDelivered: true };
  assert.ok(Value.Check(JobSchema, done), "a finished Job matches the schema");
  assert.equal(Value.Check(JobSchema, { ...job, status: "exploded" }), false, "an unknown status is refused");
});

test("the watcher notices an exit file once, and a Container that disappeared without one", async (t) => {
  const dir = tempDir(t, "pat-a-mat-jobs-watch-");
  const exitFile = path.join(dir, "jobs", "job-1.exit");
  fs.mkdirSync(path.dirname(exitFile), { recursive: true });
  const exits: Array<[string, number]> = [];
  const lost: string[] = [];
  let containersThere = true;
  const watcher = new JobWatcher({
    pollMs: 20,
    livenessMs: 30,
    containerExists: async () => containersThere,
    onExit: (job, code) => {
      exits.push([job.id, code]);
    },
    onLost: (job) => {
      lost.push(job.id);
    },
  });
  t.after(() => watcher.close());
  assert.equal(watcher.armed, false, "nothing watched: no timer");
  const job: WatchedJob = { sessionId: "s1", slot: "worker", id: "job-1", exitFile, container: "c1" };
  watcher.track(job);
  assert.equal(watcher.size, 1);
  assert.equal(watcher.armed, true);
  watcher.track(job);
  assert.equal(watcher.size, 1, "tracking twice is one Job");

  // ... the exit file appears: the Job ended with that code, once.
  fs.writeFileSync(exitFile, "7\n");
  for (let i = 0; i < 200 && exits.length === 0; i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(exits, [["job-1", 7]]);
  assert.equal(watcher.size, 0);
  assert.equal(watcher.armed, false, "nothing watched any more: the timer is cleared");
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(exits, [["job-1", 7]], "the end is reported exactly once");

  // A Job whose Container is gone and whose exit file never appears is lost.
  const other: WatchedJob = { sessionId: "s1", slot: "worker", id: "job-2", exitFile: path.join(dir, "nope.exit"), container: "c2" };
  watcher.track(other);
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(lost, [], "its Container is still there");
  containersThere = false;
  for (let i = 0; i < 200 && lost.length === 0; i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(lost, ["job-2"]);
  assert.equal(watcher.size, 0);

  // A Job that was untracked (its Session ended, or it was killed) is not reported.
  watcher.track({ ...other, id: "job-3" });
  watcher.untrack("s1", "worker", "job-3");
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(lost, ["job-2"]);
  watcher.track({ ...other, id: "job-4" });
  watcher.untrackSession("s1");
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(lost, ["job-2"]);
  assert.equal(watcher.size, 0);
});

test("the Job tools validate their arguments, only see their own Agent's Jobs, and redact what they return", async () => {
  const jobs = [
    {
      id: "job-1",
      sessionId: "s1",
      slot: "worker",
      command: "sleep 2",
      cwd: "/sandbox",
      status: "running" as const,
      exitCode: null,
      startedAt: "2026-01-01T00:00:00.000Z",
      finishedAt: null,
      logPath: "/scratch/jobs/job-1.log",
      completionDelivered: false,
    },
  ];
  const killed: string[] = [];
  const agent: JobToolAgent = {
    start: async () => jobs[0]!,
    list: () => jobs,
    find: (id) => jobs.find((job) => job.id === id) ?? null,
    output: (_job, query) => `output tail=${String(query.tail)} from=${String(query.from)} SECRET-VALUE`,
    kill: async (job) => {
      killed.push(job.id);
      return { ok: true, message: `killed ${job.id} (exit code 143)` };
    },
  };
  // A Session with a granted Secret: its value never leaves a Job tool.
  const tools = makeJobTools({ agent, redact: () => makeRedactor("SECRET-VALUE", "API_KEY") });
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  assert.deepEqual([...byName.keys()], ["job_status", "job_output", "job_kill"]);

  const call = async (name: string, params: Record<string, unknown>): Promise<string> => {
    const tool = byName.get(name);
    assert.ok(tool !== undefined, `a ${name} tool`);
    const result = (await tool.execute("call-1", params)) as { content: Array<{ type: string; text?: string }> };
    return result.content.map((block) => block.text ?? "").join("\n");
  };

  // job_status: a list, one Job, and an unknown id that says whose Jobs there are.
  assert.match(await call("job_status", {}), /1 job:\njob-1 {2}running {2}sleep 2/);
  const detail = await call("job_status", { job_id: "job-1" });
  assert.match(detail, /job-1: running/);
  assert.match(detail, /command: sleep 2/);
  assert.match(detail, /log: \/scratch\/jobs\/job-1\.log/);
  assert.match(detail, /it is still running; you will be told when it ends/);
  await assert.rejects(() => call("job_status", { job_id: "job-9" }), /no such job "job-9": this Agent's Jobs are job-1/);

  // job_output: the redactor runs on the output; tail and from/to are exclusive.
  assert.match(await call("job_output", { job_id: "job-1" }), /output tail=undefined from=undefined \[REDACTED:API_KEY\]/);
  assert.match(await call("job_output", { job_id: "job-1", tail: 5 }), /tail=5/);
  assert.match(await call("job_output", { job_id: "job-1", from: 2, to: 4 }), /from=2/);
  await assert.rejects(() => call("job_output", { job_id: "job-1", tail: 5, from: 1 }), /either `tail` or `from`/);
  await assert.rejects(() => call("job_output", { job_id: "job-1", to: 4 }), /give `from` with `to`/);
  await assert.rejects(() => call("job_output", { job_id: "job-9" }), /no such job "job-9"/);

  // job_kill: the tool result is the report.
  assert.match(await call("job_kill", { job_id: "job-1" }), /killed job-1 \(exit code 143\)/);
  assert.deepEqual(killed, ["job-1"]);
  await assert.rejects(() => call("job_kill", { job_id: "job-9" }), /no such job "job-9"/);
});

/** A redactor over one Secret, without a SecretsService. */
function makeRedactor(value: string, name: string): Redactor {
  return new Redactor([{ name, value }]);
}
