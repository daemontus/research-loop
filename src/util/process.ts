/**
 * Running a child process (a `podman` command, or nothing else so far) with a
 * timeout, an abort signal and capped output.
 */
import { spawn } from "node:child_process";

/** What a finished process produced. */
export interface ProcessResult {
  /** Exit code, or null when the process was killed or never started. */
  code: number | null;
  /** The signal that killed it, if any. */
  signal: NodeJS.Signals | null;
  /** Standard output, capped at `maxOutputBytes`. */
  stdout: Buffer;
  /** Standard error, capped at `maxOutputBytes`. */
  stderr: string;
  /** True when the timeout killed the process. */
  timedOut: boolean;
  /** True when the output cap stopped it. */
  truncated: boolean;
  /** True when the abort signal killed it. */
  aborted: boolean;
  /** Why the process could not start (e.g. `podman` is not installed). */
  spawnError: string | null;
}

/** Options for {@link runProcess}. */
export interface ProcessOptions {
  /** Written to standard input, which is then closed. */
  stdin?: string | Buffer;
  /** Kill the process after this many milliseconds (default 120000). */
  timeoutMs?: number;
  /** Stop reading and kill the process past this many bytes of output (default 8 MiB). */
  maxOutputBytes?: number;
  /** Kill the process when this signal aborts. */
  signal?: AbortSignal;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Called with every chunk of output (standard output and standard error) as it arrives. */
  onOutput?: (chunk: string) => void;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

/**
 * Run `command` with `args` (never through a shell) and resolve once it has
 * exited. Never rejects: a failure to start, a timeout and an abort all come
 * back in the result.
 */
export function runProcess(command: string, args: string[], options: ProcessOptions = {}): Promise<ProcessResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  return new Promise<ProcessResult>((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      resolve({
        code: null,
        signal: null,
        stdout: Buffer.alloc(0),
        stderr: "",
        timedOut: false,
        truncated: false,
        aborted: false,
        spawnError: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let truncated = false;
    let aborted = false;
    let spawnError: string | null = null;
    let settled = false;

    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({
        code,
        signal,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
        truncated,
        aborted,
        spawnError,
      });
    };

    const kill = (): void => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);

    const onAbort = (): void => {
      aborted = true;
      kill();
    };
    if (options.signal?.aborted === true) {
      aborted = true;
      kill();
    } else {
      options.signal?.addEventListener("abort", onAbort, { once: true });
    }

    const stream = (chunk: Buffer): void => {
      if (options.onOutput !== undefined && chunk.length > 0) options.onOutput(chunk.toString("utf8"));
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stream(chunk);
      if (stdoutBytes >= maxOutputBytes) return;
      const room = maxOutputBytes - stdoutBytes;
      if (chunk.length > room) {
        stdoutChunks.push(chunk.subarray(0, room));
        stdoutBytes += room;
        truncated = true;
        kill();
        return;
      }
      stdoutChunks.push(chunk);
      stdoutBytes += chunk.length;
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stream(chunk);
      if (stderrBytes >= maxOutputBytes) return;
      const room = maxOutputBytes - stderrBytes;
      const piece = chunk.length > room ? chunk.subarray(0, room) : chunk;
      stderrChunks.push(piece);
      stderrBytes += piece.length;
    });

    child.on("error", (error: Error) => {
      spawnError = error.message;
      finish(null, null);
    });
    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => finish(code, signal));

    if (child.stdin !== null && child.stdin !== undefined) {
      child.stdin.on("error", () => {
        // The process closed its input early; the exit code says what happened.
      });
      child.stdin.end(options.stdin ?? "");
    }
  });
}
