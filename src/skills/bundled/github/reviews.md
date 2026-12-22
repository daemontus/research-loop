# Reviews and inline comments

Reading what a reviewer (human or bot) said:

```sh
gh pr view <number> --json reviews,comments,state
gh api repos/{owner}/{repo}/pulls/<number>/reviews
gh api repos/{owner}/{repo}/pulls/<number>/comments      # inline review comments
gh api repos/{owner}/{repo}/issues/<number>/comments     # the conversation
```

An inline review comment carries `path` (the file), `line` (or
`original_line`), `body`, `id`, `user.login`, `in_reply_to_id` and the review
it belongs to (`pull_request_review_id`). Read the whole thread before
answering it.

Replying to an inline thread — reply **in the thread**, not as a new top-level
comment, so the reviewer is notified and the conversation stays together:

```sh
# <comment_id> is the id of the comment that started the thread (its
# in_reply_to_id is null, or it is the one you were asked about)
gh api -X POST repos/{owner}/{repo}/pulls/<number>/comments/<comment_id>/replies \
  -f body="Fixed in <sha>: <what you changed>"
```

Replying to the conversation or to a review's summary:

```sh
gh pr comment <number> --body "..."
gh api -X POST repos/{owner}/{repo}/pulls/<number>/reviews/<review_id>/comments -f body="..."
```

Leaving your own review of someone else's pull request:

```sh
gh pr review <number> --comment --body "Reviewed: ..."
gh pr review <number> --request-changes --body "Please change ..."
```

Rules that apply here:

- **Never merge** a pull request because a review is positive; hand it back to
  the Operator.
- An approval is the human's. Use `--comment` or `--request-changes`.
- Address the comment in a commit, then reply with the commit's short SHA so
  the reviewer can find the change.
