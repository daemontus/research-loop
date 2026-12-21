# 15: Notifications

**Milestone:** M1. **Blocked by:** 11.

**What to build:**
- A "needs you" inbox on the dashboard listing Final approvals and blocked Sessions.
- Browser notifications for: Final approval needed, Session blocked, Session finished or failed. "PR ready for review" is added in ticket 31.
- SMTP email: configured once with a Gmail preset (the app password is stored as a Secret), recipients per Session (default the Operator, editable at launch). Emails carry the summary and result inline.
- The disk guard and crash notices go to the owner only.

**Acceptance criteria**
- [x] End-to-end test with a fake mail transport: Final approval and finish events email exactly the Session's recipients, with the summary inline.
- [x] The inbox lists and clears items correctly.
- [x] The SMTP password never appears in the API or logs.

