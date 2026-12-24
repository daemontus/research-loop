/**
 * What makes a Session started from a GitHub issue one that delivers it: the
 * structured record of the issue, the branch the work is done on and the branch
 * its pull request goes into. Decided once, at launch, and stored on the Session.
 */
import { repoSlugOf } from "./mention.ts";
import type { SessionIssue } from "../schema.ts";
import { readStackPath, type LowerLayer } from "../sandbox/format.ts";

/** Where a mention came from: the launch's prompt is what `from` asked for about the issue `url`. */
export interface IssueOrigin {
  url: string;
  /** The person who asked for it, as the prompt names them (`@login`). */
  from: string;
  /** The stored mention (`mentionKeyOf`) the Session is started for, linked to it as it is recorded. */
  mentionKey?: string;
}

/**
 * Branch names go into the shell commands an Agent is told to run, so only
 * plain ones are used: everything git allows beyond these is refused.
 */
const PLAIN_BRANCH = /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/;

/**
 * The branch a fresh clone is on, or null when it is on none (or one with a
 * name we cannot use). Read as text from the Sandbox's Layers (top first): git
 * never runs on Sandbox content on the host.
 */
export function clonedBranch(lowers: readonly LowerLayer[]): string | null {
  const head = readStackPath(lowers, ".git/HEAD");
  if (head.kind !== "file") return null;
  const match = /^ref: refs\/heads\/(\S+)\s*$/.exec(head.bytes.toString("utf8"));
  const branch = match?.[1] ?? "";
  return PLAIN_BRANCH.test(branch) ? branch : null;
}

/** Whether a clone of `cloneUrl` is a clone of the repository the issue lives in. */
export function isCloneOf(cloneUrl: string, issue: { owner: string; repo: string }): boolean {
  const slug = repoSlugOf(cloneUrl);
  return (
    slug !== null &&
    slug.owner.toLowerCase() === issue.owner.toLowerCase() &&
    slug.repo.toLowerCase() === issue.repo.toLowerCase()
  );
}

/**
 * The record of a Session that delivers an issue. The branch carries the
 * Session's id: an issue may be worked on more than once, and a second Session
 * must not push onto the first one's branch.
 */
export function sessionIssueOf(
  issue: { owner: string; repo: string; number: number; url: string },
  sessionId: string,
  baseBranch: string,
): SessionIssue {
  return {
    owner: issue.owner,
    repo: issue.repo,
    number: issue.number,
    url: issue.url,
    baseBranch,
    branch: `issue/${issue.number}-${sessionId.replace(/^ses_/, "").slice(0, 6)}`,
  };
}
