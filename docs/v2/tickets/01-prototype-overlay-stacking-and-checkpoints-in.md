# 01: Prototype overlay stacking and Checkpoints in rootless Podman

**Milestone:** M1. **Blocked by:** none.

**What to build:** a throwaway prototype that proves, or disproves, the storage mechanism behind ADR-0003 on this Linux host. It should be a small script or test program, not production code, and it must run under rootless Podman. It has to show:
- a stack of read-only Layers;
- an Agent Overlay with its own persistent upper directory, mounted into a container with Podman's overlay volume support (or the equivalent kernel overlay mounts);
- freezing the upper directory into a Checkpoint Layer;
- mounting a fresh review view on that Checkpoint, whose writes are discarded;
- detecting which paths changed between a base and the current top, including deletions, which show up as whiteouts;
- integrating a Checkpoint as a new top Layer;
- flattening a stack.

Record findings in `docs/v2/prototypes/01-overlay.md`. Cover:
- which mount options worked;
- uid/gid and permission behaviour in rootless mode;
- how whiteouts and opaque directories appear;
- limits on the number of lower layers;
- performance notes;
- a clear verdict: viable as designed, viable with changes (list them), or not viable (propose an alternative).

Also write `scripts/v2/check-macos-overlay.sh`, which the human will run inside a macOS `podman machine` to repeat the key checks there. It is not run in this session.

**Acceptance criteria**
- [x] The prototype runs end to end on this host under rootless Podman, and its steps can be re-run with one command.
- [x] Each mechanism listed above is demonstrated with observable output (file contents seen from inside containers).
- [x] `docs/v2/prototypes/01-overlay.md` contains a verdict and every deviation from ADR-0003 the later tickets must respect.
- [x] The macOS check script exists and is documented, but is not run here.
- [x] If rootless Podman is not usable on the host, the goal is aborted and the reason is reported, because nearly every later ticket depends on it.

