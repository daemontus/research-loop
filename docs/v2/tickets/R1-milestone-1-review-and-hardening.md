# R1: Milestone 1 review and hardening

**Milestone:** M1. **Blocked by:** 01–17.

**What to build:** stand back and review M1 as a whole. This is not new features.
- Run every test suite.
- Do a manual smoke run of the dashboard with the faux provider: launch, watch, pause, resume, approve, archive.
- Fix regressions and rough edges.
- Remove dead code.
- Make sure `docs/v2/api.md`, the README and `PROGRESS.md` are accurate.
- Check that the code uses GLOSSARY terms and respects the ADRs.
- List anything that should be revisited under "Decisions for human review" in `PROGRESS.md`.

**Acceptance criteria**
- [ ] All tests pass, from v1 and v2.
- [ ] The smoke run is described step by step in `docs/v2/smoke-test.md`, so the human can repeat it, and it works.
- [ ] `PROGRESS.md` has an M1 summary: what works, known gaps, and deviations from the spec.

