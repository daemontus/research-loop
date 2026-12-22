/**
 * Test helpers for the fake GitHub of ticket 30.
 *
 * **Nothing here contacts GitHub.** Three fakes stand in for it:
 *
 * - a **local bare repository** (`makeBareRepo`) with a `main` branch, which
 *   the Project's repository URL points at when the credentials are not what
 *   is being tested;
 * - a **loopback git HTTP server** (`startGitHttpServer`): `git http-backend`
 *   behind a small Node server that demands HTTP Basic auth with the bot's
 *   login and token. It is how the end-to-end test proves that the clone and
 *   the push really authenticated through the credential helper: a request
 *   without (or with wrong) credentials is answered `401` and recorded, and
 *   the recording shows the authenticated request that followed.
 * - a **loopback fake GitHub REST API** (`startFakeGitHub`): records every
 *   request with its `Authorization` header and answers canned issue JSON.
 *   The daemon is pointed at it with `PAT_A_MAT_GITHUB_API_URL`; the real API
 *   is never called.
 *
 * It also carries the **scripted fake `gh`**: a shell script installed on the
 * PATH of the test Environment image (ticket 30's "a scripted fake `gh` on the
 * PATH inside the test environment image, which records invocations"). It
 * appends each invocation to a recording file under the Agent's scratch space
 * (`/scratch/.gh-invocations`), with every argument, whether `GH_TOKEN` was
 * set (never its value) and the working directory.
 *
 * **A note on addresses.** A rootless Podman Container cannot reach the host's
 * loopback (`slirp4netns` gives it its own), so the git HTTP server is bound to
 * the host's non-loopback IPv4 address, which is what `host.containers.internal`
 * in the Container's `/etc/hosts` resolves to. The fake GitHub API is only
 * ever called from the host, so it binds `127.0.0.1`.
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { podman } from "./podman.ts";

/** The image the test Environment builds on: Debian with git in it. */
export const GIT_BASE_IMAGE = "localhost/pat-a-mat/git-base:1";

/** The Dockerfile of that base image. Built once per test run by the global setup. */
export const GIT_BASE_DOCKERFILE = `FROM debian:stable-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
`;

/** Where the fake `gh` records what it was asked: under the Agent's scratch space. */
export const GH_RECORDING_NAME = ".gh-invocations";

/**
 * The scripted fake `gh` (ticket 30): it records the argv it was called with,
 * whether `GH_TOKEN` was set for the call (never its value) and the working
 * directory, then answers plausibly for the handful of commands the bundled
 * `github` skill's recipes run.
 */
export const FAKE_GH_SCRIPT = `#!/bin/sh
# pat-a-mat test fake gh (ticket 30): records every invocation, answers plausibly.
rec="\${GH_FAKE_RECORD:-/scratch/${GH_RECORDING_NAME}}"
n=0
{
  for a in "$@"; do
    n=$((n + 1))
    printf 'ARG %s %s\\n' "$n" "$(printf '%s' "$a" | tr '\\n' ' ')"
  done
  printf 'ARGC %s\\n' "$n"
  if [ -n "\${GH_TOKEN:-}" ]; then printf 'GH_TOKEN set\\n'; else printf 'GH_TOKEN unset\\n'; fi
  printf 'CWD %s\\n' "$(pwd)"
  printf -- '---\\n'
} >> "$rec" 2>/dev/null || true
case "$1 $2" in
  "--version "* | "version "*)
    echo "gh version 2.0.0 (pat-a-mat fake gh)"
    exit 0
    ;;
  "pr create")
    echo "https://github.com/example/repo/pull/1"
    exit 0
    ;;
  "pr list")
    echo "[]"
    exit 0
    ;;
esac
echo "fake gh: recorded: $*"
exit 0
`;

/** One recorded invocation of the fake `gh`, as the recording file holds it. */
export interface GhInvocation {
  argv: string[];
  ghTokenSet: boolean;
  cwd: string;
}

/** Parse the fake `gh` recording file into its invocations. */
export function parseGhRecording(text: string): GhInvocation[] {
  const out: GhInvocation[] = [];
  let current: GhInvocation | null = null;
  for (const line of text.split("\n")) {
    if (line === "---") {
      if (current !== null) out.push(current);
      current = null;
      continue;
    }
    if (line.startsWith("ARG ")) {
      if (current === null) current = { argv: [], ghTokenSet: false, cwd: "" };
      const rest = line.slice("ARG ".length);
      const space = rest.indexOf(" ");
      current.argv.push(space < 0 ? "" : rest.slice(space + 1));
      continue;
    }
    if (line.startsWith("GH_TOKEN ")) {
      if (current === null) current = { argv: [], ghTokenSet: false, cwd: "" };
      current.ghTokenSet = line.slice("GH_TOKEN ".length).trim() === "set";
      continue;
    }
    if (line.startsWith("CWD ")) {
      if (current === null) current = { argv: [], ghTokenSet: false, cwd: "" };
      current.cwd = line.slice("CWD ".length);
      continue;
    }
  }
  if (current !== null) out.push(current);
  return out;
}

/**
 * The Dockerfile of a test Environment that has git and the fake `gh` on its
 * PATH. The script is embedded base64-encoded, so no character of it needs
 * quoting in the Dockerfile and the image needs no network.
 */
export function fakeGhDockerfile(): string {
  const encoded = Buffer.from(FAKE_GH_SCRIPT, "utf8").toString("base64");
  return [
    `FROM ${GIT_BASE_IMAGE}`,
    'LABEL pat-a-mat.environment="fake-github"',
    `RUN printf '%s' '${encoded}' | base64 -d > /usr/local/bin/gh && chmod 0755 /usr/local/bin/gh`,
    'RUN gh --version > /dev/null && echo "fake gh on PATH"',
    "",
  ].join("\n");
}

/**
 * Build the git base image once per test run (the global setup calls this
 * before any test file starts, so parallel files share it and no test needs
 * the network).
 */
export async function ensureGitBaseImage(): Promise<string> {
  const existing = await podman(["image", "exists", GIT_BASE_IMAGE]);
  if (existing.code === 0) return GIT_BASE_IMAGE;
  const context = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-git-base-"));
  try {
    fs.writeFileSync(path.join(context, "Dockerfile"), GIT_BASE_DOCKERFILE);
    const built = await podman(
      ["build", "--isolation=chroot", "--progress=plain", "-t", GIT_BASE_IMAGE, context],
      { timeoutMs: 900_000 },
    );
    if (built.code !== 0) {
      throw new Error(
        `could not build the git base image ${GIT_BASE_IMAGE}: ` +
          `${built.stderr.trim().slice(-2000) || built.spawnError || "unknown"}`,
      );
    }
  } finally {
    fs.rmSync(context, { recursive: true, force: true });
  }
  return GIT_BASE_IMAGE;
}

/** Run git in a directory and return what it wrote; throws on a non-zero exit. */
export function gitIn(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "pat-a-mat-test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "pat-a-mat-test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      ...env,
    },
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${result.stderr}`);
  }
  return result.stdout;
}

/** Run git against a bare repository and return its stdout; throws on a non-zero exit. */
export function gitBare(bareDir: string, args: string[]): string {
  const result = spawnSync("git", [`--git-dir=${bareDir}`, ...args], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: process.env.HOME, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  if (result.status !== 0) {
    throw new Error(`git --git-dir=${bareDir} ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout;
}

/** A local bare repository with one commit on `main`, and a working copy beside it. */
export interface BareRepo {
  /** The bare repository's directory. */
  dir: string;
  /** The commit `main` points at. */
  commit: string;
  /** The single file the initial commit holds. */
  file: string;
}

/**
 * Create a bare repository with a `main` branch (one commit, one file). The
 * bare repository may receive pushes: `http.receivepack` is on and its `HEAD`
 * points at `main`.
 */
export function makeBareRepo(parent: string, name = "repo.git"): BareRepo {
  fs.mkdirSync(parent, { recursive: true });
  const dir = path.join(parent, name);
  gitIn(parent, ["init", "--bare", "--quiet", dir]);
  const seed = fs.mkdtempSync(path.join(parent, "seed-"));
  try {
    gitIn(seed, ["init", "--quiet"]);
    gitIn(seed, ["symbolic-ref", "HEAD", "refs/heads/main"]);
    fs.writeFileSync(path.join(seed, "README.md"), "# pat-a-mat test repository\n");
    gitIn(seed, ["add", "README.md"]);
    gitIn(seed, ["commit", "--quiet", "-m", "Initial commit"]);
    gitIn(seed, ["push", "--quiet", dir, "main"]);
  } finally {
    fs.rmSync(seed, { recursive: true, force: true });
  }
  gitBare(dir, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  gitBare(dir, ["config", "http.receivepack", "true"]);
  const commit = gitBare(dir, ["rev-parse", "main"]).trim();
  return { dir, commit, file: "README.md" };
}

/** The host's non-loopback IPv4 address (what `host.containers.internal` resolves to in a Container). */
export function hostIpv4(): string | null {
  const interfaces = os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      if (entry.address.startsWith("169.254.")) continue;
      return entry.address;
    }
  }
  return null;
}

/** One request the git HTTP server saw. */
export interface GitHttpRequest {
  method: string;
  url: string;
  /** `none` (no Authorization header), `good` (the bot's credentials) or `bad` (anything else). */
  auth: "none" | "good" | "bad";
  /** True when the request named the git service (`git-upload-pack`, `git-receive-pack`). */
  service: string | null;
}

/** A running loopback git HTTP server in front of `git http-backend`. */
export interface GitHttpServer {
  /** `http://<host>:<port>` — reachable from the host and from inside a Container. */
  baseUrl: string;
  port: number;
  /** Every request the server saw, in order. */
  requests: GitHttpRequest[];
  close(): Promise<void>;
}

/**
 * Serve a directory of bare repositories over smart HTTP (`git http-backend`)
 * with HTTP Basic auth: the bot's login and token, or a `401` that makes git
 * ask its credential helper. The server is bound to `bindAddress` (the host's
 * non-loopback IPv4 by default, because a Container cannot reach the host's
 * loopback); a request without the credentials is refused, which is what makes
 * a successful clone or push proof that the helper answered.
 */
export async function startGitHttpServer(options: {
  root: string;
  login: string;
  token: string;
  bindAddress?: string;
}): Promise<GitHttpServer> {
  const bindAddress = options.bindAddress ?? hostIpv4();
  if (bindAddress === null) throw new Error("no non-loopback IPv4 address to bind the git HTTP server to");
  const expected = `Basic ${Buffer.from(`${options.login}:${options.token}`).toString("base64")}`;
  const requests: GitHttpRequest[] = [];
  const server = http.createServer((req, res) => {
    const authorization = req.headers.authorization ?? "";
    const auth: GitHttpRequest["auth"] =
      authorization === "" ? "none" : authorization === expected ? "good" : "bad";
    const url = new URL(req.url ?? "/", `http://${bindAddress}`);
    const service = url.searchParams.get("service");
    requests.push({ method: req.method ?? "GET", url: req.url ?? "/", auth, service });
    if (auth !== "good") {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="pat-a-mat-git"', "Content-Type": "text/plain" });
      res.end("authentication required\n");
      req.resume();
      return;
    }
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      GIT_PROJECT_ROOT: options.root,
      GIT_HTTP_EXPORT_ALL: "1",
      REQUEST_METHOD: req.method ?? "GET",
      PATH_INFO: url.pathname,
      QUERY_STRING: url.search.replace(/^\?/, ""),
      CONTENT_TYPE: req.headers["content-type"] ?? "",
      CONTENT_LENGTH: req.headers["content-length"] ?? "",
      REMOTE_USER: options.login,
      REMOTE_ADDR: "127.0.0.1",
      ...(req.headers["git-protocol"] === undefined ? {} : { HTTP_GIT_PROTOCOL: String(req.headers["git-protocol"]) }),
      ...(req.headers["content-encoding"] === undefined
        ? {}
        : { HTTP_CONTENT_ENCODING: String(req.headers["content-encoding"]) }),
    };
    const backend = spawn("git", ["http-backend"], { env });
    req.pipe(backend.stdin);
    let headersSent = false;
    let buffer = Buffer.alloc(0);
    backend.stdout.on("data", (chunk: Buffer) => {
      if (headersSent) {
        res.write(chunk);
        return;
      }
      buffer = Buffer.concat([buffer, chunk]);
      const separator = buffer.indexOf("\r\n\r\n");
      if (separator < 0) return;
      const lines = buffer.subarray(0, separator).toString("utf8").split("\r\n");
      const statusLine = lines.shift() ?? "Status: 200";
      const status = Number(statusLine.replace(/^Status:\s*/, "")) || 200;
      const headers: Record<string, string> = {};
      for (const line of lines) {
        const colon = line.indexOf(":");
        if (colon < 0) continue;
        headers[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
      }
      delete headers["Content-Length"];
      headersSent = true;
      res.writeHead(status, headers);
      const rest = buffer.subarray(separator + 4);
      if (rest.length > 0) res.write(rest);
    });
    backend.stdout.on("end", () => {
      res.end();
    });
    backend.stderr.on("data", () => {
      // A backend complaint is answered by the status it wrote.
    });
    req.on("error", () => {
      backend.kill("SIGTERM");
    });
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, bindAddress, () => {
      const address = server.address();
      resolve(typeof address === "object" && address !== null ? address.port : 0);
    });
  });
  return {
    baseUrl: `http://${bindAddress}:${port}`,
    port,
    requests,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    },
  };
}

/** One request the fake GitHub API saw. */
export interface FakeGitHubRequest {
  method: string;
  path: string;
  authorization: string | null;
  accept: string | null;
}

/** A canned issue the fake GitHub API serves. */
export interface FakeIssue {
  number: number;
  title: string;
  body?: string;
  state?: string;
  labels?: string[];
  author?: string;
}

/** A running loopback fake GitHub REST API. */
export interface FakeGitHub {
  /** `http://127.0.0.1:<port>` — the daemon's `PAT_A_MAT_GITHUB_API_URL`. */
  baseUrl: string;
  port: number;
  /** Every request the fake saw, in order. */
  requests: FakeGitHubRequest[];
  /** Issues to serve, keyed by `<owner>/<repo>#<number>`. */
  issues: Map<string, FakeIssue>;
  /** The bearer token every request must carry; anything else is answered `401`. */
  token: string;
  close(): Promise<void>;
}

/** Start the fake GitHub REST API on the loopback interface. */
export async function startFakeGitHub(options: { token: string; issues?: FakeIssue[] }): Promise<FakeGitHub> {
  const requests: FakeGitHubRequest[] = [];
  const issues = new Map<string, FakeIssue>();
  const addIssue = (key: string, issue: FakeIssue): void => {
    issues.set(key, issue);
  };
  for (const issue of options.issues ?? []) addIssue(`example/project#${issue.number}`, issue);
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const authorization = req.headers.authorization ?? null;
    requests.push({
      method: req.method ?? "GET",
      path: url.pathname,
      authorization,
      accept: (req.headers.accept as string | undefined) ?? null,
    });
    if (authorization !== `Bearer ${options.token}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: "Bad credentials" }));
      return;
    }
    const match = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)$/.exec(url.pathname);
    if (match === null) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: "Not Found" }));
      return;
    }
    const key = `${match[1]}/${match[2]}#${Number(match[3])}`;
    const issue = issues.get(key);
    if (issue === undefined) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: "Not Found" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        number: issue.number,
        title: issue.title,
        body: issue.body ?? "",
        state: issue.state ?? "open",
        labels: (issue.labels ?? []).map((name) => ({ name })),
        user: { login: issue.author ?? "octocat" },
        html_url: `https://github.com/${match[1]}/${match[2]}/issues/${issue.number}`,
      }),
    );
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve(typeof address === "object" && address !== null ? address.port : 0);
    });
  });
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    requests,
    issues,
    token: options.token,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    },
  };
}
