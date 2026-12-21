/**
 * The running marker: how the Factory notices that its previous run did not
 * shut down cleanly (ticket 15's **crash notice**).
 *
 * A daemon writes `<data dir>/daemon.running` when it starts listening, with
 * its process id, the version and the moment it started, and removes the file
 * when it shuts down cleanly (a `SIGTERM` or `SIGINT` handled by the CLI, or a
 * `daemon.close()` in a test). A marker that is still there when the next
 * daemon starts therefore means exactly one thing: the previous run stopped
 * without finishing its shutdown — a `SIGKILL`, a power cut, an OOM kill.
 *
 * It is written **after** the port is listening, so a daemon that never got
 * going (a port already in use, a bad option) leaves no marker behind and can
 * never be mistaken for a crash. A clean shutdown removes it as the last thing
 * it does, so:
 *
 * - a first start in a fresh data directory: no marker, no notice;
 * - a clean `SIGTERM` shutdown and the restart after it: no marker, no notice;
 * - a `SIGKILL`ed daemon: the marker is there at the next start, and the Owner
 *   gets one crash notice.
 *
 * The marker also gives the notice its dedupe key (`crash:<startedAt>`), so a
 * daemon that crashes once and is restarted twice raises one notice, not two.
 */
import fs from "node:fs";
import path from "node:path";

/** What the running marker holds. */
export interface RunningMarker {
  /** The daemon's process id. */
  pid: number;
  /** When it started listening (ISO). */
  startedAt: string;
  /** The pat-a-mat version that wrote it. */
  version: string;
}

/** Read the running marker, or null when there is none (or it is unreadable). */
export function readRunningMarker(file: string): RunningMarker | null {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const value = parsed as Record<string, unknown>;
    return {
      pid: typeof value.pid === "number" ? value.pid : 0,
      startedAt: typeof value.startedAt === "string" ? value.startedAt : "",
      version: typeof value.version === "string" ? value.version : "",
    };
  } catch {
    // A marker that cannot be read is still a marker: the process that wrote
    // it did not remove it.
    return { pid: 0, startedAt: "", version: "" };
  }
}

/** Write the running marker (atomically, so a crash mid-write leaves the old one or none). */
export function writeRunningMarker(file: string, marker: RunningMarker): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(marker)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
}

/**
 * Remove the running marker (a clean shutdown). Missing is fine.
 *
 * Pass the marker this daemon wrote as `ours`: the file is then removed only
 * while it is still that marker. A second daemon started on the same data
 * directory has replaced it with its own, and that marker is not this
 * daemon's to remove — removing it would hide the other daemon's crash from
 * the next start.
 */
export function removeRunningMarker(file: string, ours?: RunningMarker): void {
  try {
    if (ours !== undefined) {
      const current = readRunningMarker(file);
      if (current !== null && (current.pid !== ours.pid || current.startedAt !== ours.startedAt)) return;
    }
    fs.rmSync(file, { force: true });
  } catch {
    // nothing to do: the next start would raise a crash notice, which is the
    // honest reading of a shutdown that could not clean up after itself
  }
}
