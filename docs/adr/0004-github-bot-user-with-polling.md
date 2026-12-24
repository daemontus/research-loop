# GitHub via a dedicated bot user account, with polling for events

Agents act on GitHub as a dedicated bot user with a fine-grained token, and the Factory learns about mentions, comments, reviews and CI by polling GitHub's notifications and events APIs. Event intake sits behind an `EventSource` interface.

**Why polling.** The Factory binds to localhost by default and can't receive webhooks without a public endpoint. Polling also makes the integration easy to test end to end.

## Considered Options

- **A GitHub App with webhooks.** It has better token scoping and is a real bot identity, but it needs a public URL or a tunnel. It can be added later behind `GitIdentity` and `EventSource`.

## Consequences

Agent reviews come from the same account that authored the PR. GitHub won't let an account approve its own PR, so agent reviews are comments or change requests, and the formal approval is always the human's. Agents never merge.

## Amendment: read the resources, not the notifications

The first poller asked `GET /notifications` which threads had changed and kept its
cursors in memory. That list needs a classic token with a scope of its own, tells
nothing about CI, and stays empty for an account that is not subscribed to a thread;
and whatever happened between a Binding and its first poll, or while the daemon was
down, was lost.

- **Each bound pull request and issue is read directly**, and each Project's
  repository through its lists of recently changed comments and issues. Conditional
  requests make a quiet poll free of charge.
- **One look is a pure comparison** of a snapshot with a stored cursor. The cursor is
  stored after the events in front of it were recorded, so a failure repeats an
  event and never drops one; every event's id makes the repeat harmless.
- **Which token** works depends on who owns the repository. A fine-grained token does
  not reach a repository where the bot is only a collaborator, and cannot read check
  runs; in most cases the bot needs a classic one (`docs/v2/github-setup.md`).
- **A Binding lasts as long as its Session.** When the Session ends its pull request
  and issue are free for another one; the row stays as the record.
