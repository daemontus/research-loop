/**
 * Test helper: start a real `pat-a-mat serve` process on a free port, with its
 * own temporary data directory, and stop it again.
 *
 * The temporary data directory lives under the system temp folder (override
 * with `PAT_A_MAT_TEST_HOME_ROOT`) and is removed by `stop()`. Nothing here
 * ever touches the default data directory in the Operator's home.
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { unmountViewsUnder } from "../../src/sandbox/fuse.ts";
import { TEST_DISK_GUARD_FREE_BYTES_ENV } from "../../src/storage/disk.ts";

/** Repository root: `test/helpers/daemon.ts` is two levels down. */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The `pat-a-mat` command, run through the current Node. */
export const CLI = path.join(REPO_ROOT, "bin", "pat-a-mat.ts");

/** A running daemon, started by a test. */
export interface DaemonHandle {
  url: string;
  port: number;
  home: string;
  /** The token a client must send. */
  token: string;
  /** The process id of the daemon. */
  pid: number;
  output(): string;
  /**
   * Kill the daemon with SIGKILL and leave its data directory exactly as it
   * was: a crash. Start another daemon on the same `home` to pick the
   * Sessions up again.
   */
  crash(): Promise<void>;
  /**
   * Stop the daemon (SIGTERM) and delete its data directory — unless the test
   * supplied `home` itself, in which case the test owns it.
   */
  stop(): Promise<void>;
  /**
   * How the daemon process ended, once it has: the exit code and the signal
   * that killed it (null when it is still running). A daemon that stopped on
   * SIGTERM exits with code 0 and no signal.
   */
  exitInfo(): { code: number | null; signal: NodeJS.Signals | null } | null;
}

function testHome(): string {
  const root = process.env.PAT_A_MAT_TEST_HOME_ROOT;
  const parent = root !== undefined && root.trim() !== "" ? root : os.tmpdir();
  fs.mkdirSync(parent, { recursive: true });
  return fs.mkdtempSync(path.join(parent, "pat-a-mat-test-"));
}

/**
 * The disk guard's threshold a **test** daemon compares free space against: 1
 * MiB, set through the test-only `PAT_A_MAT_TEST_DISK_GUARD_FREE_BYTES` knob
 * (see `src/storage/disk.ts`).
 *
 * A test data directory lives under the system temp folder, and that
 * filesystem's free space is the host's business, not the code's: on a shared
 * host with less than the guard's 10 GiB default free, every test daemon's
 * guard would be active and refuse every launch (`409 disk_guard_active`).
 * The cap only makes the guard harder to trip: a test daemon's guard still
 * trips if its filesystem really is full. The disk-guard tests hand the
 * Factory a **fake free-space probe** and never use this.
 */
export const TEST_DISK_GUARD_FREE_BYTES = 1024 * 1024;

/** The environment a spawned or in-process test daemon gets for the disk guard's threshold. */
export const TEST_DISK_GUARD_ENV: Record<string, string> = {
  [TEST_DISK_GUARD_FREE_BYTES_ENV]: String(TEST_DISK_GUARD_FREE_BYTES),
};

function baseEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // The host's free disk space must not decide whether the suite passes: see
  // TEST_DISK_GUARD_FREE_BYTES.
  env[TEST_DISK_GUARD_FREE_BYTES_ENV] = String(TEST_DISK_GUARD_FREE_BYTES);
  // The test decides the data directory, port, bind address and token.
  delete env.PAT_A_MAT_HOME;
  delete env.PAT_A_MAT_PORT;
  delete env.PAT_A_MAT_BIND;
  delete env.PAT_A_MAT_TOKEN;
  // The mail transport is chosen per test (ticket 15): a value in the runner's
  // own environment must never leak into a daemon the test did not ask for it.
  delete env.PAT_A_MAT_MAIL_TRANSPORT;
  // The GitHub API's base URL is pointed at a loopback fake per test (ticket
  // 30): a value in the runner's environment must never make a test daemon
  // reach the real API.
  delete env.PAT_A_MAT_GITHUB_API_URL;
  // The fake GitHub `EventSource` is chosen per test (ticket 31), the same way
  // the mail transport is: a value in the runner's environment must not make a
  // test daemon read events from a file nobody wrote.
  delete env.PAT_A_MAT_EVENT_SOURCE;
  return env;
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * Start `pat-a-mat serve --port 0` in a fresh data directory. Resolves once the
 * daemon reports the address it is listening on.
 */
export async function startDaemonProcess(
  options: { args?: string[]; env?: Record<string, string>; home?: string } = {},
): Promise<DaemonHandle> {
  const ownsHome = options.home === undefined;
  const home = options.home ?? testHome();
  const env: NodeJS.ProcessEnv = { ...baseEnv(), PAT_A_MAT_HOME: home, ...options.env };
  const child = spawn(process.execPath, [CLI, "serve", "--port", "0", "--home", home, ...(options.args ?? [])], {
    cwd: REPO_ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let output = "";
  const url = await new Promise<string>((resolve, reject) => {
    // A start that takes longer than this is a failure, not slowness: the
    // daemon only opens SQLite and its token file before it listens. On a
    // shared host at load 8+ a Node process can still be starved for tens of
    // seconds, so the bound is generous (ticket 16 lost a run to 20 s).
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`the daemon did not start in 120 s. Output:\n${output}`));
    }, 120_000);
    const onData = (chunk: Buffer): void => {
      output += chunk.toString("utf8");
      const match = /^listening on (http:\/\/\S+)$/m.exec(output);
      if (match?.[1] !== undefined) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`the daemon exited early (code ${String(code)}, signal ${String(signal)}). Output:\n${output}`));
    });
  });

  const tokenFile = path.join(home, "token");
  const token = env.PAT_A_MAT_TOKEN ?? fs.readFileSync(tokenFile, "utf8").trim();
  const port = Number.parseInt(new URL(url).port, 10);

  let exited: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  child.once("exit", (code, signal) => {
    exited = { code, signal };
  });

  return {
    url,
    port,
    home,
    token,
    pid: child.pid ?? 0,
    output: () => output,
    exitInfo: () => exited,
    crash: async () => {
      child.kill("SIGKILL");
      await waitForExit(child, 5_000);
    },
    stop: async () => {
      child.kill("SIGTERM");
      await waitForExit(child, 5_000);
      if (ownsHome) removeTestHome(home);
    },
  };
}

/**
 * Remove a test data directory safely: any view mount a crashed daemon left
 * under it is unmounted first (a mounted directory cannot be removed).
 */
export function removeTestHome(home: string): void {
  try {
    unmountViewsUnder(home);
  } catch {
    // best effort; the global teardown sweeps leftovers again
  }
  fs.rmSync(home, { recursive: true, force: true });
}

/** What one API call returned. */
export interface ApiResponse {
  status: number;
  body: unknown;
  headers: Headers;
}

async function parse(response: Response): Promise<ApiResponse> {
  const text = await response.text();
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: response.status, body, headers: response.headers };
}

/** `GET` a URL with an optional bearer token, returning status and parsed JSON. */
export async function getJson(url: string, token?: string): Promise<ApiResponse> {
  const response = await fetch(url, {
    headers: token === undefined ? {} : { Authorization: `Bearer ${token}` },
  });
  return await parse(response);
}

/** `POST` JSON (or a raw string body) to a URL with an optional bearer token. */
export async function postJson(url: string, token: string | undefined, body: unknown): Promise<ApiResponse> {
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
    },
    body: payload,
  });
  return await parse(response);
}

/** `DELETE` or another method: anything but GET and POST, for method-not-allowed checks. */
export async function sendMethod(url: string, token: string | undefined, method: string): Promise<ApiResponse> {
  const response = await fetch(url, {
    method,
    headers: token === undefined ? {} : { Authorization: `Bearer ${token}` },
  });
  return await parse(response);
}

/** `PUT` JSON to a URL with an optional bearer token. */
export async function putJson(url: string, token: string | undefined, body: unknown): Promise<ApiResponse> {
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  const response = await fetch(url, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
    },
    body: payload,
  });
  return await parse(response);
}

/** `POST` raw bytes to a URL (the archive upload), returning status, headers and the bytes back. */
export async function postBytes(
  url: string,
  token: string | undefined,
  bytes: Buffer,
): Promise<{ status: number; headers: Headers; body: Buffer }> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
    },
    body: bytes,
  });
  const body = Buffer.from(await response.arrayBuffer());
  return { status: response.status, headers: response.headers, body };
}

/** `GET` raw bytes (the export download), returning status, headers and the bytes. */
export async function getBytes(
  url: string,
  token: string | undefined,
): Promise<{ status: number; headers: Headers; body: Buffer }> {
  const response = await fetch(url, {
    headers: token === undefined ? {} : { Authorization: `Bearer ${token}` },
  });
  const body = Buffer.from(await response.arrayBuffer());
  return { status: response.status, headers: response.headers, body };
}

/**
 * Mark the first-run setup as completed, through the API the Dashboard's
 * "Finish setup" and "Skip for now" buttons use (ticket 17).
 *
 * A fresh data directory leads the Dashboard to the setup flow instead of the
 * overview. A test that wants the overview — and is not testing the setup flow
 * itself — says so here, exactly as an Operator would by skipping it. Nothing
 * else about the data directory changes: no Provider, no Environment, no
 * Session.
 */
export async function completeSetup(daemon: { url: string; token: string }): Promise<void> {
  const response = await postJson(`${daemon.url}/api/setup/complete`, daemon.token, { skipped: true });
  if (response.status !== 200) {
    throw new Error(`POST /api/setup/complete answered ${response.status}: ${JSON.stringify(response.body)}`);
  }
}

/** Thrown by a `waitFor` probe that knows waiting longer cannot help. */
export class GiveUp extends Error {}

/**
 * Poll `probe` until it returns something other than null; fail loudly on
 * timeout. Every poll is one cheap call (an HTTP request, a file read, a
 * `podman ps`), so the bound only decides how long a genuinely stuck test
 * waits before it fails: four minutes (R3; it was two), because a Session that
 * starts rootless Podman Containers through the faux Provider has taken over a
 * minute on this shared host at load 20+ and a stalled host has stretched a
 * whole run fourfold (see `docs/v2/PROGRESS.md` → R1 and R3). It is a deadline
 * for a condition, never a substitute for one — a test that needs to know
 * *that* something happened waits for it, however long it takes.
 */
export async function waitFor<T>(
  what: string,
  probe: () => Promise<T | null>,
  options: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 240_000;
  const intervalMs = options.intervalMs ?? 200;
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  for (;;) {
    try {
      const value = await probe();
      if (value !== null) return value;
      lastError = null;
    } catch (error) {
      if (error instanceof GiveUp) throw error;
      lastError = error;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `timed out after ${timeoutMs} ms waiting for ${what}` +
          (lastError === null ? "" : ` (last error: ${lastError instanceof Error ? lastError.message : String(lastError)})`),
      );
    }
    await new Promise((resolve) => {
      setTimeout(resolve, intervalMs);
    });
  }
}
