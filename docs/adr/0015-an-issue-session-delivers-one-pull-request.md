# A Session started from an issue delivers one pull request, and the merge is its Final approval

A Session started by a mention on a GitHub issue, or with an issue's URL as its
prompt, used to know its issue only as words in the prompt (a mention did not
even have those). Its work ended in the Sandbox, and nobody opened a pull
request. Only an epic's issue workers did, in a phase of their own that found
its branch by matching the prompt and assumed the base branch was `main`.

## Decision

- **The issue is data on the Session.** `Session.issue` holds the repository,
  the number, the URL, the branch to work on and the base branch. It is written
  once, at launch. A Subagent is given one the same way
  (`SubagentRequest.issue`), and a Workflow reads it as `host.issue`.
- **One delivery phase, shared.** `src/workflows/deliver.ts` has the state
  `issue_pull_request`, the `finish_issue` tool and every text about branches
  and pull requests. `epic-issue`, `one-shot` and `planned-one-shot` use it as
  their last phase. `multi-task` starts one `epic-issue` Subagent over the
  accepted work, because its orchestrator only reads the Sandbox.
- **The order is work, internal review, pull request.** Nothing is pushed
  before the Session's own reviewer accepted it. The worker then stays with the
  pull request: it answers reviews, comments and failed CI on the same branch.
- **The human's merge or close is the Final approval.** Merging is a stronger
  sign-off than a button in the Dashboard, given where the change is read, and
  the Factory never does it. Asking again afterwards could change nothing. So
  `finish_issue` completes the Session, and it is refused while the pull request
  is open. Work that changed no file has no pull request to merge
  (`noPullRequest`); there the Operator gives Final approval as before. An
  epic's issue worker cannot say that, because the issues it blocks start from
  its merge.
- **The base branch is the Project's**, else the one the clone was asked for,
  else the repository's default, read from the fresh clone's `.git/HEAD` as
  text. The branch is `issue/<n>` for an epic and `issue/<n>-<session>` for a
  Session, so a second Session on one issue cannot push onto the first one's
  branch.
- **The issue's text is trusted only when its author is.** The rule for
  comments (ticket 31) now covers issues: an author on the Project's Allowlist,
  or the bot itself, writes instructions; anyone else's title and description
  are quoted, line by line, as untrusted data. What the commander wrote in the
  mention is a section of its own and is always trusted.

## When it does not apply

`Session.issue` stays null, and the Session ends with Final approval as any
other, when the Workflow has no such phase (`planner`), the Sandbox is not a
clone of the issue's repository, the Session has no Git identity, or the
Session runs an epic (each of its issues has a pull request already).

## Considered options

- **Final approval before the push.** Rejected: it stops every Session for a
  person before there is anything to look at on GitHub, and the pull request
  then asks the same person again.
- **Final approval after the merge.** Rejected: it can no longer refuse
  anything.
- **The Factory opens the pull request itself.** Rejected: git never runs on
  Sandbox content on the host (ticket 14), and the worker writes a better
  description of its own work.

## Consequences

- A Session started from an issue stays active until its pull request is
  settled. It waits without tokens, a Provider slot or, after the idle grace, a
  Container.
- While a multi-task Session delivers, its own status stays
  `reviewer_reviewing`; the Subagent's status says `issue_pull_request`.
