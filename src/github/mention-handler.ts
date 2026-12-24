/**
 * What the Factory does with a **mention** of the bot on GitHub: start a
 * Session, pass the text to the Agent that is bound to the resource, reply, or
 * ignore it.
 *
 * **One mention is handled once, and to the end.** `receive` stores a mention
 * under its key (`mentionKeyOf`) with the whole event, and only then returns; a
 * second delivery of the same one changes nothing. It is worked on afterwards,
 * one at a time per issue or pull request. Until it is settled its action is
 * `received`: after a restart `start` takes it up again, and an error that may
 * be gone later (GitHub does not answer, a rate limit) is tried again after a
 * growing delay.
 *
 * **Never two Sessions for one mention.** The Session is stored together with
 * the mention it was started for (`launch` gets the mention's key), so a second
 * try finds it and carries on with the Binding. Two mentions on one issue are
 * handled one after the other, so the second one meets the first one's Binding.
 *
 * **A mention waits for a Session it cannot reach.** While a Session works on
 * whose issue was closed, a mention there stays `received` until the Session is
 * over or the issue is opened again; one that was passed to an Agent and not read
 * before the Session ended becomes `received` again. `reconsider` takes both up.
 */
import type { BindingRow, FactoryStore, MentionRow } from "../daemon/store.ts";
import { FactoryError, errorMessage } from "../errors.ts";
import type { ProjectsService } from "../projects/service.ts";
import {
  DEFAULT_GITHUB_HOST,
  TERMINAL_SESSION_STATUSES,
  type LaunchSessionRequest,
  type Mention,
  type MentionAction,
  type Project,
  type Session,
  type WorkflowName,
} from "../schema.ts";
import type { SecretsService } from "../secrets/service.ts";
import type { WorkflowRegistry } from "../workflows/registry.ts";
import { issueUrlOf, pullUrlOf, type GitHubApiClient } from "./api.ts";
import { isTransientGitHubError, type BindingService, type MentionSink } from "./bindings.ts";
import { mentionKeyOf, type BindingGitHubEvent, type MentionGitHubEvent, type MentionSource } from "./event-source.ts";
import type { GitIdentitiesService } from "./identity.ts";
import type { IssueOrigin } from "./issue-session.ts";
import {
  mentionReplyText,
  mentionRoutedText,
  mentionsBot,
  parseMentionCommand,
  repoSlugOf,
  type MentionReplyProblem,
} from "./mention.ts";
import { githubWakeText, isAllowlisted } from "./watch.ts";

/** The delays before a mention that met a passing error is tried again; after the last one it has failed. */
export const MENTION_RETRY_DELAYS_MS: readonly number[] = [
  30_000,
  60_000,
  2 * 60_000,
  5 * 60_000,
  10 * 60_000,
  20 * 60_000,
  30 * 60_000,
];

/** How long a shutdown waits for a mention that is being worked on. */
const CLOSE_PATIENCE_MS = 5_000;

/** How the reason of a launch that was refused begins; the reply says it in its own words. */
const LAUNCH_REFUSED = "the launch was refused: ";

/** What `MentionHandler` needs from the Factory. */
export interface MentionHost {
  store: FactoryStore;
  github: GitHubApiClient;
  identities: GitIdentitiesService;
  projects: ProjectsService;
  workflows: WorkflowRegistry;
  secrets: SecretsService;
  bindings: BindingService;
  /** Launch the Session of one mention. `origin.mentionKey` is stored with the Session, in one write. */
  launch: (request: LaunchSessionRequest, origin: IssueOrigin & { mentionKey: string }) => Promise<Session>;
  abort: (sessionId: string) => Promise<unknown>;
  /** The Session's issue has its Binding: a Subagent that delivers it already takes it over. */
  issueBound: (sessionId: string) => void;
  /** Pass a text to an Agent as a human message; the answer is the message's id. */
  sendMessage: (sessionId: string, agent: string, text: string) => string;
  log: (line: string) => void;
}

/** An error that may be gone at the next try. */
class PassingError extends Error {}

/** `owner/repo#n`, for the log and as the key of what is handled one at a time. */
function labelOf(event: { owner: string; repo: string; number: number }): string {
  return `${event.owner}/${event.repo}#${String(event.number)}`;
}

/** The refusals of a launch that say nothing about the launch itself. */
const PASSING_REFUSALS: readonly string[] = ["shutting_down", "disk_guard_active"];

function isPassing(error: unknown): boolean {
  if (error instanceof PassingError || isTransientGitHubError(error)) return true;
  return error instanceof FactoryError && (error.status >= 500 || PASSING_REFUSALS.includes(error.code));
}

/** The Binding event an untrusted mention on a bound resource is delivered as. */
function commentEventOf(binding: BindingRow, mention: MentionGitHubEvent): BindingGitHubEvent {
  if (mention.review !== undefined) return mention.review;
  const inline = mention.commentKind === "review";
  return {
    kind: inline ? "review_comment" : "comment",
    id: mentionKeyOf(mention),
    bindingId: binding.id,
    sessionId: binding.sessionId,
    agent: binding.agent,
    owner: binding.owner,
    repo: binding.repo,
    number: binding.number,
    url: binding.url,
    actor: mention.actor,
    body: mention.body,
    reviewState: null,
    ciStatus: null,
    ciConclusion: null,
    at: mention.at,
    ...(mention.commentUrl === undefined ? {} : { commentUrl: mention.commentUrl }),
    ...(mention.inline === undefined ? {} : { inline: mention.inline }),
  };
}

/** One mention as the API reports it. */
export function toMention(row: MentionRow): Mention {
  return {
    id: row.key,
    place: row.place,
    owner: row.owner,
    repo: row.repo,
    number: row.number,
    resourceKind: row.resourceKind,
    url: row.resourceKind === "pr" ? pullUrlOf(row.owner, row.repo, row.number) : issueUrlOf(row.owner, row.repo, row.number),
    commentUrl: row.event?.commentUrl ?? null,
    actor: row.actor,
    text: row.event?.body ?? null,
    action: row.action,
    sessionId: row.sessionId,
    detail: row.detail,
    replyCommentId: row.replyCommentId,
    attempts: row.attempts,
    nextAttemptAt: row.nextAttemptAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export class MentionHandler implements MentionSink {
  #host: MentionHost;
  #store: FactoryStore;
  #retryDelaysMs: readonly number[];
  /** The mentions waiting per issue or pull request, oldest first; the first is being worked on. */
  #queues = new Map<string, string[]>();
  /** The resources whose first mention is being worked on, or waits for its next try. */
  #working = new Set<string>();
  #timers = new Set<NodeJS.Timeout>();
  #active = new Set<Promise<void>>();
  #closed = false;
  #held = false;
  /** How often `reconsider` was called: one that comes while a mention is worked on is not lost on it. */
  #reconsidered = 0;

  constructor(host: MentionHost, options: { retryDelaysMs?: readonly number[] } = {}) {
    this.#host = host;
    this.#store = host.store;
    this.#retryDelaysMs = options.retryDelaysMs ?? MENTION_RETRY_DELAYS_MS;
  }

  /**
   * Record mentions, but begin nothing: recovery removes the Containers and
   * views of every Session it does not know, and a Session launched meanwhile
   * would be one of those.
   */
  hold(): void {
    this.#held = true;
  }

  /** Begin: what was held, and the mentions the last run did not settle. */
  resume(): void {
    this.#held = false;
    for (const resource of [...this.#queues.keys()]) queueMicrotask(() => this.#next(resource));
    this.reconsider();
  }

  /** Take up every unsettled mention that is not being worked on: what one waited for may have happened. */
  reconsider(): void {
    this.#reconsidered += 1;
    for (const row of this.#store.listUnsettledMentions()) this.#enqueue(row);
  }

  /** Stop: nothing new is begun, and what is being worked on gets a moment to finish. */
  async close(): Promise<void> {
    this.#closed = true;
    for (const timer of this.#timers) clearTimeout(timer);
    this.#timers.clear();
    if (this.#active.size === 0) return;
    // A launch may be building an image for minutes. It is not waited for: the
    // mention is still `received`, and the next run takes it up again.
    let timer: NodeJS.Timeout | undefined;
    const patience = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, CLOSE_PATIENCE_MS);
    });
    await Promise.race([Promise.allSettled([...this.#active]), patience]);
    clearTimeout(timer);
  }

  /** The mentions, newest first. */
  list(options: { sessionId?: string; limit?: number } = {}): Mention[] {
    return this.#store.listMentions(options).map(toMention);
  }

  /**
   * The repositories read for mentions: every Project's, with the Git identity
   * the Project names. That identity's login **is** the bot handle there, so a
   * Project without one is not read.
   */
  sources(): MentionSource[] {
    const sources: MentionSource[] = [];
    for (const project of this.#host.projects.list()) {
      if (project.identity === null) continue;
      const identity = this.#host.identities.resolve(project.identity);
      if (identity === null || identity.token === null || identity.token === "") continue;
      const slug = repoSlugOf(project.repo.url);
      if (slug === null) continue;
      sources.push({
        owner: slug.owner,
        repo: slug.repo,
        identity: { id: identity.identity.id, login: identity.login, token: identity.token },
      });
    }
    return sources;
  }

  handleOf(projectId: string | null): string | null {
    if (projectId === null) return null;
    const project = this.#host.projects.find(projectId);
    if (project === null || project.identity === null) return null;
    return this.#host.identities.resolve(project.identity)?.login ?? null;
  }

  receive(event: MentionGitHubEvent): void {
    const row = this.#store.claimMention(mentionKeyOf(event), event);
    if (row === null) {
      this.#host.log(
        `github mention ${event.id} on ${labelOf(event)} was handled already: ` +
          "nothing is started, routed or replied to twice",
      );
      return;
    }
    this.#enqueue(row);
  }

  absorb(event: MentionGitHubEvent, sessionId: string, detail: string): boolean {
    const key = mentionKeyOf(event);
    if (this.#store.claimMention(key, event) === null) return false;
    this.#store.updateMention(key, { action: "routed", sessionId, detail });
    return true;
  }

  // -- One at a time per resource --------------------------------------------

  #enqueue(row: MentionRow): void {
    if (this.#closed) return;
    const resource = labelOf(row).toLowerCase();
    const queue = this.#queues.get(resource);
    if (queue !== undefined) {
      if (!queue.includes(row.key)) queue.push(row.key);
      return;
    }
    this.#queues.set(resource, [row.key]);
    // Not in this call: `receive` may run inside a transaction, and the work
    // begins once what it depends on is stored.
    queueMicrotask(() => this.#next(resource));
  }

  /** Work on the first mention of a resource's queue. */
  #next(resource: string): void {
    if (this.#held || this.#working.has(resource)) return;
    const queue = this.#queues.get(resource);
    const key = queue?.[0];
    if (queue === undefined || key === undefined || this.#closed) {
      this.#queues.delete(resource);
      return;
    }
    this.#working.add(resource);
    const reconsidered = this.#reconsidered;
    const work = this.#work(key).then((retryInMs) => {
      if (retryInMs === null) {
        this.#working.delete(resource);
        queue.shift();
        const row = this.#reconsidered === reconsidered ? null : this.#store.getMention(key);
        if (row?.action === "received") queue.push(key);
        this.#next(resource);
        return;
      }
      if (this.#closed) return;
      const timer = setTimeout(() => {
        this.#timers.delete(timer);
        this.#working.delete(resource);
        this.#next(resource);
      }, retryInMs);
      timer.unref?.();
      this.#timers.add(timer);
    });
    this.#active.add(work);
    void work.finally(() => this.#active.delete(work));
  }

  /** One try at one mention: null when it is settled or waits for `reconsider`, else how long to wait before the next try. */
  async #work(key: string): Promise<number | null> {
    const row = this.#store.getMention(key);
    if (row === null || row.action !== "received" || row.event === null) return null;
    const label = labelOf(row);
    try {
      await this.#handle(row, row.event);
      return null;
    } catch (error) {
      const reason = this.#host.secrets.redactAll(errorMessage(error));
      if (this.#closed) return null;
      const delay = this.#retryDelaysMs[row.attempts];
      if (isPassing(error) && delay !== undefined) {
        this.#store.updateMention(key, {
          attempts: row.attempts + 1,
          nextAttemptAt: new Date(Date.now() + delay).toISOString(),
          detail: `try ${String(row.attempts + 1)} failed: ${reason}`,
        });
        this.#host.log(
          `github mention ${key} on ${label}: ${reason}; it is tried again in ${String(Math.round(delay / 1000))} s`,
        );
        return delay;
      }
      await this.#fail(row, row.event, reason);
      return null;
    }
  }

  /** Give a mention up: an unbound Session it started is aborted, and the author is told when the Project asks for it. */
  async #fail(row: MentionRow, event: MentionGitHubEvent, reason: string): Promise<void> {
    const sessionId = this.#store.getMention(row.key)?.sessionId ?? null;
    let detail = reason;
    if (sessionId !== null) {
      detail = `the Session ${sessionId} was launched and could not be bound to ${event.url}: ${reason}`;
      this.#host.log(`github mention ${event.id} on ${labelOf(event)}: ${detail}; the Session is aborted`);
      try {
        await this.#host.abort(sessionId);
      } catch (error) {
        this.#host.log(`session ${sessionId}: the abort after a failed mention Binding failed: ${errorMessage(error)}`);
      }
    } else {
      this.#host.log(
        `github mention ${event.id} on ${labelOf(event)}: ${detail}; no Session, no Binding and no Sandbox was left behind`,
      );
    }
    const { project } = this.#host.projects.forRepository(event.owner, event.repo);
    await this.#settle(event, "failed", detail, {
      reply: project === null ? null : { project, problem: { kind: "launch-failed", reason: detail.replace(LAUNCH_REFUSED, "") } },
    });
  }

  // -- What a mention comes to -------------------------------------------------

  /**
   * Record what a mention came to and, where the Project has `replyToMentions`
   * on, post one polite comment. The record comes first: a reply is posted at
   * most once, and one that could not be posted is not worth a second comment.
   */
  async #settle(
    event: MentionGitHubEvent,
    action: MentionAction,
    detail: string,
    options: {
      sessionId?: string;
      reply?: { project: Project; problem: MentionReplyProblem } | null;
    } = {},
  ): Promise<void> {
    const key = mentionKeyOf(event);
    const label = labelOf(event);
    this.#store.updateMention(key, {
      action,
      detail,
      nextAttemptAt: null,
      ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    });
    const named = event.actor === null ? "an unknown author" : `@${event.actor}`;
    const reply = options.reply ?? null;
    const nothing =
      action !== "ignored" ? "" : reply === null ? "; nothing was started, passed on or replied" : "; nothing was started";
    this.#host.log(`github mention ${event.id} on ${label} by ${named}: ${detail} (${action})${nothing}`);
    if (reply === null || !reply.project.replyToMentions || reply.project.identity === null) return;
    const identity = this.#host.identities.resolve(reply.project.identity);
    if (identity === null || identity.token === null) {
      this.#host.log(`github mention ${event.id} on ${label}: no Git identity token to reply with`);
      return;
    }
    const text = this.#host.secrets.redactAll(
      mentionReplyText(reply.problem, { botLogin: identity.login, workflows: this.#host.workflows.names() }),
    );
    try {
      const comment = await this.#host.github.createIssueComment(event.owner, event.repo, event.number, text, {
        token: identity.token,
      });
      this.#store.updateMention(key, {
        action: "replied",
        replyCommentId: comment.id,
        detail: `${detail}; replied with comment ${String(comment.id)}`,
      });
      this.#host.log(`github mention ${event.id} on ${label}: replied with comment ${String(comment.id)}`);
    } catch (error) {
      this.#host.log(`github mention ${event.id} on ${label}: the reply failed: ${errorMessage(error)}`);
    }
  }

  /**
   * In order:
   *
   * 1. a Session was started for it already (a second try): bind it;
   * 2. the repository is no Project, or more than one names it, or the Project
   *    has no Git identity: never a command, and no reply;
   * 3. the text does not name the bot, or is the bot's own: ignored in silence;
   * 4. the resource has an active Binding: an allowlisted author's mention is a
   *    message for the bound Agent, anyone else's is an untrusted comment;
   * 5. otherwise only an allowlisted author on an **issue** can start a Session,
   *    with `@<bot> <workflow> "<instructions>"`. Anything else starts nothing,
   *    and gets one polite reply when the Project has `replyToMentions` on.
   */
  async #handle(row: MentionRow, event: MentionGitHubEvent): Promise<void> {
    if (row.sessionId !== null) return await this.#bindStarted(event, row.sessionId);
    const named = event.actor === null ? "an unknown author" : `@${event.actor}`;
    const { project, ambiguous } = this.#host.projects.forRepository(event.owner, event.repo);
    if (project === null) {
      return await this.#settle(
        event,
        "ignored",
        ambiguous.length > 0
          ? `the repository is named by more than one Project (${ambiguous.join(", ")}), so a mention there is not a command`
          : "the repository is not a Project, so a mention there is never a command",
      );
    }
    const handle = this.handleOf(project.id);
    if (handle === null) {
      return await this.#settle(
        event,
        "ignored",
        `the Project ${JSON.stringify(project.id)} names no Git identity, so it has no bot handle for a mention to name`,
      );
    }
    const texts = [event.body, ...(event.review?.comments ?? []).map((inline) => inline.body)];
    if (!texts.some((text) => mentionsBot(text, handle))) {
      return await this.#settle(
        event,
        "ignored",
        `the comment does not name @${handle}, the bot handle of the Project ${JSON.stringify(project.id)}`,
      );
    }
    if (event.actor !== null && event.actor.toLowerCase() === handle.toLowerCase()) {
      return await this.#settle(event, "ignored", "the comment is the bot's own");
    }
    const allowlisted = isAllowlisted(event.actor, project.allowlist);
    const binding = this.#store.getBindingByResource(
      DEFAULT_GITHUB_HOST,
      event.owner,
      event.repo,
      event.resourceKind,
      event.number,
    );
    if (binding !== null) {
      if (allowlisted) return await this.#passToAgent(event, project, handle, binding);
      const wake = this.#host.bindings.wake(binding, commentEventOf(binding, event));
      return await this.#settle(
        event,
        "routed",
        `passed to the ${binding.agent} of Session ${binding.sessionId} as an untrusted comment` +
          `${wake === null ? " it had already" : ` (${wake})`}`,
        { sessionId: binding.sessionId },
      );
    }
    if (!allowlisted) {
      return await this.#settle(
        event,
        "ignored",
        `${named} is not on the Allowlist of the Project ${JSON.stringify(project.id)}, so the mention is not a command`,
        { reply: { project, problem: { kind: "not-allowlisted", actor: event.actor } } },
      );
    }
    if (event.resourceKind === "pr") {
      return await this.#settle(
        event,
        "ignored",
        "the mention is on a pull request with no Binding: a mention command starts a Session from an issue, and a " +
          "pull request belongs to the Agent that opened it",
        { reply: { project, problem: { kind: "pull-request" } } },
      );
    }
    const workflows = this.#host.workflows.names();
    const parsed = parseMentionCommand(event.body, { botLogin: handle, workflows });
    if (parsed.kind === "unknown-workflow") {
      return await this.#settle(
        event,
        "ignored",
        `the mention is not a command: there is no Workflow ${JSON.stringify(parsed.workflow)}: this build runs ` +
          workflows.join(", "),
        { reply: { project, problem: { kind: "unknown-workflow", workflow: parsed.workflow } } },
      );
    }
    if (parsed.kind !== "command") {
      const reason = parsed.kind === "malformed" ? parsed.reason : "the comment does not name the bot";
      return await this.#settle(event, "ignored", `the mention is not a command: ${reason}`, {
        reply: { project, problem: { kind: "malformed", reason } },
      });
    }
    await this.#start(row, event, project, parsed);
  }

  /**
   * Start a Session as the Operator's own launch in the Project would: with the
   * Project's defaults, and refused before anything exists when it cannot run.
   */
  async #start(
    row: MentionRow,
    event: MentionGitHubEvent,
    project: Project,
    command: { workflow: string; instructions: string },
  ): Promise<void> {
    let session: Session;
    try {
      session = await this.#host.launch(
        {
          project: project.id,
          workflow: command.workflow as WorkflowName,
          prompt: command.instructions,
        },
        {
          url: issueUrlOf(event.owner, event.repo, event.number),
          from: event.actor === null ? "an unknown author" : `@${event.actor}`,
          mentionKey: row.key,
        },
      );
    } catch (error) {
      if (isPassing(error)) throw error;
      throw new Error(`${LAUNCH_REFUSED}${errorMessage(error)}`);
    }
    await this.#bindStarted(event, session.id);
  }

  /**
   * Bind a Session that was started for a mention to its issue, as the Agent of
   * its Workflow's first Slot: the one a later mention there is passed to. What
   * was written on the issue after the mention is told to that Agent.
   */
  async #bindStarted(event: MentionGitHubEvent, sessionId: string): Promise<void> {
    const session = this.#store.getSession(sessionId);
    if (session === null || session.archived || (TERMINAL_SESSION_STATUSES as readonly string[]).includes(session.status)) {
      return await this.#settle(event, "started", `started Session ${sessionId}, which is over already`, { sessionId });
    }
    const agent = this.#host.workflows.get(session.workflow)?.slots[0]?.id ?? "worker";
    const outcome = await this.#host.bindings.bind(
      sessionId,
      agent,
      { github: "issue", ref: event.url },
      { unreadAfter: event.at },
    );
    if (!outcome.ok) {
      if (outcome.transient) throw new PassingError(outcome.message);
      throw new Error(outcome.message);
    }
    this.#host.issueBound(sessionId);
    await this.#settle(
      event,
      "started",
      `started Session ${sessionId} (${session.workflow}) bound to ${event.url} as the ${agent} (Binding ${outcome.binding.id})`,
      { sessionId },
    );
  }

  /**
   * Pass an allowlisted mention to the bound Agent as a **human message**, so it
   * reaches one that works before its next model request and wakes one that waits or
   * is parked at Final approval. A Binding whose resource has ended takes none: on
   * a closed issue the mention waits, on a pull request it is refused, never
   * silently.
   */
  async #passToAgent(
    event: MentionGitHubEvent,
    project: Project,
    handle: string,
    binding: BindingRow,
  ): Promise<void> {
    const { sessionId } = binding;
    // An Agent that waits for an answer gets it, also when another one holds the Binding.
    const agent = this.#store.openQuestions(sessionId)[0]?.slot ?? binding.agent;
    if (binding.state === "closed" && binding.kind === "issue") {
      const detail =
        `${binding.url} was closed while the Session ${sessionId} still works: this waits until the Session is over ` +
        "or the issue is open again";
      this.#store.updateMention(mentionKeyOf(event), { detail, nextAttemptAt: null });
      this.#host.log(`github mention ${event.id} on ${labelOf(event)}: ${detail}`);
      return;
    }
    if (binding.state !== "open") {
      return await this.#settle(
        event,
        "refused",
        `the Binding of the ${agent} to ${binding.url} is finished (${binding.state}): there is nobody to pass a message to`,
        { sessionId, reply: { project, problem: { kind: "finished-binding", state: binding.state } } },
      );
    }
    const parsed = parseMentionCommand(event.body, { botLogin: handle, workflows: this.#host.workflows.names() });
    const text = this.#host.secrets.redactAll(
      event.review !== undefined
        ? githubWakeText(event.review, { allowlist: project.allowlist, login: handle })
        : mentionRoutedText({
            url: binding.url,
            actor: event.actor,
            body: event.body,
            resourceKind: event.resourceKind,
            command: parsed.kind === "command" ? { workflow: parsed.workflow, instructions: parsed.instructions } : null,
            ...(event.commentUrl === undefined ? {} : { commentUrl: event.commentUrl }),
            ...(event.inline === undefined ? {} : { path: event.inline.path, line: event.inline.line }),
          }),
    );
    try {
      this.#store.transaction(() => {
        const message = this.#host.sendMessage(sessionId, agent, text);
        this.#store.updateMention(mentionKeyOf(event), {
          action: "routed",
          sessionId,
          messageId: message,
          detail: `passed to the ${agent} of Session ${sessionId} as a human message (${message})`,
        });
      });
    } catch (error) {
      const detail = `the mention could not be passed to the ${agent} of Session ${sessionId}: ${errorMessage(error)}`;
      return await this.#settle(event, "refused", detail, { sessionId });
    }
    this.#host.log(`github mention ${event.id} on ${labelOf(event)}: passed to the ${agent} of Session ${sessionId}`);
  }
}
