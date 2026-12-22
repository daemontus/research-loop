# Creating an epic's issue set

An **issue set** is one epic's issues: every issue carries the epic's labels,
the issues that block it are linked to it with GitHub's **native blocked-by
dependency**, and the issues are created **in dependency order**.

Nothing is created until the issue set has been approved — in a planner
Session, by the reviewer (`approve_issue_set`). The Workflow hands you the
approved set and the issue ids; the commands below are what creates it.

## The repository

The Sandbox is a checkout of the repository the issues belong to. Resolve
`<owner>/<repo>` once, in the same shell as the commands below:

```sh
repo=$(gh repo view --json nameWithOwner --jq .nameWithOwner)
```

## The epic's labels

Every issue of the set carries `epic` and `epic/<epic>` (the epic's short
slug). Create them if they are not there yet — `--force` makes it idempotent:

```sh
gh label create 'epic' --force --repo "$repo"
gh label create 'epic/<epic>' --force --repo "$repo"
```

## Creating the issues, in dependency order

Create the blockers **first**: a dependent's edge names its blocker's issue
**id**, which only exists once the blocker does.

`gh issue create` prints the new issue's **URL**; its last path segment is the
issue's **number**. Keep it:

```sh
url=$(gh issue create --repo "$repo" \
  --title '<title>' --label 'epic' --label 'epic/<epic>' --label '<own label>' \
  --body-file - <<'PAT_A_MAT_ISSUE_BODY'
<the body: what the issue asks for, then its acceptance criteria as a checklist, then the epic>
PAT_A_MAT_ISSUE_BODY
)
number=${url##*/}
```

Then link each issue that blocks it. GitHub's dependencies API takes the
blocker's **issue id** (`--jq .id` of the blocker's issue — a global integer,
*not* its number):

```sh
blocker=$(gh api "repos/$repo/issues/$blocker_number" --jq .id)
gh api "repos/$repo/issues/$number/dependencies/blocked_by" -X POST -F issue_id="$blocker"
```

- `POST /repos/<owner>/<repo>/issues/<number>/dependencies/blocked_by` with
  `issue_id` = the blocker's id makes `<number>` **blocked by** that issue.
- Reading the edges back:
  `gh api "repos/$repo/issues/$number/dependencies/blocked_by" --jq '.[].number'`
  (the issues blocking it) and `.../dependencies/blocking` (the issues it
  blocks).
- Removing one:
  `gh api "repos/$repo/issues/$number/dependencies/blocked_by/$blocker_id" -X DELETE`.

Report the numbers you got — one per issue of the set — so the Factory can
record them on the Session's issue set.
