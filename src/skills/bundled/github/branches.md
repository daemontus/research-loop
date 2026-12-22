# Branches

Work on a branch of your own, always. `<base>` below is the Project's base
branch (usually `main`).

```sh
# start from an up-to-date base
git fetch origin
git switch -c feature/<short-name> origin/<base>

# ...edit, then commit (the bot is already the git author)
git add -A && git commit -m "feat: <what changed>"

# push YOUR branch: the credential helper answers for you
git push -u origin feature/<short-name>
```

Checking where you are:

```sh
git status --short --branch
git log --oneline origin/<base>..HEAD     # what this branch adds
git diff --stat origin/<base>...HEAD      # what changed in it
git branch --show-current
```

Rules that apply here:

- Push only branches named after the work (`feature/…`, `fix/…`, `docs/…`,
  `chore/…`). **Never push to protected branches** — not `main`, not any
  branch the repository protects, not with `--force`.
- If a push is refused, read the error: a protected branch, a non-fast-forward
  or a rejected hook is a message for your result, not something to work
  around with `--force`.
