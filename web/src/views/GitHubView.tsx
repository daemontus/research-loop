import { useState, type JSX } from "react";

import {
  checkGitIdentity,
  fetchBindings,
  fetchGitHubStatus,
  fetchMentions,
  fetchSessions,
  type Binding,
  type GitHubIdentityStatus,
  type GitHubRateBudget,
  type GitIdentityCheck,
  type Mention,
  type Session,
} from "../api.ts";
import { Problems } from "../forms/fields.tsx";
import { dateTimeLabel, issueOf, statusLabel } from "../format.ts";
import { useAction, useResource } from "../hooks.ts";

const STATE_LABEL: Record<GitHubIdentityStatus["state"], string> = {
  idle: "nothing to read: no Project uses it and it has no open pull request or issue",
  waiting: "waiting for its first poll",
  ok: "reading GitHub",
  failing: "GitHub could not be read; it is tried again",
  unauthorized: "GitHub refuses its token",
};

/** Why a mention came to what it did, in a word; `received` is still on its way. */
function mentionLabel(mention: Mention): string {
  if (mention.action !== "received") return mention.action;
  if (mention.nextAttemptAt === null) return "received";
  return `tried ${mention.attempts} times, again at ${dateTimeLabel(mention.nextAttemptAt)}`;
}

function budgetLabel(budget: GitHubRateBudget): string {
  const left = budget.remaining === null ? "unknown" : String(budget.remaining);
  const reset = budget.resetAt === null ? "" : `, full again at ${dateTimeLabel(budget.resetAt)}`;
  return `${left} of ${budget.limit ?? "an unknown number of"} requests left${reset}`;
}

/**
 * What the Factory reads on GitHub and what came of it: how the polling of each
 * Git identity goes, every mention of the bot with its outcome, and the pull
 * requests and issues Agents are responsible for.
 */
export function GitHubView({ token }: { token: string }): JSX.Element {
  const status = useResource((signal) => fetchGitHubStatus(token, signal), [token]);
  const mentions = useResource((signal) => fetchMentions(token, signal), [token]);
  const bindings = useResource((signal) => fetchBindings(token, signal), [token]);
  const sessions = useResource((signal) => fetchSessions(token, signal), [token]);
  const issues = (sessions.data ?? []).filter((session) => issueOf(session) !== null);
  const reload = (): void => {
    status.reload();
    mentions.reload();
    bindings.reload();
    sessions.reload();
  };
  const interval = status.data?.intervalSeconds ?? null;

  return (
    <div className="stack">
      <section className="panel" data-testid="github-status">
        <h2>GitHub</h2>
        <p className="muted">
          {status.data === null
            ? "Reading…"
            : interval === null
              ? "Nothing polls GitHub in this Factory."
              : `Each Git identity is polled about every ${interval} seconds.`}{" "}
          <button type="button" className="link" data-testid="github-reload" onClick={reload}>
            Reload
          </button>
        </p>
        <Problems
          of={[
            ["The polling status", status.error],
            ["The mentions", mentions.error],
            ["The Bindings", bindings.error],
            ["The Sessions", sessions.error],
          ]}
        />
        {status.data !== null && status.data.identities.length === 0 ? (
          <p className="status">
            No Git identity yet. <a href="#/identities">Add the bot&apos;s.</a>
          </p>
        ) : null}
        {(status.data?.identities ?? []).map((identity) => (
          <IdentityStatus key={identity.identity} token={token} identity={identity} />
        ))}
      </section>

      <section className="panel">
        <h2>Mentions</h2>
        {mentions.data === null ? null : mentions.data.length === 0 ? (
          <p className="status" data-testid="mentions-empty">
            The Factory has seen no mention of a bot yet.
          </p>
        ) : (
          <ul className="github-list" data-testid="mentions">
            {mentions.data.map((mention) => (
              <MentionRow key={mention.id} mention={mention} />
            ))}
          </ul>
        )}
      </section>

      {issues.length === 0 ? null : (
        <section className="panel">
          <h2>Issues with a Session</h2>
          <ul className="github-list" data-testid="session-issues">
            {issues.map((session) => (
              <IssueRow key={session.id} session={session} />
            ))}
          </ul>
        </section>
      )}

      <section className="panel">
        <h2>Pull requests and issues of Agents</h2>
        {bindings.data === null ? null : bindings.data.length === 0 ? (
          <p className="status" data-testid="bindings-empty">
            No Agent is responsible for a pull request or an issue.
          </p>
        ) : (
          <ul className="github-list" data-testid="bindings">
            {bindings.data.map((binding) => (
              <BindingRow key={binding.id} binding={binding} />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function IdentityStatus({ token, identity }: { token: string; identity: GitHubIdentityStatus }): JSX.Element {
  const [result, setResult] = useState<GitIdentityCheck | null>(null);
  const check = useAction();
  const run = (): void => {
    setResult(null);
    void check.run(async () => setResult(await checkGitIdentity(token, identity.identity)));
  };
  const trouble = identity.state === "failing" || identity.state === "unauthorized";
  return (
    <div className="github-identity" data-testid="github-identity" data-identity={identity.identity} data-state={identity.state}>
      <h3>@{identity.login}</h3>
      <p className={trouble ? "error" : "status"} data-testid="github-identity-state">
        {identity.hasToken ? STATE_LABEL[identity.state] : "it has no token, so nothing is read"}
      </p>
      <ul className="muted">
        <li>
          Last read in full: {identity.lastSuccessAt === null ? "not yet" : dateTimeLabel(identity.lastSuccessAt)}
          {identity.nextPollAt === null ? "" : `; next poll at ${dateTimeLabel(identity.nextPollAt)}`}
        </li>
        {identity.lastError === null ? null : (
          <li data-testid="github-identity-error">
            Last error, at {dateTimeLabel(identity.lastError.at)}: {identity.lastError.message}
          </li>
        )}
        {identity.rateBudget === null ? null : <li>{budgetLabel(identity.rateBudget)}</li>}
        {identity.repositories.map((repository) => (
          <li key={`${repository.owner}/${repository.repo}`} data-testid="github-repository">
            {repository.owner}/{repository.repo}: {repository.mentions ? "read for mentions" : "not read for mentions"},{" "}
            {repository.bindings} watched
            {repository.error === null ? null : <span className="error"> — {repository.error.message}</span>}
          </li>
        ))}
      </ul>
      <button type="button" data-testid="check-identity" disabled={check.busy} onClick={run}>
        {check.busy ? "Asking GitHub…" : "Check the token"}
      </button>
      {check.error === null ? null : (
        <p className="error" role="alert">
          {check.error}
        </p>
      )}
      {result === null ? null : (
        <div data-testid="identity-check" data-ok={result.ok ? "true" : "false"}>
          <p className="status">
            {result.ok ? "The token works" : "The token does not work as it should"}
            {result.tokenLogin === null ? "" : `: it belongs to @${result.tokenLogin}`}
            {result.tokenKind === null ? "" : `, ${result.tokenKind}`}
            {result.scopes === null ? "" : `, scopes ${result.scopes.join(", ") || "none"}`}.
          </p>
          {result.problems.length === 0 ? null : (
            <ul className="warning">
              {result.problems.map((problem) => (
                <li key={problem}>{problem}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

function MentionRow({ mention }: { mention: Mention }): JSX.Element {
  return (
    <li data-testid="mention" data-action={mention.action}>
      <div>
        <a href={mention.commentUrl ?? mention.url} target="_blank" rel="noreferrer">
          {mention.owner}/{mention.repo}#{mention.number}
        </a>{" "}
        <strong data-testid="mention-action">{mentionLabel(mention)}</strong>{" "}
        <span className="muted">
          {mention.actor === null ? "" : `by ${mention.actor}, `}
          {dateTimeLabel(mention.createdAt)}
        </span>{" "}
        {mention.sessionId === null ? null : (
          <a href={`#/sessions/${encodeURIComponent(mention.sessionId)}`} data-testid="mention-session">
            Session
          </a>
        )}
      </div>
      {mention.text === null ? null : <div className="github-text">{mention.text}</div>}
      {mention.detail === null ? null : (
        <div className={mention.action === "failed" || mention.action === "refused" ? "error" : "muted"}>
          {mention.detail}
        </div>
      )}
    </li>
  );
}

/** An issue a Session was started from: it stays here with that Session's status, bound to an Agent or not. */
function IssueRow({ session }: { session: Session }): JSX.Element | null {
  const issue = issueOf(session);
  if (issue === null) return null;
  return (
    <li data-testid="issue-session">
      <a href={issue.url} target="_blank" rel="noreferrer">
        Issue {issue.owner}/{issue.repo}#{issue.number}
      </a>{" "}
      <strong>{statusLabel(session.status)}</strong>{" "}
      <a href={`#/sessions/${encodeURIComponent(session.id)}`}>Session</a>
    </li>
  );
}

function BindingRow({ binding }: { binding: Binding }): JSX.Element {
  // Optional here: a daemon older than the field does not send it.
  const released = ((binding as { releasedAt?: string | null }).releasedAt ?? null) !== null;
  return (
    <li data-testid="binding" data-state={binding.state}>
      <a href={binding.url} target="_blank" rel="noreferrer">
        {binding.kind === "pr" ? "Pull request" : "Issue"} {binding.owner}/{binding.repo}#{binding.number}
      </a>{" "}
      <strong>{binding.state}</strong> <span className="muted">{binding.title ?? ""}</span>{" "}
      <a href={`#/sessions/${encodeURIComponent(binding.sessionId)}`}>Session</a>{" "}
      <span className="muted">
        Agent {binding.agent}
        {released ? " — no longer watched: its Session is over" : ""}
      </span>
    </li>
  );
}
