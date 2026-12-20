# 09: Secrets

**Milestone:** M1. **Blocked by:** 03.

**What to build:**
- Named Secrets stored in the owner-only secrets file and managed in the dashboard.
- A grant per Session at launch, with a prominent warning that Agents can read granted values.
- Granted Secrets are injected as environment variables into that Session's tool execs only.
- The literal values are redacted from all tool output before it is stored, sent to the LLM, or shown in the UI.

**Acceptance criteria**
- [x] End-to-end test: an Agent can use a granted Secret (`echo -n $X | wc -c` gives the right length), but the transcript, the faux provider's received messages and the API all show a redaction marker instead of the value.
- [x] An ungranted Secret is absent from the exec environment.
- [x] Secret values are never returned by the API.

