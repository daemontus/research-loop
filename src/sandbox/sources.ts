/**
 * Where a new Sandbox's bottom Layer comes from (ticket 07).
 *
 * A Session's Sandbox starts from one of four sources:
 *
 * - `empty`   — an empty base Layer;
 * - `clone`   — a `git clone` of a repository (URL, optional branch). The
 *               clone keeps its `.git`, so the Sandbox is a real repository for
 *               the git hazard scan and for tickets 30 and 31. Credentials are
 *               ticket 30's: `SourceOptions.credentials` is the seam it plugs
 *               into (see below);
 * - `host-path` — a copy of a host directory, **only** inside one of the
 *               configured Import roots;
 * - `archive` — an uploaded tar archive, extracted safely.
 *
 * Nothing here touches the network unless a clone source names a remote URL,
 * and a clone never waits for a password: git runs with
 * `GIT_TERMINAL_PROMPT=0`, a failing `GIT_ASKPASS`/`SSH_ASKPASS`, an empty
 * global git config and a timeout.
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { errorMessage } from "../errors.ts";
import { copyDirAttributes, copyFile, copySymlink, isWithin } from "./format.ts";
import { removeTree } from "./fuse.ts";
import { ARCHIVE_LIMITS, extractTarFile } from "./tar.ts";
import { SandboxError, type SandboxSource } from "./types.ts";

/**
 * The seam for ticket 30's Git identity: extra `-c key=value` arguments and
 * extra environment variables for the clone process only. A credential helper
 * (`credential.helper=!...`, `GIT_ASKPASS=...`) or an SSH command plugs in
 * here without changing anything else about the clone.
 */
export interface CloneCredentials {
  /** Extra `-c key=value` options, e.g. `credential.helper=!helper.sh`. */
  config?: readonly string[];
  /** Extra environment variables for the clone process only. */
  env?: Readonly<Record<string, string>>;
}

/** How a source is applied. */
export interface SourceOptions {
  /** The Operator's Import roots, as configured in settings (validated again here). */
  importRoots?: readonly string[];
  log?: (line: string) => void;
  /** The Git identity's credentials, for a clone. */
  credentials?: CloneCredentials;
  /** Default `CLONE_TIMEOUT_MS`. */
  cloneTimeoutMs?: number;
  /** Stops a clone (`cloneSource` only). */
  signal?: AbortSignal;
}

/** How long a clone may take before it is killed: a large repository takes minutes. */
export const CLONE_TIMEOUT_MS = 20 * 60_000;

/** A branch name a clone may check out: no leading dash, no `..`, no whitespace. */
const BRANCH_PATTERN = /^(?!-)[A-Za-z0-9._/-]{1,200}$/;

/** A git remote-helper URL (`<helper>::<address>`, e.g. `ext::sh -c ...`) runs a command. */
const REMOTE_HELPER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9+.-]*::/;

/**
 * Resolve and validate the Operator's Import roots: every root must be an
 * absolute path to an existing directory. Returns the resolved real paths, in
 * the configured order. Throws `SandboxError("import_root_denied")` naming the
 * root that is unusable.
 */
export function validateImportRoots(roots: readonly string[]): string[] {
  const resolved: string[] = [];
  for (const raw of roots) {
    const root = raw.trim();
    if (root === "") {
      throw new SandboxError("import_root_denied", "an Import root cannot be an empty path");
    }
    if (root.includes("\0")) {
      throw new SandboxError("import_root_denied", `the Import root ${JSON.stringify(raw)} holds a NUL byte`);
    }
    if (!path.isAbsolute(root)) {
      throw new SandboxError(
        "import_root_denied",
        `the Import root ${JSON.stringify(raw)} is not an absolute path; an Import root is a host directory named by its full path`,
      );
    }
    let real: string;
    try {
      real = fs.realpathSync(root);
    } catch (error) {
      throw new SandboxError(
        "import_root_denied",
        `the Import root ${root} does not exist or cannot be read: ${errorMessage(error)}`,
      );
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(real);
    } catch (error) {
      throw new SandboxError("import_root_denied", `the Import root ${root} cannot be read: ${errorMessage(error)}`);
    }
    if (!stat.isDirectory()) {
      throw new SandboxError("import_root_denied", `the Import root ${root} is not a directory`);
    }
    if (resolved.includes(real)) {
      throw new SandboxError(
        "import_root_denied",
        `the Import root ${root} is listed twice (it resolves to ${real})`,
      );
    }
    resolved.push(real);
  }
  return resolved;
}

/** The configured roots that still exist as directories, each as configured and resolved. */
function usableRoots(roots: readonly string[], log?: (line: string) => void): Array<{ configured: string; real: string }> {
  const out: Array<{ configured: string; real: string }> = [];
  for (const raw of roots) {
    const configured = raw.trim();
    if (configured === "" || !path.isAbsolute(configured)) continue;
    let real: string;
    try {
      real = fs.realpathSync(configured);
      if (!fs.statSync(real).isDirectory()) continue;
    } catch (error) {
      log?.(`sandbox: Import root ${configured} is not available any more (${errorMessage(error)}); ignoring it`);
      continue;
    }
    out.push({ configured, real });
  }
  return out;
}

/** Fill one Layer's tree from a source. The caller owns the (fresh) tree path. */
export function applySandboxSource(source: SandboxSource, tree: string, options: SourceOptions = {}): void {
  switch (source.kind) {
    case "empty":
      fs.mkdirSync(tree, { recursive: true, mode: 0o700 });
      return;
    case "clone":
      cloneInto(source.url, source.branch, tree, options);
      return;
    case "host-path":
      copyHostPath(source.path, tree, options);
      return;
    case "archive":
      extractArchive(source.file, tree, options);
      return;
    default: {
      const unknown = source as { kind?: unknown };
      throw new SandboxError("invalid_source", `unknown Sandbox source kind: ${JSON.stringify(unknown.kind)}`);
    }
  }
}

// ---------------------------------------------------------------------------
// clone
// ---------------------------------------------------------------------------

/** The environment a clone runs in: never interactive, never the host's git config. */
function cloneEnv(extra?: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    // Never wait for a password on a terminal, and fail at once if git asks.
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "false",
    SSH_ASKPASS: "false",
    GIT_SSH_COMMAND: "ssh -oBatchMode=yes",
    // The host's git configuration (credential helpers, url rewrites, filters) must not
    // take part: ticket 30 supplies an identity explicitly through `credentials`.
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    // Large files must not be fetched by a git-lfs filter.
    GIT_LFS_SKIP_SMUDGE: "1",
    LC_ALL: "C",
  };
  if (process.env.PATH !== undefined) env.PATH = process.env.PATH;
  if (process.env.HOME !== undefined) env.HOME = process.env.HOME;
  if (process.env.TMPDIR !== undefined) env.TMPDIR = process.env.TMPDIR;
  return { ...env, ...(extra ?? {}) };
}

/** Check a clone URL before handing it to git. */
export function validateCloneUrl(raw: string): string {
  const url = raw.trim();
  if (url === "") {
    throw new SandboxError("invalid_source", "the clone source needs a repository URL or a local path");
  }
  if (url.length > 2000) {
    throw new SandboxError("invalid_source", "the clone URL is longer than 2000 characters");
  }
  if (/[\s\0]/.test(url)) {
    throw new SandboxError("invalid_source", `the clone URL ${JSON.stringify(raw)} holds whitespace or a NUL byte`);
  }
  if (url.startsWith("-")) {
    throw new SandboxError("invalid_source", `the clone URL ${JSON.stringify(raw)} starts with "-"`);
  }
  if (REMOTE_HELPER_PATTERN.test(url)) {
    throw new SandboxError(
      "invalid_source",
      `the clone URL ${JSON.stringify(raw)} names a git remote helper; a helper runs a command, so it is refused ` +
        "(use a plain path, a file:// URL or a normal repository URL)",
    );
  }
  return url;
}

/** Check a branch name before handing it to git. */
export function validateCloneBranch(raw: string): string {
  const branch = raw.trim();
  if (branch === "" || branch.includes("..") || branch.startsWith("/") || branch.endsWith("/")) {
    throw new SandboxError("invalid_source", `invalid branch name for a clone: ${JSON.stringify(raw)}`);
  }
  if (!BRANCH_PATTERN.test(branch)) {
    throw new SandboxError(
      "invalid_source",
      `invalid branch name for a clone: ${JSON.stringify(raw)} (letters, digits, ".", "_", "/" and "-" only)`,
    );
  }
  return branch;
}

/** What a clone runs, checked before git sees any of it. */
function cloneCommand(
  url: string,
  branch: string | undefined,
  tree: string,
  options: SourceOptions,
): { args: string[]; cwd: string; env: NodeJS.ProcessEnv; what: string } {
  const repo = validateCloneUrl(url);
  const ref = branch === undefined ? undefined : validateCloneBranch(branch);
  const credentialConfig = (options.credentials?.config ?? []).flatMap((entry) => ["-c", entry]);
  const cwd = path.dirname(tree);
  fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
  return {
    args: [
      // A cloned repository's hooks are not ours to run; clone runs post-checkout.
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "advice.detachedHead=false",
      ...credentialConfig,
      "clone",
      "--quiet",
      // Copy objects instead of hard-linking them: the Layer must not share
      // inodes with the repository it was cloned from.
      "--no-local",
      ...(ref === undefined ? [] : ["--branch", ref]),
      "--",
      repo,
      tree,
    ],
    cwd,
    env: cloneEnv(options.credentials?.env),
    what: `${repo}${ref === undefined ? "" : ` (branch ${ref})`}`,
  };
}

/**
 * What git and curl say when the network or the server failed, not the request.
 * git exits with 128 for everything, so its words (`LC_ALL=C`) are all there is.
 */
const CLONE_FAILURE_MAY_PASS = new RegExp(
  [
    "could(?: not|n't) resolve (?:host|proxy|hostname)",
    "temporary failure in name resolution",
    "failed to connect to",
    "could(?: not|n't) connect to server",
    "connection (?:refused|reset|timed out|closed by)",
    "operation timed out",
    "network is unreachable",
    "no route to host",
    "requested url returned error: (?:5\\d\\d|429)",
    "rpc failed",
    "early eof",
    "the remote end hung up unexpectedly",
    "unexpected disconnect",
    "empty reply from server",
    "transfer closed with",
    "ssl_error_syscall",
    "gnutls(?:_handshake\\(\\) failed| recv error)",
  ].join("|"),
  "i",
);

interface CloneResult {
  /** Why git did not run to its end, by its error code; null when it did. */
  error: { code: string; message: string } | null;
  status: number | null;
  stderr: string;
}

/** Turn a finished clone into nothing, or into the error the launch answers. */
function settleClone(what: string, tree: string, result: CloneResult, options: SourceOptions): void {
  if (result.error === null && result.status === 0) {
    options.log?.(`sandbox: cloned ${what} into the base Layer`);
    return;
  }
  removeTree(tree);
  if (result.error !== null) {
    if (result.error.code === "ENOENT") {
      throw new SandboxError("git_unavailable", "a clone source needs a `git` binary on the host PATH");
    }
    if (result.error.code === "ETIMEDOUT") {
      throw new SandboxError(
        "source_unavailable",
        `the clone of ${what} did not finish within ${cloneTimeoutMs(options) / 1000} s and was stopped`,
      );
    }
    throw new SandboxError(
      result.error.code === "ABORT_ERR" ? "source_unavailable" : "invalid_source",
      `the clone of ${what} did not run: ${result.error.message}`,
    );
  }
  const detail = result.stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("Cloning into"))
    .join("; ")
    .slice(0, 500);
  throw new SandboxError(
    CLONE_FAILURE_MAY_PASS.test(result.stderr) ? "source_unavailable" : "invalid_source",
    `the clone of ${what} failed: ${detail === "" ? `git exited with ${String(result.status)}` : detail}`,
  );
}

function cloneTimeoutMs(options: SourceOptions): number {
  return options.cloneTimeoutMs ?? CLONE_TIMEOUT_MS;
}

function cloneInto(url: string, branch: string | undefined, tree: string, options: SourceOptions): void {
  const command = cloneCommand(url, branch, tree, options);
  const result = spawnSync("git", command.args, {
    cwd: command.cwd,
    encoding: "utf8",
    env: command.env,
    timeout: cloneTimeoutMs(options),
    maxBuffer: 4 * 1024 * 1024,
  });
  const error = result.error as NodeJS.ErrnoException | undefined;
  settleClone(
    command.what,
    tree,
    {
      error: error === undefined ? null : { code: error.code ?? "", message: error.message },
      status: result.status,
      stderr: result.stderr ?? "",
    },
    options,
  );
}

/** Clone a repository into a Layer's tree without holding the event loop. */
export async function cloneSource(
  source: Extract<SandboxSource, { kind: "clone" }>,
  tree: string,
  options: SourceOptions = {},
): Promise<void> {
  const command = cloneCommand(source.url, source.branch, tree, options);
  const result = await new Promise<CloneResult>((resolve) => {
    let stopped: { code: string; message: string } | null = null;
    let stderr = "";
    // Its own process group: git's transport helpers must stop with it.
    const child = spawn("git", command.args, {
      cwd: command.cwd,
      env: command.env,
      stdio: ["ignore", "ignore", "pipe"],
      detached: true,
    });
    const stop = (code: string, message: string): void => {
      stopped ??= { code, message };
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        // already gone
      }
    };
    const onAbort = (): void => stop("ABORT_ERR", "it was stopped");
    const timer = setTimeout(() => stop("ETIMEDOUT", "timed out"), cloneTimeoutMs(options));
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted === true) onAbort();
    const settle = (value: CloneResult): void => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 64 * 1024) stderr += chunk;
    });
    child.on("error", (error: NodeJS.ErrnoException) =>
      settle({ error: { code: error.code ?? "", message: error.message }, status: null, stderr }),
    );
    child.on("close", (status) => settle({ error: stopped, status, stderr }));
  });
  settleClone(command.what, tree, result, options);
}

// ---------------------------------------------------------------------------
// host-path
// ---------------------------------------------------------------------------

/**
 * Copy a host directory into a Layer, but only from inside an Import root.
 *
 * The rules, in order:
 * 1. the path must be absolute and must not contain a `..` component (a
 *    parent-relative path is refused even when it would land inside a root);
 * 2. its resolved path must be inside a configured Import root (compared on
 *    path components: `/roots/a` does not admit `/roots/ab`);
 * 3. the path must exist, be a directory, and — after `realpath`, so a symlink
 *    anywhere in it is followed — still be inside a root. A symlink inside a
 *    root that points outside is therefore refused;
 * 4. inside the copied tree, symlinks are copied as symlinks only when their
 *    target stays inside the tree; a link that points outside (absolute, or
 *    relative and leaving the tree) is refused, never followed;
 * 5. files keep their permission bits, directories keep theirs with the
 *    owner's read/write/exec bits added, and anything that is not a file, a
 *    directory or a symlink (a fifo, a socket, a device) is refused.
 */
function copyHostPath(requested: string, tree: string, options: SourceOptions): void {
  if (requested.trim() === "") {
    throw new SandboxError("invalid_source", "the host-path source needs a directory path");
  }
  if (requested.includes("\0")) {
    throw new SandboxError("invalid_source", "the host path holds a NUL byte");
  }
  if (!path.isAbsolute(requested)) {
    throw new SandboxError(
      "invalid_source",
      `the host path ${JSON.stringify(requested)} must be an absolute path inside an Import root`,
    );
  }
  if (requested.split(/[\\/]/).includes("..")) {
    throw new SandboxError(
      "import_root_denied",
      `the host path ${requested} uses ".." and is refused: a host-path import must name a directory inside an Import root`,
    );
  }
  const roots = usableRoots(options.importRoots ?? [], options.log);
  const lexical = path.resolve(requested);
  const known = roots.map((root) => root.real).join(", ");
  if (!roots.some((root) => isWithin(root.configured, lexical) || isWithin(root.real, lexical))) {
    throw new SandboxError(
      "import_root_denied",
      `the host path ${requested} is outside the Import roots ` +
        `(${roots.length === 0 ? "no Import root is configured" : known})`,
    );
  }
  let real: string;
  try {
    real = fs.realpathSync(requested);
  } catch (error) {
    throw new SandboxError("invalid_source", `the host path ${requested} cannot be read: ${errorMessage(error)}`);
  }
  if (!roots.some((root) => isWithin(root.real, real))) {
    throw new SandboxError(
      "import_root_denied",
      `the host path ${requested} resolves to ${real}, which is outside the Import roots (${known})`,
    );
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(real);
  } catch (error) {
    throw new SandboxError("invalid_source", `the host path ${requested} cannot be read: ${errorMessage(error)}`);
  }
  if (!stat.isDirectory()) {
    throw new SandboxError("invalid_source", `the host path ${requested} is not a directory`);
  }

  fs.mkdirSync(tree, { recursive: true, mode: 0o700 });
  const copy = (from: string, to: string, prefix: string): void => {
    for (const name of fs.readdirSync(from).sort()) {
      const source = path.join(from, name);
      const dest = path.join(to, name);
      const rel = prefix === "" ? name : `${prefix}/${name}`;
      if (name.startsWith(".wh.")) {
        throw new SandboxError(
          "unsupported_entry",
          `the host path holds ${JSON.stringify(rel)}: a ".wh." name is an overlayfs whiteout, not a file`,
        );
      }
      const st = fs.lstatSync(source);
      if (st.isDirectory()) {
        fs.mkdirSync(dest, { mode: 0o700 });
        copy(source, dest, rel);
        copyDirAttributes(dest, st);
        fs.chmodSync(dest, (st.mode & 0o777) | 0o700);
        continue;
      }
      if (st.isFile()) {
        copyFile(source, dest, st);
        fs.chmodSync(dest, st.mode & 0o777);
        continue;
      }
      if (st.isSymbolicLink()) {
        const target = fs.readlinkSync(source);
        if (path.isAbsolute(target)) {
          throw new SandboxError(
            "import_root_denied",
            `the host path holds the symlink ${rel} → ${target}, which points outside the imported tree; ` +
              "a host-path import never follows a link out of the Import root",
          );
        }
        const resolved = path.resolve(path.dirname(source), target);
        if (!isWithin(real, resolved)) {
          throw new SandboxError(
            "import_root_denied",
            `the host path holds the symlink ${rel} → ${target}, which leaves the imported tree; ` +
              "a host-path import never follows a link out of the Import root",
          );
        }
        copySymlink(source, dest, st);
        continue;
      }
      throw new SandboxError(
        "unsupported_entry",
        `the host path holds an entry the store cannot import: ${rel} (only files, directories and symlinks)`,
      );
    }
  };
  copy(real, tree, "");
  options.log?.(`sandbox: imported the host path ${real} into the base Layer`);
}

// ---------------------------------------------------------------------------
// archive
// ---------------------------------------------------------------------------

/** Extract an uploaded archive into the Layer, with the documented caps. */
function extractArchive(file: string, tree: string, options: SourceOptions): void {
  if (file.trim() === "") {
    throw new SandboxError("invalid_source", "the archive source needs an archive file");
  }
  fs.mkdirSync(tree, { recursive: true, mode: 0o700 });
  const result = extractTarFile(file, tree, { limits: ARCHIVE_LIMITS });
  options.log?.(
    `sandbox: imported the archive ${file} into the base Layer (${result.entries} entries: ` +
      `${result.files} files, ${result.dirs} directories, ${result.symlinks} symlinks, ${result.bytes} bytes)`,
  );
}
