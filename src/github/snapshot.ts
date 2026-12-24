/**
 * Reading GitHub for `src/github/diff.ts`: one bound pull request or issue, or
 * what is new in one repository, as the snapshot the pure diff compares.
 *
 * `watch` and the poller read a resource through the same function, so the
 * state a Binding starts from is the state the next poll is compared with.
 */
import {
  GitHubApiError,
  type GitHubApiClient,
  type GitHubRequestOptions,
} from "./api.ts";
import type { CiSnapshot, RepositoryCursor, RepositorySnapshot, ResourceSnapshot } from "./diff.ts";
import type { ResourceRef } from "./event-source.ts";
import { isRateLimited } from "./poll-budget.ts";

/** Read one part of a snapshot the token may not be allowed to read; null when it is not. */
async function readable<T>(read: Promise<T>): Promise<T | null> {
  try {
    return await read;
  } catch (error) {
    // 403: the token lacks the permission (a fine-grained token cannot call the
    // Checks API at all). 404: GitHub's other way of saying it.
    if (error instanceof GitHubApiError && (error.status === 403 || error.status === 404) && !isRateLimited(error)) {
      return null;
    }
    throw error;
  }
}

/** The CI of one commit. A part the token may not read is named, and does not fail the rest. */
export async function readCi(
  github: GitHubApiClient,
  repository: { owner: string; repo: string },
  headSha: string,
  options: GitHubRequestOptions,
): Promise<CiSnapshot> {
  const { owner, repo } = repository;
  const checkRuns = await readable(github.listCheckRuns(owner, repo, headSha, options));
  const statuses = await readable(github.listCommitStatuses(owner, repo, headSha, options));
  return {
    headSha,
    checkRuns: checkRuns ?? [],
    statuses: statuses ?? [],
    unreadable: [
      ...(checkRuns === null ? ["check runs"] : []),
      ...(statuses === null ? ["commit statuses"] : []),
    ],
  };
}

/** One pull request or issue as it is now. The requests are made one after the other, as GitHub asks. */
export async function readResource(
  github: GitHubApiClient,
  ref: ResourceRef,
  options: GitHubRequestOptions,
): Promise<ResourceSnapshot> {
  const { owner, repo, number } = ref;
  if (ref.kind === "issue") {
    const issue = await github.getIssue(owner, repo, number, options);
    return {
      state: issue.state === "closed" ? "closed" : "open",
      finishedAt: issue.closedAt,
      draft: false,
      title: issue.title,
      comments: await github.listIssueComments(owner, repo, number, options),
      reviewComments: [],
      reviews: [],
      ci: null,
    };
  }
  const pull = await github.getPull(owner, repo, number, options);
  const state = pull.merged ? "merged" : pull.state === "closed" ? "closed" : "open";
  const comments = await github.listIssueComments(owner, repo, number, options);
  const reviews = await github.listReviews(owner, repo, number, options);
  const reviewComments = await github.listReviewComments(owner, repo, number, options);
  const ci = state === "open" && pull.headSha !== "" ? await readCi(github, ref, pull.headSha, options) : null;
  return {
    state,
    finishedAt: pull.mergedAt ?? pull.closedAt,
    draft: pull.draft,
    title: pull.title,
    comments,
    reviewComments,
    reviews,
    ci,
  };
}

/** What a repository's recent comments and issues are, from the cursor's times on. */
export async function readRepository(
  github: GitHubApiClient,
  repository: { owner: string; repo: string },
  cursor: RepositoryCursor,
  options: GitHubRequestOptions,
): Promise<RepositorySnapshot> {
  const { owner, repo } = repository;
  return {
    comments: await github.listIssueCommentsSince(owner, repo, cursor.comments.since, options),
    reviewComments: await github.listReviewCommentsSince(owner, repo, cursor.reviewComments.since, options),
    issues: await github.listIssuesSince(owner, repo, cursor.issues.since, options),
  };
}
