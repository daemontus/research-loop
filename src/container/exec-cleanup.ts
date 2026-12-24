/**
 * Stopping one exec for good.
 *
 * Killing the `podman exec` client does not stop the command: it keeps running
 * in the Container, with whatever locks it holds (a `cargo build` keeps the
 * lock of its target directory, and the next one waits for it). So every exec
 * carries a marker in its environment, which its children inherit, and a
 * second exec signals every process that carries the marker. A process group
 * would miss a child that started its own session.
 *
 * The script uses bash and coreutils only, which is all an Environment has to
 * provide.
 */

/** The environment variable that marks the processes of one exec. */
export const EXEC_MARKER = "PAT_A_MAT_EXEC";

/** How long the marked processes get to end after SIGTERM, before SIGKILL. */
const TERM_GRACE_SECONDS = 2;

/** The longest one cleanup may take before the caller gives up on it. */
export const EXEC_CLEANUP_TIMEOUT_MS = 20_000;

/**
 * `$1` is the marker as it stands in `/proc/<pid>/environ`. Exits 0 when no
 * marked process is left. A process can fork between a scan and its signal, so
 * SIGKILL repeats until a scan finds nothing.
 */
const CLEANUP_SCRIPT = `
marked() {
  found=()
  local dir entry
  for dir in /proc/[0-9]*; do
    while IFS= read -r -d '' entry; do
      if [ "$entry" = "$1" ]; then found+=("\${dir#/proc/}"); break; fi
    done 2>/dev/null < "$dir/environ"
  done 2>/dev/null
  [ "\${#found[@]}" -gt 0 ]
}
# A command stopped right after it was started may not be there yet.
for round in 1 2 3 4 5 6 7 8 9 10; do
  marked "$1" && break
  sleep 0.1
done
[ "\${#found[@]}" -gt 0 ] || exit 0
kill -TERM "\${found[@]}" 2>/dev/null
end=$((SECONDS + ${TERM_GRACE_SECONDS}))
while [ "$SECONDS" -le "$end" ]; do
  marked "$1" || exit 0
  sleep 0.1
done
for round in 1 2 3 4 5 6 7 8 9 10; do
  marked "$1" || exit 0
  kill -KILL "\${found[@]}" 2>/dev/null
  sleep 0.1
done
marked "$1" && exit 1
exit 0
`;

/** The argv that ends every process of the exec with this marker value. */
export function execCleanupArgv(marker: string): string[] {
  return ["bash", "-c", CLEANUP_SCRIPT, "pat-a-mat", `${EXEC_MARKER}=${marker}`];
}
