# 02: Freeze v1 and scaffold pat-a-mat

**Milestone:** M1. **Blocked by:** none.

**What to build:**
- Move the whole v1 implementation (agent, control plane, orchestrator, config, scripts, tests, Dockerfile, entrypoint, `pi_config.json`, README) into a `v1/` folder, and keep it runnable from there with its tests passing.
- Create the pat-a-mat TypeScript project at the repo root:
  - strict TypeScript, run directly by Node, with no bundler for the backend;
  - a `pat-a-mat` command with a `serve` subcommand;
  - a daemon with a SQLite store under a data directory (default in the user's home, overridable by `PAT_A_MAT_HOME`);
  - token auth, localhost bind by default, and a health endpoint;
  - a static React + Vite dashboard shell served by the daemon (an empty page showing "Factory" and the daemon version);
  - typebox for shared schemas;
  - a test command running Node's test runner over TypeScript tests.
- Upgrade `@earendil-works/pi-ai` and `@earendil-works/pi-agent-core` to their latest versions.
- Add a minimal CI workflow (GitHub Actions, Linux) that runs both the v2 tests and the v1 tests. It cannot run here; just make it correct.

**Acceptance criteria**
- [ ] The v1 tests pass from `v1/`, and the v1 README states the new invocation path.
- [ ] `pat-a-mat serve` starts, refuses requests without the token, and answers the health check with the token.
- [ ] The dashboard shell loads in a browser via the daemon.
- [ ] Both test suites pass with one command each.
- [ ] The root README briefly describes pat-a-mat and links to `v1/`.

