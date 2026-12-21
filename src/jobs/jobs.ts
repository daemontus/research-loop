/**
 * Background Jobs (ticket 24): the pieces of one Job that do not depend on the
 * Factory — where its files live, how it is started and stopped, how its log
 * is read, and what the Agent is told when it ends.
 *
 * A Job is one detached `bash` command of one Agent, running **inside that
 * Agent's Container**:
 *
 * - the daemon starts it with `podman exec -d` of a small runner script, which
 *   returns at once — the Agent's `bash` tool call is over before the command
 *   has done anything;
 * - the runner puts the command in its own **process group** (`set -m`), so
 *   the whole tree can be signalled at once, writes its pid to a pid file,
 *   sends the command's stdout and stderr to a **log file** and, when the
 *   command ends, writes its exit code to an exit file;
 * - every one of those files lives in the Agent's **scratch space**, which is
 *   a plain host bind mount (`<data dir>/sessions/<id>/agents/<agent>/scratch`
 *   mounted at `/scratch`). So the log is `/scratch/jobs/<job>.log` inside the
 *   Container and a host file the daemon reads directly — no exec to read it,
 *   and the log survives a Container being stopped;
 * - the daemon watches the **exit file** on the host (a stat every tick) and
 *   with it learns that the Job ended and what its exit code was.
 *
 * File names, per Job: `<id>.log` (its output), `<id>.exit` (its exit code,
 * written when it ends), `<id>.pid` (its process group id inside the
 * Container). They are written by the runner, never by the Agent.
 */
import fs from "node:fs";
import path from "node:path";

/** Where a Job's files live inside every Container: under the Agent's scratch. */
const JOBS_MOUNT_DIR = "/scratch/jobs";

/** How many lines `job_output` returns when the Agent does not say (a tail). */
export const DEFAULT_JOB_TAIL_LINES = 50;
/** Most lines `job_output` returns in one call: a tail, or a line range. */
export const MAX_JOB_OUTPUT_LINES = 500;
/**
 * How many bytes of a Job's log a **tail** reads: the end of the log, at most
 * this much. A tail never loads a big log into memory.
 */
export const JOB_TAIL_READ_BYTES = 256 * 1024;
/**
 * How many bytes of a Job's log a **line range** reads: its first
 * `JOB_RANGE_READ_BYTES` bytes. A range is served from that much of the log
 * and no more; an Agent that needs a line deeper than that reads the log with
 * `bash` (it is in the Agent's own `/scratch/jobs/`).
 */
export const JOB_RANGE_READ_BYTES = 1024 * 1024;

/** How long a Job's command may take to start before the daemon gives up on the detached exec. */
export const JOB_START_TIMEOUT_MS = 30_000;
/** How long `job_kill` waits for the command to end after SIGTERM, then after SIGKILL. */
export const JOB_KILL_WAIT_MS = 2_000;

/** The longest command excerpt a completion message or an event carries. */
const JOB_COMMAND_EXCERPT = 120;

/**
 * The runner the daemon starts detached in the Container.
 *
 * Arguments (after the script, with `pat-a-mat` as `$0`): the log file, the exit
 * file, the pid file, the working directory and the command. It never exits
 * non-zero: the command's own status is what the exit file carries.
 *
 * `set -m` puts the background command in a **process group of its own** whose
 * id is its pid, so `kill -TERM -- -<pid>` reaches the command and every child
 * it started (a `sh -c "sleep 120"` leaves no `sleep` behind); `wait` then
 * reaps it and its status lands in the exit file.
 */
const JOB_RUNNER_SCRIPT = [
  "log=$1; exitf=$2; pidf=$3; cwd=$4; cmd=$5",
  'if ! cd "$cwd" 2>/dev/null; then',
  '  printf \'pat-a-mat: cannot enter the working directory %s\\n\' "$cwd" > "$log"',
  "  printf '127\\n' > \"$exitf.tmp\" && mv -f \"$exitf.tmp\" \"$exitf\"",
  "  exit 0",
  "fi",
  "set -m",
  'bash -lc "$cmd" > "$log" 2>&1 &',
  "pid=$!",
  'printf \'%s\\n\' "$pid" > "$pidf"',
  'wait "$pid"',
  "rc=$?",
  "printf '%s\\n' \"$rc\" > \"$exitf.tmp\" && mv -f \"$exitf.tmp\" \"$exitf\"",
].join("\n");

/** The argv that starts one Job's runner in the Container (`bash -c <script> pat-a-mat …`). */
export function jobRunnerArgv(input: {
  log: string;
  exitFile: string;
  pidFile: string;
  cwd: string;
  command: string;
}): string[] {
  return [
    "bash",
    "-c",
    JOB_RUNNER_SCRIPT,
    "pat-a-mat",
    input.log,
    input.exitFile,
    input.pidFile,
    input.cwd,
    input.command,
  ];
}

/** Signal a Job's process group (`SIGNAL` is `TERM` or `KILL`); the pid comes from its pid file. */
export function jobSignalScript(signal: "TERM" | "KILL"): string {
  return `pid=$1; kill -${signal} -- -"$pid" 2>/dev/null || kill -${signal} "$pid" 2>/dev/null; exit 0`;
}

/** True while the Job's process group still has a member inside the Container. */
export const JOB_ALIVE_SCRIPT = 'pid=$1; kill -0 -- -"$pid" 2>/dev/null || kill -0 "$pid" 2>/dev/null';

/** One of a Job's three files, as the Container sees it (`/scratch/jobs/<id>.<kind>`). */
export function jobContainerFile(jobId: string, kind: "log" | "exit" | "pid"): string {
  return `${JOBS_MOUNT_DIR}/${jobId}.${kind}`;
}

/** The container-side log path of a Job. */
export function jobLogPath(jobId: string): string {
  return jobContainerFile(jobId, "log");
}

/** The daemon-side files of one Job: its log, its exit code and its pid, under the Agent's scratch. */
interface JobFiles {
  /** `<scratch>/jobs` on the host. */
  dir: string;
  /** The Job's log on the host. */
  log: string;
  /** Where the runner writes the exit code when the command ends. */
  exitFile: string;
  /** Where the runner writes the process group id. */
  pidFile: string;
}

/** The host files of one Job of one Agent: all three live in the Agent's own scratch space. */
export function jobFiles(home: string, sessionId: string, slot: string, jobId: string): JobFiles {
  const dir = path.join(path.resolve(home), "sessions", sessionId, "agents", slot, "scratch", "jobs");
  return {
    dir,
    log: path.join(dir, `${jobId}.log`),
    exitFile: path.join(dir, `${jobId}.exit`),
    pidFile: path.join(dir, `${jobId}.pid`),
  };
}

/** The exit code a Job's exit file holds, or null while there is none (the Job has not ended). */
export function readExitCode(exitFile: string): number | null {
  let text: string;
  try {
    text = fs.readFileSync(exitFile, "utf8");
  } catch {
    return null;
  }
  const value = Number.parseInt(text.trim(), 10);
  return Number.isFinite(value) ? value : null;
}

/** The process group id a Job's pid file holds, or null while there is none. */
export function readJobPid(pidFile: string): number | null {
  let text: string;
  try {
    text = fs.readFileSync(pidFile, "utf8");
  } catch {
    return null;
  }
  const value = Number.parseInt(text.trim(), 10);
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** A command as one line, clipped: what a completion message, an event and `job_status` show. */
export function commandExcerpt(command: string, max = JOB_COMMAND_EXCERPT): string {
  const oneLine = command.replace(/\s+/g, " ").trim();
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1)}…`;
}

/** What a Job is, in one phrase: `running`, `exited (exit code 0)`, `killed (exit code 143)`, … */
export function jobStatusText(job: {
  status: string;
  exitCode: number | null;
}): string {
  if (job.status === "running") return "running";
  if (job.exitCode === null) return job.status;
  return `${job.status} (exit code ${job.exitCode})`;
}

/** How long a Job ran, in a short human phrase. */
function durationText(ms: number): string {
  if (ms < 1_000) return `${Math.max(0, Math.round(ms))} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes} min ${seconds} s`;
}

/**
 * The **completion message** the Factory injects at an Agent's next turn
 * boundary (ticket 24): the Job's id, a one-line excerpt of its command, its
 * status and — when it has one — its exit code, and where to read its output.
 * It carries no output itself: `job_output` is one call away, and a tail in
 * every completion message would cost tokens the Agent did not ask for.
 */
export function jobCompletionMessage(job: {
  id: string;
  command: string;
  status: string;
  exitCode: number | null;
  startedAt: string;
  finishedAt: string | null;
  logPath: string;
}): string {
  const read = `read it with job_output {"job_id": "${job.id}"} (a tail by default, or a line range with from/to)`;
  if (job.status === "interrupted") {
    return (
      `Background job ${job.id} was interrupted: its Container was removed before the command finished, so there ` +
      `is no exit code.\nCommand: ${commandExcerpt(job.command)}\n` +
      `The output it produced is in ${job.logPath}: ${read}; job_status shows what is known about it.`
    );
  }
  const ran =
    job.finishedAt === null
      ? ""
      : `, ran for ${durationText(Math.max(0, Date.parse(job.finishedAt) - Date.parse(job.startedAt)))}`;
  return (
    `Background job ${job.id} finished: status ${job.status}, exit code ${String(job.exitCode)}.\n` +
    `Command: ${commandExcerpt(job.command)}${ran}\n` +
    `Its output is in ${job.logPath}: ${read}.`
  );
}

/** Options for reading a Job's log. */
export interface JobLogQuery {
  /** How many lines to take from the end (default 50, at most 500). */
  tail?: number;
  /** 1-based first line of a range. */
  from?: number;
  /** 1-based last line of a range (defaults to `from + 499`, capped). */
  to?: number;
}

/** What one read of a Job's log found. */
interface JobLogRead {
  /** The lines returned, in order. */
  lines: string[];
  /** 1-based number of `lines[0]`, when it is known. */
  firstLine: number | null;
  /** True when the log holds more lines than were returned. */
  more: boolean;
  /** Total size of the log file in bytes. */
  bytes: number;
}

/** Read the last `count` bytes of a file; null when it does not exist. */
function readTailBytes(file: string, count: number): { text: string; partial: boolean; bytes: number } | null {
  let size: number;
  try {
    size = fs.statSync(file).size;
  } catch {
    return null;
  }
  const length = Math.min(size, count);
  const buffer = Buffer.allocUnsafe(length);
  const fd = fs.openSync(file, "r");
  try {
    fs.readSync(fd, buffer, 0, length, size - length);
  } finally {
    fs.closeSync(fd);
  }
  return { text: buffer.toString("utf8"), partial: length < size, bytes: size };
}

/** Read the first `count` bytes of a file; null when it does not exist. */
function readHeadBytes(file: string, count: number): { text: string; truncated: boolean; bytes: number } | null {
  let size: number;
  try {
    size = fs.statSync(file).size;
  } catch {
    return null;
  }
  const length = Math.min(size, count);
  const buffer = Buffer.allocUnsafe(length);
  const fd = fs.openSync(file, "r");
  try {
    fs.readSync(fd, buffer, 0, length, 0);
  } finally {
    fs.closeSync(fd);
  }
  return { text: buffer.toString("utf8"), truncated: length < size, bytes: size };
}

function linesOf(text: string): string[] {
  if (text === "") return [];
  const parts = text.split("\n");
  if (parts[parts.length - 1] === "") parts.pop();
  return parts;
}

/**
 * Read a Job's log without ever loading it whole: a **tail** reads the end of
 * the file (at most `JOB_TAIL_READ_BYTES`), a **line range** reads its start
 * (at most `JOB_RANGE_READ_BYTES`). Returns null when the log does not exist
 * yet.
 */
export function readJobLog(file: string, query: JobLogQuery = {}): JobLogRead | null {
  if (query.from !== undefined) {
    const from = Math.max(1, Math.floor(query.from));
    const requestedTo = query.to === undefined ? from + MAX_JOB_OUTPUT_LINES - 1 : Math.floor(query.to);
    const to = Math.max(from, Math.min(requestedTo, from + MAX_JOB_OUTPUT_LINES - 1));
    const head = readHeadBytes(file, JOB_RANGE_READ_BYTES);
    if (head === null) return null;
    const lines = linesOf(head.text);
    const slice = lines.slice(from - 1, to).map((line) => line.replace(/\r$/, ""));
    return {
      lines: slice,
      firstLine: from,
      more: lines.length > to || head.truncated,
      bytes: head.bytes,
    };
  }
  const count = Math.max(1, Math.min(Math.floor(query.tail ?? DEFAULT_JOB_TAIL_LINES), MAX_JOB_OUTPUT_LINES));
  const tail = readTailBytes(file, JOB_TAIL_READ_BYTES);
  if (tail === null) return null;
  let lines = linesOf(tail.text).map((line) => line.replace(/\r$/, ""));
  if (tail.partial && lines.length > 0) {
    // The first line of the chunk is the end of a line that started before it.
    lines = lines.slice(1);
  }
  const more = lines.length > count;
  const selected = more ? lines.slice(lines.length - count) : lines;
  return { lines: selected, firstLine: null, more, bytes: tail.bytes };
}

/**
 * The text `job_output` returns for one read: the lines, with the line numbers
 * when the Agent asked for a range, and always a short header naming the Job
 * and the log.
 */
export function formatJobOutput(
  job: { id: string; status: string; exitCode: number | null; logPath: string },
  query: JobLogQuery,
  read: JobLogRead | null,
): string {
  if (read === null) {
    return `${job.id} is ${jobStatusText(job)}; it has not written any output yet (${job.logPath} does not exist).`;
  }
  const header =
    query.from !== undefined
      ? `--- ${job.id} (${jobStatusText(job)}) lines ${query.from}-${query.from + Math.max(0, read.lines.length - 1)} of ${job.logPath} (${read.bytes} bytes) ---`
      : `--- ${job.id} (${jobStatusText(job)}) last ${read.lines.length} line${read.lines.length === 1 ? "" : "s"} of ${job.logPath} (${read.bytes} bytes) ---`;
  if (read.lines.length === 0) {
    return `${header}\n${
      query.from !== undefined
        ? "(no lines there: the log has fewer lines than that, or the range starts past the first 1 MiB read)"
        : "(the log has no output yet)"
    }`;
  }
  const body =
    query.from !== undefined
      ? read.lines.map((line, index) => `${String((query.from as number) + index)}\t${line}`).join("\n")
      : read.lines.join("\n");
  const note = !read.more
    ? ""
    : query.from !== undefined
      ? "\n[more of the log follows: ask for the next range with from/to, or its end with tail]"
      : "\n[the log holds more lines above these: ask for more with tail (at most 500 lines) or a line range with from/to]";
  return `${header}\n${body}${note}`;
}
