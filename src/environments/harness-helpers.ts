/**
 * Harness helpers: the few tools every Container gets, mounted read-only, so
 * that an Environment needs nothing but bash and coreutils.
 *
 * Today that is **ripgrep** (`rg`), which makes the `grep` tool take its
 * in-Container `rg --json` path instead of the daemon's own walker.
 *
 * The binary comes from the `@vscode/ripgrep` npm package: its platform
 * packages ship a **statically linked** ripgrep in the npm tarball, so there
 * is no download, no postinstall step and nothing to fetch during a test run.
 * It is prepared once per data directory under `<data dir>/helpers/`, and the
 * directory is bind-mounted read-only at `/usr/local/lib/pat-a-mat/bin` (first
 * on the Container's `PATH`), together with a `/etc/profile.d` drop-in, because
 * a login shell rebuilds its `PATH` from `/etc/profile`.
 *
 * `PAT_A_MAT_HELPERS=none` turns the helpers off — the seam the fallback test
 * uses: without the mount the Container has no `rg` and the `grep` tool falls
 * back to the daemon-side walker.
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

/** The helper directory's name under the data directory. */
export const HELPERS_DIR_NAME = "helpers";

/** The login-shell drop-in's file name inside the helper directory. */
export const HELPERS_PROFILE_FILE = "profile.sh";

/**
 * The login-shell drop-in. `/etc/profile` replaces `PATH`, and with it what the
 * image set (`/usr/local/cargo/bin` in the Rust images, `/usr/local/go/bin` in
 * the Go ones). The shell's first environment still holds that value.
 */
export const HELPERS_PROFILE = `# pat-a-mat: the harness helpers first, then the PATH of the image, then the login shell's own.
pat_a_mat_path=$(tr '\\0' '\\n' 2>/dev/null </proc/$$/environ | while IFS= read -r entry; do
  case $entry in PATH=*) printf %s "\${entry#PATH=}:"; break ;; esac
done)
export PATH="/usr/local/lib/pat-a-mat/bin:$pat_a_mat_path$PATH"
unset pat_a_mat_path
`;

/** Where the `rg` binary ships inside the `@vscode/ripgrep-<platform>-<arch>` package. */
function packagedRipgrepCandidates(): string[] {
  const platform = process.platform === "win32" ? "win32" : process.platform;
  const binary = process.platform === "win32" ? "rg.exe" : "rg";
  const packages = [`@vscode/ripgrep-${platform}-${process.arch}`, "@vscode/ripgrep"];
  const require = createRequire(import.meta.url);
  const found: string[] = [];
  for (const name of packages) {
    let manifest: string;
    try {
      manifest = require.resolve(`${name}/package.json`);
    } catch {
      continue;
    }
    const candidate = path.join(path.dirname(manifest), "bin", binary);
    if (fs.existsSync(candidate)) found.push(candidate);
  }
  return found;
}

/** The path of a static ripgrep binary this install can use, or null. */
export function ripgrepBinary(): string | null {
  for (const candidate of packagedRipgrepCandidates()) return candidate;
  return null;
}

/** What the harness helper directory holds. */
export interface HarnessHelpers {
  /** Host directory mounted read-only at `/usr/local/lib/pat-a-mat/bin`. */
  dir: string;
  /** True when `rg` is in it. */
  ripgrep: boolean;
}

function helperDir(home: string): string {
  return path.join(path.resolve(home), HELPERS_DIR_NAME);
}

/**
 * Prepare the harness helper directory for one data directory: the static
 * `rg` binary and the login-shell drop-in. Returns null when the Operator
 * switched the helpers off (`PAT_A_MAT_HELPERS=none`) or when no ripgrep
 * binary is available for this platform — the `grep` tool then falls back to
 * the daemon-side walker.
 */
export function prepareHarnessHelpers(home: string, env: NodeJS.ProcessEnv = process.env): HarnessHelpers | null {
  const setting = env.PAT_A_MAT_HELPERS?.trim().toLowerCase();
  if (setting === "none" || setting === "off" || setting === "0") return null;
  const source = setting !== undefined && setting !== "" ? setting : ripgrepBinary();
  if (source === null || !fs.existsSync(source)) return null;
  const dir = helperDir(home);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, process.platform === "win32" ? "rg.exe" : "rg");
  let upToDate = false;
  try {
    const from = fs.statSync(source);
    const to = fs.statSync(target);
    upToDate = from.size === to.size && from.mtimeMs === to.mtimeMs;
  } catch {
    upToDate = false;
  }
  if (!upToDate) {
    fs.rmSync(target, { force: true });
    try {
      // A hard link keeps a data directory's helpers from duplicating 5 MB.
      fs.linkSync(source, target);
    } catch {
      fs.copyFileSync(source, target);
    }
    fs.chmodSync(target, 0o755);
    const from = fs.statSync(source);
    fs.utimesSync(target, from.atime, from.mtime);
  }
  fs.writeFileSync(path.join(dir, HELPERS_PROFILE_FILE), HELPERS_PROFILE, { mode: 0o644 });
  return { dir, ripgrep: true };
}

/** The nested-Podman `containers.conf` drop-in, written under the data directory. */
export function nestedPodmanConfigFile(home: string, content: string): string {
  const dir = path.join(path.resolve(home), "environments");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, "nested-podman.conf");
  let existing: string | null = null;
  try {
    existing = fs.readFileSync(file, "utf8");
  } catch {
    existing = null;
  }
  if (existing !== content) fs.writeFileSync(file, content, { mode: 0o644 });
  return file;
}
