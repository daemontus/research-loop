# Linking issues

A pull request closes the issue it is for through a **closing keyword** in its
body (or in a commit message):

```
Closes #12
Fixes #12
Resolves #12
```

Keep the keyword on its own line, one per issue:

```sh
gh pr create --base <base> --head feature/<short-name> \
  --title "fix: <what changed>" \
  --body "Fixes #12.

<what changed and why>"
```

Referencing an issue without closing it: `Refs #12`, or a comment.
Opening a pull request without closing anything: just describe it, and say so
if the issue is only partly addressed.

Reading an issue and talking on it:

```sh
gh issue view 12 --json number,title,state,body,labels,author,url
gh issue view 12 --comments
gh issue list --state open --label bug --limit 20
gh issue comment 12 --body "Working on this in #<pull-request-number>."
gh issue edit 12 --add-label in-progress
```

On a pull request that fixes an issue, a short comment on the **issue** is what
tells the person who reported it where the work is:

```sh
gh issue comment 12 --body "Opened #<pull-request-number> for this."
```
