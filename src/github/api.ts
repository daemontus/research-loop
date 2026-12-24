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
 * It reads issues and pull requests, their comments, reviews and CI (check runs
 * and commit statuses), what is new in a whole repository since a time, the
 * dependency graph (`listIssues`, `listBlockedBy`) and who a token belongs to.
 * The one write is a comment.
 *
 * **Lists are complete.** A list follows the `Link: rel="next"` header until it
 * ends (or `MAX_LIST_PAGES`), so the 101st comment is read like the first.
 *
 * **Conditional requests.** A read with `conditional: true` sends the `ETag` of
 * the last answer to the same URL; GitHub's `304 Not Modified` costs nothing of
 * the primary rate limit and is answered from memory.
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

/** The most pages one list reads (100 entries each). */
export const MAX_LIST_PAGES = 30;

/** How many answers the client keeps for conditional requests. */
const MAX_CACHED_ANSWERS = 400;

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

/** An issue with its times: what tells a newly opened one from an edited one. */
export interface GitHubDatedIssue extends GitHubIssue {
  createdAt: string | null;
  updatedAt: string | null;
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
  /** When it was closed, merged or not (ISO), or null. */
  closedAt: string | null;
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
  /** The issue or pull request the comment is on, as the answer names it (null when it does not). */
  number: number | null;
  /** Whether that is a pull request or an issue (null when the answer does not say). */
  resourceKind: "issue" | "pr" | null;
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

/** One check run of a commit (ticket 31). */
export interface GitHubCheckRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  url: string;
}

/** One commit status: what CI outside GitHub Actions and Checks reports with. */
export interface GitHubCommitStatus {
  id: number;
  /** What reported it, e.g. `ci/circleci: build`. */
  context: string;
  /** `pending`, `success`, `failure` or `error`. */
  state: string;
  description: string;
  url: string;
}

/** Who a token belongs to, and the scopes GitHub says it has (null for a token without scopes). */
export interface GitHubTokenOwner {
  login: string;
  scopes: string[] | null;
}

/** A repository as the authenticated user sees it. */
export interface GitHubRepository {
  owner: string;
  repo: string;
  private: boolean;
  /** `permissions.push`; null when the answer does not carry it. */
  push: boolean | null;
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

/** What a series of requests cost: the poller spreads its budget over these numbers. */
export class RequestMeter {
  /** Requests sent. */
  requests = 0;
  /** Requests that count against the primary rate limit (every one but a `304`). */
  charged = 0;
  /** The tightest budget an answer carried. */
  rateLimit: GitHubRateLimit | null = null;

  record(status: number, rateLimit: GitHubRateLimit | null): void {
    this.requests += 1;
    if (status !== 304) this.charged += 1;
    if (rateLimit === null || rateLimit.remaining === null) return;
    const lowest = this.rateLimit?.remaining ?? null;
    if (lowest === null || rateLimit.remaining <= lowest) this.rateLimit = rateLimit;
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
  /** Send the last answer's `ETag` and reuse that answer on a `304`. */
  conditional?: boolean;
  /** Where the request is counted. */
  meter?: RequestMeter;
}

/** One answer, with the rate-limit headers that came with it. */
interface GitHubAnswer {
  data: unknown;
  rateLimit: GitHubRateLimit | null;
  /** The URL of the list's next page, when there is one. */
  next: string | null;
  scopes: string[] | null;
}

/** An answer kept for conditional requests. */
interface CachedAnswer {
  etag: string;
  data: unknown;
  next: string | null;
}

/** The `rel="next"` URL of a `Link` header, or null. */
function nextPageOf(header: string | null): string | null {
  if (header === null) return null;
  for (const part of header.split(",")) {
    const match = /<([^>]+)>\s*;(.*)/.exec(part);
    if (match !== null && /\brel="?next"?/.test(match[2] as string)) return match[1] as string;
  }
  return null;
}

/** The path of a repository's API. */
function repoPath(owner: string, repo: string): string {
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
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
  /** The answers kept for conditional requests, least recently used first. */
  #cache = new Map<string, CachedAnswer>();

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
  ): Promise<GitHubIssue & { closedAt: string | null }> {
    const path = `${repoPath(owner, repo)}/issues/${number}`;
    const body = asRecord(await this.#get(path, options), path);
    const issue = issueOf({ ...body, number: body.number ?? number }, owner, repo);
    if (issue === null) {
      throw new GitHubApiError(200, `the GitHub API answer for ${path} is not an issue`, JSON.stringify(body).slice(0, 500));
    }
    return { ...issue, number, closedAt: isoOrNull(body.closed_at) };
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
    const path = `${repoPath(owner, repo)}/issues`;
    const labels = options.labels ?? [];
    const query: Record<string, string | number | boolean | undefined> = {
      state: options.state ?? "open",
      per_page: 100,
      ...(labels.length === 0 ? {} : { labels: labels.join(",") }),
    };
    const data = await this.#list(path, { ...options, query });
    return issueListOf(data, owner, repo, { requireLabels: labels });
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
      `${repoPath(owner, repo)}/issues/${number}/dependencies/blocked_by`;
    const data = await this.#list(path, options);
    return issueListOf(data, owner, repo, { requireLabels: [] });
  }

  /**
   * The issues of a repository updated at or after `since`, oldest update
   * first, whatever their state. Pull requests are left out.
   */
  async listIssuesSince(
    owner: string,
    repo: string,
    since: string,
    options: GitHubRequestOptions = {},
  ): Promise<GitHubDatedIssue[]> {
    const query = { state: "all", since, sort: "updated", direction: "asc", per_page: 100 };
    const out: GitHubDatedIssue[] = [];
    for (const raw of await this.#list(`${repoPath(owner, repo)}/issues`, { ...options, query })) {
      const record = recordOf(raw);
      if (record.pull_request !== undefined) continue;
      const issue = issueOf(record, owner, repo);
      if (issue === null) continue;
      out.push({ ...issue, createdAt: isoOrNull(record.created_at), updatedAt: isoOrNull(record.updated_at) });
    }
    return out;
  }

  /** One pull request (ticket 31). A 404 or an unusable answer is a `GitHubApiError`. */
  async getPull(
    owner: string,
    repo: string,
    number: number,
    options: GitHubRequestOptions = {},
  ): Promise<GitHubPull> {
    const path = `${repoPath(owner, repo)}/pulls/${number}`;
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
      mergedAt: isoOrNull(body.merged_at),
      closedAt: isoOrNull(body.closed_at),
      draft: body.draft === true,
      headSha: stringOr(head.sha, ""),
      headRef: stringOr(head.ref, ""),
      baseRef: stringOr(base.ref, ""),
      author: loginOf(body.user),
      url: stringOr(body.html_url, pullUrlOf(owner, repo, number)),
    };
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
    const path = `${repoPath(owner, repo)}/issues/${number}/comments`;
    const data = await this.#request("POST", path, { ...options, body: { body } });
    const parsed = commentsOf(Array.isArray(data.data) ? data.data : [data.data]);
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
    return commentsOf(await this.#list(`${repoPath(owner, repo)}/issues/${number}/comments`, options));
  }

  /** The inline review comments of a pull request (ticket 31). */
  async listReviewComments(
    owner: string,
    repo: string,
    number: number,
    options: GitHubRequestOptions = {},
  ): Promise<GitHubComment[]> {
    return commentsOf(await this.#list(`${repoPath(owner, repo)}/pulls/${number}/comments`, options));
  }

  /** The conversation comments of a whole repository updated at or after `since`, oldest update first. */
  async listIssueCommentsSince(
    owner: string,
    repo: string,
    since: string,
    options: GitHubRequestOptions = {},
  ): Promise<GitHubComment[]> {
    const query = { since, sort: "updated", direction: "asc", per_page: 100 };
    return commentsOf(await this.#list(`${repoPath(owner, repo)}/issues/comments`, { ...options, query }));
  }

  /** The inline review comments of a whole repository updated at or after `since`, oldest update first. */
  async listReviewCommentsSince(
    owner: string,
    repo: string,
    since: string,
    options: GitHubRequestOptions = {},
  ): Promise<GitHubComment[]> {
    const query = { since, sort: "updated", direction: "asc", per_page: 100 };
    return commentsOf(await this.#list(`${repoPath(owner, repo)}/pulls/comments`, { ...options, query }));
  }

  /** The reviews of a pull request (ticket 31). */
  async listReviews(
    owner: string,
    repo: string,
    number: number,
    options: GitHubRequestOptions = {},
  ): Promise<GitHubReview[]> {
    const data = await this.#list(`${repoPath(owner, repo)}/pulls/${number}/reviews`, options);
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

  /** The check runs of one commit: the latest of each. */
  async listCheckRuns(
    owner: string,
    repo: string,
    ref: string,
    options: GitHubRequestOptions = {},
  ): Promise<GitHubCheckRun[]> {
    const path = `${repoPath(owner, repo)}/commits/${encodeURIComponent(ref)}/check-runs`;
    const runs: GitHubCheckRun[] = [];
    for (const raw of await this.#list(path, options, "check_runs")) {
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
    return runs;
  }

  /**
   * The commit statuses of one commit: the latest of each context. The answer's
   * own overall `state` is not read: it is `pending` when there is no status.
   */
  async listCommitStatuses(
    owner: string,
    repo: string,
    ref: string,
    options: GitHubRequestOptions = {},
  ): Promise<GitHubCommitStatus[]> {
    const path = `${repoPath(owner, repo)}/commits/${encodeURIComponent(ref)}/status`;
    const statuses: GitHubCommitStatus[] = [];
    for (const raw of await this.#list(path, options, "statuses")) {
      if (typeof raw !== "object" || raw === null) continue;
      const entry = raw as Record<string, unknown>;
      statuses.push({
        id: Number(entry.id ?? 0),
        context: stringOr(entry.context, ""),
        state: stringOr(entry.state, "pending"),
        description: stringOr(entry.description, ""),
        url: stringOr(entry.target_url, ""),
      });
    }
    return statuses;
  }

  /** Who the token belongs to. */
  async getTokenOwner(options: GitHubRequestOptions = {}): Promise<GitHubTokenOwner> {
    const answer = await this.#request("GET", "/user", options);
    return { login: loginOf(answer.data), scopes: answer.scopes };
  }

  /** One repository, with what the authenticated user may do in it. */
  async getRepository(owner: string, repo: string, options: GitHubRequestOptions = {}): Promise<GitHubRepository> {
    const path = repoPath(owner, repo);
    const body = asRecord(await this.#get(path, options), path);
    const permissions = recordOf(body.permissions);
    return {
      owner,
      repo,
      private: body.private === true,
      push: typeof permissions.push === "boolean" ? permissions.push : null,
    };
  }

  /**
   * Every entry of a list, page after page. `field` names the array inside the
   * answer when the answer is an object (`check_runs`, `statuses`).
   */
  async #list(path: string, options: GitHubRequestOptions = {}, field: string | null = null): Promise<unknown[]> {
    const out: unknown[] = [];
    let target: string | null = path;
    let query: GitHubRequestOptions["query"] = options.query ?? { per_page: 100 };
    for (let page = 0; target !== null && page < MAX_LIST_PAGES; page += 1) {
      const answer: GitHubAnswer = await this.#request("GET", target, { ...options, query });
      const entries = field === null ? answer.data : recordOf(answer.data)[field];
      if (!Array.isArray(entries)) {
        throw new GitHubApiError(
          200,
          `the GitHub API answer for ${path} is not a list`,
          JSON.stringify(answer.data).slice(0, 500),
        );
      }
      out.push(...entries);
      target = answer.next;
      // The next page's URL carries the query already.
      query = undefined;
    }
    if (target !== null) this.#log(`github: ${path} has more than ${MAX_LIST_PAGES} pages; the rest is not read`);
    return out;
  }

  /** One GET request to a path, returning the parsed JSON (`GitHubApiError` for any failure). */
  async #get(path: string, options: GitHubRequestOptions = {}): Promise<unknown> {
    return (await this.#request("GET", path, options)).data;
  }

  /**
   * One request. A non-2xx answer is a `GitHubApiError` carrying the status
   * and the rate-limit headers; the token is never part of a message or a log
   * line. `path` is a path of the API, or the whole URL of a list's next page.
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
    const url = path.startsWith("/") ? `${this.baseUrl}${path}${query}` : path;
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": "pat-a-mat",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (token !== null && token !== "") headers.Authorization = `Bearer ${token}`;
    // One token's answer is never another's: the key holds both.
    const cacheKey = options.conditional === true && method === "GET" ? `${token ?? ""}\n${url}` : null;
    const cached = cacheKey === null ? undefined : this.#cache.get(cacheKey);
    if (cached !== undefined) headers["If-None-Match"] = cached.etag;
    let payload: string | undefined;
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(options.body);
    }
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    const combined = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
    // A conditional request is one of the poller's: logged below, and only when it brought something.
    if (cacheKey === null) this.#log(`github: ${method} ${url}${token === null ? " (no token)" : ""}`);
    let response: Response;
    try {
      response = await this.#fetch(url, {
        method,
        headers,
        signal: combined,
        ...(payload === undefined ? {} : { body: payload }),
      });
    } catch (error) {
      options.meter?.record(0, null);
      throw new GitHubApiError(0, `the GitHub API request ${method} ${url} failed: ${errorMessage(error)}`);
    }
    const rateLimit = rateLimitOf(response.headers);
    this.#lastRateLimit = rateLimit;
    options.meter?.record(response.status, rateLimit);
    const scopeHeader = response.headers.get("x-oauth-scopes");
    const scopes = scopeHeader === null ? null : scopeHeader.split(",").map((scope) => scope.trim()).filter((scope) => scope !== "");
    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      throw new GitHubApiError(0, `the GitHub API answer for ${method} ${url} broke off: ${errorMessage(error)}`);
    }
    if (cacheKey !== null && response.status !== 304) this.#log(`github: ${method} ${url} -> ${response.status}`);
    if (response.status === 304 && cached !== undefined && cacheKey !== null) {
      this.#remember(cacheKey, cached);
      return { data: cached.data, rateLimit, next: cached.next, scopes };
    }
    if (!response.ok) {
      throw new GitHubApiError(
        response.status,
        `the GitHub API answered ${response.status} for ${method} ${path}`,
        text.slice(0, 500),
        rateLimit,
      );
    }
    try {
      const data = JSON.parse(text) as unknown;
      // A next page on another host would be sent the token: it is not followed.
      const link = nextPageOf(response.headers.get("link"));
      const next = link !== null && link.startsWith(`${this.baseUrl}/`) ? link : null;
      const etag = response.headers.get("etag");
      if (cacheKey !== null) {
        if (etag !== null && etag !== "") this.#remember(cacheKey, { etag, data, next });
        else this.#cache.delete(cacheKey);
      }
      return { data, rateLimit, next, scopes };
    } catch (error) {
      throw new GitHubApiError(
        response.status,
        `the GitHub API answer for ${path} is not JSON: ${errorMessage(error)}`,
        "",
        rateLimit,
      );
    }
  }

  /** Keep one answer for the next conditional request, dropping the least recently used one. */
  #remember(key: string, answer: CachedAnswer): void {
    this.#cache.delete(key);
    this.#cache.set(key, answer);
    if (this.#cache.size <= MAX_CACHED_ANSWERS) return;
    const oldest = this.#cache.keys().next().value;
    if (oldest !== undefined) this.#cache.delete(oldest);
  }
}

function recordOf(raw: unknown): Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === "string" && value !== "" ? value : fallback;
}

function isoOrNull(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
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
  raw: readonly unknown[],
  owner: string,
  repo: string,
  options: { requireLabels: readonly string[] },
): GitHubIssue[] {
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

/** The issue or pull request a comment is on: its number and kind, from the URLs the answer carries. */
function commentResourceOf(record: Record<string, unknown>): { number: number | null; resourceKind: "issue" | "pr" | null } {
  const html = /\/(issues|pull)\/(\d+)(?:#|$)/.exec(stringOr(record.html_url, ""));
  const api = /\/(?:issues|pulls)\/(\d+)$/.exec(stringOr(record.issue_url, stringOr(record.pull_request_url, "")));
  const number = api?.[1] ?? html?.[2] ?? null;
  const resourceKind =
    html !== null ? (html[1] === "pull" ? "pr" : "issue") : typeof record.pull_request_url === "string" ? "pr" : null;
  return { number: number === null ? null : Number.parseInt(number, 10), resourceKind };
}

function commentsOf(raw: readonly unknown[]): GitHubComment[] {
  const out: GitHubComment[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    out.push({
      id: Number(record.id ?? 0),
      author: loginOf(record.user),
      body: typeof record.body === "string" ? record.body : "",
      createdAt: isoOrNull(record.created_at),
      updatedAt: isoOrNull(record.updated_at),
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
      ...commentResourceOf(record),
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
