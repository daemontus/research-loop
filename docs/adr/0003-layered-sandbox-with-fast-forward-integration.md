# Layered Sandbox with Overlays and fast-forward-only Integration

**The store.** A Session's Sandbox is a stack of immutable Layers:
- Agents work in copy-on-write Overlays.
- Submitting freezes an Overlay into a Checkpoint, and reviewers mount fresh views of it.
- Integration adds a Checkpoint as a new Layer only if none of its changed paths moved underneath it. Otherwise it is a Conflict, which goes to the orchestrator, usually to be resolved by an integration worker.
- Cache paths and gitignored files never take part in Integration.

**Why the filesystem, not git.** Isolation is at the filesystem level, not git worktrees, because Sandboxes may hold several repositories or none. Lower Layers are immutable because overlayfs is undefined if a lower layer changes while it is mounted.

## Considered Options

- **Git worktrees per worker.** Rejected: they break for Sandboxes with several repositories or no repository.
- **Shared directory with orchestrator-assigned disjoint paths.** Rejected: there's no enforcement, and build output collides.
- **Automatic three-way content merging.** Rejected: an unbounded tail of edge cases (renames, deletes against edits, binaries) that fail silently. Agents resolve Conflicts better than heuristics do.
- **Full copies per worker or reviewer.** Rejected: this is what blew v1's disk up (8.4 GB in a single copy for one advisor).

## Consequences

On macOS, Sandbox data must live on the Podman VM's disk, not on a host folder shared into the VM through virtiofs. Overlay stacking must be proved by a prototype before the store is built.
