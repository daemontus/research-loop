/**
 * What is new on GitHub since the last look: pure functions from a **cursor**
 * (what was reported already) and a **snapshot** (what GitHub says now) to the
 * changes and the next cursor. No request, no clock, no store.
 *
 * - `diffResource` compares one bound pull request or issue, `baselineOf` makes
 *   the cursor a Binding starts from;
 * - `diffRepository` compares a whole repository's recent comments and issues,
 *   for mentions, and `newRepositoryCursor` starts one.
 *
 * The caller stores the next cursor only after every change was recorded, so a
 * failure in between repeats changes and never drops one; the ids in here are
 * what makes a repeated change harmless.
 *
 * **Ids are remembered, not compared.** Conversation comments, inline comments
 * and reviews are numbered separately, and a review that was started early and
 * submitted late has a lower id than one submitted before it. So a cursor holds
 * the ids it has seen instead of the highest one.
 */
import crypto from "node:crypto";

import type { BindingState } from "../schema.ts";
import type { GitHubCheckRun, GitHubComment, GitHubCommitStatus, GitHubDatedIssue, GitHubReview } from "./api.ts";
import type {
  BindingGitHubEvent,
  CiResult,
  FailedCheck,
  InlineComment,
  MentionGitHubEvent,
} from "./event-source.ts";
import { mentionsBot } from "./mention.ts";

// -- One bound pull request or issue -----------------------------------------

/** What CI says about a pull request's head commit. */
export interface CiSnapshot {
  headSha: string;
  checkRuns: readonly GitHubCheckRun[];
  statuses: readonly GitHubCommitStatus[];
  /** What the token may not read (`check runs`, `commit statuses`). */
  unreadable: readonly string[];
}

/** One pull request or issue as GitHub reported it. */
export interface ResourceSnapshot {
  state: BindingState;
  /** When it was merged or closed (ISO), when GitHub says. */
  finishedAt: string | null;
  /** True while a pull request is a draft (always false for an issue). */
  draft: boolean;
  title: string;
  comments: readonly GitHubComment[];
  /** Empty for an issue. */
  reviewComments: readonly GitHubComment[];
  reviews: readonly GitHubReview[];
  /** Null for an issue, and for a pull request that is not open any more. */
  ci: CiSnapshot | null;
}

/** What was reported about the CI of one head commit. */
export interface CiCursor {
  headSha: string;
  /** The key of the last finished result that was reported. */
  reported: string | null;
  /** The ids of the failures that were reported. */
  failing: string[];
  /** A failure was reported while others were still running; the next one waits until they finish. */
  early: boolean;
  /** A success seen once. It is reported when the next look sees the same. */
  candidate: string | null;
}

/** What was reported about one bound pull request or issue. */
export interface BindingCursor {
  state: BindingState;
  comments: number[];
  reviewComments: number[];
  reviews: number[];
  /** Inline comments whose review was not visible yet: held back for one look. */
  held: number[];
  ci: CiCursor | null;
}

/** One change of a bound resource: an event without the Binding it belongs to. */
export type ResourceChange = Omit<
  BindingGitHubEvent,
  "bindingId" | "sessionId" | "agent" | "owner" | "repo" | "number" | "url"
>;

const NO_DETAIL = { body: null, reviewState: null, ciStatus: null, ciConclusion: null };

/** An inline comment as an event carries it. */
export function inlineOf(comment: GitHubComment): InlineComment {
  return {
    id: comment.id,
    path: comment.path,
    line: comment.line,
    inReplyToId: comment.inReplyToId,
    url: comment.url,
    body: comment.body,
  };
}

function actorOf(login: string): string | null {
  return login === "" ? null : login;
}

function inlineChange(comment: GitHubComment): ResourceChange {
  return {
    ...NO_DETAIL,
    kind: "review_comment",
    id: `review_comment:${String(comment.id)}`,
    actor: actorOf(comment.author),
    body: comment.body,
    at: comment.createdAt,
    commentUrl: comment.url,
    inline: inlineOf(comment),
  };
}

/** The conclusions of a check run that did not pass. `neutral` and `skipped` passed. */
const FAILED_CONCLUSIONS: ReadonlySet<string> = new Set([
  "failure",
  "timed_out",
  "cancelled",
  "action_required",
  "startup_failure",
  "stale",
]);

/** The CI of one head commit, summed up over check runs and commit statuses. */
export interface CiSummary extends CiResult {
  /** `none`: nothing has reported; `pending`: something runs still; else what it came to. */
  state: "none" | "pending" | "success" | "failure";
  /** The ids of the failures: a re-run has a new id. */
  failingIds: string[];
  /** Changes whenever a run is added, re-run or finishes. */
  key: string;
}

function hashOf(parts: readonly string[]): string {
  return crypto.createHash("sha256").update([...parts].sort().join("\n")).digest("hex").slice(0, 12);
}

export function summariseCi(ci: CiSnapshot): CiSummary {
  const failing: FailedCheck[] = [];
  const failingIds: string[] = [];
  const parts: string[] = [];
  let pending = 0;
  for (const run of ci.checkRuns) {
    const id = `check:${String(run.id)}`;
    parts.push(`${id}:${run.status}:${run.conclusion ?? ""}`);
    if (run.status !== "completed") pending += 1;
    else if (run.conclusion !== null && FAILED_CONCLUSIONS.has(run.conclusion)) {
      failing.push({ name: run.name, conclusion: run.conclusion, url: run.url });
      failingIds.push(id);
    }
  }
  for (const status of ci.statuses) {
    const id = `status:${String(status.id)}`;
    parts.push(`${id}:${status.state}`);
    if (status.state === "pending") pending += 1;
    else if (status.state !== "success") {
      failing.push({ name: status.context, conclusion: status.state, url: status.url });
      failingIds.push(id);
    }
  }
  const total = ci.checkRuns.length + ci.statuses.length;
  return {
    headSha: ci.headSha,
    total,
    pending,
    failing,
    unreadable: [...ci.unreadable],
    state: total === 0 ? "none" : pending > 0 ? "pending" : failing.length > 0 ? "failure" : "success",
    failingIds,
    key: hashOf(parts),
  };
}

function ciChange(summary: CiSummary, conclusion: "success" | "failure", key: string): ResourceChange {
  const { headSha, total, pending, failing, unreadable } = summary;
  return {
    ...NO_DETAIL,
    kind: "ci",
    id: `ci:${headSha}:${conclusion}:${key}`,
    actor: null,
    ciStatus: pending > 0 ? "in_progress" : "completed",
    ciConclusion: conclusion,
    at: null,
    ci: { headSha, total, pending, failing, unreadable },
  };
}

/**
 * What to report about CI, and the next cursor.
 *
 * A **failure** is reported at once, even while other checks run; once they
 * have all finished it is reported again only when more of them failed. A
 * **success** has to be seen twice in a row: a commit's checks are registered
 * one after the other, and the first one may pass before the others exist. A
 * re-run has a new id, so its result is reported whatever the first one was.
 */
export function diffCi(
  cursor: CiCursor | null,
  snapshot: CiSnapshot,
): { cursor: CiCursor; changes: ResourceChange[] } {
  const summary = summariseCi(snapshot);
  const last: CiCursor =
    cursor !== null && cursor.headSha === summary.headSha
      ? cursor
      : { headSha: summary.headSha, reported: null, failing: [], early: false, candidate: null };
  const newFailure = summary.failingIds.some((id) => !last.failing.includes(id));
  switch (summary.state) {
    case "none":
      return { cursor: { ...last, candidate: null }, changes: [] };
    case "pending":
      if (newFailure && !last.early) {
        return {
          cursor: { ...last, failing: summary.failingIds, early: true, candidate: null },
          changes: [ciChange(summary, "failure", hashOf(summary.failingIds))],
        };
      }
      return { cursor: { ...last, early: last.early && summary.failingIds.length > 0, candidate: null }, changes: [] };
    case "failure":
      return {
        cursor: { ...last, reported: summary.key, failing: summary.failingIds, early: false, candidate: null },
        changes: newFailure ? [ciChange(summary, "failure", summary.key)] : [],
      };
    case "success":
      if (summary.key === last.reported) return { cursor: { ...last, candidate: null }, changes: [] };
      if (summary.key !== last.candidate) return { cursor: { ...last, early: false, candidate: summary.key }, changes: [] };
      return {
        cursor: { ...last, reported: summary.key, failing: [], early: false, candidate: null },
        changes: [ciChange(summary, "success", summary.key)],
      };
  }
}

/** The CI cursor of a Binding whose Agent was just told what CI says. */
function ciBaseline(snapshot: CiSnapshot): CiCursor {
  const summary = summariseCi(snapshot);
  return {
    headSha: summary.headSha,
    reported: summary.pending === 0 && summary.total > 0 ? summary.key : null,
    failing: summary.failingIds,
    early: summary.pending > 0 && summary.failingIds.length > 0,
    candidate: null,
  };
}

/**
 * The cursor a Binding starts from: everything on the resource now is known.
 * With `unreadAfter` (ISO), what was written after that time is **not** known
 * and is reported by the first poll — a Session started by a mention has to
 * hear about a comment that followed it.
 */
export function baselineOf(snapshot: ResourceSnapshot, options: { unreadAfter?: string | null } = {}): BindingCursor {
  const after = options.unreadAfter == null ? null : Date.parse(options.unreadAfter);
  const known = (at: string | null): boolean => after === null || at === null || !(Date.parse(at) > after);
  return {
    // A Binding is made to an open resource; one that is over already is finished by the caller.
    state: snapshot.state,
    comments: snapshot.comments.filter((entry) => known(entry.createdAt)).map((entry) => entry.id),
    reviewComments: snapshot.reviewComments.filter((entry) => known(entry.createdAt)).map((entry) => entry.id),
    reviews: snapshot.reviews
      .filter((entry) => entry.state !== "PENDING" && known(entry.submittedAt))
      .map((entry) => entry.id),
    held: [],
    ci: snapshot.ci === null ? null : ciBaseline(snapshot.ci),
  };
}

function union(before: readonly number[], added: Iterable<number>): number[] {
  return [...new Set([...before, ...added])];
}

/** What is new on one bound pull request or issue, in the order it is told: words, CI, then the end. */
export function diffResource(
  cursor: BindingCursor,
  snapshot: ResourceSnapshot,
): { cursor: BindingCursor; changes: ResourceChange[] } {
  const changes: ResourceChange[] = [];

  const seenComments = new Set(cursor.comments);
  for (const comment of snapshot.comments) {
    if (seenComments.has(comment.id)) continue;
    changes.push({
      ...NO_DETAIL,
      kind: "comment",
      id: `comment:${String(comment.id)}`,
      actor: actorOf(comment.author),
      body: comment.body,
      at: comment.createdAt,
      commentUrl: comment.url,
    });
  }

  const seenReviews = new Set(cursor.reviews);
  const seenInline = new Set(cursor.reviewComments);
  // A pending review is visible to its author only, and is not submitted yet.
  const submitted = snapshot.reviews.filter((review) => review.state !== "PENDING");
  const newReviews = submitted.filter((review) => !seenReviews.has(review.id));
  const newInline = snapshot.reviewComments.filter((comment) => !seenInline.has(comment.id));
  const known = new Set([...seenReviews, ...submitted.map((review) => review.id)]);
  const newIds = new Set(newReviews.map((review) => review.id));
  const held: number[] = [];
  const reported: number[] = [];

  for (const review of newReviews) {
    const own = newInline.filter((comment) => comment.reviewId === review.id);
    reported.push(...own.map((comment) => comment.id));
    // GitHub wraps every single inline comment, a reply in a thread included,
    // in a review of its own with no text: that is a comment, not a review.
    if (review.state === "COMMENTED" && review.body.trim() === "") {
      if (own.length === 0) continue;
      if (own.length === 1) {
        changes.push(inlineChange(own[0] as GitHubComment));
        continue;
      }
    }
    changes.push({
      ...NO_DETAIL,
      kind: "review",
      id: `review:${String(review.id)}`,
      actor: actorOf(review.author),
      body: review.body,
      reviewState: review.state,
      at: review.submittedAt,
      commentUrl: review.url,
      comments: own.map(inlineOf),
    });
  }
  for (const comment of newInline) {
    if (comment.reviewId !== null && newIds.has(comment.reviewId)) continue;
    // The reviews and the comments are two requests: a review submitted between
    // them shows its comments first. They wait one look for their review.
    if (comment.reviewId !== null && !known.has(comment.reviewId) && !cursor.held.includes(comment.id)) {
      held.push(comment.id);
      continue;
    }
    reported.push(comment.id);
    changes.push(inlineChange(comment));
  }
  changes.sort((a, b) => (a.at ?? "").localeCompare(b.at ?? ""));

  let ci = cursor.ci;
  if (snapshot.ci !== null) {
    const outcome = diffCi(cursor.ci, snapshot.ci);
    ci = outcome.cursor;
    changes.push(...outcome.changes);
  }

  // The end comes last: the Binding is finished by it, and a finished Binding
  // takes no more events.
  if (snapshot.state !== "open" && cursor.state === "open") {
    changes.push({
      ...NO_DETAIL,
      kind: snapshot.state,
      id: snapshot.state,
      actor: null,
      at: snapshot.finishedAt,
    });
  }

  return {
    cursor: {
      state: snapshot.state,
      comments: union(cursor.comments, snapshot.comments.map((comment) => comment.id)),
      reviewComments: union(cursor.reviewComments, reported),
      reviews: union(cursor.reviews, submitted.map((review) => review.id)),
      held,
      ci,
    },
    changes,
  };
}

// -- A repository, for mentions ----------------------------------------------

/** What the last looks at one of a repository's lists read. */
export interface StreamCursor {
  /** Entries updated at or after this time are asked for (ISO, whole seconds). */
  since: string;
  /** The entries written since then that were read already: `[key, written at]`. */
  seen: Array<[string, string]>;
}

/** What was read of one repository. */
export interface RepositoryCursor {
  comments: StreamCursor;
  reviewComments: StreamCursor;
  issues: StreamCursor;
}

/** What a repository's lists answered for the cursor's `since` times. */
export interface RepositorySnapshot {
  comments: readonly GitHubComment[];
  reviewComments: readonly GitHubComment[];
  issues: readonly GitHubDatedIssue[];
}

/** How far a list is read again: an entry may show up a little after a later one did. */
export const SWEEP_OVERLAP_MS = 2 * 60_000;

/** GitHub's own time format: whole seconds. */
function isoSeconds(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 19)}Z`;
}

/** The cursor of a repository the Factory looks at for the first time: what was written before is not a mention. */
export function newRepositoryCursor(now: number): RepositoryCursor {
  const stream = (): StreamCursor => ({ since: isoSeconds(now), seen: [] });
  return { comments: stream(), reviewComments: stream(), issues: stream() };
}

interface StreamEntry<T> {
  key: string;
  createdAt: string | null;
  updatedAt: string | null;
  value: T;
}

/**
 * The entries of a list that were not read before. One that was **written**
 * before the cursor's time and comes back is an edited one: it was read when it
 * was written, and an edit is not read again.
 */
function diffStream<T>(
  cursor: StreamCursor,
  entries: ReadonlyArray<StreamEntry<T>>,
): { cursor: StreamCursor; fresh: T[] } {
  const seen = new Map(cursor.seen);
  const fresh: T[] = [];
  let newest = Date.parse(cursor.since);
  for (const entry of entries) {
    const updated = Date.parse(entry.updatedAt ?? entry.createdAt ?? "");
    if (updated > newest) newest = updated;
    if (entry.createdAt === null || seen.has(entry.key)) continue;
    if (Date.parse(entry.createdAt) < Date.parse(cursor.since)) continue;
    seen.set(entry.key, entry.createdAt);
    fresh.push(entry.value);
  }
  const since = Math.max(Date.parse(cursor.since), newest - SWEEP_OVERLAP_MS);
  return {
    // The same `since` as long as nothing changed, so that the request is the
    // same and GitHub can answer it with a 304.
    cursor: { since: isoSeconds(since), seen: [...seen].filter(([, at]) => Date.parse(at) >= Math.floor(since / 1000) * 1000) },
    fresh,
  };
}

/** The mentions of `login` in what is new in a repository, oldest first, and the next cursor. */
export function diffRepository(
  cursor: RepositoryCursor,
  snapshot: RepositorySnapshot,
  repository: { owner: string; repo: string; login: string },
): { cursor: RepositoryCursor; mentions: MentionGitHubEvent[] } {
  const { owner, repo, login } = repository;
  const entryOf = (comment: GitHubComment): StreamEntry<GitHubComment> => ({
    key: String(comment.id),
    createdAt: comment.createdAt,
    updatedAt: comment.updatedAt,
    value: comment,
  });
  const comments = diffStream(cursor.comments, snapshot.comments.map(entryOf));
  const reviewComments = diffStream(cursor.reviewComments, snapshot.reviewComments.map(entryOf));
  const issues = diffStream(
    cursor.issues,
    snapshot.issues.map((issue) => ({
      key: String(issue.number),
      createdAt: issue.createdAt,
      updatedAt: issue.updatedAt,
      value: issue,
    })),
  );
  const mentions: MentionGitHubEvent[] = [];
  const add = (comment: GitHubComment, commentKind: "issue" | "review"): void => {
    if (comment.number === null || !mentionsBot(comment.body, login)) return;
    const resourceKind = commentKind === "review" ? "pr" : (comment.resourceKind ?? "issue");
    mentions.push({
      kind: "mention",
      id: `mention:${String(comment.id)}`,
      owner,
      repo,
      number: comment.number,
      url: `https://github.com/${owner}/${repo}/${resourceKind === "pr" ? "pull" : "issues"}/${String(comment.number)}`,
      actor: actorOf(comment.author),
      body: comment.body,
      at: comment.createdAt,
      commentId: comment.id,
      resourceKind,
      commentKind,
      commentUrl: comment.url,
      ...(commentKind === "review" ? { inline: inlineOf(comment) } : {}),
    });
  };
  for (const comment of comments.fresh) add(comment, "issue");
  for (const comment of reviewComments.fresh) add(comment, "review");
  for (const issue of issues.fresh) {
    if (!mentionsBot(issue.body, login)) continue;
    mentions.push({
      kind: "mention",
      id: `mention:issue-${String(issue.number)}`,
      owner,
      repo,
      number: issue.number,
      url: issue.url,
      actor: actorOf(issue.author),
      body: issue.body,
      at: issue.createdAt,
      commentId: issue.number,
      resourceKind: "issue",
      commentKind: "body",
      commentUrl: issue.url,
    });
  }
  mentions.sort((a, b) => (a.at ?? "").localeCompare(b.at ?? ""));
  return {
    cursor: {
      comments: comments.cursor,
      reviewComments: reviewComments.cursor,
      issues: issues.cursor,
    },
    mentions,
  };
}
