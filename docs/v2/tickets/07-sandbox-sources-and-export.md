# 07: Sandbox sources and export

**Milestone:** M1. **Blocked by:** 06.

**What to build:**
- A new Sandbox can start from any of:
  - empty;
  - a git clone (URL plus branch; credentials come later in ticket 30);
  - a host path inside configured Import roots (rejected otherwise);
  - an uploaded archive.
- Import roots are configured in dashboard settings.
- The launch form offers all four sources plus an uploaded prompt file.
- Sessions can be exported as an archive download.

**Acceptance criteria**
- [ ] Tests for each source. A path outside the Import roots is rejected, including via `..` and symlinks.
- [ ] Export round-trips: export, then import the archive, gives identical content.
- [ ] A prompt can be uploaded as a file in the launch form.

