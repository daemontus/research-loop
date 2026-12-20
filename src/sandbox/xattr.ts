/**
 * Extending attributes for canonical Layer metadata.
 *
 * Kernel overlayfs marks an opaque directory with `user.overlay.opaque=y`;
 * `fuse-overlayfs` uses `user.fuseoverlayfs.opaque=y` plus two hidden helper
 * entries. Node's `fs` has no xattr calls, so a Checkpoint is normalised to
 * kernel format through whichever helper the host has: `setfattr` from the
 * `attr` package, or `python3` (`os.setxattr`). Nothing else in the store
 * needs a helper: reads of our own Layers come from the store's metadata and
 * fuse-format Overlays are recognised by their helper entries.
 *
 * On a host with neither helper, a Checkpoint that only adds directories
 * still normalises fine (a new directory has no lower content to hide and
 * needs no xattr). A Checkpoint with an opaque directory over existing lower
 * content fails with `xattr_unavailable`, never silently.
 */
import { spawnSync } from "node:child_process";

import { SandboxError } from "./types.ts";

/** One xattr change to apply to a path. `value: null` removes the xattr. */
export interface XattrOp {
  path: string;
  name: string;
  value: string | null;
}

interface Backend {
  name: string;
  apply(ops: readonly XattrOp[]): void;
  get(path: string, name: string): string | null;
  list(path: string): string[];
}

function run(command: string, args: string[], input?: string): { ok: boolean; stdout: string; stderr: string } {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    input: input ?? "",
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error !== undefined) return { ok: false, stdout: "", stderr: result.error.message };
  return { ok: result.status === 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function setfattrBackend(): Backend | null {
  if (!run("setfattr", ["--version"]).ok) return null;
  return {
    name: "setfattr",
    apply(ops) {
      for (const op of ops) {
        const result =
          op.value === null
            ? run("setfattr", ["-x", op.name, "--", op.path])
            : run("setfattr", ["-n", op.name, "-v", op.value, "--", op.path]);
        // Removing an xattr that is not there is not a failure.
        if (!result.ok && !/No such attribute|Operation not supported/i.test(result.stderr)) {
          throw new SandboxError("io_error", `setfattr ${op.name} on ${op.path} failed: ${result.stderr.trim()}`);
        }
      }
    },
    get(path, name) {
      const result = run("getfattr", ["--only-values", "-n", name, "--", path]);
      return result.ok ? result.stdout : null;
    },
    list(path) {
      const result = run("getfattr", ["-d", "--only-names", "--", path]);
      if (!result.ok) return [];
      return result.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "");
    },
  };
}

const PYTHON_APPLY = `import json, os, sys
ops = json.load(sys.stdin)
for op in ops:
    p, n, v = op["path"], op["name"], op["value"]
    try:
        if v is None:
            os.removexattr(p, n, follow_symlinks=False)
        else:
            os.setxattr(p, n, v.encode(), follow_symlinks=False)
    except OSError as exc:
        if v is None and exc.errno in (61, 95):  # ENODATA, ENOTSUP
            continue
        print(f"{p}: {exc}", file=sys.stderr)
        sys.exit(1)
`;

const PYTHON_GET = `import os, sys
p, n = sys.argv[1], sys.argv[2]
try:
    sys.stdout.write(os.getxattr(p, n, follow_symlinks=False).decode("utf-8", "replace"))
except OSError:
    sys.exit(2)
`;

const PYTHON_LIST = `import os, sys
try:
    print("\\n".join(os.listxattr(sys.argv[1], follow_symlinks=False)))
except OSError:
    pass
`;

function pythonBackend(): Backend | null {
  if (!run("python3", ["--version"]).ok) return null;
  return {
    name: "python3",
    apply(ops) {
      if (ops.length === 0) return;
      const result = run("python3", ["-c", PYTHON_APPLY], JSON.stringify(ops));
      if (!result.ok) {
        throw new SandboxError("io_error", `python3 could not set overlay metadata: ${result.stderr.trim()}`);
      }
    },
    get(path, name) {
      const result = run("python3", ["-c", PYTHON_GET, path, name]);
      return result.ok ? result.stdout : null;
    },
    list(path) {
      const result = run("python3", ["-c", PYTHON_LIST, path]);
      if (!result.ok) return [];
      return result.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "");
    },
  };
}

let cached: { backend: Backend | null; probed: boolean } = { backend: null, probed: false };

/**
 * The xattr helper of this host, or null. The choice is made once per process
 * and can be forced with `PAT_A_MAT_XATTR_HELPER` (`setfattr`, `python3` or
 * `none`; tests use it to exercise the no-helper path).
 */
export function xattrBackend(): Backend | null {
  if (cached.probed) return cached.backend;
  cached.probed = true;
  const forced = process.env.PAT_A_MAT_XATTR_HELPER?.trim();
  if (forced === "none") {
    cached.backend = null;
    return null;
  }
  if (forced === "setfattr") {
    cached.backend = setfattrBackend();
    return cached.backend;
  }
  if (forced === "python3") {
    cached.backend = pythonBackend();
    return cached.backend;
  }
  cached.backend = setfattrBackend() ?? pythonBackend();
  return cached.backend;
}

/** Forget the cached helper choice (tests that change `PAT_A_MAT_XATTR_HELPER`). */
export function resetXattrBackend(): void {
  cached = { backend: null, probed: false };
}

/** True when a helper is available to write a kernel opaque xattr. */
export function xattrAvailable(): boolean {
  return xattrBackend() !== null;
}

/**
 * Apply the xattr changes of one Checkpoint freeze. `paths` is only used to
 * make the failure message concrete when the host has no helper.
 */
export function applyXattrOps(ops: readonly XattrOp[], layerId: string): void {
  if (ops.length === 0) return;
  const backend = xattrBackend();
  if (backend === null) {
    const sample = ops
      .slice(0, 3)
      .map((op) => op.path)
      .join(", ");
    throw new SandboxError(
      "xattr_unavailable",
      `Checkpoint ${layerId} has ${ops.length} opaque director${ops.length === 1 ? "y" : "ies"} over existing ` +
        `lower content (e.g. ${sample}) and needs user.overlay.opaque=y in kernel format; this host has neither ` +
        "`setfattr` (attr) nor `python3` to write an extended attribute. Install one of them, or use an " +
        "environment where Checkpoints do not hide existing lower content.",
    );
  }
  backend.apply(ops);
}

/** Read one xattr through the host helper, or null (for tests and diagnostics). */
export function readXattr(path: string, name: string): string | null {
  return xattrBackend()?.get(path, name) ?? null;
}

/** List the xattr names of a path through the host helper (empty when none). */
export function listXattrs(path: string): string[] {
  return xattrBackend()?.list(path) ?? [];
}
