# 10: Skill library

**Milestone:** M1. **Blocked by:** 03.

**What to build:**
- A skill library page:
  - install from skills.sh (via the `skills` CLI on the host);
  - add a local skill folder;
  - pin, list and remove skills.
- Choose skills per Session at launch; they are installed into the Agents' view before they start.
- A `propose_skill_install` control tool lets a worker request another skill at runtime; the reviewer approves or rejects, and the Factory installs it.
- v1's separate skills session is not reproduced.

**Acceptance criteria**
- [x] Test, offline: install a local skill, launch with it, and the Agent's system prompt lists it and the files are readable.
- [x] End-to-end test: `propose_skill_install`, then approval, then the skill is available on the next turn; a rejection leaves it unavailable.

