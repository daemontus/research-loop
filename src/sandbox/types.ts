/**
 * The Sandbox store seam (seam 2, ADR-0003).
 *
 * A Session's Sandbox is a stack of immutable Layers, stored under one data
 * directory:
 *
 *   stack            bottom -> top Layer ids that make up the Sandbox now
 *   Overlay          an Agent's private writable view on top of a stack of
 *                    Layers; its upper directory persists between turns
 *   Checkpoint       an Overlay frozen into an immutable delta Layer: the
 *                    changed files, whiteout nodes and opaque markers only,
 *                    normalised to kernel overlayfs metadata
 *   Review view      a fresh view mounted on a Checkpoint; its writes live in
 *                    a throw-away upper directory and are discarded
 *   Notes            a reviewer's small persistent scratch directory; it
 *                    survives review rounds and is deleted on acceptance
 *   Integration      appending a Checkpoint as a new top Layer when nothing it
 *                    changed changed underneath it; otherwise a Conflict that
 *                    names the paths (no content merging, ever)
 *   flatten          replacing the whole stack by one clean Layer
 *
 * The store is deliberately free of daemon code so seam-2 tests exercise it
 * directly (with real rootless Podman where a Container is used). Every method
 * works in the host file system and the one host-side mount mechanism ticket
 * 01 proved: `fuse-overlayfs` Overlay views bound into Containers.
 */
/** What a changed path does in a Layer: added, modified, deleted (whiteout) or opaque directory. */
export type ChangeKind = "A" | "M" | "D" | "O";

/** One path a Layer changes. */
export interface Change {
  path: string;
  kind: ChangeKind;
}

/** One immutable Layer of a Sandbox (or a Checkpoint that is not in the stack yet). */
export interface LayerInfo {
  id: string;
  kind: "base" | "checkpoint" | "flattened";
  label: string;
  createdAt: string;
  /** The stack of Layer ids a Checkpoint was frozen against (bottom -> top). */
  base: string[];
  /** Every path the Layer changes, with what it does to it. */
  changes: Change[];
  /** Directories carrying `user.overlay.opaque=y` (canonical kernel format). */
  opaqueDirs: string[];
  /** SHA-256 of the Layer's manifest (paths, types, modes and content). */
  manifestHash: string;
  /** Apparent bytes of file contents and symlink targets. */
  bytes: number;
  /** Allocated bytes (st_blocks * 512), directories included. */
  diskBytes: number;
  entries: number;
}

/**
 * Where a new Sandbox's bottom Layer comes from (ticket 07):
 *
 * - `empty`: an empty base Layer;
 * - `clone`: a `git clone` of `url`, optionally of one `branch` (credentials
 *   are ticket 30's, through `SourceOptions.credentials`);
 * - `host-path`: a copy of the host directory `path`, which must be inside one
 *   of the Operator's Import roots;
 * - `archive`: the tar archive at `file` (the host path of an uploaded
 *   archive), extracted safely.
 */
export type SandboxSource =
  | { kind: "empty" }
  | { kind: "clone"; url: string; branch?: string }
  | { kind: "host-path"; path: string }
  | { kind: "archive"; file: string };

/** A code with a stable meaning, for callers and tests. */
export type SandboxErrorCode =
  | "not_found"
  | "already_exists"
  /** The source cannot be used: a bad URL, branch, missing path, corrupt archive. */
  | "invalid_source"
  /** A clone the network or the server failed, or that was stopped: the same one may work later. */
  | "source_unavailable"
  /** A host path (or a symlink inside one) is outside the configured Import roots. */
  | "import_root_denied"
  /** An archive is over the documented size, entry or content cap. */
  | "archive_too_large"
  | "invalid_argument"
  | "views_mounted"
  | "overlay_mechanism_unavailable"
  | "xattr_unavailable"
  | "git_unavailable"
  | "unsupported_entry"
  | "io_error";

/** An error of the Sandbox store. */
export class SandboxError extends Error {
  readonly code: SandboxErrorCode;

  constructor(code: SandboxErrorCode, message: string) {
    super(message);
    this.name = "SandboxError";
    this.code = code;
  }
}

/** One Overlay: an Agent's private writable view on a stack of Layers. */
export interface Overlay {
  readonly id: string;
  readonly label: string;
  /** The Layer ids the Overlay's view is mounted over, bottom -> top. */
  readonly stack: readonly string[];
  /** Host path of the fuse-overlayfs view bound into the Agent's Container. */
  readonly view: string;
  /** Host path of the Overlay's persistent upper directory. */
  readonly upper: string;
  /** Host path of the Overlay's work directory. */
  readonly work: string;
  /** Checkpoints frozen from this Overlay, in order. */
  readonly checkpoints: readonly string[];
}

/** A Checkpoint is an immutable delta Layer an Overlay was frozen into. */
export interface Checkpoint extends LayerInfo {
  kind: "checkpoint";
  /** The Overlay that was frozen. */
  origin: string;
}

/** What `integrate` did. There is no third outcome: no content is ever combined. */
export type IntegrationResult =
  | {
      status: "applied";
      layer: LayerInfo;
      /**
       * True when this call left the Sandbox exactly as the Checkpoint's Agent
       * saw it: nothing was integrated since its base and nothing was left out.
       */
      asIs: boolean;
    }
  | { status: "conflict"; checkpointId: string; paths: string[] };

/** Options for `openOverlay`. `id` makes the Overlay resumable by name. */
export interface OpenOverlayOptions {
  /** Deterministic id, e.g. `worker`; re-opening it resumes its upper directory. */
  id?: string;
  label?: string;
  /** Base Layer ids; defaults to the current stack. */
  base?: readonly string[];
}

/** A fresh Review view over a Checkpoint, plus the Notes directory that persists. */
export interface ReviewView {
  readonly id: string;
  readonly checkpointId: string;
  /** Host path of the fresh view (writes are discarded when the view is). */
  readonly view: string;
  /** Host path of the view's throw-away upper directory. */
  readonly upper: string;
  readonly work: string;
  /** The Layer stack the view was mounted over, bottom -> top. */
  readonly stack: readonly string[];
  /** Host path of the persistent Notes directory, when one was asked for. */
  readonly notes: string | null;
}

/** Per-Layer usage. */
export interface LayerUsage {
  id: string;
  kind: LayerInfo["kind"];
  /** True when the Layer is part of the Sandbox stack now. */
  inStack: boolean;
  /** Apparent bytes of file contents and symlink targets. */
  bytes: number;
  /** Allocated bytes (st_blocks * 512), including directories. */
  diskBytes: number;
  entries: number;
}

/** The Sandbox's disk usage, per Layer and in total. */
export interface SandboxUsage {
  layers: LayerUsage[];
  stackBytes: number;
  stackDiskBytes: number;
  /** Layers that are not in the stack (Checkpoints not integrated). */
  checkpointBytes: number;
  checkpointDiskBytes: number;
  /** Overlay upper/work directories of live Overlays. */
  overlayBytes: number;
  overlayDiskBytes: number;
  /** Review view upper/work directories. */
  viewBytes: number;
  viewDiskBytes: number;
  notesBytes: number;
  notesDiskBytes: number;
  /** Exported tar archives. */
  exportsBytes: number;
  exportsDiskBytes: number;
  totalBytes: number;
  totalDiskBytes: number;
}

/** What `export` wrote. */
export interface ExportResult {
  format: "tar";
  /** Absolute path of the archive. */
  file: string;
  /** Its path relative to the Sandbox store root. */
  relative: string;
  bytes: number;
  sha256: string;
  entries: number;
}

/** One git repository inside the Sandbox and the hazards it holds. */
export interface GitRepoHazards {
  /** Path of the repository within the Sandbox (`""` for the Sandbox root). */
  path: string;
  /** `git status --porcelain` lines: uncommitted changes. */
  uncommitted: string[];
  /** Hashes of commits that no remote has. */
  unpushedCommits: string[];
  /** Local branches with no remote branch of the same name. */
  localOnlyBranches: string[];
  /** `git stash list` entries. */
  stashes: string[];
  hasHazards: boolean;
}

/** What `scanGitHazards` found. */
export interface GitHazardReport {
  repos: GitRepoHazards[];
  hasHazards: boolean;
}

/** What `archive` removed and what it kept. */
export interface ArchiveResult {
  archivedAt: string;
  layersRemoved: string[];
  bytesFreed: number;
  /** What an archive always keeps: the Session's transcripts and metadata, outside this store. */
  kept: string[];
  /** True when the Sandbox was already archived and nothing changed. */
  alreadyArchived: boolean;
}

/** What `flatten` did. */
export interface FlattenResult {
  layer: LayerInfo;
  removedLayers: string[];
}

/** What `verifyLayer` found. */
export interface LayerVerification {
  id: string;
  ok: boolean;
  /** The manifest hash recorded when the Layer was made. */
  expected: string | null;
  actual: string | null;
}
