# 17: Service install and first-run setup

**Milestone:** M1. **Blocked by:** 05, 08.

**What to build:**
- `pat-a-mat install-service` writes and enables a systemd user unit on Linux, or a launchd agent on macOS.
- `PAT_A_MAT_HOME` is respected everywhere.
- A first-run setup flow in the dashboard:
  - check Podman, with clear remediation text;
  - add the first Provider;
  - build the first Environment;
  - optionally add a Git identity (a placeholder until ticket 30).

**Acceptance criteria**
- [x] Test: the generated systemd unit and launchd plist are valid, by snapshot and with `systemd-analyze verify` where available.  (`test/service-unit.test.ts`)
- [x] Test: a fresh `PAT_A_MAT_HOME` leads to the setup flow, and a configured home skips it.  (`test/setup-api.test.ts`, `test/setup-browser.test.ts`)

