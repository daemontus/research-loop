/**
 * **Bindings**: which Agent is responsible for which pull request or issue.
 *
 * `BindingService` makes them (the `watch` control tool, `POST /api/bindings`
 * and a mention-started Session all go through `bind`), names the ones the
 * poller reads, and turns what happened on one into a **wake** owed to its
 * Agent. It knows nothing of how an Agent runs: `BindingHost` is all it needs
 * from the Factory.
 *
 * A Binding holds its resource until its Session ends (completed, failed,
 * aborted or archived). Then the store releases it: the resource is free for
 * another Session and is not polled for this one any more.
 */
import crypto from "node:crypto";

import type { BindingRow, FactoryStore } from "../daemon/store.ts";
import { FactoryError, errorMessage } from "../errors.ts";
import type { RaiseNotificationInput } from "../notifications/service.ts";
import type { ProjectsService } from "../projects/service.ts";
import { DEFAULT_GITHUB_HOST, TERMINAL_SESSION_STATUSES, type Binding } from "../schema.ts";
import type { SecretsService } from "../secrets/service.ts";
import { newWakeId, type WaitEvent, type WaitEventKind } from "../sessions/bus.ts";
import { GitHubApiError, parseWatchReference, type GitHubApiClient } from "./api.ts";
import { baselineOf, type ResourceSnapshot } from "./diff.ts";
import type {
  BindingGitHubEvent,
  InlineComment,
  MentionGitHubEvent,
  PollIdentity,
  ResourceRef,
  WatchTarget,
} from "./event-source.ts";
import type { GitIdentitiesService } from "./identity.ts";
import { mentionsBot } from "./mention.ts";
import { isRateLimited } from "./poll-budget.ts";
import { readResource } from "./snapshot.ts";
import {
  currentStateText,
  githubWakeText,
  isAllowlisted,
  waitKindOfEvent,
  watchAcceptedText,
  type GitHubWakeContext,
} from "./watch.ts";

/** What the bus is told; it adds the time itself. */
type OwedEvent = Omit<WaitEvent, "at">;

/** What `BindingService` needs from the Factory. */
export interface BindingHost {
  store: FactoryStore;
  github: GitHubApiClient;
  identities: GitIdentitiesService;
  projects: ProjectsService;
  secrets: SecretsService;
  /** Tell the bus that an Agent is owed a message. */
  publish: (event: OwedEvent) => void;
  notify: (input: RaiseNotificationInput) => void;
  log: (line: string) => void;
}

/** What a comment on a bound resource that names the bot is handed to. */
export interface MentionSink {
  /** The login a mention in this Project has to name, or null. */
  handleOf(projectId: string | null): string | null;
  /** Take a mention; it is recorded when this returns. */
  receive(event: MentionGitHubEvent): void;
  /** Record a mention that reaches its Agent as a part of something else; false when it was handled already. */
  absorb(event: MentionGitHubEvent, sessionId: string, detail: string): boolean;
  /** Take up the unsettled mentions again: a Binding they waited for has changed. */
  reconsider(): void;
}

/** What binding an Agent came to. `transient`: trying the same again later may work. */
export type BindOutcome =
  | { ok: true; binding: Binding; text: string; created: boolean }
  | { ok: false; status: number; code: string; message: string; transient: boolean };

/** One Binding as the API reports it. */
export function toBinding(row: BindingRow): Binding {
  return {
    id: row.id,
    sessionId: row.sessionId,
    agent: row.agent,
    host: row.host,
    owner: row.owner,
    repo: row.repo,
    kind: row.kind,
    number: row.number,
    url: row.url,
    title: row.title,
    state: row.state,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    finishedAt: row.finishedAt,
    releasedAt: row.releasedAt,
  };
}

/** Do these name the same pull request or issue? GitHub's owner and repository names are case-insensitive. */
export function sameResource(a: ResourceRef, b: ResourceRef): boolean {
  return (
    a.kind === b.kind &&
    a.number === b.number &&
    a.owner.toLowerCase() === b.owner.toLowerCase() &&
    a.repo.toLowerCase() === b.repo.toLowerCase()
  );
}

/** Is this error one that may be gone at the next try? */
export function isTransientGitHubError(error: unknown): boolean {
  return error instanceof GitHubApiError && (error.status === 0 || error.status >= 500 || isRateLimited(error));
}

/** The mention one comment of a bound resource is. */
function mentionOf(
  binding: BindingRow,
  event: BindingGitHubEvent,
  part:
    | { place: "issue" | "review"; id: number; body: string; url: string | undefined; inline?: InlineComment }
    | { place: "review_summary"; id: number; body: string; url: string | undefined; review: BindingGitHubEvent },
): MentionGitHubEvent {
  return {
    kind: "mention",
    id: `mention:${String(part.id)}`,
    owner: binding.owner,
    repo: binding.repo,
    number: binding.number,
    url: binding.url,
    actor: event.actor,
    body: part.body,
    at: event.at,
    commentId: part.id,
    resourceKind: binding.kind,
    commentKind: part.place,
    ...(part.url === undefined ? {} : { commentUrl: part.url }),
    ...("inline" in part && part.inline !== undefined ? { inline: part.inline } : {}),
    ...("review" in part ? { review: part.review } : {}),
  };
}

/** The number in an event id (`comment:123` → 123), or null. */
function idNumberOf(eventId: string): number | null {
  const match = /^[a-z_]+:(\d+)$/.exec(eventId);
  return match === null ? null : Number(match[1]);
}

export class BindingService {
  #host: BindingHost;
  #store: FactoryStore;
  #mentions: MentionSink | null = null;

  constructor(host: BindingHost) {
    this.#host = host;
    this.#store = host.store;
  }

  /** Where comments that name the bot go. Set once, when the Factory is wired. */
  setMentionSink(sink: MentionSink): void {
    this.#mentions = sink;
  }

  /** Every Binding, oldest first; one Session's when it names one. */
  list(sessionId?: string): Binding[] {
    return this.#store.listBindings(sessionId === undefined ? {} : { sessionId }).map(toBinding);
  }

  /** The Bindings the poller reads: active ones, but no pull request that was merged or closed. */
  targets(): WatchTarget[] {
    return this.#store.listWatchedBindings().map((row) => ({
      bindingId: row.id,
      sessionId: row.sessionId,
      agent: row.agent,
      owner: row.owner,
      repo: row.repo,
      kind: row.kind,
      number: row.number,
      url: row.url,
      identity: this.#identityOf(row.sessionId),
      ...(row.state === "open" ? {} : { closed: true }),
    }));
  }

  /** An issue that was closed while its Session went on is open again: so is its Binding. */
  reopened(target: WatchTarget): void {
    const binding = this.#store.getBinding(target.bindingId);
    if (binding === null || binding.state !== "closed" || binding.releasedAt !== null) return;
    this.#reopen(binding);
  }

  #reopen(binding: BindingRow): BindingRow {
    this.#host.log(
      `session ${binding.sessionId}: ${binding.url} is open again; the Binding ${binding.id} of the ${binding.agent} is too`,
    );
    const open = this.#store.updateBinding(binding.id, { state: "open" }) ?? binding;
    this.#mentions?.reconsider();
    return open;
  }

  /** The Git identity of a Session, its token read fresh from the secrets file; null without one. */
  #identityOf(sessionId: string): PollIdentity | null {
    const row = this.#store.getSession(sessionId);
    const resolved = row === null || row.identity === null ? null : this.#host.identities.resolve(row.identity);
    if (resolved === null || resolved.token === null || resolved.token === "") return null;
    return { id: resolved.identity.id, login: resolved.login, token: resolved.token };
  }

  /** Who is trusted on a Session's resources, and who the bot is there. */
  #contextOf(sessionId: string): GitHubWakeContext {
    const row = this.#store.getSession(sessionId);
    const project = row === null || row.project === null ? null : this.#host.projects.find(row.project);
    const resolved = row === null || row.identity === null ? null : this.#host.identities.resolve(row.identity);
    return { allowlist: project?.allowlist ?? [], login: resolved?.login ?? null };
  }

  /**
   * What a poll observed about a watched resource: its title (kept on the
   * Binding) and, for a pull request that is open and not a draft, the **"PR
   * ready for review"** notification.
   */
  observe(target: WatchTarget, snapshot: ResourceSnapshot): void {
    const binding = this.#store.getBinding(target.bindingId);
    if (binding === null) return;
    if (snapshot.title !== "" && snapshot.title !== binding.title) {
      this.#store.updateBinding(binding.id, { title: snapshot.title });
    }
    if (binding.kind !== "pr" || snapshot.state !== "open" || snapshot.draft) return;
    this.#raisePrReady(binding, snapshot.title || binding.title);
  }

  /** One notification per Session and pull request, however often it is observed. */
  #raisePrReady(binding: BindingRow, title: string | null): void {
    this.#host.notify({
      kind: "pr_ready",
      sessionId: binding.sessionId,
      dedupeKey: `pr_ready:${binding.sessionId}:${binding.number}`,
      lookUpResult: true,
      message:
        `Pull request ${binding.url}${title === null || title === "" ? "" : ` (${title})`} is open and not a draft, so it ` +
        "is ready for review. Review it on GitHub and merge it when it is right: the Agent never merges. It is " +
        "woken by comments, reviews and CI results, and its Binding ends when the pull request is merged or closed.",
    });
  }

  /**
   * Bind one Agent to one pull request or issue. The resource is read as the
   * poller reads it: what is there now goes into the answer's text and is the
   * cursor the first poll starts from, so nothing falls between the two.
   *
   * Two rules are the store's own keys: **at most one Agent per pull request or
   * issue** (`already_bound`) and **one Binding per kind per Agent**
   * (`agent_already_bound`). Watching what the Agent already watches changes
   * nothing, except that a resource that was closed and is open again is
   * watched again.
   *
   * `unreadAfter`: what was written after this time is not in anything the
   * Agent was told, so the first poll reports it.
   */
  async bind(
    sessionId: string,
    agent: string,
    params: Record<string, unknown>,
    options: { unreadAfter?: string | null } = {},
  ): Promise<BindOutcome> {
    const refuse = (status: number, code: string, message: string, transient = false): BindOutcome => ({
      ok: false,
      status,
      code,
      message,
      transient,
    });
    const rawKind = params.github;
    if (rawKind !== "pr" && rawKind !== "issue") {
      return refuse(
        400,
        "invalid_request",
        "`github` must be `pr` (a pull request) or `issue` (an issue); it was " + `${JSON.stringify(rawKind)}.`,
      );
    }
    const rawRef = params.ref;
    if (typeof rawRef !== "string") {
      return refuse(
        400,
        "invalid_request",
        "`ref` must be the pull request or issue to watch: its URL, `<owner>/<repo>#<n>` or `#<n>`.",
      );
    }
    const session = this.#store.getSession(sessionId);
    if (session === null) return refuse(404, "not_found", `there is no Session ${sessionId}.`);
    if (session.archived || (TERMINAL_SESSION_STATUSES as readonly string[]).includes(session.status)) {
      return refuse(409, "invalid_state", `the Session ${sessionId} is over, so none of its Agents can watch anything.`);
    }
    const project = session.project === null ? null : this.#host.projects.find(session.project);
    const parsed = parseWatchReference(rawKind, rawRef, { repo: project?.repo ?? null });
    if (!parsed.ok) return refuse(400, "invalid_reference", parsed.reason);
    const reference = parsed.reference;
    const identity = this.#identityOf(sessionId);
    if (identity === null) {
      return refuse(
        400,
        "identity_required",
        "this Session has no Git identity with a token, so it cannot watch GitHub: launch it in a Project with a " +
          "Git identity (or name one at launch).",
      );
    }
    const what = reference.kind === "pr" ? "pull request" : "issue";
    let snapshot: ResourceSnapshot;
    try {
      snapshot = await readResource(this.#host.github, reference, { token: identity.token, conditional: true });
    } catch (error) {
      const transient = isTransientGitHubError(error);
      if (!(error instanceof GitHubApiError)) {
        this.#host.log(`session ${sessionId}: the watch of ${reference.url} failed: ${errorMessage(error)}`);
        return refuse(502, "github_api_error", `the ${what} ${reference.url} could not be read.`, transient);
      }
      if (error.status === 404) {
        return refuse(
          400,
          "binding_not_found",
          `the GitHub API answered 404 for the ${what} ${reference.url}: check the repository and the number, ` +
            `and that the Git identity ${JSON.stringify(identity.id)} can read it.`,
        );
      }
      return refuse(
        502,
        "github_api_error",
        `the GitHub API answered ${error.status} for the ${what} ${reference.url}.`,
        transient,
      );
    }
    const accepted = (row: BindingRow, created: boolean): BindOutcome => ({
      ok: true,
      binding: toBinding(row),
      created,
      text: this.#host.secrets.redactAll(
        watchAcceptedText({
          kind: reference.kind,
          url: reference.url,
          owner: reference.owner,
          repo: reference.repo,
          number: reference.number,
          title: row.title ?? snapshot.title,
          draft: snapshot.draft,
          state: row.state === "open" ? snapshot.state : row.state,
          current: currentStateText(snapshot, this.#contextOf(sessionId)),
        }),
      ),
    });

    const mine = this.#store.getBindingForAgent(sessionId, agent, reference.kind);
    if (mine !== null && mine.host === DEFAULT_GITHUB_HOST && sameResource(mine, reference)) {
      if (mine.state !== "closed" || snapshot.state !== "open") return accepted(mine, false);
      this.#store.setBindingCursor(mine.id, baselineOf(snapshot, options));
      return accepted(this.#reopen(mine), false);
    }
    const holder = this.#store.getBindingByResource(
      DEFAULT_GITHUB_HOST,
      reference.owner,
      reference.repo,
      reference.kind,
      reference.number,
    );
    if (holder !== null) {
      return refuse(
        409,
        "already_bound",
        `the ${what} ${reference.url} already has a Binding: at most one Agent is bound to a pull request or issue ` +
          `(Session ${holder.sessionId}, Agent ${holder.agent}).`,
      );
    }
    if (mine !== null) {
      return refuse(
        409,
        "agent_already_bound",
        `this Agent is already bound to ${mine.url}: an Agent is responsible for one ` +
          `${what} at a time (it may hold one pull request Binding and one issue Binding).`,
      );
    }
    let binding: BindingRow;
    try {
      binding = this.#store.transaction(() => {
        const created = this.#store.createBinding({
          id: `bnd_${crypto.randomBytes(6).toString("hex")}`,
          sessionId,
          agent,
          host: DEFAULT_GITHUB_HOST,
          owner: reference.owner,
          repo: reference.repo,
          kind: reference.kind,
          number: reference.number,
          url: reference.url,
          title: snapshot.title,
        });
        this.#store.setBindingCursor(created.id, baselineOf(snapshot, options));
        if (snapshot.state === "open") return created;
        return this.#store.updateBinding(created.id, { state: snapshot.state }) ?? created;
      });
    } catch (error) {
      // The store's unique key is the rule's last word: a race between two
      // Sessions that watched the same pull request at once lands here.
      this.#host.log(`session ${sessionId}: the Binding to ${reference.url} was not stored: ${errorMessage(error)}`);
      return refuse(
        409,
        "already_bound",
        `the ${what} ${reference.url} could not be bound: another Agent bound it first.`,
      );
    }
    this.#host.log(
      `session ${sessionId}: the ${agent} is bound to ${what} ${reference.url} ` +
        `(Binding ${binding.id}, ${binding.state}${snapshot.draft ? ", a draft" : ""})`,
    );
    if (binding.kind === "pr" && binding.state === "open" && !snapshot.draft) {
      this.#raisePrReady(binding, snapshot.title);
    }
    return accepted(binding, true);
  }

  /** `POST /api/bindings`: bind one Agent exactly as its `watch` control tool would. */
  async create(
    sessionId: string,
    agent: string,
    params: Record<string, unknown>,
  ): Promise<{ binding: Binding; created: boolean }> {
    const outcome = await this.bind(sessionId, agent, params);
    if (!outcome.ok) throw new FactoryError(outcome.status, outcome.code, outcome.message);
    return { binding: outcome.binding, created: outcome.created };
  }

  /**
   * One event on a bound resource. When this returns it is recorded; when it
   * throws nothing is, and the poller delivers it again.
   *
   * A `merged` or `closed` event finishes the Binding, and a finished or
   * released Binding takes no more events. A comment that names the bot is a
   * **mention** and goes the mentions' way instead, never both.
   */
  receive(event: BindingGitHubEvent): void {
    const publish = this.#store.transaction(() => this.#record(event));
    publish?.();
  }

  /** Record what one event means; the answer tells the bus, once everything is stored. */
  #record(event: BindingGitHubEvent): (() => void) | null {
    const binding = this.#store.getBinding(event.bindingId);
    if (binding === null || binding.state !== "open" || binding.releasedAt !== null) return null;
    const session = this.#store.getSession(binding.sessionId);
    if (session === null) return null;
    const { login, allowlist } = this.#contextOf(session.id);
    // The bot's own comments and reviews are not news for it.
    if (event.actor !== null && login !== null && event.actor.toLowerCase() === login.toLowerCase()) return null;

    let told = event;
    const handle = this.#mentions?.handleOf(session.project) ?? null;
    if (this.#mentions !== null && handle !== null) {
      const id = event.inline?.id ?? idNumberOf(event.id);
      if (
        (event.kind === "comment" || event.kind === "review_comment") &&
        id !== null &&
        mentionsBot(event.body ?? "", handle)
      ) {
        this.#mentions.receive(
          mentionOf(binding, event, {
            place: event.kind === "comment" ? "issue" : "review",
            id,
            body: event.body ?? "",
            url: event.commentUrl,
            ...(event.inline === undefined ? {} : { inline: event.inline }),
          }),
        );
        return null;
      }
      if (event.kind === "review" && id !== null) {
        // The repository's list shows a review's inline comments one by one.
        // The ones that name the bot are taken here, with their review.
        const sink = this.#mentions;
        const comments = (event.comments ?? []).filter(
          (inline) =>
            !mentionsBot(inline.body, handle) ||
            sink.absorb(
              mentionOf(binding, event, { place: "review", id: inline.id, body: inline.body, url: inline.url, inline }),
              session.id,
              `delivered with the review ${String(id)}`,
            ),
        );
        told = { ...event, comments };
        const empty = (event.body ?? "").trim() === "" && comments.length === 0;
        if (empty && event.reviewState === "COMMENTED") return null;
        const named = [event.body ?? "", ...comments.map((inline) => inline.body)].some((body) => mentionsBot(body, handle));
        if (named && isAllowlisted(event.actor, allowlist)) {
          sink.receive(
            mentionOf(binding, event, {
              place: "review_summary",
              id,
              body: event.body ?? "",
              url: event.commentUrl,
              review: told,
            }),
          );
          return null;
        }
      }
    }

    const wake = this.#recordWake(binding, told);
    if (event.kind === "merged" || event.kind === "closed") {
      this.#store.updateBinding(binding.id, { state: event.kind });
      this.#host.log(
        `session ${binding.sessionId}: the Binding ${binding.id} to ${binding.url} is finished (${event.kind})`,
      );
    }
    return wake === null ? null : () => this.#host.publish(wake);
  }

  /** Wake a bound Agent for one event, now. Returns the wait kind, or null for a Session that is over. */
  wake(binding: BindingRow, event: BindingGitHubEvent): WaitEventKind | null {
    const wake = this.#recordWake(binding, event);
    if (wake === null) return null;
    this.#host.publish(wake);
    return wake.kind;
  }

  /**
   * Record the wake one event owes its Agent: a durable row keyed by the Agent
   * and the event's own id, so an event can never be delivered twice. The
   * message is built here, because the **trust** rule is the Factory's.
   */
  #recordWake(binding: BindingRow, event: BindingGitHubEvent): OwedEvent | null {
    const session = this.#store.getSession(binding.sessionId);
    if (session === null || session.archived) return null;
    if ((TERMINAL_SESSION_STATUSES as readonly string[]).includes(session.status)) return null;
    const context = this.#contextOf(session.id);
    const trusted = isAllowlisted(event.actor, context.allowlist);
    const kind = waitKindOfEvent(event.kind);
    // While an Agent waits for an answer, what a trusted person writes is for it,
    // also when another Agent holds the Binding. What was recorded before stays with
    // the Agent it went to. (Only writing has an id of its own: every merge is `merged`.)
    const isWriting = event.kind === "comment" || event.kind === "review_comment" || event.kind === "review";
    const asker = trusted && isWriting ? this.#store.openQuestions(session.id)[0]?.slot : undefined;
    const before = isWriting ? this.#store.findWaitWake(session.id, kind, event.id) : null;
    const agent = before?.slot ?? asker ?? binding.agent;
    const id = newWakeId();
    const row = this.#store.createWaitWake({
      id,
      sessionId: binding.sessionId,
      slot: agent,
      kind,
      ref: event.id,
      waitId: null,
      text: this.#host.secrets.redactAll(githubWakeText(event, context)),
      createdAt: new Date().toISOString(),
    });
    // The same event again: its wake is on its way, or was delivered.
    const owed: OwedEvent = { kind, sessionId: binding.sessionId, agent, ref: event.id };
    if (row.id !== id) return row.deliveredAt === null ? owed : null;
    if (asker !== undefined) this.#store.closeQuestion(session.id, asker);
    this.#host.log(
      `session ${binding.sessionId}: github ${event.kind} ${event.id} on ${binding.url} for the ${agent}` +
        `${event.actor === null ? "" : ` (by @${event.actor}${trusted ? ", allowlisted" : ", untrusted"})`}` +
        ` -> ${kind}`,
    );
    return owed;
  }
}

