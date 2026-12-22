# 30: Git identity and Projects

**Milestone:** M3. **Blocked by:** 07, 09, 18.

**What to build:**
- A Git identity: a GitHub bot user plus a fine-grained token, stored as a Secret. Inside Containers, a git credential helper serves it, and `gh` authentication is configured.
- A bundled `github` skill, attached automatically to Sessions with an identity. It covers `gh` recipes for: branches, PRs and draft PRs, reading reviews and inline comments, replying to threads, checking CI and reading failing logs, and linking issues. It also states the rules: never push to protected branches, never merge.
- Projects: a repo plus defaults (Environment, workflow, bindings, skills, Secrets, identity, recipients, Allowlist).
- Launching in a Project pre-fills the form. A clone source uses the identity. An issue URL can be the prompt.
- Test against a fake GitHub: a scripted fake `gh` on the PATH in a test Environment that records invocations, plus a local bare repo for git.

**Acceptance criteria**
- [x] End-to-end test: a Project launch clones with the identity from a local bare remote, the Agent pushes a branch through the credential helper, and the token is redacted everywhere.
- [x] The fake `gh` records the expected `pr create` call.
- [x] Test: an issue URL prompt is fetched through the (fake) API.

**Done (ticket 30):** `test/github-e2e.test.ts` (the Project launch over an HTTP remote that demands Basic auth, the push through the credential helper, the fake `gh` recording, the token sweep, the issue-URL prompt), `test/github-unit.test.ts`, `test/git-identities-api.test.ts`, `test/projects-api.test.ts`, `test/dashboard-projects.test.ts`; `docs/v2/api.md` → "Git identities and Projects (ticket 30)"; ADR-0013.

