# The Sandbox store

`src/sandbox/` implements the layered Sandbox of ADR-0003, adjusted by the
ticket 01 findings in `docs/v2/prototypes/01-overlay.md`. This page describes
the on-disk layout, the mechanism, Layer and Overlay formats, the Conflict
rules, limits, crash cleanup, what a baseline is, and how the seam-2 tests
relate to the macOS check script.

ADR-0003's decisions stand (immutable Layers, copy-on-write Overlays,
fast-forward-only Integration, no automatic content combining) and ticket 01
did not need a new ADR; neither did this ticket. The mechanism constraints
that ticket 01 recorded are binding and are implemented here.

## Where it lives

One store per Session at `<data dir>/sessions/<sessionId>/sandbox/`
(`sandboxStoreRoot(home, sessionId)`):

```
store.json                  metadata: stack, Layers, Overlays, Notes, archive record
layers/<Layer>/tree/        one immutable Layer's tree (base, checkpoint, flattened)
overlays/<Overlay>/upper/   an Overlay's persistent upper directory
overlays/<Overlay>/work/    its fuse-overlayfs work directory
overlays/<Overlay>/view/    its fuse-overlayfs mount point (Container's /sandbox)
views/<View>/upper|work|view  a Review view and its throw-away upper directory
notes/<name>/               a reviewer's persistent Notes (Container's /notes)
exports/export-NNNN.tar     deterministic tar archives from `export`
tmp/                        freeze, flatten and export scratch (never survives a crash clean-up)
```

`store.json` is written atomically (temp file, fsync, rename). It holds
everything: the stack (bottom → top), each Layer's changes, opaque
directories, manifest hash and sizes, each Overlay's stack/checkpoint keys and
whether an Overlay reset is pending, and the Notes list. Review views are not
recorded: they are created per round and thrown away.

## The mechanism: host `fuse-overlayfs` views

Ticket 01 tested every way of stacking Layers under rootless Podman and found
only one that can stack Layers and that the daemon can also read as the host
user: a host-side `fuse-overlayfs -o lowerdir=Ltop:…:Lbottom,upperdir=U,workdir=W VIEW`
mount, with `VIEW` bind-mounted into the Agent's Container at `/sandbox`.

- Podman's `:O` overlay volume has a single `lowerdir` and an ephemeral upper;
  it cannot stack Layers and cannot hold a worker's persistent Overlay.
- A kernel overlayfs mounted inside the Container (with `--cap-add SYS_ADMIN`
  and a root entrypoint) works on this Linux host and is the tested fallback
  for a macOS Podman VM, but the mount lives in the Container's namespace: the
  host daemon cannot read the view. The daemon's `grep` fallback reads the
  host directory behind `/sandbox` (ticket 03's constraint), which is why the
  FUSE view is the primary mechanism.
- Containers must run as Container uid 0 with FUSE mounts (`/etc/fuse.conf`
  has no `user_allow_other`); ticket 08/12 own the Container user policy.
- `fuse-overlayfs` daemonises: the command returns when the view is mounted
  and the process exits when it is unmounted.

`src/sandbox/fuse.ts` wraps mounting, unmounting (`fusermount3 -u`, then `-uz`),
`/proc/self/mounts` inspection and stray `fuse-overlayfs` cleanup. Mount points
and run directories are deterministic under the store root, so a crash does not
lose them and a restarted Factory finds every mount by scanning
`/proc/self/mounts` under its data directory. A view cannot be unmounted while
a Container holds its bind mount, so the Factory removes the Container first;
the store documents the same rule for callers.

## Sources: how a Sandbox's bottom Layer is filled (ticket 07)

`createSandbox({ root, source, importRoots })` fills Layer `L0001` from one of
four sources (`src/sandbox/sources.ts`). The source only fills the bottom
Layer's tree; from then on the Sandbox is an ordinary store and nothing else
differs. A source that cannot be used throws and **leaves no store behind**
(the Layer directory, and the root when `create` made it, are removed).

| Source | What it does | Refusals |
| --- | --- | --- |
| `empty` | an empty base Layer | — |
| `clone { url, branch? }` | `git clone` into the Layer; keeps `.git` | `invalid_source` for a bad URL/branch, a remote-helper URL, a failed clone, a clone over `CLONE_TIMEOUT_MS` (20 min) |
| `host-path { path }` | copies a host directory | `import_root_denied`, `invalid_source`, `unsupported_entry` |
| `archive { file }` | extracts a tar (or tar.gz) | `invalid_source`, `unsupported_entry`, `archive_too_large` |

**Clone.** The clone runs with a clean, non-interactive environment:
`GIT_TERMINAL_PROMPT=0`, `GIT_ASKPASS=false`, `SSH_ASKPASS=false`,
`GIT_SSH_COMMAND="ssh -oBatchMode=yes"`, `GIT_CONFIG_NOSYSTEM=1`,
`GIT_CONFIG_GLOBAL=/dev/null` (so a credential helper or url rewrite in the
Operator's git config takes no part), `GIT_LFS_SKIP_SMUDGE=1`, `LC_ALL=C`, and
`-c core.hooksPath=/dev/null` (a cloned repository's `post-checkout` hook is
never run). `--no-local` copies objects into the clone's own packfile, so the
Layer shares no inode with the repository it came from. The URL must not start
with `-` and must not be a git remote helper (`<helper>::<address>`, e.g.
`ext::`), which would run a command. **Ticket 30's seam** is
`SourceOptions.credentials` (`{ config?: string[]; env?: Record<string,
string> }`): extra `-c key=value` arguments and environment variables for the
clone process only, added in `cloneInto` in `src/sandbox/sources.ts` — a
credential helper, an `GIT_ASKPASS` script or an SSH command plugs in there
without touching anything else.

**Host path.** The rules, in order:

1. the path must be absolute and must contain no `..` component (a
   parent-relative path is refused even when it would resolve inside a root);
2. it must be inside a configured Import root, compared on **path components**
   (`/roots/a` does not admit `/roots/ab`);
3. it must exist and be a directory, and after `realpath` — so every symlink in
   it is followed — it must still be inside a root's `realpath`. A symlink
   inside a root that points outside is therefore refused;
4. inside the copied tree a symlink is copied **as a symlink** only when its
   target resolves inside the copied tree; an absolute target, or a relative
   one that leaves the tree, is refused (never followed);
5. files keep their permission bits (`mode & 0o777`); directories keep theirs
   with the owner's read/write/exec bits added (`| 0o700`) so the Layer stays
   usable; anything that is not a file, a directory or a symlink (a fifo, a
   socket, a device) is `unsupported_entry`, and so is a `.wh.` name (overlayfs
   would read it as a whiteout).

**Archive.** `extractTarFile(file, dest, { limits })` in `src/sandbox/tar.ts`
reads what `writeTarFile` writes (ustar with PAX extended headers) plus GNU
long names, hard links and gzip (`tar czf`). It refuses, with a clear
`SandboxError`, an absolute entry path, a `..` component, a `.wh.` name, an
entry that would be written through a symlink, a symlink or hard link whose
target leaves the destination, a duplicate file entry, a device/fifo/unknown
type, and a corrupt or truncated archive. Caps (`ARCHIVE_LIMITS`): archive file
≤ 32 MiB, ≤ 20 000 entries, declared content ≤ 256 MiB, and a decompressed
stream over content + 16 MiB (a gzip bomb). Directory modes are applied after
all entries, deepest first.

## Overlays

`openOverlay({ id?, label?, base? }) -> Overlay` mounts a private view over the
current stack (or `base`). With an `id` (the one-shot Session uses `worker`) an
existing Overlay record is **resumed**: its persistent upper directory and
recorded stack come back, which is how a restarted Factory continues a worker
where it stopped. `overlay.view` is the host directory bound at `/sandbox`;
`overlay.upper` is its upper directory.

`checkpoint(overlay, { label?, key? }) -> Checkpoint` freezes the Overlay's
delta into a Checkpoint Layer and **resets the Overlay over that Checkpoint**:
it unmounts the view, clears the upper/work directories, and remounts with the
Checkpoint as the new top Layer. So:

- a Checkpoint holds only what changed in that Overlay since its base;
- the worker keeps seeing its own work after a submission (through the
  Checkpoint Layer);
- the next Checkpoint holds only what changed after the previous one;
- no step repeats the base content. `usage()` proves it (the acceptance demo
  in `PROGRESS.md` has the measured numbers: a 200 000-byte Sandbox grows by
  exactly the 32-byte delta of a Checkpoint).

`key` makes freezing idempotent: `checkpoint(overlay, { key: "submit:2" })`
returns the already-recorded Checkpoint without touching the Overlay, so a
recovered Session that replays a submission never freezes twice. A crash between
recording the Checkpoint and resetting the Overlay leaves `resetPending: true`
in `store.json`; the next `openOverlay` finishes the reset (the upper's content
is safe in the Checkpoint).

Checkpoints are independent of their Overlay: `discardOverlay` removes the
Overlay's view and upper directory but keeps every Checkpoint Layer it froze
(in the stack or waiting to be integrated). `flatten` and `archive` drop
unintegrated Checkpoints with the rest.

Two Overlays — two Agents — never see each other's upper directories: writes,
whiteouts and opaque markers are private to the Overlay whose view is mounted,
and a Checkpoint carries only that Overlay's delta.

## Checkpoints: canonical kernel-format delta Layers

A Checkpoint Layer tree holds the changed files, symlinks, whiteout nodes and
kernel-format opaque markers, and nothing else:

- **Whiteouts** are character devices with major/minor 0/0 at the deleted path
  (both kernel overlayfs and `fuse-overlayfs` use this). A deletion of a path
  that exists only in an upper Layer of the stack is still a whiteout.
- **Opaque directories**: a `fuse-overlayfs` upper marks every directory it
  creates with `user.fuseoverlayfs.opaque=y` plus two hidden entries
  (`.wh..opq`, a char 0/0 node, and `.wh..wh..opq`, a regular file). On freeze
  the helper entries are dropped and the directory gets `user.overlay.opaque=y`
  **only when the lower stack has that path** — a directory that is new in the
  delta hides nothing, so it needs no marker (matching kernel overlayfs, which
  does not mark new directories opaque). Kernel-format Checkpoints are read
  correctly by both `fuse-overlayfs` and kernel overlayfs; the reverse (kernel
  overlayfs reading a fuse-format opaque directory) leaks lower files, which is
  why Checkpoints are canonicalised.
- **Changed-path detection** walks the delta only (`detectChanges`), never two
  whole trees: whiteouts are `D`, opaque directories over existing lower
  content are `O`, added paths `A`, changed or retyped paths `M`. A synthetic
  copy-up parent directory (same mode, uid and gid as the lower one) is not a
  change; `fuse-overlayfs`'s helper entries are ignored; a path added and
  deleted inside the same Overlay leaves nothing. Lower-stack lookups honour
  whiteouts and opaque directories in the lower Layers themselves.
- **Immutable by discipline, not by file modes.** Layer files keep normal modes
  (0644/0755). Each Layer records a manifest hash (paths, types, modes and
  file content hashes); `verifyLayer(id)` recomputes it and
  `verifyLayers()` checks every Layer. The manifest does not cover extended
  attributes (Node has no xattr API), so `verifyLayer` cannot detect a changed
  opaque marker on its own; `store.json`'s `opaqueDirs` records what the tree
  should hide and is the cross-check for that. Nothing in the store writes to a Layer
  after it is recorded: `integrate` only appends a Layer id to the stack, a
  Review view writes to its own upper, and `flatten` creates a new Layer.
- **No xattr helper?** Node has no xattr API, so canonical opaque markers are
  written through `setfattr` (the `attr` package) when present, else `python3`
  (`os.setxattr`). Reading a Checkpoint needs no helper: the store's metadata
  lists opaque directories, and fuse-format Overlays are recognised by their
  helper entries. A host with neither helper still freezes Checkpoints that
  add new directories; a Checkpoint with an opaque directory over existing
  lower content fails with `SandboxError` code `xattr_unavailable` naming the
  directories, never silently. `PAT_A_MAT_XATTR_HELPER=none|setfattr|python3`
  forces the choice (used by the tests). Other extended attributes are not
  carried into a Checkpoint.

## Integration and Conflicts

`integrate(checkpoint, { exclude? }) -> { status: "applied", layer } | { status: "conflict", checkpointId, paths }`.

A Checkpoint is appended to the stack as the new top Layer **only** when its
base is a prefix of the current stack and none of its changed paths overlaps a
path changed by a Layer added above its base. There is no content combining,
ever: a Conflict applies nothing and returns the conflicting paths.

The Conflict rule: two changed paths conflict when they are the same path or
one is a path-ancestor of the other (`a === b`, `a + "/"` prefix of `b`, or
`b + "/"` prefix of `a`). That covers, with one rule:

- the same file edited in both (modified vs modified, modified vs deleted);
- a deleted file or an opaque directory vs anything under it;
- a deleted or opaque **directory** vs a file added under it;
- a file replaced by a directory (a type change) vs anything under it;
- two branches that both add the same directory path.

Paths that sort apart (`src/a.txt` vs `src/b.txt`, two branches writing in the
same existing directory) do not conflict. The rule is deliberately
conservative: a directory's metadata change conflicts with a change under it
because the top Layer's directory entry would shadow the other's mode.

`paths` lists the conflicting paths from both sides, sorted. A Checkpoint whose
base is not a prefix of the stack (for example after `flatten` or `archive`)
cannot be fast-forwarded and comes back as a Conflict naming its changed
paths. Integrating a Checkpoint that is already in the stack is `applied` and
changes nothing. When paths are left out, the stack holds a filtered copy (or
nothing) instead of the Checkpoint; `integratedAs` on the Checkpoint's record
says which, so the next round's Checkpoint, whose base names the first one, and
a replay after a restart both find it.

**Cache paths and `.gitignore`** (ADR-0003: they never take part in
Integration): the store provides the hook — `exclude: (path) => boolean` keeps
paths out of the Conflict check **and** out of the Layer an Integration adds —
and `integrateAsync`, which the Factory uses, builds one from rules instead:
the Session's **Cache paths** (`isDerivedPath(path, derived)`, ticket 08) and
every file matched by a `.gitignore` of the Sandbox's Layers
(`ignoreRulesOfLayers` in `src/sandbox/gitignore.ts`, ticket 21 — a pure
matcher over the Layers' `.gitignore` files, no git binary on Sandbox
content). The rules are read from the tree the Checkpoint would leave behind
(the stack with the Checkpoint on top), so a `.gitignore` the Checkpoint
itself adds, changes or deletes counts in that same Integration. Excluded
paths are dropped from the Checkpoint being integrated; a Checkpoint whose
changes are all excluded adds no Layer, and a dropped deletion never removes a
file. The Checkpoint itself is not filtered by an Integration.

**Git-ignored output is not in a Checkpoint either** (`src/sandbox/ignored.ts`).
Freezing leaves out every path that a `.gitignore` matches *and* that is new to
the Sandbox (a tracked file that a rule matches is a change like any other).
Those paths are moved, not copied, into the Overlay's next upper directory, so
the worker keeps its `node_modules/` or `target/`; if the rules change later,
the next Checkpoint picks them up. The paths are recorded with the pending
reset, so a crash in between loses nothing. For the reviewer a copy is kept in
`layers/<Checkpoint>/ignored/` and is part of its Review views; it shares blocks
where the file system has reflinks (XFS, Btrfs), and elsewhere it is skipped,
with a log line, above 1 GiB. Only the newest Checkpoint of an Overlay keeps one.

Copies keep **mtimes** (whole microseconds) as well as modes: build tools
compare them, and a Checkpoint must not cost a full rebuild. The manifest hash
does not cover them.

## Cache paths: derived paths that are never in a Layer (ticket 08)

An **Environment** declares **Cache paths** (ticket 08): paths inside the
Sandbox (e.g. `/sandbox/target`) where build output belongs. They live outside
the Layers, and the store is told about them so that nothing that happens there
can reach a Layer:

- The Factory mounts a per-Agent `fuse-overlayfs` **cache view** at each Cache
  path inside the Agent's Container (see
  `src/sessions/caches.ts`): lower = the Session's newest fitting **generation**
  (below), upper = that Agent's own cache upper. The cache directories are under
  `<data dir>/sessions/<sessionId>/caches/` — **outside** the Sandbox store, so
  `usage()` never counts them and no copy, Checkpoint or export ever sees them.
- A bind mount needs a mount point, so the Factory creates the mount point
  directory inside the Sandbox view before the Container starts (Podman would
  create it there itself). That empty directory lands in the Overlay's upper
  directory, exactly like a file the Agent wrote would.
- `SandboxStoreOptions.derivedPaths` names those paths (relative to the Sandbox
  root). `detectChanges`, `copyDeltaTree`, `copyMergedView` (flatten) and the
  `exclude` predicate the Factory passes to `integrate` all leave them out:
  a Cache path, everything below it, and a directory that exists only to hold
  one is not a change of the Sandbox. A directory that also holds real files
  (`/sandbox/.cargo` next to a Cache path `.cargo/registry`) is a normal change
  and is reported as one.

So after an Agent writes into a Cache path, `checkpoint()` reports no change
for it, the Checkpoint's tree has nothing of it, `flatten()` and `export()`
contain nothing of it, and `integrate` never conflicts over it. The measured
behaviour is asserted in `test/environments-cache.test.ts` (four levels: the
cache views, the store, a live Session, and a crash with a cache view mounted).

**Generations.** When an Agent's Checkpoints are integrated, its cache upper is
moved to `caches/shared/gen-<n>/` and becomes the top lower directory of the
Agents that start later, so the second Subagent does not build everything again.
A directory never changes once it is a lower one, and no two Agents' output is
ever mixed: a generation is the exact list of directories one accepted Agent
saw. Build tools trust mtimes, so a generation is used only where output cannot
look newer than a source it was not built from:

- An Agent's cache is promoted only when the Sandbox ends up exactly as that
  Agent saw it: no path left out, no Conflict, and nothing integrated beside it.
  Of a parallel batch, that is the first Subagent.
- A generation serves only a view whose stack starts with the stack it was
  promoted with, and only an Agent with the same image.
- When a Session has Cache paths, a Checkpoint that was overtaken by another is
  integrated with fresh mtimes (`integrateAsync(…, { freshTimes: true })`).
- An Agent whose view moves on to another stack (a read-only Slot between two
  phases) loses what it built itself. A reviewer keeps it between review rounds.
- An Agent with a running Job keeps its cache to itself.

More than 10 directories are merged into a new one off the event loop; the old
ones may still be mounted, so they stay until the Session ends. Generations
are never shared between Sessions: what an Agent downloads or builds could then
reach a Session whose work nobody accepted it for. That is also why there is no
package download cache per Environment. To have downloads reused within a
Session, declare their directory a Cache path (e.g. `CARGO_HOME` in
`/sandbox/.cargo`, Cache path `/sandbox/.cargo/registry`).

The crash sweep also owns the cache directories: every Agent's cache view,
upper and work directory is removed at recovery whether the Session is resumed
or not (a cache that was not promoted belongs to the Agent that wrote it, never
to a later run), and
a Session that is not resumed loses its shared caches too
(`cleanupSessionCaches` in `src/sandbox/orphans.ts`).

## Review views, Notes and containment

`openReviewView(checkpoint, { notes? }) -> ReviewView` mounts a **fresh** view
over `[...checkpoint.base, checkpoint]` with a new upper directory and returns
`{ view, notes, ... }`. Writes inside the view succeed and are visible there
for the round; `discardView(view)` unmounts it and deletes its upper, work and
view directories, so a fresh view over the same Checkpoint never sees them and
the Checkpoint is untouched.

`notes` names the persistent Notes directory (`<root>/notes/<name>/`): created
by `openNotes(name)`, returned on every round's Review view, and deleted by
`deleteNotes(name)` when the reviewed subagent is accepted. A failed or
aborted Session deletes its Notes too (it was never accepted) and discards its
Overlay; only a graceful daemon shutdown keeps them for the resumed run. Notes live outside
every Layer and outside the views, so the worker's Overlay (and Container)
never contains them, and after acceptance they are gone from disk.

Containment (`src/tools/paths.ts`, `resolveAgentPath`): an Agent's tools reach
`/sandbox` and `/scratch`; a reviewer's Container also mounts its Notes at
`/notes` and `resolveAgentPath` admits `/notes/...` only when the Container's
view has a Notes mount. A worker Container gets no Notes mount, so `/notes`
is refused with "path escapes the Container view" (asserted end to end).
`ManagedContainer` (`src/container/managed.ts`) is the Factory's handle on an
Agent's Container: it can point `/sandbox` at a new host view between rounds,
`remove()` kills the running Container but allows a later `exec` to start a
new one with the current mounts, and `dispose()` ends it for good.

## What an Agent's Container mounts (ticket 08)

`containerMounts(spec)` in `src/container/types.ts` is the one list Podman and
`ManagedContainer` both use, in the order Podman applies them:

| Container path | Host | Mode | When |
| --- | --- | --- | --- |
| `/sandbox` | the Agent's Overlay view, or a reviewer's fresh Review view | rw | always |
| a Cache path (`/sandbox/target`) | that Agent's cache view for it | rw | the Environment declares Cache paths |
| `/scratch` | the Agent's scratch directory | rw | always |
| `/notes` | the reviewer's Notes | rw | reviewers |
| `/usr/local/lib/pat-a-mat/bin` | the harness helper directory (`rg`) | **ro** | always (unless `PAT_A_MAT_HELPERS=none`) |
| `/etc/profile.d/zz-pat-a-mat-helpers.sh` | `<helpers>/profile.sh` | **ro** | with the helpers |
| `/etc/containers/containers.conf.d/99-pat-a-mat-nested.conf` | `<data dir>/environments/nested-podman.conf` | **ro** | the Environment's nested-Podman flag is on |

The helper directory is **first** on the Container's `PATH`
(`CONTAINER_PATH` in `src/container/podman.ts`), so it can never shadow an image
binary that lives anywhere else; the `/etc/profile.d` drop-in re-prepends it in
a login shell, which `bash -l` (the `bash` tool) rebuilds its `PATH` from
`/etc/profile`. The helpers come from `@vscode/ripgrep`, whose platform
packages ship a **statically linked** ripgrep in the npm tarball — no download,
no postinstall step (`src/environments/harness-helpers.ts`).

Nested rootless Podman adds `NESTED_PODMAN_ARGS` — `--device /dev/fuse`,
`--security-opt unmask=ALL`, `--cap-add SYS_ADMIN`, `--cap-add NET_ADMIN` — and
the `containers.conf` drop-in (`[containers] cgroups = "disabled"`). The
Container is never started with `--privileged` (`HostConfig.Privileged` is
false, asserted by `test/nested-podman.test.ts`), and those capabilities only
exist inside the Container's own user namespace: no host socket, no extra
device beyond `/dev/fuse`.

`fuse-overlayfs` views are readable by the host user, so `grep`'s daemon-side
walker (used when the image has no `rg`) reads the same content a Container
sees, for both an Overlay view and a Review view.

## Flattening

`flatten()` is for a safe point: it throws `SandboxError` code
`views_mounted` while an Overlay or Review view is open (in the handle or, via
`/proc/self/mounts`, in the host at all). It mounts a temporary view over the
stack, copies the combined content into a new clean Layer (no whiteout nodes,
no `.wh.` names, no overlay xattrs — a combined view has none and finding one is
an error), records it, replaces the stack with it, and drops the Layers it
replaced. Its cost is proportional to the final tree, and **while it runs the
disk holds both the replaced Layers and the new merged Layer** (up to about
twice the final tree) before the old Layers are dropped — ticket 14's disk
guard must account for that peak. Total usage falls when
Layers overwrote content (the measured demo: 150 000 bytes across replaced
Layers flattened to 50 032 bytes).

The one-shot Session flattens when it completes, after its Containers are gone
and its worker Overlay is discarded; `docs/v2/PROGRESS.md` records when ticket
12/14 must flatten again.

## Recovery and crash cleanup

`cleanupOrphanViews(home, keepSessions)` (`src/sandbox/orphans.ts`) runs in
`Factory.recover()` before the daemon listens:

- unmount every mount under the data directory (deepest first) and stop any
  `fuse-overlayfs` process still serving one;
- remove every store's throw-away `views/` directories and `tmp/` scratch;
- for a Session the Factory is **not** resuming, also remove Overlay
  directories, clear Overlay records and drop Checkpoints that were never
  integrated;
- for a Session it **is** resuming, keep Overlay upper directories and their
  records (plus Checkpoints), so `openOverlay` brings the worker's work back.

`openSandbox` also repairs a store after a crash: Layer directories that
`store.json` does not record (a crash between writing a frozen Layer and
recording it) are removed, and a Checkpoint key already recorded is returned
instead of freezing again. `openOverlay` re-mounts from the recorded stack over
the existing upper directory and finishes a pending Overlay reset.

A launch that died while its source was still being copied leaves a Session
directory with nothing but a `sandbox/` without `store.json`; the sweep removes
it whole.

## Heavy work runs on worker threads

Copying, walking and hashing trees takes seconds to minutes, and the daemon has
one event loop. `createSandboxAsync`, `checkpointAsync`, `integrateAsync` and
`flattenAsync` do that part on one of two worker threads (`offload.ts`); a clone
runs as its own `git` process. The plain `createSandbox`, `checkpoint`,
`integrate` and `flatten` do the same in place and are for tests and scripts.

- An operation is written once, as a generator that yields each piece of heavy
  work (`store-work.ts`: plain functions of paths). `store.json` and the
  in-memory state change only between two pieces, on the main thread.
- Each open store has one queue: its operations never overlap. An in-place
  operation while a queued one runs is refused.
- Other calls (`openOverlay`, `discardOverlay`, `close`) are not queued. So an
  operation checks again after each piece of work that its Overlay, the stack
  and the safe point are still what it started from, and fails without a trace
  when they are not.
- `export`, the git hazard scan, `archive` and mounting a view still run in
  place.

## Mount propagation

Podman must see the views the daemon mounts. Rootless Podman keeps its own
mount namespace, which receives new mounts only when the host's mounts are
*shared* (the default under systemd, not inside another container). Otherwise a
Container's `/sandbox` is the empty directory below the view and everything the
Agent writes there is lost. So the start of a Container checks that each
mounted view is a FUSE mount inside it (`src/container/view-check.ts`), and a
Container that fails this is removed and the Agent gets the error. The fix is
`mount --make-rshared /` as root, then `podman system migrate`.

## Limits and operational notes (from ticket 01)

- Kernel overlayfs supports 500 lower Layers (`OVL_MAX_STACK`); the store
  refuses to mount a view whose stack exceeds `MAX_STACK_LAYERS = 500`, telling
  the caller to flatten. `fuse-overlayfs` itself handled 1 100–2 000 Layers.
- Kernel legacy `mount(2)` option strings are one 4 KiB page (absolute paths
  hit it around 150–200 Layers). The FUSE primary path has no such limit; the
  kernel-in-Container fallback should mount from a working directory with short
  relative Layer names (what `check-macos-overlay.sh` does).
- Keep Podman's run root (`XDG_RUNTIME_DIR`) short: a long path pushes conmon's
  socket over the `sun_path` limit and makes every `podman run` take ~20 s.
- Remove running Containers with `podman rm -f -t 0` (a plain `stop`/`rm -f` on
  main process that ignores SIGTERM takes ~10 s).
- Kernel overlayfs leaves `work/work` with mode 000; `removeTree`/`emptyDir`
  chmod before deleting.
- `fuse-overlayfs` denies non-root Container users unless `user_allow_other` is
  in `/etc/fuse.conf`; Containers run as uid 0 (ticket 08/12 own the policy).

## The macOS check script and the seam-2 suite

`scripts/v2/check-macos-overlay.sh` is the human's check to run inside a macOS
`podman machine` (`podman machine ssh`). Its assumptions:

- Sandbox data must live on the Podman VM's disk, not on a host directory
  shared into the VM through `virtiofs`/`9p` (ADR-0003). The script prints the
  filesystem type of its temporary root and fails on those filesystems.
- A macOS Podman VM may have neither `/dev/fuse` nor `fuse-overlayfs`. The
  script therefore exercises the **kernel-overlayfs-inside-the-Container**
  fallback (`--cap-add SYS_ADMIN`, a root entrypoint running
  `mount -t overlay -o userxattr,…` with upper and work under one bind mount)
  for the same core checks the Linux prototype ran: stack mount, persistent
  upper and re-attachment, Checkpoint freeze (including `cp -a` of whiteout
  nodes — the script fails if unprivileged mknod 0/0 is refused), a discarded
  Review view, opaque/whiteout behaviour and flatten. It prints `/dev/fuse` and
  the storage filesystem so the first run tells us which mechanism the VM
  needs.
- It was **not run on macOS** in this session; macOS viability stays unproven
  until the human runs it.

How the seam-2 suite (`test/sandbox-store.test.ts`) relates:

- It tests the store's own interface and runs on Linux here against the
  primary mechanism (`fuse-overlayfs`). It is written without Linux-only
  assumptions beyond what the check script covers, so it can run inside the
  macOS Podman VM too: every mount goes through the store, not through raw
  shell commands; the one host query it uses is `/proc/self/mounts` (inside the
  Linux VM).
- When a host has no `fuse-overlayfs`/`fusermount3` (a VM like the check script
  anticipates), the mechanism-dependent tests skip with the store's own clear
  reason instead of failing silently; `fuseMechanism()` reports
  `overlay_mechanism_unavailable`. The kernel-in-Container fallback is what the
  macOS script proves; wiring it into the store as a second mechanism is
  future work once the human's run shows which VMs need it.
- Container tests need rootless Podman (the VM has it) and skip when it is
  absent. The canonical-format test needs `python3` or `setfattr` to write
  `user.overlay.opaque=y` (see above) and skips with that reason when neither
  exists; the following test covers a host without a helper (new directories
  freeze, an opaque override fails with `xattr_unavailable`).
- The suite covers the same checks the script prints: stack, persistent Overlay
  and re-attachment, Checkpoint freeze with whiteout nodes and opaque markers,
  discarded Review view, flatten, plus Integration/Conflicts, usage, export,
  the git hazard scan and archive.

## What is complete, and who builds on it

The nine interface methods are implemented and tested. The right-hand column
names the ticket that builds on each part; every one of them is delivered in
v2.

| Method | What the store does | Built on by |
| --- | --- | --- |
| `create(source)` | all four sources (empty, clone, host-path inside Import roots, uploaded archive) | ticket 30 plugs credentials into `SourceOptions.credentials`; tickets 20/21 do not re-create the Sandbox for a child |
| `openOverlay(base?)` | full; ids make Overlays resumable | tickets 20/21 open one Overlay per Subagent, with `orchestratorWrites` |
| `checkpoint(overlay)` | full, delta-only, idempotent keys, canonical format | tickets 19/20/21 use keys per submission |
| `openReviewView(checkpoint)` | full, fresh view + persistent Notes | tickets 20/21 use one Notes name per Subagent reviewer |
| `integrate(checkpoint)` | fast-forward + Conflicts (same/ancestor path), `exclude` hook, idempotent, stale base refused | ticket 08 passes Cache paths; ticket 21 passes `.gitignore` matching and drops gitignored files |
| `flatten()` | full, safe point enforced, replaced Layers dropped | tickets 12/14 flatten at other safe points |
| `usage()` | per-Layer/stack/checkpoint/Overlay/view/Notes/exports, apparent and allocated bytes; ticket 14 reports it per Session and per Layer in `GET /api/storage` | ticket 14's storage service adds the directories outside the store (transcripts, caches, scratch, skills) and free space |
| `export()` | deterministic tar under `exports/`; same content → same SHA-256; PAX for long names; the REST download is `GET /api/sessions/{id}/export` and the archive is a Sandbox source | each download still writes a new file; **ticket 14 removes `exports/` with the Layers** on an archive, delete or purge, so nothing removes them earlier than that |
| `scanGitHazards()` | every repo, sorted by path: porcelain status, unpushed commits (`--branches --tags --not --remotes`, so stash internals are not reported as commits), local-only branches, stashes; **ticket 14 hardened every host `git` call** (see below) and refuses a `.git` file whose gitdir is outside the view | ticket 14 shows the scan as a warning before archive/delete (`GET /api/sessions/{id}/hazards`) |
| `archive()` | **ticket 14**: removes Layers, Overlays, views, Notes, `exports/` and `tmp/`; keeps `store.json` with an `archived` record (when, which Layers, bytes freed) and reports `alreadyArchived` on a second call; leaves everything outside the store (transcripts, Plans) alone | ticket 14's Factory adds delete, purge, Tombstones, caches, scratch, the `/skills` view and usage history around it |

### Ticket 14's two changes to the store

**`archive()` also removes `exports/`.** An export is a full copy of the
Sandbox's content, so keeping it would keep the very bytes archiving is meant
to reclaim; download an export you want to keep before archiving. `store.json`
stays (a few hundred bytes) so a reopened store is still known to be archived
and reports `stack: []`, no Layers and `usage().totalBytes === 0`.

**The git hazard scan's host hardening.** A Sandbox may hold a repository whose
`.git/config` an Agent wrote, and `scanGitHazards` runs host `git` in it. **The
rule: no program a Sandbox repository names can run on the host, and no
repository can make the scan read or write a directory outside the Sandbox.**
Every invocation (`GIT_SCAN_CONFIG`, `filterOverrides()` and `gitEnv()` in
`src/sandbox/store.ts`) drops the host's git config and overrides the
repository's own on the command line: `--no-optional-locks --no-pager`,
**`--work-tree=<the repository's directory inside the throw-away view>`** (so a
repository's `core.worktree` cannot point the scan at a host directory),
`-c core.hooksPath=/dev/null`, `-c core.fsmonitor=false`,
**`-c filter.<name>.clean=cat -c filter.<name>.smudge=cat
-c filter.<name>.process=` for every filter driver the repository's config
names** (`git config --local --includes --name-only -z --get-regexp
'^filter\..*\.(clean|smudge|process)$'` — a read-only command that runs
nothing, so `.gitattributes` + `filter.*` cannot run a driver, hostile or
`git-lfs`), `-c core.attributesFile=/dev/null`, `-c core.pager=cat`,
`-c core.sshCommand=false`, `-c core.editor=false`, `-c credential.helper=`,
`-c protocol.allow=never`, `-c log.showSignature=false`,
`-c gpg.program=false`, `-c status.showUntrackedFiles=normal`,
`-c status.submoduleSummary=false`, `-c safe.directory=*`; the environment is
minimal (`GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`,
`GIT_CONFIG_SYSTEM=/dev/null`, `GIT_ATTR_NOSYSTEM=1`, `GIT_TERMINAL_PROMPT=0`,
`GIT_OPTIONAL_LOCKS=0`, `GIT_ASKPASS=false`, `SSH_ASKPASS=false`,
`GIT_SSH_COMMAND=false`, `GIT_PAGER=cat`, `LC_ALL=C`, `PATH`, `HOME`), `stdio`
is ignored/piped and a 60-second timeout applies per command. `-c` beats
`.git/config`, so a repository cannot reach any of those with its own config,
and `status.showUntrackedFiles=normal` keeps the report honest when a repository
hides its untracked files. `findRepos` also skips (and the daemon logs) a
`.git` **file** whose `gitdir:` resolves outside the view — a linked checkout or
submodule pointing at a host path.

The seam-2 tests (`test/retention.test.ts`) prove each refusal is real: a
**hostile repository** (committed `hooks/`, `core.hooksPath`, `core.fsmonitor`,
`gpg.program`, `log.showSignature`, `status.showUntrackedFiles=no`, and a
committed `.gitattributes` with `filter=evil`/`filter=evilproc` over
`filter.evil.clean`/`.smudge` and `filter.evilproc.process`) where an unhardened
`git status` in a copy drops the marker and the scan does not; a **hardened
`git status` without the filter overrides** on a copy, which *does* run the
filter driver (so the override is what stops it); a repository whose
**`core.worktree`** names a host directory holding a canary file, where a plain
`git status` reports the canary and the scan reports the repository's own work
tree inside the Sandbox and never names the canary; and the Layer's tree
fingerprint is unchanged after every scan.

`openSandbox({ garbageCollect: false })` is the read-only open the storage
report uses: it reads `store.json` and measures, and never removes an
unreferenced Layer directory.

Extra store methods the Factory uses: `openNotes`/`deleteNotes`, `discardView`,
`discardOverlay`, `close` (unmount views, keep Overlay uppers), `verifyLayer(s)`,
`stack`, `getLayer`, `checkpointInfo`.
