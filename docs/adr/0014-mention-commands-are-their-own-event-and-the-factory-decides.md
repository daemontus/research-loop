# `@mention` commands are their own event, and the Factory decides what one is

Ticket 34 turns a comment that names the bot into a command or a message. It
needs something ticket 31's `EventSource` does not produce: ticket 31's events
are **about a Binding** (`bindingId`, `sessionId`, `agent`), and the mention that
matters most — an allowlisted user's command on an issue **with no Binding** —
has none of those. This ADR fixes the event shape, where a mention comes from,
who decides whether it is a command, and what a comment can cause at most once.

## Decision

- **A mention is its own event kind, not a Binding event.** `GitHubEvent` is a
  discriminated union: `BindingGitHubEvent` (ticket 31's six kinds, unchanged)
  and `MentionGitHubEvent` (`kind: "mention"`), which carries what a comment is
  — `owner`, `repo`, `number`, `url`, `actor`, `body`, `at`, the **comment's own
  id** (`commentId`) and whether the resource is an issue or a pull request.
  Nothing is invented to make a mention look like a Binding event: a mention on
  an unbound issue has no Binding, no Session and no Agent yet.
- **Where mentions come from.** The polling `EventSource` keeps polling
  Bindings for Binding events, and adds a **mention sweep**: the notifications
  API's own subjects whose repository a Project names (`MentionSource`: the
  repository, the login of the Git identity the Project names — the handle a
  mention has to name — and that identity's token), whose comments are read
  for comments naming that login — the issue's or pull request's conversation
  (`commentKind: "issue"`) and, for a pull request, its inline review comments
  (`commentKind: "review"`; GitHub's issue and review comments share one id
  space, so one cursor covers both). This is what lets an **unbound** issue's
  mention in at all: a Binding target list can never name it. **What the first
  sweep of a resource skips is bounded by the sweep's own first cycle** (the
  clock at the first poll, not "the first time we look at the resource"): a
  comment written before it was there before the Factory looked for mentions
  and is not one; a comment written since is one — including the mention
  whose notification brought the resource in. After that the cursor is the
  comment id, as for a Binding. The same comment can therefore arrive twice on
  a bound resource (the Binding's `comment` or `review_comment` event and the
  `mention` event); the Factory skips the Binding event whose body names the
  Project's bot handle and delivers it once (below).
- **The bot handle is the Project's identity login.** A mention has to name the
  login of the Git identity the Project names — never some other stored
  identity — case-insensitively. A Project with no identity has no handle, so
  no mention there is ever a command. A comment naming another login, or the
  bot's own comment, is ignored in silence: it may be a conversation between
  humans, and answering it would be noise.
- **The Factory decides, with ticket 31's one trust rule.** `isAllowlisted`
  (empty Allowlist = trusts nobody) is the gate, and `githubWakeText` is still
  the only text an untrusted comment reaches an Agent with. On a resource that
  **has a Binding**, an allowlisted mention is passed to the bound Agent as a
  **human message** (`origin: "github"` — a message from an allowlisted user,
  not from the Operator) and anyone else's keeps ticket 31's untrusted-comment
  wake, unchanged. On a resource with **no Binding**, only an allowlisted
  author's command on an **issue** of a Project is a command: it starts a
  Session through `Factory.launch` and binds the Session's first Slot to the
  issue. A pull request, a non-Project repository, a user not on the Allowlist,
  an unknown Workflow and a malformed command start nothing.
- **One comment, one handling — in the database.** The factory **claims the
  comment's id** (`mention_commands`, `INSERT OR IGNORE`) before it does
  anything. That single claim is what makes a mention idempotent across a
  re-poll, a restart that replays an event file, and the two readers of a bound
  resource's comment; and it is what makes a **reply happen at most once**. The
  row records what came of the mention (`started`, `routed`, `replied`,
  `refused`, `ignored`, `failed`), the Session it named and the reply posted.
  Two mentions of one unbound issue cannot start two Sessions either: the first
  holds the issue while it launches and the store's unique `bindings_resource`
  is the backstop. A Session whose issue Binding cannot be made is aborted
  rather than left running unattached.
- **Replies are opt-in and per Project.** `Project.replyToMentions` (default
  **false**) posts one polite comment through the GitHub API client. A mention
  on a repository that is **not a Project** is never replied to: there is no
  Project whose setting could ask for one.

## Considered Options

- **Filling in fake `bindingId`/`sessionId`/`agent` fields on a mention event**
  so ticket 31's routing code could take it unchanged. Rejected: the fields
  would be lies, and the routing code would have to special-case them anyway.
- **Reusing the Binding's `comment` wake for every mention** (no new kind).
  Rejected: that wake only exists for a Binding, and the command that starts a
  Session has no Binding yet.
- **Polling every open issue of every Project's repository.** Rejected: cost
  grows with the repository. The notifications API already tells the Factory
  what needs looking at — GitHub notifies an account that is `@mentioned`.
- **Matching a mention's repository by the Project's `repo.url` as a
  `github.com` URL only.** Rejected: a local or self-hosted mirror of the same
  repository would never match, and that is exactly what a test clones from. The
  last two segments of any other URL or path are the same `<owner>/<repo>`; two
  Projects naming one repository make a mention there ambiguous, and an
  ambiguous mention is not a command.
- **A per-Factory reply switch, or replying to everything.** Rejected: the
  ticket asks for a per-Project setting, default off, so a Factory that was
  never told to speak stays silent on GitHub.

## Consequences

- Ticket 31's `#onGitHubEvent` skips a `comment`/`review_comment` event whose
  body names the bot: a mention has one delivery path (the mention event), and
  an untrusted mention on a bound resource records the same wake the comment
  event would have (keyed by `comment:<id>`), so nothing is delivered twice.
- A mention routed to an Agent is a **human message** (`human_messages.origin =
  "github"`), so it wakes a waiting Agent, reaches a working one at its next
  turn boundary and wakes one parked at Final approval — the same seam the
  Operator's messages use. A message to a Session that is over, or to a
  finished Binding, is refused and logged (never silent), and the Project's
  `replyToMentions` adds one polite comment.
- The mention records are not exposed through an API route; they are in the
  store (`mention_commands`) and in the daemon log.
- Nested Agent keys work as they are: a mention on an issue an epic run owns
  finds the issue Binding and passes the message to its worker (`sa-N.worker`).
- Nothing here contacts GitHub in a test: the fake `EventSource`, the loopback
  fake GitHub API (which now accepts and records the reply's POST) and a scripted
  GitHub in memory cover both the poller and the Factory.

## Amendment: a mention is stored first, and worked on until it is settled

- **Where mentions come from** is now the repository's own lists of comments, inline
  review comments and new issues (ADR-0004's amendment), not the notifications. The
  place reached is stored, so a mention written while the daemon was down is a
  command after the restart. The description of a newly opened issue counts too.
- **The key is the kind of comment and its id.** Conversation comments and inline
  comments are numbered separately: the same number can be two comments.
- **The claim is no longer the end.** Claiming a comment before acting made sure that
  nothing happened twice, and lost the command when the daemon stopped or GitHub
  failed in between. The whole event is stored, and it is taken up again after a
  restart and after an error that may pass. The Session is stored together with the
  mention it is for, so another try finds it instead of starting a second one.
- **A Session that is over holds no issue**: a new command there starts a new Session
  instead of being refused.
- **A mention is settled when an Agent has read it**, not when it was put in its
  queue. One that a finishing Session did not read, and one on an issue that was
  closed under a working Session, are handled when that Session is over. After an
  abort the unread one is refused: the Operator stopped the work.
- **Only the author's own words are a command.** A mention in a quote, in code or in
  an HTML comment is none: "Quote reply" puts a stranger's text into a comment of an
  allowlisted user.
