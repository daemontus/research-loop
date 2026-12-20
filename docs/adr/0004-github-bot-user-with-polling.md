# GitHub via a dedicated bot user account, with polling for events

Agents act on GitHub as a dedicated bot user with a fine-grained token, and the Factory learns about mentions, comments, reviews and CI by polling GitHub's notifications and events APIs. Event intake sits behind an `EventSource` interface.

**Why polling.** The Factory binds to localhost by default and can't receive webhooks without a public endpoint. Polling also makes the integration easy to test end to end.

## Considered Options

- **A GitHub App with webhooks.** It has better token scoping and is a real bot identity, but it needs a public URL or a tunnel. It can be added later behind `GitIdentity` and `EventSource`.

## Consequences

Agent reviews come from the same account that authored the PR. GitHub won't let an account approve its own PR, so agent reviews are comments or change requests, and the formal approval is always the human's. Agents never merge.
