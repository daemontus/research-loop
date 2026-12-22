/**
 * The GitHub API client (ticket 30): the seam tickets 31–34 build on.
 *
 * The Factory talks to GitHub's REST API through this one small client, so
 * that **no test ever contacts GitHub**: the base URL is injected
 * (`FactoryOptions.githubApiUrl`, or the `PAT_A_MAT_GITHUB_API_URL` environment
 * variable), and a test points it at a **loopback fake GitHub server** that
 * records the requests, checks the `Authorization` header and serves canned
 * JSON. The default base URL is the real API (`https://api.github.com`) and no
 * test code path may fall back to it.
 *
 * Today the client fetches one **issue** — what an issue-URL prompt needs
 * (ticket 30). Ticket 31 adds the notifications/events polling on the same
 * client (and its `EventSource`), ticket 32 creating issues and labels, ticket
 * 33 the dependency graph.
 *
 * **Authentication.** Every request carries the Session's Git identity token
 * as `Authorization: Bearer <token>`; the token is never put in a URL, a log
 * line or an error message.
 */
import { errorMessage } from "../errors.ts";

/** The real GitHub REST API. Every test overrides it. */
const DEFAULT_GITHUB_API_URL = "https://api.github.com";

/** The environment variable a daemon (or a test) sets to point the client elsewhere. */
export const GITHUB_API_URL_ENV = "PAT_A_MAT_GITHUB_API_URL";

/** How long one GitHub API request may take. */
const GITHUB_API_TIMEOUT_MS = 20_000;

/** One issue, as the Factory needs it. */
export interface GitHubIssue {
  owner: string;
  repo: string;
  number: number;
  title: string;
  body: string;
  state: string;
  author: string;
  labels: string[];
  url: string;
}

/** A GitHub API request that did not succeed: the HTTP status and what the server said. */
export class GitHubApiError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, message: string, body = "") {
    super(message);
    this.name = "GitHubApiError";
    this.status = status;
    this.body = body;
  }
}

/** What a GitHub API call may be given. */
interface GitHubApiOptions {
  /** The API's base URL; `https://api.github.com` in production, a loopback fake in tests. */
  baseUrl?: string;
  /** The identity token (`Authorization: Bearer <token>`); absent for an unauthenticated call. */
  token?: string | null;
  /** `fetch` seam; defaults to the global one. */
  fetch?: typeof fetch;
  log?: (line: string) => void;
  timeoutMs?: number;
}

/** The GitHub REST client: one place where a request is built and an answer is read. */
export class GitHubApiClient {
  readonly baseUrl: string;
  #token: string | null;
  #fetch: typeof fetch;
  #log: (line: string) => void;
  #timeoutMs: number;

  constructor(options: GitHubApiOptions = {}) {
    const raw = (options.baseUrl ?? DEFAULT_GITHUB_API_URL).trim();
    this.baseUrl = raw.replace(/\/+$/, "");
    this.#token = options.token ?? null;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#log = options.log ?? (() => {});
    this.#timeoutMs = options.timeoutMs ?? GITHUB_API_TIMEOUT_MS;
  }

  /**
   * One issue of a repository. `GitHubApiError` for any non-2xx or unusable
   * answer. `token` overrides the client's own token for this call (the
   * Factory passes the Session's identity token).
   */
  async getIssue(
    owner: string,
    repo: string,
    number: number,
    options: { token?: string | null; signal?: AbortSignal } = {},
  ): Promise<GitHubIssue> {
    const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${number}`;
    const raw = await this.#request("GET", path, options.token ?? this.#token, options.signal);
    const body = asRecord(raw, path);
    const title = typeof body.title === "string" ? body.title : "";
    if (title === "" || typeof body.number !== "number") {
      throw new GitHubApiError(200, `the GitHub API answer for ${path} is not an issue`, JSON.stringify(raw).slice(0, 500));
    }
    const labels = Array.isArray(body.labels)
      ? body.labels
          .map((label) =>
            typeof label === "string" ? label : (label as { name?: unknown }).name,
          )
          .filter((name): name is string => typeof name === "string" && name !== "")
      : [];
    const login =
      typeof body.user === "object" && body.user !== null && typeof (body.user as { login?: unknown }).login === "string"
        ? ((body.user as { login: string }).login)
        : "";
    return {
      owner,
      repo,
      number,
      title,
      body: typeof body.body === "string" ? body.body : "",
      state: typeof body.state === "string" ? body.state : "open",
      author: login,
      labels,
      url: typeof body.html_url === "string" && body.html_url !== ""
        ? body.html_url
        : issueUrlOf(owner, repo, number),
    };
  }

  /**
   * One request. A non-2xx answer is a `GitHubApiError` carrying the status;
   * the token is never part of a message or a log line.
   */
  async #request(method: string, path: string, token: string | null, signal?: AbortSignal): Promise<unknown> {
    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": "pat-a-mat",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (token !== null && token !== "") headers.Authorization = `Bearer ${token}`;
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
    this.#log(`github: ${method} ${url}${token === null ? " (no token)" : ""}`);
    let response: Response;
    try {
      response = await this.#fetch(url, { method, headers, signal: combined });
    } catch (error) {
      throw new GitHubApiError(0, `the GitHub API request ${method} ${url} failed: ${errorMessage(error)}`);
    }
    const text = await response.text();
    if (!response.ok) {
      throw new GitHubApiError(
        response.status,
        `the GitHub API answered ${response.status} for ${method} ${path}`,
        text.slice(0, 500),
      );
    }
    try {
      return JSON.parse(text) as unknown;
    } catch (error) {
      throw new GitHubApiError(response.status, `the GitHub API answer for ${path} is not JSON: ${errorMessage(error)}`);
    }
  }
}

function asRecord(raw: unknown, path: string): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new GitHubApiError(200, `the GitHub API answer for ${path} is not an object`);
  }
  return raw as Record<string, unknown>;
}

/** The web URL of an issue on github.com. */
function issueUrlOf(owner: string, repo: string, number: number): string {
  return `https://github.com/${owner}/${repo}/issues/${number}`;
}

/** A GitHub issue reference parsed out of a prompt. */
export interface IssueReference {
  owner: string;
  repo: string;
  number: number;
  /** The canonical web URL of the issue. */
  url: string;
}

/** `owner/repo`: letters, digits, `.`, `_`, `-`. */
const REPO_PATTERN = "[A-Za-z0-9_.-]{1,100}";

/** `https://github.com/<owner>/<repo>/issues/<n>` (an optional trailing slash or fragment is ignored). */
const ISSUE_URL_PATTERN = new RegExp(`^(?:https://)?github\\.com/(${REPO_PATTERN})/(${REPO_PATTERN})/issues/([0-9]{1,10})/?$`);

/** `<owner>/<repo>#<n>`. */
const SHORTHAND_PATTERN = new RegExp(`^(${REPO_PATTERN})/(${REPO_PATTERN})#([0-9]{1,10})$`);

/** `#<n>`, resolved against the Project's repository. */
const BARE_PATTERN = /^#([0-9]{1,10})$/;

/** The owner and repository of a `https://github.com/<owner>/<repo>` URL, for a Project shorthand prompt. */
function parseGitHubRepoUrl(url: string): { owner: string; repo: string } | null {
  const match = new RegExp(`^(?:https?://)?github\\.com/(${REPO_PATTERN})/(${REPO_PATTERN})(?:\\.git)?/?$`).exec(url.trim());
  if (match === null) return null;
  const repo = (match[2] as string).replace(/\.git$/, "");
  if (repo === "") return null;
  return { owner: match[1] as string, repo };
}

/**
 * Is this prompt a GitHub issue reference? The **whole** prompt (trimmed) must
 * be one of
 *
 * - `https://github.com/<owner>/<repo>/issues/<n>` (any line break or
 *   surrounding whitespace is ignored);
 * - `<owner>/<repo>#<n>`;
 * - `#<n>`, which needs the Project's repository to name the owner and repo
 *   (`repo` must be a `https://github.com/<owner>/<repo>` URL for that).
 *
 * A prompt that merely contains an issue URL among other text is **not** a
 * reference: the Operator wrote a task, not an issue. Returns null otherwise.
 */
export function parseIssueReference(
  prompt: string,
  options: { repo?: { url: string } | null } = {},
): IssueReference | null {
  const text = prompt.trim();
  if (text === "" || text.length > 500 || text.includes("\n")) return null;
  let match = ISSUE_URL_PATTERN.exec(text) ?? SHORTHAND_PATTERN.exec(text);
  if (match !== null) {
    const owner = match[1] as string;
    const repo = match[2] as string;
    const number = Number.parseInt(match[3] as string, 10);
    if (!Number.isFinite(number) || number <= 0) return null;
    return { owner, repo, number, url: issueUrlOf(owner, repo, number) };
  }
  const bare = BARE_PATTERN.exec(text);
  if (bare !== null) {
    const repoUrl = options.repo?.url ?? "";
    const parsed = parseGitHubRepoUrl(repoUrl);
    if (parsed === null) return null;
    const number = Number.parseInt(bare[1] as string, 10);
    if (!Number.isFinite(number) || number <= 0) return null;
    return { owner: parsed.owner, repo: parsed.repo, number, url: issueUrlOf(parsed.owner, parsed.repo, number) };
  }
  return null;
}

/** Most of an issue body a composed prompt carries (the rest is clipped with a note). */
export const MAX_ISSUE_BODY_CHARS = 20_000;

/**
 * The task prompt composed from a GitHub issue (ticket 30). Every part the
 * Factory fetched is in it: the repository, the number, the title, the URL,
 * the author, the labels and the body, in that order, so an Agent (and the
 * Operator reading the transcript) sees what was asked for on the tracker.
 */
export function composeIssuePrompt(issue: GitHubIssue): string {
  const body = issue.body.trim();
  const clipped =
    body.length > MAX_ISSUE_BODY_CHARS
      ? `${body.slice(0, MAX_ISSUE_BODY_CHARS)}\n\n[the rest of the issue description was clipped: ${body.length - MAX_ISSUE_BODY_CHARS} characters]`
      : body;
  const lines = [
    `Work on GitHub issue #${issue.number} of ${issue.owner}/${issue.repo}: ${issue.title}`,
    issue.url,
    `Opened by: ${issue.author === "" ? "(unknown)" : issue.author}`,
    `Labels: ${issue.labels.length === 0 ? "(none)" : issue.labels.join(", ")}`,
    "",
    clipped === "" ? "(the issue has no description)" : clipped,
  ];
  return lines.join("\n");
}
