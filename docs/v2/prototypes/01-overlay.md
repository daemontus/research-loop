# 01: Overlay stacking and Checkpoints in rootless Podman — prototype findings

**Verdict: viable with changes.**

The layered Sandbox design in ADR-0003 works on this host: a stack of read-only
Layers, private Overlays with persistent upper directories, freezing an upper
directory into a Checkpoint Layer, fresh Review views whose writes are
discarded, changed-path detection including whiteouts and opaque directories,
fast-forward Integration as a new top Layer, and flattening were all
demonstrated under rootless Podman with real Containers.

The changes are in the mount mechanism, Layer metadata format, non-root
Container user handling and a few Podman operational details. They are listed
under **Deviations from ADR-0003 and constraints for later tickets** below.
ADR-0003's decisions (immutable Layers, copy-on-write Overlays, fast-forward
Integration, no automatic content combining) are not contradicted, so no new ADR
is added; the constraints below are binding for ticket 06 and the later
Sandbox tickets.

## How to re-run

One command, from the kernel:

```bash
bash scripts/v2/prototype-overlay.sh
```

- It takes about 15–16 seconds on this host, prints every demonstration, and
  exits non-zero if any assertion fails.
- It creates a throwaway root inside the repository
  (`.prototype-01-tmp.XXXXXX`, or under `$PAT_A_MAT_HOME` if set), plus a short
  `/tmp/p01r.XXXXXX` Podman runtime root. It never touches the default
  `~/.local/share/containers` storage.
- Its `EXIT` trap unmounts every FUSE view, removes every Container with
  label `pat-a-mat.prototype-01=1`, runs `podman system reset --force` on the
  throwaway storage, and deletes both temporary directories. After a run,
  `podman ps -a` and `podman images` in the default storage are empty and no
  `.prototype-01-tmp.*` or `/tmp/p01r.*` directory remains.
- Prerequisites: rootless Podman, `fuse-overlayfs` + `fusermount3` (for the
  primary host-side FUSE mechanism), Python 3 (prototype helpers) and coreutils.
  No root is required.

The helper `scripts/v2/prototype_overlay.py` is part of the throwaway prototype
(Layer inspection, whiteout/opaque-aware changed-path detection, Checkpoint
duplication, manifest checks, format normalisation); it is not production code.

### macOS check script

`scripts/v2/check-macos-overlay.sh` exists for the human to run inside a macOS
`podman machine`. **It was not run in this session.** It uses the
kernel-overlayfs-inside-the-Container mechanism, because a macOS Podman VM may
have neither `/dev/fuse` nor `fuse-overlayfs`. It covers the same core checks
(stack mount, persistent upper and re-attachment, Checkpoint freeze, discarded
Review view, whiteout/opaque detection, flatten) and reports whether the
temporary root is on the VM disk rather than a shared virtiofs folder.

Documented invocation, from the macOS repository:

```bash
podman machine ssh
# inside the VM shell:
cat > /tmp/check-macos-overlay.sh
# paste scripts/v2/check-macos-overlay.sh, then Ctrl-D
chmod +x /tmp/check-macos-overlay.sh
/tmp/check-macos-overlay.sh
```

If the installed `podman machine ssh` accepts a remote command:

```bash
podman machine ssh 'cat > /tmp/check-macos-overlay.sh && chmod +x /tmp/check-macos-overlay.sh' \
  < scripts/v2/check-macos-overlay.sh
podman machine ssh /tmp/check-macos-overlay.sh
```

It prints environment facts (kernel, Podman version, storage driver, filesystem
type, `/dev/fuse`, `fuse-overlayfs`), then `PASS`/`FAIL` lines, cleans up its
Containers, temporary directory and the image it pulled (unless the image
already existed), and exits non-zero on any failure. If the VM has no
`/dev/fuse`, the output is the first evidence for whether the macOS side needs
the kernel-in-Container fallback or another mechanism.

## Environment (verbatim)

- Distro: `Pop!_OS 24.04 LTS`, `ID=pop`, `ID_LIKE="ubuntu debian"` (Debian
  family, not Debian itself). Package manager: `apt`/`dpkg` (`/usr/bin/apt`,
  `/usr/bin/dpkg` present); no packages were installed for this prototype
  because the tools were already present. Installed package versions inspected:
  `podman 4.9.3+ds1-1ubuntu0.2`, `fuse-overlayfs 1.13-1`,
  `libfuse3-3 3.14.0-5build1`, `conmon 2.1.10+ds1-1build2`; `runc version
  1.5.3` comes from the installed `containerd.io` package.
- Kernel: `Linux salacia 7.1.5-76070105-generic #202607241434~1787955023~24.04~38a419f SMP PREEMPT_DYNAMIC Fri A x86_64 x86_64 x86_64 GNU/Linux`.
- 24 CPUs, 123 GiB RAM; repository and `/tmp` are both ext4 on `/dev/sda3`
  (`df -T` says `ext4`; `stat -f -c %T` says `ext2/ext3`), about 49 GB free.
- Podman `podman version 4.9.3`, API 4.9.3, Go 1.22.2; buildah 1.33.7;
  conmon 2.1.10 (`conmon 2.1.10+ds1-1build2`); runc 1.5.3 (`containerd.io`);
  netavark 1.4.0; sqlite database backend.
- Rootless `podman info`: `rootless=true`, `cgroupManager=cgroupfs` (Podman
  warns that the cgroupv2 systemd manager was requested but no systemd user
  session exists, and falls back to cgroupfs), `graphDriver=overlay`,
  Backing Filesystem `extfs`, `Native Overlay Diff: "true"`,
  `Supports shifting: "false"`.
- Subordinate IDs: `/etc/subuid` and `/etc/subgid` both
  `worker:296608:65536`. Rootless id map: container 0 → host 1005 (size 1),
  container 1..65536 → host 296608.. (size 65536).
- User namespaces: `/proc/sys/user/max_user_namespaces` = `466715`;
  `unprivileged_userns_clone` and
  `apparmor_restrict_unprivileged_userns` sysctls are not present.
- `/dev/fuse` exists (`crw-rw-rw- 1 root root 10, 229`); `/etc/fuse.conf` does
  **not** enable `user_allow_other`.
- `fuse-overlayfs` version `1.13-dev`, `fusermount3` 3.14.0 (FUSE library
  3.14.0, kernel interface 7.31), Python 3.12.3, GNU diffutils 3.10.
- Unprivileged `mknod` of character device 0/0 succeeds as the host user
  (this is what makes whiteout nodes copyable without root); unprivileged
  `mknod` of any other character/block device returns `EPERM`.
- `podman unshare chown 1000:1000 file` works on host Layer files (observed host
  owner becomes 297607), so Layer files can be given arbitrary container-uid
  ownership inside the `podman unshare` user namespace.
- `podman unshare` kernel overlayfs mounts work inside the user namespace, but
  Podman cannot bind them into a Container: `statfs
  /proc/<pid>/root/...: permission denied` because the mount belongs to a
  different user namespace.

## What the prototype demonstrates

Every item below was asserted by `scripts/v2/prototype-overlay.sh`; the lines
quoted are real output from a run on this host.

1. **Stack of read-only Layers.** Three Layers (`L0-base`, `L1-upper`, `L2-top`)
   are mounted with `lowerdir=L2:L1:L0`. From inside a Container:
   `stack.txt=L2`, `L1.txt=from L1`, `L2.txt=from L2`,
   `l1-only=only in L1`, `guide=guide from L2`, `op-x=op x from L0`.
   Layer manifests are byte-identical before and after the whole run: Layers
   are only mounted as lower directories.
2. **Agent Overlay with a persistent upper directory mounted into a Container.**
   A host `fuse-overlayfs` mount with `upperdir=$WORK/overlays/worker/upper` is
   bind-mounted at `/sandbox`. From inside the Container: it runs as uid 0, reads
   the stack, writes `shared.txt`, creates `work/new.txt`, deletes `base-only.txt`
   and `l1-only.txt`, replaces `op/` with an opaque directory containing `op/z.txt`,
   appends to `docs/guide.txt`, and adds then deletes `temp-added.txt`. The host
   upper directory afterwards contains `base-only.txt` and `l1-only.txt` as
   character-device whiteouts, `op` with `OPAQUE(user.fuseoverlayfs.opaque=y)`
   and `op/z.txt`, `shared.txt`, `docs/guide.txt`, `work/new.txt`, and no trace
   of `temp-added.txt`. `l1-only.txt` exists only in Layer L1 (an upper Layer of
   the stack, not the base Layer L0), and its deletion is still represented by a
   whiteout.
3. **Changed-path detection.** Scanning the delta Layer with overlayfs metadata
   awareness reports: modified `shared.txt`, `docs/guide.txt`; added
   `work/new.txt`, `op/z.txt`; deleted `base-only.txt`, `l1-only.txt` (whiteouts);
   opaque `op` (and `work`, because fuse-overlayfs marks newly created
   directories opaque). `temp-added.txt` (added then removed in the same Overlay)
   is not reported. The synthetic parent directory `docs` is not reported: its
   mode/owner equal the lower Layer's, so it is only a copy-up parent, not a
   change.
4. **Freezing the upper directory into a Checkpoint Layer.** The upper directory
   is duplicated into `checkpoints/C-worker` preserving whiteout devices, opaque
   xattrs, modes and contents (`froze 13 entries ... whiteouts=4, opaque=2`).
   The Checkpoint contains only the Overlay delta (13 entries, no `README.md`),
   its manifest hash is recorded, and running the detector on it produces the
   exact same change lines as on the Overlay upper directory. It can be mounted as
   a top Layer: `lowerdir=C-worker:L2:L1:L0`.
5. **Fresh Review view on the Checkpoint.** A new Overlay view over
   `C-worker:L2:L1:L0` with a fresh empty upper directory sees the Checkpoint
   state (`shared=worker edit of shared`, `work=new`, `op/z`, `keep/one`), hides
   deleted lower files and lower files under an opaque directory. Inside that
   view it writes `review-scratch.txt`, overwrites `shared.txt` and deletes
   `keep/one.txt`; those writes are visible in that same view and its upper
   directory records them plus a whiteout. The Checkpoint manifest is unchanged.
   After discarding that upper directory, a second fresh Review view sees the
   original Checkpoint state: `review-scratch.txt` absent, `shared` back to the
   worker's edit, `keep/one` present.
6. **Two Containers and two Overlays at once, then re-attachment.** Two
   `fuse-overlayfs` mounts share `lowerdir=L2:L1:L0` with different upper
   directories; two Containers run simultaneously. A writes `shared=from-a` and
   `only-a.txt`; B writes `shared=from-b` and `only-b.txt`. Both see their own
   version and neither sees the other's new file; the host uppers are separate.
   Removing Container A leaves the host view and upper intact; a fresh Container
   started on the same view reads `only-a=only-a`, `shared=from-a` and writes
   `after-reattach` into the host upper.
7. **Integrating Checkpoints as new top Layers.** `C-other` (adds
   `other-work.txt`) is appended to the stack; then `C-worker` is checked against
   the Layers added above its base (`C-other`) and has no path overlap, so it is
   appended too. The integrated stack is `L0,L1,L2,C-other,C-worker`; a fresh
   Container sees both Checkpoints' changes, the whiteouts and the opaque
   directory. A third Checkpoint `C-conflict`, branched from the same original
   stack and also editing `shared.txt`, is refused:
   `integration refused; Conflict paths: shared.txt`. The Checkpoint manifests
   stay byte-identical after Integration. **Integration here means appending the
   Checkpoint directory as a new top Layer without rewriting it; no content from
   one Checkpoint is combined into another.** The conflict check in the
   prototype is exact-path overlap only; ticket 06 owns the full Conflict
   rules.
8. **Flattening.** With no Overlay or Review view mounted, the integrated
   5-Layer stack is presented through a temporary Overlay, duplicated into a
   clean layer, stripped of overlay metadata, and checked: 15 entries, no
   whiteout nodes, no `.wh..` names, no `user.overlay.*` /
   `user.fuseoverlayfs.*` xattrs, and `diff -rq` against the combined view is
   empty. The flattened layer alone drives a fresh Container with the same
   contents; the stack becomes one Layer.
9. **Alternative kernel-overlayfs mechanism inside the Container.** With
   `--cap-add SYS_ADMIN` and an entrypoint that runs
   `mount -t overlay overlay -o userxattr,lowerdir=...,upperdir=/state/upper,workdir=/state/work /sandbox`,
   the same stack mounts in a Container. Two Containers on different state
   directories are isolated, a fresh Container re-attaches the same upper
   directory after removal, and the host upper has kernel-format whiteouts
   (`0/0` char device) and `user.overlay.opaque=y`. Non-root `podman exec --user
   1000` can read world-readable Layer files (writes to a root-owned directory
   fail with ordinary UNIX permissions), but a Container whose main process runs
   as uid 1000 cannot create `/sandbox` or mount the Overlay; the main process
   must be root. `--cap-add SYS_ADMIN` is required for every Container that uses
   this mechanism.
10. **Cross-format Checkpoint check.** A kernel-format Checkpoint is read
    correctly by `fuse-overlayfs`. The reverse is **not** true: kernel overlayfs
    reads a `fuse-overlayfs` Checkpoint and leaks the lower contents hidden by
    its opaque directory (`x.txt y.txt z.txt` plus `.wh..wh..opq`). Normalising
    the duplicate Checkpoint (`user.fuseoverlayfs.opaque=y` →
    `user.overlay.opaque=y`, remove the `.wh..opq` character device and
    `.wh..wh..opq` regular file inside opaque directories) makes kernel overlayfs
    hide them again.
11. **Layer-count limits and performance.** See below.

## Mount options and mechanisms: what worked and what did not

| Mechanism | Exact form tested | Result |
| --- | --- | --- |
| Podman overlay volume | `podman run -v /host/layer:/data:O` | Works rootless; Podman creates a kernel overlay mount in the Container's mount namespace with a single `lowerdir=/host/layer` and an ephemeral upper under `.../userdata/overlay/<id>/upper`, discarded with the Container. **Only one lower directory** and no persistent upper across `podman rm`, so it cannot stack Layers or hold a worker Overlay. |
| Host `fuse-overlayfs` | `fuse-overlayfs -o lowerdir=Ltop:...:Lbottom,upperdir=U,workdir=W VIEW`, then `-v VIEW:/sandbox:rw` | Works with default rootless Containers (container uid 0). Supports many lower Layers. FUSE mount lives in the host mount namespace, so the host daemon can inspect/copy the view directly. |
| Host `fuse-overlayfs` + `allow_other` | `fuse-overlayfs -o allow_other,...` | Fails: `fusermount3: option allow_other only allowed if 'user_allow_other' is set in /etc/fuse.conf`. `user_allow_other` is not enabled on this host and changing `/etc/fuse.conf` needs root. |
| Kernel overlayfs inside Container | `--cap-add SYS_ADMIN`, entrypoint `mkdir -p /sandbox; mount -t overlay overlay -o userxattr,lowerdir=...,upperdir=/state/upper,workdir=/state/work /sandbox` | Works. Requires upperdir and workdir under **one** bind mount (`/state`); separate `-v /upper -v /work` bind mounts fail with `mount: mounting overlay on /sandbox failed: Invalid argument`. Works with read-only lower binds. Requires the Container main process to be root and `mount` (or a helper) in the image; grants `CAP_SYS_ADMIN` to every exec in that Container (Podman 4.9 has no per-exec cap drop). |
| `podman unshare` kernel overlayfs | `podman unshare sh -c 'mount -t overlay overlay -o userxattr,... /combined'` | Mount succeeds inside the namespace, but Podman Containers cannot use it: binding `/proc/<pid>/root/...` fails with `statfs ... permission denied` across user namespaces. |
| Plain `mount` inside rootless Container without capability | `podman run alpine sh -c 'mount -t overlay ...'` | `Invalid argument` unless `--cap-add SYS_ADMIN` is present. |

Notes on options:

- `lowerdir` is a colon-separated list in **top-to-bottom** order.
- `userxattr` is accepted and makes overlayfs use `user.overlay.*` xattrs in
  the user namespace; the Container-side mount also worked without explicitly
  passing it in this kernel, but passing it is clearer and safer.
- `/tmp` or container writable layers can host upper/work (an overlay whose
  lower was a bind mount and whose upper was a tmpfs directory mounted fine in
  an early experiment); the hard requirement observed is that **upperdir and
  workdir must be on the same mount**, not merely the same filesystem.
- `work/work` left by kernel overlayfs in the upper's work directory has mode
  `000`; a plain `rm -rf` of the state directory fails. `chmod -R u+rwX` before
  deleting fixes it (the prototype's cleanup does this).

## uid/gid and permission behaviour in rootless mode

- Default rootless Containers run as uid 0; host uid 1005 (the user) maps to
  Container uid 0, host subuids 296608.. map to Container uids 1..65536. Files
  created by root inside a Container land in the host upper directory owned by
  host uid 1005; inside the Container they appear as root. Files owned by host
  1005 appear as root in the Container.
- `fuse-overlayfs` access control is at the FUSE mount level: the host user
  (1005) owns the mount. A Container running as root (host uid 1005) reads and
  writes normally. `podman run --user 1000:1000 -v VIEW:/sandbox` starts but
  gets `Permission denied` reading even world-readable files, because Container
  uid 1000 maps to host uid ~297607, not the FUSE mount owner. This is fixed
  only by enabling `user_allow_other` and mounting with `allow_other` (not
  done here; requires root to edit `/etc/fuse.conf`).
- `--userns=keep-id` with a `fuse-overlayfs` bind mount fails before the
  Container starts:
  `stat .../view: permission denied: OCI permission denied` (container init
  cannot stat the FUSE source).
- With kernel overlayfs inside the Container, the mount belongs to the
  Container's user namespace, so access is ordinary UNIX permission checking:
  `podman exec --user 1000` can read world-readable lower files and fails to
  write a root-owned directory. The Container's main process still must be root
  to mount the Overlay (running the entrypoint with `--user 1000` fails at
  `mkdir -p /sandbox`/mount). `--userns=keep-id` alone starts as uid 1005 and
  cannot mount; `--userns=keep-id --user 0` was observed to mount and read.
- Layer file ownership: because Layer files are ordinary host files, a Layer
  created as host uid 1005 appears as Container root. To represent files owned
  by another Container uid, chown them inside `podman unshare` (e.g.
  `podman unshare chown 1000:1000 file` produced host uid 297607, which is
  Container uid 1000). This is the rootless equivalent of a Layer built from an
  image with `USER 1000`.
- Layer files keep normal modes (0644/0755). Do not strip write bits to mark
  Layers immutable: the store must enforce immutability by never writing to a
  Layer and by manifest/checksum checks; `fuse-overlayfs` copy-up creates a
  0644 upper file even when the lower file was 0444, and kernel copy-up
  preserves the lower mode. Making Layer files read-only would also change the
  modes environments see inside the Container.

## Whiteouts and opaque directories

- **Whiteout**: a character device with major/minor `0/0` at the deleted path
  name, in both `fuse-overlayfs` and kernel overlayfs. Deleting a directory
  leaves a whiteout at the directory's name; deleting a file that exists only
  in an upper Layer of the stack (L1) still leaves a whiteout. Copying a Layer
  with `cp -a` or the prototype helper preserves the node on this host because
  unprivileged `mknod` of char 0/0 is allowed.
- **Opaque directory, kernel overlayfs** (rootless/userxattr): the upper
  directory has xattr `user.overlay.opaque=y`; no helper names inside. Copied-up
  files/directories can also carry `user.overlay.origin` (empty value) and
  directories with both lower and upper children carry `user.overlay.impure=y`.
- **Opaque directory, fuse-overlayfs**: the upper directory has
  `user.fuseoverlayfs.opaque=y`, and also contains a hidden character device
  `.wh..opq` and a hidden regular file `.wh..wh..opq` (zero bytes). Files carry
  `user.fuseoverlayfs.origin=<path>\0`. `fuse-overlayfs` also marks **newly
  created** directories opaque (`work` in the prototype), whereas kernel
  overlayfs does not.
- **Cross-format compatibility**: `fuse-overlayfs` reads kernel-format Layers
  correctly (whiteouts and `user.overlay.opaque`). Kernel overlayfs treats a
  `fuse-overlayfs` opaque xattr as unknown, so it leaks lower files under the
  opaque directory and shows `.wh..wh..opq` in the combined view. Convert
  `user.fuseoverlayfs.opaque=y` to `user.overlay.opaque=y`, remove the two
  helper files, and kernel overlayfs reads the Layer correctly (normalisation in
  the prototype helper; the Checkpoint still does not mutate the original).

## Changed-path detection method and cost

Chosen method: walk the delta Layer/upper directory (O(entries in the delta)),
not `diff -rq` of two trees. For each entry:
`D` = character device 0/0 whiteout; `O` = directory with either opaque xattr
(kernel or FUSE); `A`/`M` for other entries depending on whether the path exists
in the lower stack. Subtleties handled by the prototype:

- synthetic parent directories written by copy-up (same mode/uid/gid as the
  lower directory) are not reported as changes;
- paths under an opaque directory are resolved as absent from the lower stack;
- `fuse-overlayfs` internal `.wh..opq`, `.wh..wh..opq` names are ignored;
- a whiteout is reported even when the deleted path exists only in an upper
  Layer of the stack (verified with `l1-only.txt` in L1);
- added-then-deleted paths inside the same Overlay leave no upper entry and are
  not reported.

`diff -rq` between two flattened trees also finds content differences, but it
requires two full trees, costs O(total files), cannot distinguish a whiteout or
opaque directory from an ordinary deletion/directory, and misses metadata-only
changes. The script measures both on a 20,000-file (200 directory) Layer:

| Operation (script run, 20,000 files) | Measured |
| --- | --- |
| Create 20,000 small files | 184 ms (79 MB on disk) |
| `fuse-overlayfs` mount startup | 3 ms |
| Container walk of 20,000 files (`find` via `podman exec`) | 173 ms (includes exec overhead) |
| Mutate 500 files, delete 10, add 10 from inside the Container | 130 ms |
| Changed-path detection on the upper directory (511 changed paths) | 17 ms |
| Checkpoint freeze (duplicate 519 entries) | 24 ms |
| Flatten (duplicate the combined view of 20,000 files) | 650 ms (79 MB) |
| `diff -rq` base Layer vs flattened result (20,000 files) | 81 ms, 501 output lines |

Manual runs (page cache warm; noisy): upper scan of 994 change entries took
3.6 ms; `diff -rq` over 25,000-file independent trees took ~80 ms; flattening
25,000 files plus a 64 MB file (166 MB) took 1.8 s; `cp -a` checkpoint freeze of
994 entries including a 64 MB file took 19 ms. Detection cost is proportional
to the delta, not the Sandbox size, which is what ticket 06 should rely on.

FUSE vs kernel throughput on a direct 64 MB `dd` inside a Container (rough,
page-cache effects): FUSE reported 0.065 s (~983 MB/s) for the write where the
kernel overlay reported 0.006 s (~10 GB/s); read throughputs were close
(16.7 GB/s FUSE vs 30.8 GB/s kernel). Small-file workloads (walk, 1,000 small
writes, 500 deletes) were within ~0.05 s of each other through `podman exec`
overhead. FUSE is adequate for agent work; kernel overlayfs is faster on large
writes.

## Limits on the number of lower Layers

- **Kernel overlayfs: 500 lower Layers.** 500 mounted and read the bottom
  Layer; 501 failed (`mount: wrong fs type, bad option, bad superblock on
  overlay...`, rc 32). This is the kernel `OVL_MAX_STACK` limit.
- **Kernel legacy `mount(2)` option page limit (~4096 bytes) for absolute
  paths.** With 22-character absolute paths (`/tmp/.../lim/L000`), 150 Layers
  mounted and 200 failed. In the prototype's long repository path, 150
  absolute entries produced a 15,158-byte option string and failed. Use short
  relative `lowerdir` names (from a working directory) or fewer Layers if
  mounting with the `mount` command; the script tests relative paths to reach
  the 500 limit.
- **fuse-overlayfs:** 501 and 1100 lower Layers mounted and read the bottom
  Layer; 2000 also mounted in a manual run. No practical limit was reached
  below those counts (argv/open-file limits are the eventual bound, not the
  kernel stack limit).

Practical guidance for ticket 06: keep stacks small and flatten at safe points;
if a Sandbox approaches 500 Layers, flatten before adding another. The script
reaches 500/501 with relative short names.

## Podman operational gotchas found

- **Runtime directory path length:** putting `XDG_RUNTIME_DIR` (Podman runRoot)
  under the long repository path made every `podman run --rm` take ~20 seconds.
  Keeping the runtime root at a short `/tmp/p01r.XXXXXX` made each run ~0.2 s.
  The storage root (`XDG_DATA_HOME`) can stay under the repository. Keep the
  runroot short in the daemon too.
- **Removing running Containers:** `podman rm -f` / `podman stop` on a running
  `sleep infinity` Container took ~10.2 s each here (observed with and without
  `--cgroup-manager`/`--events-backend` flags). `podman rm -f -t 0` or `podman
  kill` followed by `podman rm -f` took ~0.2 s. Use `-t 0` (or kill first) in
  tests and cleanup.
- **Throwaway storage cleanup:** rootless Podman storage contains
  subuid-owned directories (e.g. mode 700 owned by 296608) that a plain
  `rm -rf` cannot descend into. The prototype runs `podman system reset
  --force` on the throwaway storage first, then removes the directory;
  `chmod -R u+rwX` handles kernel overlayfs `work/work` mode-000 directories.
- `/dev/fuse` and `fuse-overlayfs` are present on this Linux host; the macOS
  script probes for them inside the Podman VM and falls back to the
  kernel-in-Container mechanism.

## Deviations from ADR-0003 and constraints for later tickets

ADR-0003's decisions stand and are demonstrated. The following are deviations
from the naive mechanism implied by the ticket (Podman overlay volume support,
plain bind mounts) and constraints ticket 06 and later Sandbox tickets must
respect:

- **No stacked Podman `:O` volumes.** Podman's overlay volume (`:O`) has one
  lower directory and an ephemeral upper tied to the Container. The store must
  create its own Overlay views with `fuse-overlayfs` (host-side mount, then
  bind into the Container) or with kernel overlayfs mounted inside the
  Container (`--cap-add SYS_ADMIN` + root entrypoint/helper + upper/work under
  one bind mount). The prototype's primary path is the host `fuse-overlayfs`
  mount; the kernel-in-Container path is the working fallback (and what the
  macOS script uses).
- **Container user constraints.** With host FUSE mounts, Container tool calls
  must run as uid 0 (the default rootless mapping to host uid 1005). Non-root
  Container users are denied by FUSE unless the operator sets `user_allow_other`
  in `/etc/fuse.conf` and mounts with `allow_other`; `--userns=keep-id` fails
  container init on a FUSE bind mount. If non-root Container users are
  required, either make `user_allow_other` an install-time requirement or use
  the kernel-in-Container mechanism (which needs `CAP_SYS_ADMIN`, a root main
  process, and a `mount` binary or static helper in the image).
- **Canonical Layer/Checkpoint metadata.** `fuse-overlayfs` and kernel
  overlayfs use different opaque markers. Kernel overlayfs misreads a
  `fuse-overlayfs` opaque directory (leaks files, shows `.wh..wh..opq`).
  Either keep every mount that consumes a Checkpoint on `fuse-overlayfs`, or
  normalise Checkpoints on freeze to kernel format (`user.overlay.opaque=y`,
  remove `.wh..opq` and `.wh..wh..opq`, keep char 0/0 whiteouts). Kernel-format
  Checkpoints are readable by both implementations. Do not mix formats silently.
  New directories created by `fuse-overlayfs` are marked opaque; normalisation
  handles them.
- **Layers are immutable by store discipline, not by file modes.** Do not
  `chmod a-w` Layer files; keep normal modes and verify immutability with
  manifests/checksums. A Checkpoint is a **delta Layer** (changed files plus
  whiteout nodes plus opaque markers), never a whole Sandbox duplication.
- **Review views are fresh upper directories that are discarded.** Writes
  during a review never touch the Checkpoint; a second Review view must not see
  them. Notes (persistent reviewer scratch) are a separate bind mount and were
  not part of this prototype.
- **Integration = append the Checkpoint directory as a new top Layer**, only
  when its changed paths do not overlap paths changed by Layers added above the
  Checkpoint's base. No content combining. The prototype implements only
  exact-path overlap; ticket 06 must define Conflict handling for directories,
  opaque directories, type changes, cache paths and gitignored files.
- **Changed-path detection must scan the delta Layer**, cover whiteouts for
  paths that exist only in upper Layers, handle opaque directories, and filter
  synthetic copy-up parent directories. Do not use `diff -rq` of whole trees
  as the store's change detector.
- **Flattening** is only at a safe point with no Overlay or Review view
  mounted: produce a clean Layer from the combined view with no whiteout
  nodes, no `.wh..` names and no overlay xattrs, then replace the stack with
  that one Layer. Cost is proportional to the final tree (650 ms for 20,000
  files here). Flatten before approaching the 500-Layer kernel limit.
- **Layer-count limits:** kernel overlayfs supports at most 500 lower Layers
  (`OVL_MAX_STACK`); legacy `mount(2)` option strings are limited to one page
  (~4096 bytes), so absolute paths hit it around 150–200 Layers with
  short path names. Use short relative lowerdir paths with kernel overlayfs or
  keep stacks far below 500. `fuse-overlayfs` handled 2,000 in a manual check.
- **macOS is still unproven until the human runs the script.** ADR-0003's
  requirement that Sandbox data live on the Podman VM disk (not a host-shared
  virtiofs folder) is checked by `check-macos-overlay.sh`; the script reports
  the filesystem type and probes `/dev/fuse` and `fuse-overlayfs`. If the VM
  lacks those, the kernel-in-Container mechanism is the tested fallback, with
  the same constraints above.
- **Podman runtime root must be short** (or container startup takes ~20 s) and
  running Containers must be removed with `podman rm -f -t 0` (or `kill` then
  `rm`) to avoid a ~10 s stop delay. Use `podman system reset --force` for
  throwaway storage before deleting its directory.

## Cleanup verification

Cleanup commands exercised by a run (and by the clean-clone validation I did
before submitting):

- unmount every FUSE view with `fusermount3 -u`, remove every Container with
  label `pat-a-mat.prototype-01=1` using `podman rm -f -t 0`, then
  `podman system reset --force` against the throwaway `XDG_DATA_HOME`
  graphRoot;
- `chmod -R u+rwX` the temporary root, `rm -rf` the repository temp root and
  the short `/tmp/p01r.XXXXXX` runtime root (the clean-clone test also ran
  `rm -rf /tmp/verify-proto01` afterwards);
- `rm -rf` the throwaway default-storage directory I had created during early
  manual tests once it contained no images or Containers (`podman images` /
  `podman ps -a` empty).

After the prototype run:

- all Containers are removed (`podman ps -a` in the default storage shows no
  rows), the pulled image and throwaway storage are deleted, and the
  prototype itself does not use `~/.local/share/containers`;
- no `.prototype-01-tmp.*` directory remains in the repository and no
  `/tmp/p01r.*` runtime directory remains;
- no `fuse-overlayfs` helper process remains;
- the script's own run prints `cleanup complete: temporary root removed,
  Podman storage reset, no containers or images left` and
  `temporary root exists after cleanup: no`.
- Running the script from a clean `git clone` of branch `v2` also passed
  (`rc=0`, 15.7 s) and left the clone's `git status --short` empty.
