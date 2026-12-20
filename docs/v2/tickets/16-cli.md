# 16: CLI

**Milestone:** M1. **Blocked by:** 04.

**What to build:** a thin `pat-a-mat` CLI over the daemon API:
- `launch` (prompt or prompt file, workflow, model, environment, sandbox source);
- `ls`;
- `pause`;
- `resume`;
- `abort`;
- `message <agent> "..."`;
- `export`.

**Acceptance criteria**
- [ ] End-to-end test that drives a faux Session entirely through the CLI.
- [ ] `--help` documents every command.

