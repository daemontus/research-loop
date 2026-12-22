# Pull requests and draft PRs

Open the pull request from your branch into the base branch. The whole body
should say what changed and why, and link the issue it closes.

```sh
# a normal pull request
gh pr create --base <base> --head feature/<short-name> \
  --title "feat: <what changed>" \
  --body "What changed and why. Closes #<issue>"

# a draft pull request: open it while you are still working on it
gh pr create --draft --base <base> --head feature/<short-name> \
  --title "wip: <what changed>" --body "Still working on this."
```

`gh` takes the repository from the checkout's `origin` remote; pass `--repo
<owner>/<repo>` if you run it from somewhere else.

Working with a pull request that exists:

```sh
gh pr list --state open --head feature/<short-name>     # is there one already?
gh pr view --json number,title,state,isDraft,url,headRefName,baseRefName
gh pr view <number> --comments
gh pr edit <number> --title "..." --body "..."
gh pr ready <number>                                    # draft -> ready for review
gh pr comment <number> --body "..."                     # a comment in the conversation
gh pr diff <number>
```

Rules that apply here:

- **Never merge.** `gh pr merge`, a merge commit in a base branch and a
  `git merge` of the base into your branch to "resolve" things are all out of
  bounds. Merging is the Operator's decision.
- Do not approve a pull request (`gh pr review --approve` fails for the
  account that opened it); comment, or `--request-changes` when something must
  change.
- One branch, one pull request. Do not stack a second pull request on top of an
  unmerged one.
