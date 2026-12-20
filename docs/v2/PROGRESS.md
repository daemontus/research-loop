# pat-a-mat v2: progress log

Every goal updates this file when it finishes. Newest entries go at the bottom of each section.

## Tickets

- [x] 01: Prototype overlay stacking and Checkpoints in rootless Podman  (`01-prototype-overlay-stacking-and-checkpoints-in.md`)
- [ ] 02: Freeze v1 and scaffold pat-a-mat  (`02-freeze-v1-and-scaffold-pat-a-mat.md`)
- [ ] 03: Tracer bullet: a one-shot Session end to end  (`03-tracer-bullet-a-one-shot-session-end-to-end.md`)
- [ ] 04: Durable conversations, plus pause, resume and abort  (`04-durable-conversations-plus-pause-resume-and-abort.md`)
- [ ] 05: Providers and Provider limits  (`05-providers-and-provider-limits.md`)
- [ ] 06: Layered Sandbox store  (`06-layered-sandbox-store.md`)
- [ ] 07: Sandbox sources and export  (`07-sandbox-sources-and-export.md`)
- [ ] 08: Environments  (`08-environments.md`)
- [ ] 09: Secrets  (`09-secrets.md`)
- [ ] 10: Skill library  (`10-skill-library.md`)
- [ ] 11: Three-level lazy dashboard  (`11-three-level-lazy-dashboard.md`)
- [ ] 12: Container lifecycle  (`12-container-lifecycle.md`)
- [ ] 13: Usage and cost  (`13-usage-and-cost.md`)
- [ ] 14: Disk and retention  (`14-disk-and-retention.md`)
- [ ] 15: Notifications  (`15-notifications.md`)
- [ ] 16: CLI  (`16-cli.md`)
- [ ] 17: Service install and first-run setup  (`17-service-install-and-first-run-setup.md`)
- [ ] 18: Agent definitions, Slots and the generic workflow engine  (`18-agent-definitions-slots-and-the-generic-workflow.md`)
- [ ] 19: Planned one-shot  (`19-planned-one-shot.md`)
- [ ] 20: Multi-task, one Subagent at a time  (`20-multi-task-one-subagent-at-a-time.md`)
- [ ] 21: Parallel Subagents with fast-forward Integration  (`21-parallel-subagents-with-fast-forward-integration.md`)
- [ ] 22: Tree limits and token budget  (`22-tree-limits-and-token-budget.md`)
- [ ] 23: Parallel tool calls  (`23-parallel-tool-calls.md`)
- [ ] 24: Background Jobs  (`24-background-jobs.md`)
- [ ] 25: `wait` and the event bus  (`25-wait-and-the-event-bus.md`)
- [ ] 26: Compaction framework  (`26-compaction-framework.md`)
- [ ] 27: Threshold-summary strategy  (`27-threshold-summary-strategy.md`)
- [ ] 28: Triage-walk strategy  (`28-triage-walk-strategy.md`)
- [ ] 29: Handoff-restart strategy  (`29-handoff-restart-strategy.md`)
- [ ] 30: Git identity and Projects  (`30-git-identity-and-projects.md`)
- [ ] 31: Watching GitHub and Binding  (`31-watching-github-and-binding.md`)
- [ ] 32: Planner Workflow  (`32-planner-workflow.md`)
- [ ] 33: Running an epic  (`33-running-an-epic.md`)
- [ ] 34: `@mention` commands  (`34-mention-commands.md`)
- [ ] R1: Milestone 1 review and hardening  (`R1-milestone-1-review-and-hardening.md`)
- [ ] R2: Milestone 2 review and hardening  (`R2-milestone-2-review-and-hardening.md`)
- [ ] R3: Milestone 4 review and hardening  (`R3-milestone-4-review-and-hardening.md`)
- [ ] R4: Milestone 3 review and hardening  (`R4-milestone-3-review-and-hardening.md`)
- [ ] R5: Final review  (`R5-final-review.md`)

## Notes for later tickets

- **01 (for 06, 08, 12, 21; read `docs/v2/prototypes/01-overlay.md` in full):**
  Verdict **viable with changes**; ADR-0003 semantics hold, no new ADR added
  (none of ADR-0003's decisions are contradicted; mechanism constraints are in
  the findings doc and below).
  - Re-run with `bash scripts/v2/prototype-overlay.sh` (~16 s, exits non-zero
    on any failed assertion, cleans up all Containers, temporary Podman storage
    and temp dirs). `scripts/v2/check-macos-overlay.sh` is written and
    documented but NOT run on macOS in this session; the human must run it
    inside a `podman machine`.
  - Host: Pop!_OS 24.04 (ID `pop`, ID_LIKE ubuntu/debian), kernel
    `7.1.5-76070105-generic`, Podman 4.9.3 rootless, runc 1.5.3, conmon 2.1.10,
    storage driver `overlay` on ext4, cgroup manager falls back to `cgroupfs`
    (no systemd user session), `fuse-overlayfs` 1.13-dev, `/dev/fuse` present,
    `/etc/fuse.conf` does NOT have `user_allow_other`.
  - Podman `--volume ...:O` is NOT enough for stacking: it has one lowerdir and
    an ephemeral upper tied to the Container. Ticket 06 must create its own
    Overlay views: primary mechanism = host `fuse-overlayfs -o
    lowerdir=Ltop:...:Lbottom,upperdir=…,workdir=… VIEW` then bind `VIEW` into
    the Container; tested fallback = kernel overlayfs mounted inside the
    Container (`--cap-add SYS_ADMIN`, root entrypoint, `mount -t overlay -o
    userxattr,lowerdir=…,upperdir=/state/upper,workdir=/state/work /sandbox`,
    upper+work under ONE bind mount; `podman unshare` mounts are invisible to
    Containers).
  - Container user: host FUSE mounts work when tool calls run as uid 0 in the
    Container (default rootless mapping of host uid 1005). Non-root Container
    users are denied by FUSE unless the operator enables `user_allow_other` in
    `/etc/fuse.conf`; `--userns=keep-id` fails container init on a FUSE bind
    mount. Kernel-in-Container fallback works for non-root `podman exec` reads
    but its main process must be root and it grants `CAP_SYS_ADMIN` to execs.
    Ticket 08/12 must decide the Container user policy.
  - Metadata format: kernel overlayfs uses `user.overlay.opaque=y` and char
    0/0 whiteouts; `fuse-overlayfs` uses `user.fuseoverlayfs.opaque=y` plus
    hidden `.wh..opq` (char 0/0) and `.wh..wh..opq` files, and marks new
    directories opaque. `fuse-overlayfs` reads kernel-format Layers fine;
    kernel overlayfs MISREADS fuse-format opaque dirs (leaks lower files and
    shows `.wh..wh..opq`). Either keep all mounts FUSE or canonicalise
    Checkpoints to kernel format on freeze (`prototype_overlay.py
    normalize-fuse` does the conversion for the prototype). Do not mix formats
    silently (e.g. a review view through Podman `:O` over a FUSE-format
    Checkpoint).
  - Checkpoint = delta Layer (changed files + whiteouts + opaque markers), not a
    whole Sandbox duplication. Layers stay normal modes (0644/0755), immutable by
    store discipline + manifests; do NOT `chmod a-w` Layer files. Unprivileged
    `mknod` char 0/0 works on this host; `cp -a`/helper preserves whiteouts and
    xattrs.
  - Changed-path detection: scan the delta Layer/upper (not `diff -rq` of whole
    trees); report whiteouts as deletions even when the path exists only in an
    upper Layer (e.g. L1) not the base Layer; report opaque dirs; filter
    synthetic copy-up parent dirs (same mode/uid/gid as lower); ignore FUSE
    `.wh..` internals. On a 20,000-file Layer: 17 ms for 511 changes vs 81 ms
    for `diff -rq` (script run); detection scales with delta size, not Sandbox
    size.
  - Integration = append Checkpoint directory as new top Layer if its changed
    paths do not overlap paths changed by Layers added above its base; no
    content combining. Prototype checks exact path overlap only; ticket 06 must
    define directory/opaque/type-change/cache-path/gitignore Conflict rules.
    Review views are fresh upper dirs discarded at end; Notes not prototyped.
    Flatten only with no Overlay/Review view mounted: duplicate combined view
    into a clean Layer (strip overlay xattrs, no whiteout nodes/.wh names),
    replace stack (650 ms for 20,000 files).
  - Layer limits: kernel OVL_MAX_STACK = 500 lower Layers (500 OK, 501 failed
    rc 32); legacy mount(2) option string is one 4 KiB page, so absolute
    lowerdir paths hit the limit around 150–200 Layers with 22-char paths
    (150 OK, 200 failed); use short relative lowerdir names for kernel mounts.
    fuse-overlayfs handled 1,100 (script) and 2,000 (manual). Flatten before
    approaching 500.
  - Podman gotchas: keep the runroot (`XDG_RUNTIME_DIR`) path SHORT (long path
    made every `podman run` take ~20 s due to conmon Unix socket path);
    `podman rm -f`/`stop` on a running `sleep infinity` Container takes ~10 s
    here — use `podman rm -f -t 0` or `kill` then `rm` (~0.2 s). Rootless
    storage contains subuid-owned directories: run `podman system reset
    --force` (on the throwaway graphRoot) before `rm -rf`; `chmod -R u+rwX`
    before deleting kernel overlayfs state dirs (`work/work` is mode 000).
  - macOS script uses the kernel-in-Container mechanism and checks VM-disk
    filesystem vs virtiofs; macOS viability is unproven until run.

## Decisions for human review

- **01:** Verdict **viable with changes** (see `docs/v2/prototypes/01-overlay.md`).
  No ADR-0003 decision contradicted, so no new ADR was added; the mechanism
  constraints (host fuse-overlayfs primary, kernel-in-Container fallback,
  kernel-format Checkpoint normalisation, Container-root FUSE constraint,
  `CAP_SYS_ADMIN` for fallback, kernel 500-Layer limit) are recorded in the
  findings doc and Notes for ticket 06 to follow. If the human wants the mount
  mechanism binding as an ADR, promote the findings section.
  The prototype deliberately keeps Layer file modes normal (does not `chmod
  a-w`); immutability is verified by manifests instead.
  The `:O` Podman overlay volume was tested and rejected for stacking (single
  lowerdir, ephemeral upper).
  `scripts/v2/check-macos-overlay.sh` was syntax-checked only and not run.

## Milestone summaries
