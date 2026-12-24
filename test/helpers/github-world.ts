/**
 * A small GitHub in memory, for the poller's tests: issues, pull requests,
 * comments, reviews, check runs and commit statuses behind a scripted `fetch`.
 *
 * It answers the way GitHub does where the poller depends on it: lists come in
 * pages with a `Link` header, repository lists take `since` and are sorted by
 * update, every answer has an `ETag` and a repeated one is a `304` that costs
 * nothing of the budget. Ids are of the size and order GitHub's are: a
 * conversation comment's id is far above an inline comment's of the same day.
 */
import crypto from "node:crypto";

export interface WorldComment {
  id: number;
  number: number;
  kind: "issue" | "pr";
  author: string;
  body: string;
  createdAt: string;
  updatedAt: string;
  inline: { path: string; line: number; reviewId: number; inReplyToId: number | null } | null;
}

export interface WorldReview {
  id: number;
  number: number;
  author: string;
  state: string;
  body: string;
  submittedAt: string | null;
}

export interface WorldRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
}

export interface WorldStatus {
  id: number;
  context: string;
  state: string;
}

export interface WorldIssue {
  number: number;
  kind: "issue" | "pr";
  title: string;
  body: string;
  author: string;
  state: "open" | "closed";
  merged: boolean;
  closedAt: string | null;
  draft: boolean;
  headSha: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorldRequest {
  path: string;
  query: URLSearchParams;
  authorization: string | null;
  status: number;
}

/** What a request is answered with instead of the world's own answer. */
export interface WorldFailure {
  status: number;
  headers?: Record<string, string>;
  message?: string;
}

const OWNER = "Example";
const REPO = "Project";

export class GitHubWorld {
  now = Date.parse("2026-02-01T10:00:00Z");
  readonly requests: WorldRequest[] = [];
  readonly issues = new Map<number, WorldIssue>();
  comments: WorldComment[] = [];
  reviews: WorldReview[] = [];
  runs = new Map<string, WorldRun[]>();
  statuses = new Map<string, WorldStatus[]>();
  /** The first entry whose pattern matches the path (and token) answers instead. */
  failures: Array<{ path: RegExp; token?: string; failure: WorldFailure }> = [];
  /** Runs before a request is answered: what happens on GitHub in between two of the poller's requests. */
  before: ((path: string) => void) | null = null;
  limit = 5000;
  remaining = 5000;
  resetAt = this.now + 3600_000;
  #commentId = 8_012_959_272;
  #inlineId = 5_039_766_404;
  #reviewId = 6_470_248_212;
  #runId = 91_000_000_001;

  iso(offsetMs = 0): string {
    return `${new Date(this.now + offsetMs).toISOString().slice(0, 19)}Z`;
  }

  advance(ms: number): void {
    this.now += ms;
  }

  issue(number: number, fields: Partial<WorldIssue> = {}): WorldIssue {
    const issue: WorldIssue = {
      number,
      kind: "issue",
      title: `Number ${String(number)}`,
      body: "",
      author: "alice",
      state: "open",
      merged: false,
      closedAt: null,
      draft: false,
      headSha: "a".repeat(40),
      createdAt: this.iso(),
      updatedAt: this.iso(),
      ...fields,
    };
    this.issues.set(number, issue);
    return issue;
  }

  pull(number: number, fields: Partial<WorldIssue> = {}): WorldIssue {
    return this.issue(number, { kind: "pr", author: "pat-a-mat-bot", ...fields });
  }

  close(number: number, merged = false): void {
    const issue = this.issues.get(number) as WorldIssue;
    Object.assign(issue, { state: "closed", merged, closedAt: this.iso(), updatedAt: this.iso() });
  }

  comment(number: number, author: string, body: string): WorldComment {
    this.#commentId += 7;
    const kind = this.issues.get(number)?.kind ?? "issue";
    const comment = { id: this.#commentId, number, kind, author, body, createdAt: this.iso(), updatedAt: this.iso(), inline: null };
    this.comments.push(comment);
    return comment;
  }

  /** Submit a review with inline comments, all at once, as GitHub shows it. */
  review(
    number: number,
    author: string,
    fields: { state?: string; body?: string; inline?: Array<{ path: string; line: number; body: string; inReplyToId?: number }>; id?: number },
  ): { review: WorldReview; inline: WorldComment[] } {
    this.#reviewId += 3;
    const review: WorldReview = {
      id: fields.id ?? this.#reviewId,
      number,
      author,
      state: fields.state ?? "COMMENTED",
      body: fields.body ?? "",
      submittedAt: this.iso(),
    };
    this.reviews.push(review);
    const inline = (fields.inline ?? []).map((entry): WorldComment => {
      this.#inlineId += 5;
      const comment: WorldComment = {
        id: this.#inlineId,
        number,
        kind: "pr",
        author,
        body: entry.body,
        createdAt: this.iso(),
        updatedAt: this.iso(),
        inline: { path: entry.path, line: entry.line, reviewId: review.id, inReplyToId: entry.inReplyToId ?? null },
      };
      this.comments.push(comment);
      return comment;
    });
    return { review, inline };
  }

  /** Set the check runs of a commit. A run named again gets a new id, as a re-run does. */
  checks(sha: string, runs: Record<string, string | null>, options: { rerun?: boolean } = {}): void {
    const before = this.runs.get(sha) ?? [];
    this.runs.set(
      sha,
      Object.entries(runs).map(([name, conclusion]) => {
        const existing = before.find((run) => run.name === name);
        if (existing === undefined || options.rerun === true) this.#runId += 11;
        const id = existing === undefined || options.rerun === true ? this.#runId : existing.id;
        return { id, name, status: conclusion === null ? "in_progress" : "completed", conclusion };
      }),
    );
  }

  /** How many requests a path has seen. */
  count(pattern: RegExp): number {
    return this.requests.filter((request) => pattern.test(request.path)).length;
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const headers = new Headers(init?.headers);
    const authorization = headers.get("authorization");
    if (init?.signal?.aborted === true) throw new Error("aborted");
    this.before?.(url.pathname);
    const send = (status: number, body: unknown, extra: Record<string, string> = {}): Response => {
      this.requests.push({ path: url.pathname, query: url.searchParams, authorization, status });
      if (status !== 304) this.remaining -= 1;
      return new Response(status === 304 ? null : JSON.stringify(body), {
        status,
        headers: {
          "Content-Type": "application/json",
          "x-ratelimit-limit": String(this.limit),
          "x-ratelimit-remaining": String(this.remaining),
          "x-ratelimit-reset": String(Math.floor(this.resetAt / 1000)),
          ...extra,
        },
      });
    };
    const injected = this.failures.find(
      (entry) => entry.path.test(url.pathname) && (entry.token === undefined || authorization === `Bearer ${entry.token}`),
    );
    if (injected !== undefined) {
      const { status, headers: extra, message } = injected.failure;
      return send(status, { message: message ?? "asked to fail" }, extra);
    }
    const answer = this.#answer(url);
    if (answer === null) return send(404, { message: "Not Found" });
    const { body, next } = answer;
    const etag = `W/"${crypto.createHash("sha256").update(JSON.stringify(body) + (next ?? "")).digest("hex")}"`;
    const extra: Record<string, string> = { etag, ...(next === null ? {} : { link: `<${next}>; rel="next", <${next}>; rel="last"` }) };
    if (headers.get("if-none-match") === etag) return send(304, null, extra);
    return send(200, body, extra);
  };

  /** One page of a list, and the URL of the next. */
  #page(url: URL, entries: unknown[], field?: string): { body: unknown; next: string | null } {
    const size = Number(url.searchParams.get("per_page") ?? "30");
    const page = Number(url.searchParams.get("page") ?? "1");
    const slice = entries.slice((page - 1) * size, page * size);
    let next: string | null = null;
    if (page * size < entries.length) {
      const target = new URL(url.href);
      target.searchParams.set("page", String(page + 1));
      next = target.href;
    }
    return { body: field === undefined ? slice : { total_count: entries.length, [field]: slice }, next };
  }

  #answer(url: URL): { body: unknown; next: string | null } | null {
    if (url.pathname === "/user") return { body: { login: "pat-a-mat-bot" }, next: null };
    const parts = url.pathname.split("/").slice(1).map(decodeURIComponent);
    if (parts[0] !== "repos") return null;
    // GitHub's names are case-insensitive, and its answers use its own spelling.
    if (parts[1]?.toLowerCase() !== OWNER.toLowerCase() || parts[2]?.toLowerCase() !== REPO.toLowerCase()) return null;
    const rest = parts.slice(3).join("/");
    const since = url.searchParams.get("since");
    const recent = <T extends { updatedAt: string }>(entries: T[]): T[] =>
      entries
        .filter((entry) => since === null || entry.updatedAt >= since)
        .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    let match: RegExpExecArray | null;
    if (rest === "issues") return this.#page(url, recent([...this.issues.values()]).map((issue) => this.#issueJson(issue)));
    if (rest === "issues/comments") {
      return this.#page(url, recent(this.comments.filter((entry) => entry.inline === null)).map((entry) => this.#commentJson(entry)));
    }
    if (rest === "pulls/comments") {
      return this.#page(url, recent(this.comments.filter((entry) => entry.inline !== null)).map((entry) => this.#commentJson(entry)));
    }
    if ((match = /^issues\/(\d+)$/.exec(rest)) !== null) {
      const issue = this.issues.get(Number(match[1]));
      return issue === undefined ? null : { body: this.#issueJson(issue), next: null };
    }
    if ((match = /^pulls\/(\d+)$/.exec(rest)) !== null) {
      const issue = this.issues.get(Number(match[1]));
      return issue?.kind !== "pr" ? null : { body: this.#issueJson(issue), next: null };
    }
    if ((match = /^(issues|pulls)\/(\d+)\/comments$/.exec(rest)) !== null) {
      const inline = match[1] === "pulls";
      const number = Number(match[2]);
      const entries = this.comments.filter((entry) => entry.number === number && (entry.inline !== null) === inline);
      return this.#page(url, entries.map((entry) => this.#commentJson(entry)));
    }
    if ((match = /^pulls\/(\d+)\/reviews$/.exec(rest)) !== null) {
      const number = Number(match[1]);
      return this.#page(
        url,
        this.reviews
          .filter((entry) => entry.number === number)
          .map((entry) => ({
            id: entry.id,
            user: { login: entry.author },
            state: entry.state,
            body: entry.body,
            submitted_at: entry.submittedAt,
            html_url: `https://github.com/${OWNER}/${REPO}/pull/${String(number)}#pullrequestreview-${String(entry.id)}`,
          })),
      );
    }
    if ((match = /^commits\/([^/]+)\/check-runs$/.exec(rest)) !== null) {
      const runs = this.runs.get(match[1] as string) ?? [];
      return this.#page(
        url,
        runs.map((run) => ({ ...run, html_url: `https://github.com/${OWNER}/${REPO}/runs/${String(run.id)}` })),
        "check_runs",
      );
    }
    if ((match = /^commits\/([^/]+)\/status$/.exec(rest)) !== null) {
      const statuses = this.statuses.get(match[1] as string) ?? [];
      return this.#page(
        url,
        statuses.map((status) => ({ ...status, target_url: `https://ci.example.com/${String(status.id)}` })),
        "statuses",
      );
    }
    return null;
  }

  #urlOf(entry: { number: number; kind: "issue" | "pr" }): string {
    return `https://github.com/${OWNER}/${REPO}/${entry.kind === "pr" ? "pull" : "issues"}/${String(entry.number)}`;
  }

  #issueJson(issue: WorldIssue): Record<string, unknown> {
    return {
      number: issue.number,
      title: issue.title,
      body: issue.body,
      state: issue.state,
      user: { login: issue.author },
      labels: [],
      created_at: issue.createdAt,
      updated_at: issue.updatedAt,
      closed_at: issue.closedAt,
      html_url: this.#urlOf(issue),
      ...(issue.kind === "issue"
        ? {}
        : {
            pull_request: {},
            merged: issue.merged,
            merged_at: issue.merged ? issue.closedAt : null,
            draft: issue.draft,
            head: { sha: issue.headSha, ref: "feature" },
            base: { ref: "main" },
          }),
    };
  }

  #commentJson(comment: WorldComment): Record<string, unknown> {
    const api = `https://api.github.com/repos/${OWNER}/${REPO}`;
    const common = {
      id: comment.id,
      user: { login: comment.author },
      body: comment.body,
      created_at: comment.createdAt,
      updated_at: comment.updatedAt,
    };
    if (comment.inline === null) {
      return {
        ...common,
        html_url: `${this.#urlOf(comment)}#issuecomment-${String(comment.id)}`,
        issue_url: `${api}/issues/${String(comment.number)}`,
      };
    }
    return {
      ...common,
      html_url: `${this.#urlOf(comment)}#discussion_r${String(comment.id)}`,
      pull_request_url: `${api}/pulls/${String(comment.number)}`,
      pull_request_review_id: comment.inline.reviewId,
      path: comment.inline.path,
      line: comment.inline.line,
      ...(comment.inline.inReplyToId === null ? {} : { in_reply_to_id: comment.inline.inReplyToId }),
    };
  }
}
