/**
 * Checking that a Container really sees the Overlay views it was given.
 *
 * Rootless Podman keeps a mount namespace of its own. Where the host's mounts
 * are private (a daemon inside another container, a service with a private
 * mount namespace), a view mounted later is not in it: the bind mount then
 * shows the empty directory below the view, everything the Agent writes lands
 * there, and its Checkpoint is empty. Nothing fails, so it has to be looked for.
 */
import { listMounts } from "../sandbox/fuse.ts";
import type { Mount } from "./types.ts";

/** Prints each of its arguments that is not a FUSE mount in this Container. Bash only. */
const SCRIPT = `
while read -r _ _ _ _ point rest; do
  case "\${rest#* - }" in fuse*) seen+=" $point ";; esac
done < /proc/self/mountinfo
for want in "$@"; do [[ "$seen" == *" $want "* ]] || echo "$want"; done
`;

/** The Container paths that must be FUSE mounts: those whose host directory is a mounted view. */
export function viewsToCheck(mounts: readonly Mount[]): string[] {
  const mounted = new Set(
    listMounts()
      .filter((mount) => mount.fstype.startsWith("fuse"))
      .map((mount) => mount.mountPoint),
  );
  return mounts.filter((mount) => mounted.has(mount.host)).map((mount) => mount.container);
}

export function viewCheckArgv(paths: readonly string[]): string[] {
  return ["bash", "-c", SCRIPT, "view-check", ...paths];
}

export function hiddenViewsMessage(container: string, hidden: readonly string[]): string {
  return (
    `the Container ${container} does not see the Overlay view mounted for ${hidden.join(", ")}, so work written there ` +
    "would be lost. Podman's mount namespace does not receive this daemon's mounts: they must be shared. Check " +
    "`findmnt -o TARGET,PROPAGATION /` (as root: `mount --make-rshared /`), then run `podman system migrate` and " +
    "start again"
  );
}
