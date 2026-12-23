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
 * Ticket 30 fetched one **issue** — what an issue-URL prompt needs. Ticket 31
 * adds the reads its polling `EventSource` needs on the same client: the
 * notifications API, a pull request, an issue's timeline events, issue
 * comments, review comments, reviews and a commit's check runs. Ticket 32 adds
 * creating issues and labels, ticket 33 the dependency graph: `listIssues`
 * (the open issues of one label) and `listBlockedBy` (the issues that block
 * one issue — GitHub's native `blocked_by` dependencies).
 *
 * **Authentication.** Every request carries the Session's Git identity token
 * as `Authorization: Bearer <token>`; the token is never put in a URL, a log
 * line or an error message.
 *
 * **Rate limits.** Every response's `x-ratelimit-limit`, `x-ratelimit-remaining`
 * and `x-ratelimit-reset` headers (and `retry-after`) are read into a
 * `GitHubRateLimit`: `rateLimit()` is the last response's, and a `GitHubApiError`
 * carries the one its failure came with, which is what the poller backs off on.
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

/** One pull request, as the Factory and its poller need it (ticket 31). */
export interface GitHubPull {
  owner: string;
  repo: string;
  number: number;
  title: string;
  /** `open` or `closed`. */
  state: string;
  /** True when the pull request was merged (a merged pull request is also `closed`). */
  merged: boolean;
  /** When it was merged (ISO), or null. */
  mergedAt: string | null;
  /** True while it is a draft: a draft pull request is not ready for review. */
  draft: boolean;
  /** The head commit's SHA (what the CI checks ran on). */
  headSha: string;
  /** The head branch's name. */
  headRef: string;
  /** The base branch's name. */
  baseRef: string;
  author: string;
  url: string;
}

/** One notification of the notifications API (ticket 31). */
export interface GitHubNotification {
  id: string;
  unread: boolean;
  reason: string;
  updatedAt: string | null;
  lastReadAt: string | null;
  subjectTitle: string;
  /** `PullRequest`, `Issue`, `CheckSuite`, … */
  subjectType: string;
  /** The API URL of the subject, e.g. `https://api.github.com/repos/o/r/pulls/1`. */
  subjectUrl: string;
  owner: string;
  repo: string;
}

/** One comment: an issue comment or an inline review comment (ticket 31). */
export interface GitHubComment {
  id: number;
  author: string;
  body: string;
  createdAt: string | null;
  updatedAt: string | null;
  url: string;
  /** The file and line of an inline review comment (null for an issue comment). */
  path: string | null;
  line: number | null;
  /** The review an inline comment belongs to (null for an issue comment). */
  reviewId: number | null;
  /** The comment this one replies to in its thread (null for a thread's first comment). */
  inReplyToId: number | null;
}

/** One review of a pull request (ticket 31). */
export interface GitHubReview {
  id: number;
  author: string;
  /** `APPROVED`, `CHANGES_REQUESTED`, `COMMENTED`, `DISMISSED` or `PENDING`. */
  state: string;
  body: string;
  submittedAt: string | null;
  url: string;
}

/** One event of an issue's or pull request's timeline (ticket 31). */
export interface GitHubIssueEvent {
  id: number;
  /** `closed`, `reopened`, `merged`, `labeled`, `commented`, … */
  event: string;
  actor: string;
  createdAt: string | null;
  commitId: string | null;
}

/** One check run of a commit (ticket 31). */
export interface GitHubCheckRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  url: string;
}

/** The CI state of one commit, as one summary (ticket 31). */
export interface GitHubCheckSummary {
  ref: string;
  total: number;
  /** `completed` when every check run has finished, else `queued` or `in_progress`. */
  status: string;
  /** The overall conclusion once completed (`success`, `failure`, …), else null. */
  conclusion: string | null;
  runs: GitHubCheckRun[];
}

/**
 * The rate-limit side of one GitHub API response (`x-ratelimit-limit`,
 * `x-ratelimit-remaining`, `x-ratelimit-reset`, `retry-after`). Each field is
 * null when the response did not carry the header.
 */
export interface GitHubRateLimit {
  limit: number | null;
  remaining: number | null;
  /** When the rate-limit window resets, as an ISO timestamp. */
  resetAt: string | null;
  /** `retry-after`, in milliseconds. */
  retryAfterMs: number | null;
}

/** A GitHub API request that did not succeed: the HTTP status and what the server said. */
export class GitHubApiError extends Error {
  readonly status: number;
  readonly body: string;
  /** The rate-limit headers the failing response carried (null when there was no response). */
  readonly rateLimit: GitHubRateLimit | null;

  constructor(status: number, message: string, body = "", rateLimit: GitHubRateLimit | null = null) {
    super(message);
    this.name = "GitHubApiError";
    this.status = status;
    this.body = body;
    this.rateLimit = rateLimit;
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

/** What one request may carry besides its path. */
export interface GitHubRequestOptions {
  /** The token for this call (the Factory passes the Session's identity token). */
  token?: string | null;
  signal?: AbortSignal;
  /** Query parameters, appended in order (an undefined value is left out). */
  query?: Record<string, string | number | boolean | undefined>;
  /** The JSON body of a POST (ticket 34: the one write the client makes so far). */
  body?: unknown;
}

/** One answer, with the rate-limit headers that came with it. */
interface GitHubAnswer {
  data: unknown;
  rateLimit: GitHubRateLimit | null;
}

function headerNumber(headers: Headers, name: string): number | null {
  const raw = headers.get(name);
  if (raw === null || raw.trim() === "") return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

/** Read a response's rate-limit headers (ticket 31). */
function rateLimitOf(headers: Headers): GitHubRateLimit {
  const resetSeconds = headerNumber(headers, "x-ratelimit-reset");
  const retryAfter = headers.get("retry-after");
  let retryAfterMs: number | null = null;
  if (retryAfter !== null && retryAfter.trim() !== "") {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) retryAfterMs = Math.max(0, Math.round(seconds * 1000));
    else {
      const at = Date.parse(retryAfter);
      if (Number.isFinite(at)) retryAfterMs = Math.max(0, at - Date.now());
    }
  }
  return {
    limit: headerNumber(headers, "x-ratelimit-limit"),
    remaining: headerNumber(headers, "x-ratelimit-remaining"),
    resetAt: resetSeconds === null ? null : new Date(resetSeconds * 1000).toISOString(),
    retryAfterMs,
  };
}

/** The GitHub REST client: one place where a request is built and an answer is read. */
export class GitHubApiClient {
  readonly baseUrl: string;
  #token: string | null;
  #fetch: typeof fetch;
  #log: (line: string) => void;
  #timeoutMs: number;
  #lastRateLimit: GitHubRateLimit | null = null;

  constructor(options: GitHubApiOptions = {}) {
    const raw = (options.baseUrl ?? DEFAULT_GITHUB_API_URL).trim();
    this.baseUrl = raw.replace(/\/+$/, "");
    this.#token = options.token ?? null;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#log = options.log ?? (() => {});
    this.#timeoutMs = options.timeoutMs ?? GITHUB_API_TIMEOUT_MS;
  }

  /** The rate-limit headers of the last response this client read, or null before the first. */
  rateLimit(): GitHubRateLimit | null {
    return this.#lastRateLimit;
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
    options: GitHubRequestOptions = {},
  ): Promise<GitHubIssue> {
    const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${number}`;
    const body = asRecord(await this.#get(path, options), path);
    const issue = issueOf({ ...body, number: body.number ?? number }, owner, repo);
    if (issue === null) {
      throw new GitHubApiError(200, `the GitHub API answer for ${path} is not an issue`, JSON.stringify(body).slice(0, 500));
    }
    return { ...issue, number };
  }

  /**
   * The issues of a repository (ticket 33), filtered by label and state: what
   * an epic run reads at launch to build its dependency graph.
   *
   * GitHub's issues endpoint also answers **pull requests** (they are issues
   * with a `pull_request` field); they are left out here, so a list of issues
   * is a list of issues. `labels` are ANDed: an issue must carry every label
   * asked for. `state` defaults to `open`.
   */
  async listIssues(
    owner: string,
    repo: string,
    options: GitHubRequestOptions & { labels?: readonly string[]; state?: "open" | "closed" | "all" } = {},
  ): Promise<GitHubIssue[]> {
    const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`;
    const labels = options.labels ?? [];
    const query: Record<string, string | number | boolean | undefined> = {
      state: options.state ?? "open",
      per_page: 100,
      ...(labels.length === 0 ? {} : { labels: labels.join(",") }),
    };
    const data = await this.#get(path, { ...options, query });
    return issueListOf(data, path, owner, repo, { requireLabels: labels });
  }

  /**
   * The issues that **block** one issue (ticket 33): GitHub's native
   * `blocked_by` dependencies. The answer carries the blockers as issues
   * (their number, title, state, labels and body), which is what says whether
   * a blocker is still open.
   */
  async listBlockedBy(
    owner: string,
    repo: string,
    number: number,
    options: GitHubRequestOptions = {},
  ): Promise<GitHubIssue[]> {
    const path =
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${number}/dependencies/blocked_by`;
    const data = await this.#get(path, { ...options, query: { per_page: 100 } });
    return issueListOf(data, path, owner, repo, { requireLabels: [] });
  }

  /** One pull request (ticket 31). A 404 or an unusable answer is a `GitHubApiError`. */
  async getPull(
    owner: string,
    repo: string,
    number: number,
    options: GitHubRequestOptions = {},
  ): Promise<GitHubPull> {
    const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${number}`;
    const body = asRecord(await this.#get(path, options), path);
    const title = typeof body.title === "string" ? body.title : "";
    if (title === "" || typeof body.number !== "number") {
      throw new GitHubApiError(200, `the GitHub API answer for ${path} is not a pull request`, JSON.stringify(body).slice(0, 500));
    }
    const head = recordOf(body.head);
    const base = recordOf(body.base);
    return {
      owner,
      repo,
      number,
      title,
      state: stringOr(body.state, "open"),
      merged: body.merged === true,
      mergedAt: typeof body.merged_at === "string" && body.merged_at !== "" ? body.merged_at : null,
      draft: body.draft === true,
      headSha: stringOr(head.sha, ""),
      headRef: stringOr(head.ref, ""),
      baseRef: stringOr(base.ref, ""),
      author: loginOf(body.user),
      url: stringOr(body.html_url, pullUrlOf(owner, repo, number)),
    };
  }

  /**
   * The authenticated user's notifications (ticket 31): the cheap "did
   * anything happen?" call the poller makes once per cycle. `since` limits it
   * to notifications updated after that ISO time.
   */
  async listNotifications(
    options: GitHubRequestOptions & { since?: string | null } = {},
  ): Promise<GitHubNotification[]> {
    const query: Record<string, string | number | boolean | undefined> = {
      all: "true",
      per_page: 100,
      ...(options.since === undefined || options.since === null ? {} : { since: options.since }),
    };
    const data = await this.#get("/notifications", { ...options, query });
    if (!Array.isArray(data)) {
      throw new GitHubApiError(200, "the GitHub API answer for /notifications is not a list", JSON.stringify(data).slice(0, 500));
    }
    const out: GitHubNotification[] = [];
    for (const raw of data) {
      if (typeof raw !== "object" || raw === null) continue;
      const entry = raw as Record<string, unknown>;
      const subject = recordOf(entry.subject);
      const repository = recordOf(entry.repository);
      const fullName = stringOr(repository.full_name, "");
      const slash = fullName.indexOf("/");
      out.push({
        id: String(entry.id ?? ""),
        unread: entry.unread === true,
        reason: stringOr(entry.reason, ""),
        updatedAt: typeof entry.updated_at === "string" ? entry.updated_at : null,
        lastReadAt: typeof entry.last_read_at === "string" ? entry.last_read_at : null,
        subjectTitle: stringOr(subject.title, ""),
        subjectType: stringOr(subject.type, ""),
        subjectUrl: stringOr(subject.url, ""),
        owner: slash < 0 ? "" : fullName.slice(0, slash),
        repo: slash < 0 ? "" : fullName.slice(slash + 1),
      });
    }
    return out;
  }

  /**
   * Post a comment on an issue or pull request (ticket 34): the one write the
   * Factory makes on GitHub so far, and the only way it answers a mention —
   * the polite reply of a Project whose `replyToMentions` is on.
   *
   * The comment's author is whoever the token belongs to (the Project's Git
   * identity), so a reply is a comment by the bot: the Factory never sees its
   * own comment as an event.
   */
  async createIssueComment(
    owner: string,
    repo: string,
    number: number,
    body: string,
    options: GitHubRequestOptions = {},
  ): Promise<GitHubComment> {
    const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${number}/comments`;
    const data = await this.#request("POST", path, { ...options, body: { body } });
    const parsed = commentsOf(Array.isArray(data.data) ? data.data : [data.data], path);
    const created = parsed[0];
    if (created === undefined) {
      throw new GitHubApiError(200, `the GitHub API answer for ${path} is not a comment`, JSON.stringify(data.data).slice(0, 500));
    }
    return created;
  }

  /** The issue comments of an issue or pull request (the PR's conversation, ticket 31). */
  async listIssueComments(
    owner: string,
    repo: string,
    number: number,
    options: GitHubRequestOptions = {},
  ): Promise<GitHubComment[]> {
    const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${number}/comments`;
    return commentsOf(await this.#get(path, { ...options, query: { per_page: 100 } }), path);
  }

  /** The inline review comments of a pull request (ticket 31). */
  async listReviewComments(
    owner: string,
    repo: string,
    number: number,
    options: GitHubRequestOptions = {},
  ): Promise<GitHubComment[]> {
    const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${number}/comments`;
    return commentsOf(await this.#get(path, { ...options, query: { per_page: 100 } }), path);
  }

  /** The reviews of a pull request (ticket 31). */
  async listReviews(
    owner: string,
    repo: string,
    number: number,
    options: GitHubRequestOptions = {},
  ): Promise<GitHubReview[]> {
    const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${number}/reviews`;
    const data = await this.#get(path, { ...options, query: { per_page: 100 } });
    if (!Array.isArray(data)) {
      throw new GitHubApiError(200, `the GitHub API answer for ${path} is not a list`, JSON.stringify(data).slice(0, 500));
    }
    const out: GitHubReview[] = [];
    for (const raw of data) {
      if (typeof raw !== "object" || raw === null) continue;
      const entry = raw as Record<string, unknown>;
      out.push({
        id: Number(entry.id ?? 0),
        author: loginOf(entry.user),
        state: stringOr(entry.state, "COMMENTED").toUpperCase(),
        body: typeof entry.body === "string" ? entry.body : "",
        submittedAt: typeof entry.submitted_at === "string" ? entry.submitted_at : null,
        url: stringOr(entry.html_url, ""),
      });
    }
    return out;
  }

  /** The timeline events of an issue or pull request (`closed`, `merged`, …; ticket 31). */
  async listIssueEvents(
    owner: string,
    repo: string,
    number: number,
    options: GitHubRequestOptions = {},
  ): Promise<GitHubIssueEvent[]> {
    const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${number}/events`;
    const data = await this.#get(path, { ...options, query: { per_page: 100 } });
    if (!Array.isArray(data)) {
      throw new GitHubApiError(200, `the GitHub API answer for ${path} is not a list`, JSON.stringify(data).slice(0, 500));
    }
    const out: GitHubIssueEvent[] = [];
    for (const raw of data) {
      if (typeof raw !== "object" || raw === null) continue;
      const entry = raw as Record<string, unknown>;
      out.push({
        id: Number(entry.id ?? 0),
        event: stringOr(entry.event, ""),
        actor: loginOf(entry.actor ?? entry.user),
        createdAt: typeof entry.created_at === "string" ? entry.created_at : null,
        commitId: typeof entry.commit_id === "string" && entry.commit_id !== "" ? entry.commit_id : null,
      });
    }
    return out;
  }

  /**
   * The check runs of one commit, summarised (ticket 31). The overall status
   * is `completed` only when every check run finished, and the conclusion is
   * `success` only when none of them failed.
   */
  async listCheckRuns(
    owner: string,
    repo: string,
    ref: string,
    options: GitHubRequestOptions = {},
  ): Promise<GitHubCheckSummary> {
    const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(ref)}/check-runs`;
    const data = asRecord(await this.#get(path, { ...options, query: { per_page: 100 } }), path);
    const rawRuns = Array.isArray(data.check_runs) ? data.check_runs : [];
    const runs: GitHubCheckRun[] = [];
    for (const raw of rawRuns) {
      if (typeof raw !== "object" || raw === null) continue;
      const entry = raw as Record<string, unknown>;
      runs.push({
        id: Number(entry.id ?? 0),
        name: stringOr(entry.name, ""),
        status: stringOr(entry.status, "queued"),
        conclusion: typeof entry.conclusion === "string" && entry.conclusion !== "" ? entry.conclusion : null,
        url: stringOr(entry.html_url, stringOr(entry.details_url, "")),
      });
    }
    return { ref, runs, ...summariseChecks(runs) };
  }

  /** One GET request to a path, returning the parsed JSON (`GitHubApiError` for any failure). */
  async #get(path: string, options: GitHubRequestOptions = {}): Promise<unknown> {
    return (await this.#request("GET", path, options)).data;
  }

  /**
   * One request. A non-2xx answer is a `GitHubApiError` carrying the status
   * and the rate-limit headers; the token is never part of a message or a log
   * line.
   */
  async #request(method: string, path: string, options: GitHubRequestOptions = {}): Promise<GitHubAnswer> {
    const token = options.token === undefined ? this.#token : options.token;
    let query = "";
    if (options.query !== undefined) {
      const search = new URLSearchParams();
      for (const [key, value] of Object.entries(options.query)) {
        if (value === undefined) continue;
        search.set(key, String(value));
      }
      const encoded = search.toString();
      if (encoded !== "") query = `?${encoded}`;
    }
    const url = `${this.baseUrl}${path}${query}`;
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": "pat-a-mat",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (token !== null && token !== "") headers.Authorization = `Bearer ${token}`;
    let payload: string | undefined;
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(options.body);
    }
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    const combined = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
    this.#log(`github: ${method} ${url}${token === null ? " (no token)" : ""}`);
    let response: Response;
    try {
      response = await this.#fetch(url, {
        method,
        headers,
        signal: combined,
        ...(payload === undefined ? {} : { body: payload }),
      });
    } catch (error) {
      throw new GitHubApiError(0, `the GitHub API request ${method} ${url} failed: ${errorMessage(error)}`);
    }
    const rateLimit = rateLimitOf(response.headers);
    this.#lastRateLimit = rateLimit;
    const text = await response.text();
    if (!response.ok) {
      throw new GitHubApiError(
        response.status,
        `the GitHub API answered ${response.status} for ${method} ${path}`,
        text.slice(0, 500),
        rateLimit,
      );
    }
    try {
      return { data: JSON.parse(text) as unknown, rateLimit };
    } catch (error) {
      throw new GitHubApiError(
        response.status,
        `the GitHub API answer for ${path} is not JSON: ${errorMessage(error)}`,
        "",
        rateLimit,
      );
    }
  }
}

/** The overall CI state of a list of check runs. */
function summariseChecks(runs: readonly GitHubCheckRun[]): { total: number; status: string; conclusion: string | null } {
  const total = runs.length;
  if (total === 0) return { total, status: "completed", conclusion: null };
  if (runs.some((run) => run.status !== "completed")) {
    const queued = runs.every((run) => run.status === "queued");
    return { total, status: queued ? "queued" : "in_progress", conclusion: null };
  }
  const failing = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure", "stale"]);
  if (runs.some((run) => run.conclusion !== null && failing.has(run.conclusion))) {
    return { total, status: "completed", conclusion: "failure" };
  }
  if (runs.some((run) => run.conclusion === null)) return { total, status: "completed", conclusion: "neutral" };
  return { total, status: "completed", conclusion: "success" };
}

function recordOf(raw: unknown): Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === "string" && value !== "" ? value : fallback;
}

function loginOf(raw: unknown): string {
  const record = recordOf(raw);
  return typeof record.login === "string" ? record.login : "";
}

function labelsOf(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((label) => (typeof label === "string" ? label : recordOf(label).name))
    .filter((name): name is string => typeof name === "string" && name !== "");
}

/** One issue of an issue list (`requireLabels`: every one of them must be on it). */
function issueListOf(
  raw: unknown,
  path: string,
  owner: string,
  repo: string,
  options: { requireLabels: readonly string[] },
): GitHubIssue[] {
  if (!Array.isArray(raw)) {
    throw new GitHubApiError(200, `the GitHub API answer for ${path} is not a list`, JSON.stringify(raw).slice(0, 500));
  }
  const out: GitHubIssue[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    // A pull request is an issue with a `pull_request` field: not an issue of a list.
    if (record.pull_request !== undefined) continue;
    const issue = issueOf(record, owner, repo);
    if (issue === null) continue;
    if (options.requireLabels.some((label) => !issue.labels.includes(label))) continue;
    out.push(issue);
  }
  return out;
}

/** One issue object of the GitHub API, or null when it is not an issue (no title or number). */
function issueOf(body: Record<string, unknown>, owner: string, repo: string): GitHubIssue | null {
  const title = typeof body.title === "string" ? body.title : "";
  if (title === "" || typeof body.number !== "number") return null;
  return {
    owner,
    repo,
    number: body.number,
    title,
    body: typeof body.body === "string" ? body.body : "",
    state: typeof body.state === "string" ? body.state : "open",
    author: loginOf(body.user),
    labels: labelsOf(body.labels),
    url: stringOr(body.html_url, issueUrlOf(owner, repo, body.number)),
  };
}

function commentsOf(raw: unknown, path: string): GitHubComment[] {
  if (!Array.isArray(raw)) {
    throw new GitHubApiError(200, `the GitHub API answer for ${path} is not a list`, JSON.stringify(raw).slice(0, 500));
  }
  const out: GitHubComment[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    out.push({
      id: Number(record.id ?? 0),
      author: loginOf(record.user),
      body: typeof record.body === "string" ? record.body : "",
      createdAt: typeof record.created_at === "string" ? record.created_at : null,
      updatedAt: typeof record.updated_at === "string" ? record.updated_at : null,
      url: stringOr(record.html_url, ""),
      path: typeof record.path === "string" && record.path !== "" ? record.path : null,
      line:
        typeof record.line === "number"
          ? record.line
          : typeof record.original_line === "number"
            ? record.original_line
            : null,
      reviewId: typeof record.pull_request_review_id === "number" ? record.pull_request_review_id : null,
      inReplyToId: typeof record.in_reply_to_id === "number" ? record.in_reply_to_id : null,
    });
  }
  return out;
}

function asRecord(raw: unknown, path: string): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new GitHubApiError(200, `the GitHub API answer for ${path} is not an object`);
  }
  return raw as Record<string, unknown>;
}

/** The web URL of an issue on github.com. */
export function issueUrlOf(owner: string, repo: string, number: number): string {
  return `https://github.com/${owner}/${repo}/issues/${number}`;
}

/** The web URL of a pull request on github.com. */
export function pullUrlOf(owner: string, repo: string, number: number): string {
  return `https://github.com/${owner}/${repo}/pull/${number}`;
}

/** A GitHub issue reference parsed out of a prompt. */
export interface IssueReference {
  owner: string;
  repo: string;
  number: number;
  /** The canonical web URL of the issue. */
  url: string;
}

/** A GitHub pull request or issue a `watch` call names (ticket 31). */
export interface WatchReference {
  /** `pr` for a pull request, `issue` for an issue. */
  kind: "pr" | "issue";
  owner: string;
  repo: string;
  number: number;
  /** The canonical web URL of the resource. */
  url: string;
}

/** `owner/repo`: letters, digits, `.`, `_`, `-`. */
const REPO_PATTERN = "[A-Za-z0-9_.-]{1,100}";

/** `https://github.com/<owner>/<repo>/issues/<n>` (an optional trailing slash or fragment is ignored). */
const ISSUE_URL_PATTERN = new RegExp(`^(?:https://)?github\\.com/(${REPO_PATTERN})/(${REPO_PATTERN})/issues/([0-9]{1,10})/?$`);

/** `https://github.com/<owner>/<repo>/pull/<n>`. */
const PULL_URL_PATTERN = new RegExp(`^(?:https://)?github\\.com/(${REPO_PATTERN})/(${REPO_PATTERN})/pull/([0-9]{1,10})/?$`);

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
 * The owner and repository of a `https://github.com/<owner>/<repo>` URL — a
 * Project's `repo.url` — or null when the URL is not one (a local git remote,
 * another host). An epic run reads its issues from GitHub through this
 * repository (ticket 33).
 */
export function parseGitHubRepo(url: string): { owner: string; repo: string } | null {
  return parseGitHubRepoUrl(url);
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

/** What a `watch` call's `ref` came to: the resource, or why it cannot be read. */
export type WatchReferenceParse = { ok: true; reference: WatchReference } | { ok: false; reason: string };

/**
 * Read the reference of a `watch` call (ticket 31): the resource a call names,
 * as `kind` says it (`pr` or `issue`). The whole `ref` (trimmed) must be one of
 *
 * - `https://github.com/<owner>/<repo>/pull/<n>` for a pull request, or
 *   `…/issues/<n>` for an issue;
 * - `<owner>/<repo>#<n>`;
 * - `#<n>`, which needs the Session's Project to name the owner and repo.
 *
 * A URL of the other kind is refused by name, so "watch the pull request
 * `…/issues/7`" is a correction and not a silent issue watch.
 */
export function parseWatchReference(
  kind: "pr" | "issue",
  ref: string,
  options: { repo?: { url: string } | null } = {},
): WatchReferenceParse {
  const text = ref.trim();
  if (text === "") return { ok: false, reason: "`ref` must name the pull request or issue to watch." };
  if (text.length > 500) return { ok: false, reason: "`ref` is too long to be a pull request or issue reference." };
  if (text.includes("\n")) {
    return { ok: false, reason: "`ref` must be the reference alone, with no other text around it." };
  }
  const pull = PULL_URL_PATTERN.exec(text);
  const issue = ISSUE_URL_PATTERN.exec(text);
  if (pull !== null || issue !== null) {
    const match = (pull ?? issue) as RegExpExecArray;
    const foundKind: "pr" | "issue" = pull !== null ? "pr" : "issue";
    if (foundKind !== kind) {
      return {
        ok: false,
        reason:
          `\`${text}\` is ${foundKind === "pr" ? "a pull request" : "an issue"}, but \`github\` says \`${kind}\`. ` +
          `Name \`github: "${foundKind}"\` to watch it.`,
      };
    }
    const owner = match[1] as string;
    const repo = match[2] as string;
    const number = Number.parseInt(match[3] as string, 10);
    if (!Number.isFinite(number) || number <= 0) {
      return { ok: false, reason: `\`${text}\` does not name a number a pull request or issue can have.` };
    }
    return {
      ok: true,
      reference: {
        kind,
        owner,
        repo,
        number,
        url: kind === "pr" ? pullUrlOf(owner, repo, number) : issueUrlOf(owner, repo, number),
      },
    };
  }
  const shorthand = SHORTHAND_PATTERN.exec(text);
  if (shorthand !== null) {
    const owner = shorthand[1] as string;
    const repo = shorthand[2] as string;
    const number = Number.parseInt(shorthand[3] as string, 10);
    if (!Number.isFinite(number) || number <= 0) {
      return { ok: false, reason: `\`${text}\` does not name a number a pull request or issue can have.` };
    }
    return {
      ok: true,
      reference: {
        kind,
        owner,
        repo,
        number,
        url: kind === "pr" ? pullUrlOf(owner, repo, number) : issueUrlOf(owner, repo, number),
      },
    };
  }
  const bare = BARE_PATTERN.exec(text);
  if (bare !== null) {
    const parsed = parseGitHubRepoUrl(options.repo?.url ?? "");
    if (parsed === null) {
      return {
        ok: false,
        reason:
          `\`${text}\` names no repository, and this Session has no Project with a GitHub repository to read it ` +
          "from: give the whole URL (`https://github.com/<owner>/<repo>/pull/<n>`), or `<owner>/<repo>#<n>`.",
      };
    }
    const number = Number.parseInt(bare[1] as string, 10);
    if (!Number.isFinite(number) || number <= 0) {
      return { ok: false, reason: `\`${text}\` does not name a number a pull request or issue can have.` };
    }
    return {
      ok: true,
      reference: {
        kind,
        owner: parsed.owner,
        repo: parsed.repo,
        number,
        url: kind === "pr" ? pullUrlOf(parsed.owner, parsed.repo, number) : issueUrlOf(parsed.owner, parsed.repo, number),
      },
    };
  }
  return {
    ok: false,
    reason:
      `\`${text}\` is not a ${kind === "pr" ? "pull request" : "issue"} reference: give the whole URL ` +
      `(https://github.com/<owner>/<repo>/${kind === "pr" ? "pull" : "issues"}/<number>), <owner>/<repo>#<number> or, ` +
      "inside a Project, #<number>.",
  };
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
