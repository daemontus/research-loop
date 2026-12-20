# 14: Disk and retention

**Milestone:** M1. **Blocked by:** 06, 11, 13.

**What to build:**
- Show free disk space and usage per Session and per Layer, including completed Sessions.
- A disk guard pauses all Sessions below a free-space threshold (default 10 GB).
- Retention actions:
  - archive: removes Layers, caches and scratch, and keeps transcripts, Plans, reports and stats;
  - delete: also removes transcripts and Plans, and keeps a Tombstone (title, project, dates, usage and cost, outcome, PR links);
  - purge: removes everything.
- Before archive or delete, run the git hazard scan (uncommitted changes, unpushed commits, local-only branches, stashes in any repo in the Sandbox) and show a warning.
- Usage history includes Tombstones.

**Acceptance criteria**
- [ ] End-to-end test with a fake free-space probe: crossing the threshold pauses all Sessions and notifies the owner.
- [ ] Tests for archive, delete and purge: what remains after each matches the spec, and usage totals survive delete.
- [ ] Test: the hazard scan reports each hazard type in a Sandbox with two repos.

