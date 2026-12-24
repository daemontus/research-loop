/**
 * What the Factory writes on a Session's GitHub issue: **one status comment**
 * that is kept up to date, and **one comment per question** an Agent asked. A
 * question is a comment of its own because an edited comment notifies nobody.
 *
 * The comments are the Factory's, not an Agent's: what they say of the Session's
 * state is what the store holds. Nothing here is an event queue. Every change of
 * a Session only says "look again", and `#report` compares what should be on
 * GitHub with what was last written there, so nothing is lost in a restart and a
 * burst of changes is one request.
 *
 * The issue may be public. The status comment names no error text and no path,
 * only what kind of trouble there is; what an Agent wrote is redacted, clipped,
 * and mentions nobody.
 */
import type { FactoryStore, QuestionRow, SessionRow } from "../daemon/store.ts";
import { errorMessage } from "../errors.ts";
import { TERMINAL_SESSION_STATUSES, type Approach, type SessionIssue } from "../schema.ts";
import type { SecretsService } from "../secrets/service.ts";
import { GitHubApiError, type GitHubApiClient } from "./api.ts";
import { isTransientGitHubError } from "./bindings.ts";
import type { GitIdentitiesService } from "./identity.ts";

/** How long a change waits for the next one before it is written. */
const SETTLE_MS = 1_500;
/** The delays before a write that met a passing error is tried again; the last one repeats. */
const RETRY_DELAYS_MS: readonly number[] = [30_000, 60_000, 5 * 60_000, 15 * 60_000];
const CLOSE_PATIENCE_MS = 5_000;

export interface IssueReporterHost {
  store: FactoryStore;
  github: GitHubApiClient;
  identities: GitIdentitiesService;
  secrets: SecretsService;
  /** Does the Session's Workflow report on its issue? */
  reports: (session: SessionRow) => boolean;
  log: (line: string) => void;
}

/** What the status comment is made of. */
export interface StatusCommentInput {
  sessionId: string;
  workflow: string;
  status: string;
  paused: boolean;
  approach: Approach | null;
  changesRequested: boolean;
  /** The open question's comment, `""` while it is not posted; null when nothing is asked. */
  questionUrl: string | null;
  /** The Session's pull request. */
  pr: { url: string; state: "open" | "merged" | "closed" } | null;
}

/** The first line of a comment of ours, which finds it again when its id was lost. */
const statusMarker = (sessionId: string): string => `<!-- pat-a-mat:status:${sessionId} -->`;
const questionMarker = (id: string): string => `<!-- pat-a-mat:question:${id} -->`;

/** An Agent's text on GitHub: an `@name` in it notifies nobody, and it hides nothing of the comment. */
export function withoutMentions(text: string): string {
  return text.replace(/@(?=[A-Za-z0-9])/g, "@\u200b").replace(/<!--/g, "&lt;!--");
}

/** Where the Session stands, in a sentence for people who do not know the Factory. */
export function statusLine(input: StatusCommentInput): string {
  const { status, pr } = input;
  if (status === "completed") {
    if (pr?.state === "merged") return `Done: ${pr.url} was merged.`;
    if (pr?.state === "closed") return `Finished: ${pr.url} was closed without being merged.`;
    return "Finished.";
  }
  if (status === "failed") return "Stopped by an error. The Operator finds the details in the Dashboard.";
  if (status === "aborted") return "Stopped. Nobody is working on this any more.";
  if (input.questionUrl !== null) {
    return `**Waiting for an answer** to ${input.questionUrl === "" ? "a question" : `[this question](${input.questionUrl})`}.`;
  }
  if (input.paused) return "Paused. The Operator has to resume it.";
  if (pr?.state === "open") return `The pull request ${pr.url} is open and waits for a human to review and merge it.`;
  switch (status) {
    case "issue_pull_request":
      return "The work was accepted by its reviewer. A pull request is being opened.";
    case "awaiting_final_approval":
      return "The work was accepted by its reviewer and waits for the Operator's Final approval.";
    case "worker_planning":
      return input.changesRequested ? "Revising the plan after its review." : "Writing a plan.";
    default:
      if (status.startsWith("reviewer_")) return "The work is being reviewed by a second Agent.";
      return input.changesRequested ? "Working on the changes the reviewer asked for." : "Working on it.";
  }
}

export function statusCommentText(input: StatusCommentInput): string {
  const { approach } = input;
  const over = (TERMINAL_SESSION_STATUSES as readonly string[]).includes(input.status);
  return [
    statusMarker(input.sessionId),
    `**Status:** ${statusLine(input)}`,
    ...(approach === null
      ? []
      : [
          "",
          "**How I understand the task**",
          "",
          withoutMentions(approach.understanding),
          "",
          "**What I am going to do**",
          "",
          withoutMentions(approach.approach),
          "",
          "**How the result will be checked**",
          "",
          withoutMentions(approach.verification),
        ]),
    "",
    "---",
    `<sub>${over ? "" : "This comment is kept up to date. Going the wrong way? Say so in a comment on this issue. "}` +
      `pat-a-mat Session \`${input.sessionId}\` (${input.workflow})</sub>`,
  ].join("\n");
}

export function questionCommentText(question: QuestionRow): string {
  return [
    questionMarker(question.id),
    "### I need an answer before I can go on",
    "",
    withoutMentions(question.problem),
    "",
    "**What I tried**",
    "",
    withoutMentions(question.tried),
    ...(question.options.length === 0
      ? []
      : ["", "**Options I see**", "", ...question.options.map((option, index) => `${String(index + 1)}. ${withoutMentions(option).replace(/\n/g, "\n   ")}`)]),
    "",
    `**Question:** ${withoutMentions(question.question)}`,
    "",
    "---",
    "<sub>Reply in a comment on this issue and I will carry on from here. Only replies from people on the Project's " +
      "Allowlist count. If this should not be done at all, the Operator can abort the Session.</sub>",
  ].join("\n");
}

export class IssueReporter {
  readonly #host: IssueReporterHost;
  readonly #store: FactoryStore;
  readonly #settleMs: number;
  /** The Sessions to look at, each with its timer. */
  #timers = new Map<string, NodeJS.Timeout>();
  #failures = new Map<string, number>();
  #active = new Map<string, Promise<void>>();
  /** Sessions that changed while they were being reported. */
  #again = new Set<string>();
  /** The text GitHub refused, by comment: it is not sent again until it changes. */
  #refused = new Map<string, string>();
  #closed = false;

  constructor(host: IssueReporterHost, options: { settleMs?: number } = {}) {
    this.#host = host;
    this.#store = host.store;
    this.#settleMs = options.settleMs ?? SETTLE_MS;
  }

  /** Something about this Session changed. Cheap: it is called on every write. */
  changed(sessionId: string): void {
    // A retry that is due later keeps its time.
    if (this.#closed || this.#timers.has(sessionId)) return;
    if (this.#active.has(sessionId)) {
      this.#again.add(sessionId);
      return;
    }
    this.#schedule(sessionId, this.#settleMs);
  }

  /** After a start: what changed while nobody could write it. A Session that ended unreported stays so. */
  start(): void {
    for (const row of this.#store.listSessions()) {
      const over = (TERMINAL_SESSION_STATUSES as readonly string[]).includes(row.status);
      if (!over || this.#store.sessionReport(row.id).commentId !== null) this.changed(row.id);
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
    let patience: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all(this.#active.values()),
      new Promise((resolve) => {
        patience = setTimeout(resolve, CLOSE_PATIENCE_MS);
      }),
    ]);
    clearTimeout(patience);
  }

  #schedule(sessionId: string, delayMs: number): void {
    const timer = setTimeout(() => {
      this.#timers.delete(sessionId);
      const run = this.#attempt(sessionId).finally(() => {
        this.#active.delete(sessionId);
        if (this.#again.delete(sessionId)) this.changed(sessionId);
      });
      this.#active.set(sessionId, run);
    }, delayMs);
    timer.unref();
    this.#timers.set(sessionId, timer);
  }

  async #attempt(sessionId: string): Promise<void> {
    try {
      await this.#report(sessionId);
      this.#failures.delete(sessionId);
    } catch (error) {
      const failures = this.#failures.get(sessionId) ?? 0;
      const delay = RETRY_DELAYS_MS[Math.min(failures, RETRY_DELAYS_MS.length - 1)] as number;
      this.#failures.set(sessionId, failures + 1);
      this.#host.log(
        `session ${sessionId}: its issue could not be updated: ${errorMessage(error)}; tried again in ${String(delay / 1000)} s`,
      );
      if (!this.#closed) this.#schedule(sessionId, delay);
    }
  }

  async #report(sessionId: string): Promise<void> {
    const session = this.#store.getSession(sessionId);
    if (session === null || session.issue === null || session.identity === null || !this.#host.reports(session)) return;
    const identity = this.#host.identities.resolve(session.identity);
    if (identity === null || identity.token === null || identity.token === "") return;
    const at = { issue: session.issue, login: identity.login, token: identity.token };

    // The question first: the status comment links to it.
    const over = (TERMINAL_SESSION_STATUSES as readonly string[]).includes(session.status);
    for (const question of over ? [] : this.#store.openQuestions(sessionId)) {
      if (question.commentId !== null) continue;
      const id = await this.#write(sessionId, at, questionMarker(question.id), null, questionCommentText(question));
      if (id !== null) this.#store.setQuestionComment(question.id, id);
    }
    const report = this.#store.sessionReport(sessionId);
    const text = this.#host.secrets.redactAll(statusCommentText(this.#statusOf(session, session.issue)));
    if (text === report.commentText) return;
    const id = await this.#write(sessionId, at, statusMarker(sessionId), report.commentId, text);
    if (id !== null) this.#store.setSessionReportComment(sessionId, id, text);
  }

  /** What is true of the Session now, read again after the requests before it. */
  #statusOf(before: SessionRow, issue: SessionIssue): StatusCommentInput {
    const session = this.#store.getSession(before.id) ?? before;
    const report = this.#store.sessionReport(session.id);
    const question = this.#store.openQuestions(session.id)[0];
    const pr = this.#store
      .listBindings({ sessionId: session.id })
      .filter((binding) => binding.kind === "pr" && binding.repo.toLowerCase() === issue.repo.toLowerCase())
      .at(-1);
    return {
      sessionId: session.id,
      workflow: session.workflow,
      status: session.status,
      paused: session.paused,
      approach: report.approach,
      changesRequested: report.changesRequested,
      questionUrl:
        question === undefined ? null : question.commentId === null ? "" : `${issue.url}#issuecomment-${String(question.commentId)}`,
      pr: pr === undefined ? null : { url: pr.url, state: pr.state },
    };
  }

  /**
   * Write one comment: a new one when `commentId` is null. Null when GitHub
   * refused it for good; a passing error is thrown. A comment of ours whose id was
   * lost (the daemon stopped between the request and its answer) is found by its
   * marker, so there are never two of it.
   */
  async #write(
    sessionId: string,
    at: { issue: SessionIssue; login: string; token: string },
    marker: string,
    commentId: number | null,
    body: string,
  ): Promise<number | null> {
    const { owner, repo, number } = at.issue;
    const options = { token: at.token };
    const text = this.#host.secrets.redactAll(body);
    if (this.#refused.get(marker) === text) return null;
    try {
      let id = commentId;
      if (id === null) {
        const comments = await this.#host.github.listIssueComments(owner, repo, number, options);
        id =
          comments.find((entry) => entry.author.toLowerCase() === at.login.toLowerCase() && entry.body.startsWith(marker))
            ?.id ?? null;
      }
      if (id === null) return (await this.#host.github.createIssueComment(owner, repo, number, text, options)).id;
      await this.#host.github.updateIssueComment(owner, repo, id, text, options);
      return id;
    } catch (error) {
      if (!(error instanceof GitHubApiError) || isTransientGitHubError(error)) throw error;
      this.#refused.set(marker, text);
      this.#host.log(`session ${sessionId}: GitHub refused a comment on ${at.issue.url}: ${errorMessage(error)}`);
      return null;
    }
  }
}
