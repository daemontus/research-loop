# 34: `@mention` commands

**Milestone:** M5. **Blocked by:** 31.

**What to build:**
- On a configured Project, `@<bot> <workflow> "<instructions>"` from an allowlisted user on an issue with no Binding starts a Session bound to that issue.
- A mention on an issue or PR that already has a bound Agent is passed to that Agent as a message.
- Mentions on repos that are not Projects, or from users not on the Allowlist, are never commands. Optionally they get a polite reply, configurable per Project, default off.

**Acceptance criteria**
- [ ] End-to-end tests with the fake EventSource for all four cases: start, route, a repo that is not a Project, a user not on the Allowlist.
- [ ] Test: the command parser handles quoting and unknown workflows with a helpful reply.

