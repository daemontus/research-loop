# 03: Tracer bullet: a one-shot Session end to end

**Milestone:** M1. **Blocked by:** 02.

**What to build:** the thinnest complete path through the whole system.
- An Operator launches a Session through the REST API with a prompt and a model.
- The Factory runs a worker Agent and a reviewer Agent on the host through an `AgentRuntime` interface that wraps pi-agent-core (ADR-0002).
- Tools (`bash` stateless with a remembered cwd, `read_file`, `list_dir`, `grep`, `write_file`, `edit_file`, `read_image`) execute in a Podman Container per Agent, using one default Environment (a plain Debian- or Node-based image built by the Factory). Port v1's grep and its JSON-argument recovery.
- The Sandbox is a plain directory for now; ticket 06 replaces it. The reviewer gets read-only access plus its own scratch.
- Control tools implement one-shot: `submit_result`, then the reviewer's `accept_result` or `request_result_changes`. Illegal moves get a correction prompt, and a turn that ends without a control tool gets a nudge.
- After acceptance the Session waits for Final approval through the API, which can be auto-approved by a launch flag.
- Transcripts are stored as append-only JSONL per Agent.
- The dashboard gets a minimal session list, a launch form (prompt and model only), and a basic transcript page.
- Add the first end-to-end test at seam 1 (API + real Podman + pi-ai faux provider).

**Acceptance criteria**
- [ ] An end-to-end test launches a one-shot Session with scripted faux turns covering: worker uses tools in the Container, submits, the reviewer requests changes, the worker fixes and resubmits, the reviewer accepts, Final approval is given, and the Session completes.
- [ ] API keys never appear in the Container's environment (tested).
- [ ] The dashboard can launch the faux Session and show its transcript.
- [ ] The REST API and its schemas are documented briefly in `docs/v2/api.md`.

