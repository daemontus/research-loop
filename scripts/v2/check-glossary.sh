#!/usr/bin/env bash
#
# Vocabulary check: the words `GLOSSARY.md` says to avoid, in the code, the
# comments, the UI text and the docs of this repository (v2 only — `v1/` is
# frozen, and `docs/v2/SPEC.md` and `docs/v2/tickets/` are the task's own words
# quoted verbatim, so they are not ours to rewrite).
#
#   bash scripts/v2/check-glossary.sh            # check the repository
#   bash scripts/v2/check-glossary.sh <path>...  # check just those paths
#
# Exit code 0 when nothing offends; 1 when at least one line does — each hit is
# printed as `<file>:<line>: <what>: <text>`. A hit is a word `GLOSSARY.md`'s
# "_Avoid_" lines forbid for a domain concept, used for that concept.
#
# What is checked, and why each pattern is a phrase rather than a bare word:
# many of the avoided words are ordinary English (server, snapshot, task,
# monitor, sleep, key, idle, job, watch) and some are glossary terms in their
# own right (orchestrator, planner and role names; `placeholder` as an HTML
# attribute; `worktree` as a way to explain what the store does NOT do; `Rate
# limit` when quoting a provider's HTTP 429). Only the phrases whose only
# reason to appear is naming a concept the glossary names differently are
# listed, and each one names the term to use instead.
#
# Exclusions, all of them listed here so a reader can argue with them:
#   - v1/                     frozen previous implementation (ticket 02)
#   - docs/v2/SPEC.md         the specification, quoted as written
#   - docs/v2/tickets/        the tickets, quoted as written
#   - GLOSSARY.md             the list of avoided words itself
#   - node_modules/, dist/, .git/, v1/node_modules/ — not our text
#   - scripts/v2/check-glossary.sh itself — it holds the pattern list
#   - the synthetic fixture of test/glossary-check.test.ts is written to a temp
#     folder, never into the repository, and this script is pointed at it
#
# The check is line-based: an avoided phrase broken across two lines (a wrapped
# paragraph) is not seen. Keep such a phrase out of our own prose entirely
# rather than relying on this script to catch it.
#
set -u

cd "$(dirname "${BASH_SOURCE[0]}")/../.."
REPO_ROOT="$PWD"

# Phrase@term the glossary prefers. `@` separates the two because a pattern
# may itself hold a `|`.
PATTERNS=(
  "control[- ]plane@Factory (the service)"
  "toolbox( variant)?s?@Environment"
  "whitelist(ed|s)?@Allowlist"
  "blacklist(ed|s)?@Allowlist"
  "todo[ -]list@Plan"
  "roadmap@Plan"
  # `\b` so GitHub's own "Personal access tokens" is not a hit: the avoided
  # word is "persona" / "personas", not any word starting with it.
  "\\bpersona(s)?\\b@Agent definition"
  "agent[ -]type(s)?@Agent definition"
  "base agent@Agent definition"
  "child[ -]session(s)?@Subagent"
  "sub[ -]run(s)?@Subagent"
  "handoff message@Control tool"
  "merge conflict(s)?@Conflict"
  "build[ -]dir(s)?@Cache path"
  "upload[ -]dir(s)?@Import root"
  "reviewer sandbox@Notes"
  "advisor sandbox@Notes"
  "researcher sandbox@Sandbox"
  "summarisation strategy@Compaction strategy"
  "automatic(ally)? merg(e|ing)@Integration (there is none: fast-forward only)"
)

# Paths this script reads, relative to the repository root.
SCAN_PATHS=(
  "src"
  "web/src"
  "test"
  "scripts"
  "bin"
  "README.md"
  "AGENTS.md"
  "docs/v2/PROGRESS.md"
  "docs/v2/api.md"
  "docs/v2/workflows.md"
  "docs/v2/smoke-test.md"
  "docs/v2/compaction.md"
  "docs/v2/github-setup.md"
  "docs/v2/sandbox-store.md"
  "docs/v2/prototypes/01-overlay.md"
  "docs/adr"
)

if [ "$#" -gt 0 ]; then
  SCAN_PATHS=("$@")
fi

status=0

# One grep per pattern, over the files that exist.
files=()
for path in "${SCAN_PATHS[@]}"; do
  [ -e "$path" ] || continue
  if [ -d "$path" ]; then
    while IFS= read -r file; do
      files+=("$file")
    done < <(find "$path" -type f \
      \( -name '*.ts' -o -name '*.tsx' -o -name '*.mjs' -o -name '*.md' -o -name '*.sh' -o -name '*.css' -o -name '*.html' -o -name '*.json' \) \
      -not -path '*/node_modules/*' -not -path '*/dist/*' -not -path '*/.git/*' \
      -not -path 'scripts/v2/check-glossary.sh' | sort)
  else
    files+=("$path")
  fi
done

if [ "${#files[@]}" -eq 0 ]; then
  echo "check-glossary: nothing to scan" >&2
  exit 2
fi

for entry in "${PATTERNS[@]}"; do
  pattern="${entry%%@*}"
  prefer="${entry#*@}"
  # -H always prints the file name, -I skips binary files, -n prints line
  # numbers, -i ignores case.
  while IFS= read -r hit; do
    [ -n "$hit" ] || continue
    file="${hit%%:*}"
    rest="${hit#*:}"
    line="${rest%%:*}"
    text="${rest#*:}"
    # Strip the repository prefix for readable output.
    shown="${file#"$REPO_ROOT"/}"
    printf '%s:%s: %s — use "%s":%s\n' "$shown" "$line" "$pattern" "$prefer" "$text"
    status=1
  done < <(grep -HrniI -E -- "$pattern" "${files[@]}" 2>/dev/null)
done

if [ "$status" -eq 0 ]; then
  echo "check-glossary: ${#files[@]} files checked, no avoided term found"
fi
exit "$status"
