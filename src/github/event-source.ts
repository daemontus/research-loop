/**
 * GitHub events: what happened on a watched pull request or issue, a mention
 * of the bot, and the seam they arrive through.
 *
 * The interface is one method pair — `start(listener)` / `stop()` — so that a
 * later GitHub App with webhooks can be a second implementation of the same
 * seam (ADR-0004). `src/github/poller.ts` is the one that runs in production,
 * `src/github/fake-event-source.ts` the one tests drive.
 *
 * An event says only *what happened*: the kind, the id that makes it unique,
 * who wrote it and the text. Whether that text is **trusted** (the author is on
 * the Session's Project's Allowlist) is the Factory's decision, and so is the
 * wording the Agent reads.
 */
import type { BindingKind } from "../schema.ts";

/** What happened on a **bound** pull request or issue. */
export type BindingEventKind = "comment" | "review_comment" | "review" | "ci" | "merged" | "closed";

/** One inline review comment, as an event carries it. */
export interface InlineComment {
  id: number;
  /** The file it is on; null when GitHub named none. */
  path: string | null;
  line: number | null;
  /** The comment it replies to in its thread; null for a thread's first one. */
  inReplyToId: number | null;
  url: string;
  body: string;
}

/** One check run or commit status that did not pass. */
export interface FailedCheck {
  name: string;
  conclusion: string;
  url: string;
}

/** What the CI of a head commit came to. */
export interface CiResult {
  headSha: string;
  total: number;
  /** How many have not finished yet: a failure is reported without waiting for them. */
  pending: number;
  failing: readonly FailedCheck[];
  /** What the token could not read (`check runs`, `commit statuses`); empty when nothing is missing. */
  unreadable: readonly string[];
}

/** One thing that happened on a bound pull request or issue. */
export interface BindingGitHubEvent {
  kind: BindingEventKind;
  /**
   * The event's own identity, unique per thing that happened (`comment:123`,
   * `review:9`, `ci:<sha>:failure:<key>`, `merged:<binding id>`): a wake is
   * deduplicated by it, so the same event can never wake an Agent twice.
   */
  id: string;
  /** The Binding the event is about. */
  bindingId: string;
  sessionId: string;
  /** The Agent key of the Binding (`worker`, `sa-1.worker`). */
  agent: string;
  owner: string;
  repo: string;
  number: number;
  /** The pull request's or issue's web URL. */
  url: string;
  /** The GitHub login who wrote the comment or review; null for CI and state changes. */
  actor: string | null;
  /** The comment's or review's text; null when there is none. */
  body: string | null;
  /** A review's state (`APPROVED`, `CHANGES_REQUESTED`, `COMMENTED`); null otherwise. */
  reviewState: string | null;
  /** The overall status and conclusion of a `ci` event. */
  ciStatus: string | null;
  ciConclusion: string | null;
  /** When GitHub says it happened (ISO), when it says. */
  at: string | null;
  // The rest is optional because a fake event names only what its test needs.
  /** The comment's or review's own web URL. */
  commentUrl?: string;
  /** Where an inline review comment is: its id, file, line and thread. */
  inline?: InlineComment;
  /** The inline comments submitted with a `review`. */
  comments?: readonly InlineComment[];
  /** What a `ci` event reports. */
  ci?: CiResult;
}

/** Where a mention was written. */
export type MentionPlace =
  /** A comment of an issue's or pull request's conversation. */
  | "issue"
  /** An inline review comment of a pull request. */
  | "review"
  /** The summary of a review: the whole review is the mention. */
  | "review_summary"
  /** The description of a newly opened issue. */
  | "body";

/**
 * A **mention** of the bot: a text on an issue or pull request that names the
 * bot's login. It is not shaped like a Binding event, because a mention on an
 * issue with no Binding has no Binding, no Session and no Agent yet.
 */
export interface MentionGitHubEvent {
  kind: "mention";
  /** `mention:<commentId>`, for the log. `mentionKeyOf` is what makes a mention unique. */
  id: string;
  owner: string;
  repo: string;
  number: number;
  /** The issue's or pull request's web URL. */
  url: string;
  /** The GitHub login who wrote it; null when GitHub named none. */
  actor: string | null;
  /** The text. */
  body: string;
  /** When GitHub says it was written (ISO), when it says. */
  at: string | null;
  /** The comment's or review's id; the issue's number for an issue's description. */
  commentId: number;
  /** Whether the mentioned resource is an issue or a pull request. */
  resourceKind: "issue" | "pr";
  commentKind: MentionPlace;
  /** The comment's own web URL. */
  commentUrl?: string;
  /** Where an inline review comment is. */
  inline?: InlineComment;
  /** The whole review of a `review_summary` mention. */
  review?: BindingGitHubEvent;
}

/**
 * What makes a mention unique. Conversation comments, inline review comments
 * and reviews are numbered by separate sequences on GitHub, so an id alone does
 * not name one.
 */
export function mentionKeyOf(
  mention: Pick<MentionGitHubEvent, "commentKind" | "commentId" | "owner" | "repo">,
): string {
  switch (mention.commentKind) {
    case "issue":
      return `comment:${String(mention.commentId)}`;
    case "review":
      return `review_comment:${String(mention.commentId)}`;
    case "review_summary":
      return `review:${String(mention.commentId)}`;
    case "body":
      return `issue:${mention.owner}/${mention.repo}#${String(mention.commentId)}`.toLowerCase();
  }
}

/** One GitHub event: a bound resource's activity, or a mention of the bot. */
export type GitHubEvent = BindingGitHubEvent | MentionGitHubEvent;

/**
 * Who the events are delivered to. When it returns, the event is **recorded**:
 * the poller moves its cursor past an event only then. When it throws, the
 * event is delivered again later.
 */
export type GitHubEventListener = (event: GitHubEvent) => void;

/** Where the Factory's GitHub events come from. */
export interface EventSource {
  /** A short name for the daemon log: `polling` or `fake`. */
  readonly name: string;
  /** Start delivering events to `listener`. */
  start(listener: GitHubEventListener): void | Promise<void>;
  /** Stop delivering events; resolves once a cycle in flight is over. */
  stop(): Promise<void> | void;
}

/** The Git identity a request is made as. */
export interface PollIdentity {
  id: string;
  login: string;
  token: string;
}

/** One pull request or issue on GitHub. */
export interface ResourceRef {
  owner: string;
  repo: string;
  kind: BindingKind;
  number: number;
}

/** One active Binding, as the poller needs it. */
export interface WatchTarget extends ResourceRef {
  bindingId: string;
  sessionId: string;
  agent: string;
  url: string;
  /** The Session's Git identity; null when it has none with a token (the Binding is then not polled). */
  identity: PollIdentity | null;
  /** An issue whose end was told already: it is only looked at for being open again. */
  closed?: boolean;
}

/** A Project's repository, read for mentions of its Git identity's login. */
export interface MentionSource {
  owner: string;
  repo: string;
  identity: PollIdentity;
}
