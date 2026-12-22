# CI status and logs

What the checks of a pull request (or a branch) say:

```sh
gh pr checks <number>                 # one line per check: pass, fail, pending
gh pr checks <number> --watch         # wait for them to settle
gh run list --branch feature/<short-name> --limit 10
gh api repos/{owner}/{repo}/commits/<sha>/status
gh api repos/{owner}/{repo}/commits/<sha>/check-runs
```

Reading what failed:

```sh
gh run view <run-id>                  # the failing jobs and steps
gh run view <run-id> --log-failed     # only the failed steps' logs
gh run view <run-id> --job <job-id> --log
```

The logs can be long: search them rather than reading every line.

```sh
gh run view <run-id> --log-failed > /scratch/ci.log 2>&1
rg -n "error|FAIL|panic|Traceback" /scratch/ci.log | head -50
```

Rules that apply here:

- A red check is something to fix on your branch and push again — never
  something to skip, silence or retry until it passes.
- Never merge because the checks are green. Green checks plus an approval are
  the Operator's cue to merge, not yours.
