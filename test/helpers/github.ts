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

import { REPO_ROOT } from "./daemon.ts";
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
 * The scripted fake `gh` (ticket 30, extended in ticket 32): it records the
 * argv it was called with, whether `GH_TOKEN` was set for the call (never its
 * value), the working directory and the first line it answered with, then
 * answers plausibly for the commands the bundled `github` skill's recipes run.
 *
 * Ticket 32's issue-set recipe is answered **deterministically**: `gh repo view`
 * names `example/project`, `gh label create` succeeds, `gh issue create`
 * numbers the issues 1, 2, 3 … (a counter beside the recording, so the numbering
 * survives across invocations) and prints the new issue's URL, `gh api
 * repos/<o>/<r>/issues/<n> --jq .id` answers the issue's global id `100000 + n`,
 * and `gh api …/issues/<n>/dependencies/blocked_by -F issue_id=<id>` succeeds.
 * The recording's `OUT` line is what the invocation printed, so a test can read
 * which number a create call returned without guessing.
 *
 * Ticket 33's `pr create`: the pull request's number is the digits the `--head`
 * branch ends in (`--head issue/7` answers `…/pull/7`, `--head feature/t30`
 * answers `…/pull/1`), in `example/repo`. An epic's three issue workers sit in
 * three Containers with three separate recordings (each Agent records into its
 * own scratch), so the number cannot come from a counter beside the recording:
 * it comes from the branch, which is `issue/<issue number>` for every issue
 * worker. Nothing ever contacts GitHub: the URL only names the pull request the
 * fake API's canned `pulls` answers for.
 */
export const FAKE_GH_SCRIPT = `#!/bin/sh
# pat-a-mat test fake gh (tickets 30 and 32): records every invocation, answers plausibly.
rec="\${GH_FAKE_RECORD:-/scratch/${GH_RECORDING_NAME}}"
issued="\${rec}.issues"
out="fake gh: recorded: $*"
stdin_body=""
case "$1 $2" in
  "--version "* | "version "*)
    out="gh version 2.0.0 (pat-a-mat fake gh)"
    ;;
  "pr create")
    # Ticket 33: the pull request's number is the number the head branch ends
    # in (--head issue/7 -> pull request 7), else 1. Deterministic the same way
    # in every Container, so three issue workers of one epic -- three
    # Containers with three separate recordings -- get three different pull
    # requests without ever sharing a counter.
    head=""
    prev=""
    for a in "$@"; do
      if [ "$prev" = "--head" ]; then head="$a"; fi
      prev="$a"
    done
    n="\${head##*/}"
    case "$n" in ''|*[!0-9]*) n=1 ;; esac
    out="https://github.com/example/repo/pull/$n"
    ;;
  "pr list")
    out="[]"
    ;;
  "repo view")
    out="\${GH_FAKE_REPO:-example/project}"
    ;;
  "label create")
    out="label created: \${3:-}"
    ;;
  "issue create")
    # A create that reads its body from stdin (--body-file -) is recorded
    # with it, so a test can read the issue body the recipe wrote.
    case " $* " in
      *" --body-file - "*) stdin_body=$(cat) ;;
    esac
    n=0
    if [ -f "$issued" ]; then n=$(cat "$issued" 2>/dev/null || printf '0'); fi
    case "$n" in ''|*[!0-9]*) n=0 ;; esac
    n=$((n + 1))
    printf '%s\\n' "$n" > "$issued" 2>/dev/null || true
    repo="\${GH_FAKE_REPO:-example/project}"
    out="https://github.com/\${repo}/issues/\${n}"
    ;;
  "api "*)
    case "$2" in
      */dependencies/blocked_by)
        blocker=""
        for a in "$@"; do
          case "$a" in issue_id=*) blocker="\${a#issue_id=}" ;; esac
        done
        out="{\\"id\\": \${blocker:-0}}"
        ;;
      */issues/*)
        num="\${2##*/}"
        case "$num" in
          ''|*[!0-9]*) id=0 ;;
          *) id=$((100000 + num)) ;;
        esac
        case "$*" in
          *".id"*) out="$id" ;;
          *) out="{\\"number\\": \${num:-0}, \\"id\\": $id}" ;;
        esac
        ;;
    esac
    ;;
esac
n=0
{
  for a in "$@"; do
    n=$((n + 1))
    printf 'ARG %s %s\\n' "$n" "$(printf '%s' "$a" | tr '\\n' ' ')"
  done
  printf 'ARGC %s\\n' "$n"
  if [ -n "\${GH_TOKEN:-}" ]; then printf 'GH_TOKEN set\\n'; else printf 'GH_TOKEN unset\\n'; fi
  printf 'CWD %s\\n' "$(pwd)"
  printf 'OUT %s\\n' "$(printf '%s' "$out" | head -n 1)"
  if [ -n "$stdin_body" ]; then
    printf 'IN %s\\n' "$(printf '%s' "$stdin_body" | base64 | tr -d '\\n')"
  fi
  printf -- '---\\n'
} >> "$rec" 2>/dev/null || true
printf '%s\\n' "$out"
exit 0
`;

/** One recorded invocation of the fake `gh`, as the recording file holds it. */
export interface GhInvocation {
  argv: string[];
  ghTokenSet: boolean;
  cwd: string;
  /** The first line the invocation printed (ticket 32: the URL of a created issue, or an issue id). */
  out: string;
  /** What the invocation read from stdin, when it read a body from it (`--body-file -`), else null. */
  stdinBody: string | null;
}

/** Parse the fake `gh` recording file into its invocations, in the order they ran. */
export function parseGhRecording(text: string): GhInvocation[] {
  const out: GhInvocation[] = [];
  let current: GhInvocation | null = null;
  const open = (): GhInvocation => {
    if (current === null) current = { argv: [], ghTokenSet: false, cwd: "", out: "", stdinBody: null };
    return current;
  };
  for (const line of text.split("\n")) {
    if (line === "---") {
      if (current !== null) out.push(current);
      current = null;
      continue;
    }
    if (line.startsWith("ARG ")) {
      const rest = line.slice("ARG ".length);
      const space = rest.indexOf(" ");
      open().argv.push(space < 0 ? "" : rest.slice(space + 1));
      continue;
    }
    if (line.startsWith("GH_TOKEN ")) {
      open().ghTokenSet = line.slice("GH_TOKEN ".length).trim() === "set";
      continue;
    }
    if (line.startsWith("CWD ")) {
      open().cwd = line.slice("CWD ".length);
      continue;
    }
    if (line.startsWith("OUT ")) {
      open().out = line.slice("OUT ".length);
      continue;
    }
    if (line.startsWith("IN ")) {
      open().stdinBody = Buffer.from(line.slice("IN ".length), "base64").toString("utf8");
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
  /** The request's body, when it sent one (a POST: ticket 34's polite reply). */
  body: string | null;
}

/** One comment the fake GitHub API was asked to post (ticket 34). */
export interface FakeGitHubComment {
  id: number;
  owner: string;
  repo: string;
  number: number;
  body: string;
}

/** A canned issue the fake GitHub API serves. */
export interface FakeIssue {
  number: number;
  title: string;
  body?: string;
  state?: string;
  labels?: string[];
  author?: string;
  /** The repository it lives in; `example/project` when absent. */
  owner?: string;
  repo?: string;
  /**
   * The numbers of the issues that block this one (ticket 33): what
   * `GET /repos/<o>/<r>/issues/<n>/dependencies/blocked_by` answers with — the
   * issues themselves, as GitHub does.
   */
  blockedBy?: number[];
}

/** A canned pull request the fake GitHub API serves (ticket 31). */
export interface FakePull {
  number: number;
  title: string;
  state?: string;
  merged?: boolean;
  mergedAt?: string | null;
  draft?: boolean;
  headSha?: string;
  headRef?: string;
  baseRef?: string;
  author?: string;
  owner?: string;
  repo?: string;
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
  /** Pull requests to serve, keyed by `<owner>/<repo>#<number>` (ticket 31). */
  pulls: Map<string, FakePull>;
  /** Every request's query string as well, for the endpoints that take one. */
  queries: string[];
  /** Every comment the fake was asked to post (`POST /repos/<o>/<r>/issues/<n>/comments`, ticket 34). */
  comments: FakeGitHubComment[];
  /**
   * Injected failures, keyed `<METHOD> <path>`: a request the fake answers
   * with that HTTP status instead of its canned answer. A test adds one to
   * exercise how the Factory copes with a GitHub failure on one call while the
   * rest of the API keeps working. `after` lets that many requests through first.
   */
  errors: Map<string, number | { status: number; after: number }>;
  /**
   * Canned answers for any other GET, by path: comments, reviews, check runs.
   * What an issue or pull request the fake knows has none of is an empty list,
   * as GitHub answers it.
   */
  answers: Map<string, unknown>;
  /** The bearer token every request must carry; anything else is answered `401`. */
  token: string;
  close(): Promise<void>;
}

/** One canned issue as the GitHub API answers it. */
function issueJson(issue: FakeIssue, owner: string, repo: string): Record<string, unknown> {
  return {
    number: issue.number,
    title: issue.title,
    body: issue.body ?? "",
    state: issue.state ?? "open",
    labels: (issue.labels ?? []).map((name) => ({ name })),
    user: { login: issue.author ?? "octocat" },
    html_url: `https://github.com/${owner}/${repo}/issues/${issue.number}`,
  };
}

/** Start the fake GitHub REST API on the loopback interface. */
export async function startFakeGitHub(options: {
  token: string;
  issues?: FakeIssue[];
  pulls?: FakePull[];
}): Promise<FakeGitHub> {
  const requests: FakeGitHubRequest[] = [];
  const queries: string[] = [];
  const issues = new Map<string, FakeIssue>();
  const pulls = new Map<string, FakePull>();
  const errors = new Map<string, number | { status: number; after: number }>();
  const answers = new Map<string, unknown>();
  /** The answer for something that exists and has nothing on it, or null. */
  const emptyAnswer = (pathname: string): unknown => {
    if (pathname === "/user") return { login: "pat-a-mat-bot" };
    const parts = pathname.split("/");
    if (parts[1] !== "repos") return null;
    const key = `${parts[2] ?? ""}/${parts[3] ?? ""}#${parts[5] ?? ""}`;
    const rest = parts.slice(4).join("/");
    if (rest === "") return { private: false, permissions: { push: true } };
    if (rest === "issues/comments" || rest === "pulls/comments") return [];
    if (/^issues\/\d+\/comments$/.test(rest)) return issues.has(key) || pulls.has(key) ? [] : null;
    if (/^pulls\/\d+\/(comments|reviews)$/.test(rest)) return pulls.has(key) ? [] : null;
    if (/^commits\/[^/]+\/check-runs$/.test(rest)) return { total_count: 0, check_runs: [] };
    if (/^commits\/[^/]+\/status$/.test(rest)) return { state: "pending", total_count: 0, statuses: [] };
    return null;
  };
  for (const issue of options.issues ?? []) {
    issues.set(`${issue.owner ?? "example"}/${issue.repo ?? "project"}#${issue.number}`, issue);
  }
  for (const pull of options.pulls ?? []) {
    pulls.set(`${pull.owner ?? "example"}/${pull.repo ?? "project"}#${pull.number}`, pull);
  }
  const notFound = (res: http.ServerResponse): void => {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ message: "Not Found" }));
  };
  const server = http.createServer((req, res) => {
    // A body (a POST: ticket 34's reply) is read whole before the route runs.
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      handle(req, res, Buffer.concat(chunks).toString("utf8"));
    });
  });
  const comments: FakeGitHubComment[] = [];
  let nextCommentId = 9000;
  const handle = (req: http.IncomingMessage, res: http.ServerResponse, rawBody: string): void => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const authorization = req.headers.authorization ?? null;
    const method = req.method ?? "GET";
    requests.push({
      method,
      path: url.pathname,
      authorization,
      accept: (req.headers.accept as string | undefined) ?? null,
      body: rawBody === "" ? null : rawBody,
    });
    queries.push(url.search);
    if (authorization !== `Bearer ${options.token}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: "Bad credentials" }));
      return;
    }
    // An injected failure for this one call (a test says the API answered 500).
    const injected = errors.get(`${method} ${url.pathname}`);
    const failure = typeof injected === "object" ? (injected.after > 0 ? undefined : injected.status) : injected;
    if (typeof injected === "object") injected.after -= 1;
    if (failure !== undefined) {
      res.writeHead(failure, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: "the fake GitHub API was asked to fail this call" }));
      return;
    }
    if (method === "GET") {
      const answer = answers.get(url.pathname) ?? emptyAnswer(url.pathname);
      if (answer !== null) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(answer));
        return;
      }
    }
    // POST /repos/<o>/<r>/issues/<n>/comments: a comment is posted (ticket 34).
    // It is recorded — body and all — and answered with the comment GitHub
    // would answer with, so a test can read the reply the Factory posted.
    const postComment = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)\/comments$/.exec(url.pathname);
    if (postComment !== null && method === "POST") {
      let body = "";
      try {
        const parsed = JSON.parse(rawBody) as { body?: unknown };
        body = typeof parsed.body === "string" ? parsed.body : "";
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: "Problems parsing JSON" }));
        return;
      }
      const owner = postComment[1] as string;
      const repo = postComment[2] as string;
      const number = Number(postComment[3]);
      const key = `${owner}/${repo}#${String(number)}`;
      if (!issues.has(key) && !pulls.has(key)) {
        notFound(res);
        return;
      }
      nextCommentId += 1;
      const comment: FakeGitHubComment = { id: nextCommentId, owner, repo, number, body };
      comments.push(comment);
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: comment.id,
          body,
          user: { login: "pat-a-mat-bot" },
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          html_url: `https://github.com/${owner}/${repo}/issues/${String(number)}#issuecomment-${String(comment.id)}`,
        }),
      );
      return;
    }
    // GET /repos/<o>/<r>/pulls/<n>: a pull request (ticket 31).
    const pullMatch = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/.exec(url.pathname);
    if (pullMatch !== null) {
      const key = `${pullMatch[1]}/${pullMatch[2]}#${Number(pullMatch[3])}`;
      const pull = pulls.get(key);
      if (pull === undefined) {
        notFound(res);
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          number: pull.number,
          title: pull.title,
          state: pull.state ?? "open",
          merged: pull.merged === true,
          merged_at: pull.mergedAt ?? null,
          draft: pull.draft === true,
          head: { sha: pull.headSha ?? "0".repeat(40), ref: pull.headRef ?? "feature" },
          base: { ref: pull.baseRef ?? "main" },
          user: { login: pull.author ?? "pat-a-mat-bot" },
          html_url: `https://github.com/${pullMatch[1]}/${pullMatch[2]}/pull/${pull.number}`,
        }),
      );
      return;
    }
    // GET /repos/<o>/<r>/issues/<n>/dependencies/blocked_by: the issues that
    // block one issue (ticket 33).
    const blockedBy = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)\/dependencies\/blocked_by$/.exec(url.pathname);
    if (blockedBy !== null) {
      const key = `${blockedBy[1]}/${blockedBy[2]}#${Number(blockedBy[3])}`;
      const issue = issues.get(key);
      if (issue === undefined) {
        notFound(res);
        return;
      }
      const blockers = (issue.blockedBy ?? [])
        .map((number) => issues.get(`${blockedBy[1]}/${blockedBy[2]}#${number}`))
        .filter((entry): entry is FakeIssue => entry !== undefined);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(blockers.map((entry) => issueJson(entry, blockedBy[1] as string, blockedBy[2] as string))));
      return;
    }
    // GET /repos/<o>/<r>/issues?labels=…&state=…: the repository's issues, by
    // label and state (ticket 33). Pull requests are issues on GitHub; the
    // fake adds the pulls of this repository that the label filter selects, so
    // the client's own "a pull request is not an issue" rule is exercised.
    const list = /^\/repos\/([^/]+)\/([^/]+)\/issues$/.exec(url.pathname);
    if (list !== null) {
      const owner = list[1] as string;
      const repo = list[2] as string;
      const wantedLabels = (url.searchParams.get("labels") ?? "")
        .split(",")
        .map((label) => label.trim())
        .filter((label) => label !== "");
      const wantedState = url.searchParams.get("state") ?? "open";
      const listed: Array<{ number: number; json: Record<string, unknown> }> = [];
      for (const issue of issues.values()) {
        if ((issue.owner ?? "example") !== owner || (issue.repo ?? "project") !== repo) continue;
        const state = issue.state ?? "open";
        if (wantedState !== "all" && state !== wantedState) continue;
        const labels = issue.labels ?? [];
        if (wantedLabels.some((label) => !labels.includes(label))) continue;
        listed.push({ number: issue.number, json: issueJson(issue, owner, repo) });
      }
      // GitHub's issues endpoint answers pull requests too (they are issues with
      // a `pull_request` field, and no labels here): the client leaves them out.
      for (const pull of pulls.values()) {
        if ((pull.owner ?? "example") !== owner || (pull.repo ?? "project") !== repo) continue;
        if (wantedLabels.length > 0) continue;
        const state = pull.state ?? "open";
        if (wantedState !== "all" && state !== wantedState) continue;
        listed.push({
          number: pull.number,
          json: {
            number: pull.number,
            title: pull.title,
            body: "",
            state,
            labels: [],
            user: { login: pull.author ?? "pat-a-mat-bot" },
            html_url: `https://github.com/${owner}/${repo}/pull/${pull.number}`,
            pull_request: { url: `https://api.github.com/repos/${owner}/${repo}/pulls/${pull.number}` },
          },
        });
      }
      listed.sort((a, b) => a.number - b.number);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(listed.map((entry) => entry.json)));
      return;
    }
    const match = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)$/.exec(url.pathname);
    if (match === null) {
      notFound(res);
      return;
    }
    const key = `${match[1]}/${match[2]}#${Number(match[3])}`;
    const issue = issues.get(key);
    if (issue === undefined) {
      notFound(res);
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(issueJson(issue, match[1] as string, match[2] as string)));
  };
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
    queries,
    comments,
    issues,
    pulls,
    errors,
    answers,
    token: options.token,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Recorded GitHub API responses (ticket 31's polling tests)
// ---------------------------------------------------------------------------

/** Where the recorded GitHub API responses live: one JSON file per endpoint answer. */
export const GITHUB_FIXTURES_DIR = path.join(REPO_ROOT, "test", "fixtures", "github");

/** One recorded API response. */
export interface RecordedResponse {
  status?: number;
  headers?: Record<string, string>;
  body: unknown;
}

/** One request the recorded API served. */
export interface RecordedRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  url: string;
  authorization: string | null;
}

/** Load one recorded GitHub API answer (`test/fixtures/github/<name>.json`). */
export function githubFixture(name: string): unknown {
  const file = path.join(GITHUB_FIXTURES_DIR, `${name}.json`);
  return JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
}

/** A recorded response for one path, with the fixtures' JSON as its body. */
export function recorded(body: unknown, extra: Omit<RecordedResponse, "body"> = {}): RecordedResponse {
  return { ...extra, body };
}

/**
 * A scripted `fetch` that answers from recorded GitHub API responses and never
 * opens a socket: the polling `EventSource` is driven against **recorded API
 * responses** (ticket 31) by handing it a `GitHubApiClient` built with this
 * fetch. Anything the script does not answer is a `404`.
 */
export function recordedGitHub(handler: (request: RecordedRequest) => RecordedResponse | null): {
  fetch: typeof fetch;
  requests: RecordedRequest[];
} {
  const requests: RecordedRequest[] = [];
  const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(raw);
    const headers = new Headers(init?.headers);
    const request: RecordedRequest = {
      method: init?.method ?? "GET",
      path: url.pathname,
      query: url.searchParams,
      url: raw,
      authorization: headers.get("authorization"),
    };
    requests.push(request);
    const answer = handler(request);
    const status = answer?.status ?? (answer === null ? 404 : 200);
    const body = answer === null ? { message: "Not Found" } : answer.body;
    return new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", ...(answer?.headers ?? {}) },
    });
  };
  return { fetch: fakeFetch as typeof fetch, requests };
}
