# AGENTS.md

## Agent skills

### Issue tracker

Issues live in GitHub Issues for `daemontus/research-loop`, managed with the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Domain docs

Single-context: `GLOSSARY.md` + `docs/adr/` at the repo root. See `docs/agents/domain.md`.

> **pat-a-mat v2 session:** issues for this work are local files in `docs/v2/tickets/`, not GitHub issues. Do not use `gh`.

## pat-a-mat (v2) layout

The repository root is the **pat-a-mat** project, a software factory. `v1/` is the frozen
previous implementation (researcher + advisor loop): it may only be touched to keep it
runnable, and its tests are `cd v1 && npm install && npm test`.

- `bin/`, `src/` — the Factory daemon and the `pat-a-mat` command, in strict TypeScript that
  Node runs directly (type stripping, no bundler). Relative imports carry the `.ts`
  extension; no enums, namespaces or parameter properties.
- `web/` — the Dashboard, React + Vite, built to `dist/web` (never committed).
- `test/` — `node --test` suites over TypeScript; `npm test` at the root builds the
  Dashboard first and runs them.
- `scripts/v2/` — v2 tooling: the ticket 01 Overlay prototype, the glossary check, the smoke run,
  the test runner behind the npm scripts (`run-tests.ts`), the compaction comparison harness (`compare-compaction.ts`) and its transcript fixture. Not part of v1.
- `docs/` — shared with both: `docs/v2/SPEC.md`, `docs/v2/tickets/`,
  `docs/v2/PROGRESS.md`, `docs/adr/`, `docs/PROTOCOL.md` (the frozen v1 protocol).
- `GLOSSARY.md` — the domain vocabulary. Use its terms in code, docs and reports, and
  never the words listed under "Avoid".

Commands: `npm run typecheck`, `npm run test:unit` (fast: no Podman, no browser), `npm run test:e2e`, `npm test` (both), `npm run build`, `npm run dev:web`,
`node bin/pat-a-mat.ts serve --help`. The Dashboard browser test needs Chromium once:
`npx playwright install chromium`.
