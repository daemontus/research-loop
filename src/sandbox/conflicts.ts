/**
 * What a **Conflict** hands back to an orchestrator (ticket 21).
 *
 * Integration is fast-forward only: when a Subagent's Checkpoint changes paths
 * that moved in the Sandbox since its base, nothing of it is applied. There is
 * nothing is combined on its own, so the orchestrator — and, typically, the integration
 * worker it proposes next — needs **both versions** of each conflicting path:
 * what the Sandbox holds now, and what the Subagent produced. This module
 * renders them as bounded plain text, and reads both sides out of the Layer
 * trees on the host (`readStackPath`, no view mounted).
 *
 * The payload is **bounded** on purpose: at most `MAX_CONFLICT_PATHS` paths are
 * rendered (then a line saying how many more there are), and at most
 * `MAX_CONFLICT_CHARS` characters per side (the head of the file, with a line
 * saying how many bytes it has in total). A binary file (bytes that are not
 * text: a NUL byte, or invalid UTF-8) is never rendered: its side says
 * `(binary file, N bytes)` and nothing more.
 */
import type { StackPathVersion } from "./format.ts";
import type { LowerLayer } from "./format.ts";
import { readStackPath } from "./format.ts";

/** How many conflicting paths a Conflict report renders in full. */
const MAX_CONFLICT_PATHS = 5;
/** How many characters of one side of one path a Conflict report quotes. */
const MAX_CONFLICT_CHARS = 1500;

/** One conflicting path with both sides: what the Sandbox holds now and what the Subagent produced. */
export interface ConflictEntry {
  path: string;
  /** The Sandbox stack as it stands (the side that was integrated first). */
  sandbox: StackPathVersion;
  /** The Checkpoint's side: the stack of its base with the Checkpoint applied. */
  subagent: StackPathVersion;
}

/** Both sides of the conflicting paths, read out of the stack and the Checkpoint's own stack. */
export function conflictEntries(
  sandboxLowers: readonly LowerLayer[],
  subagentLowers: readonly LowerLayer[],
  paths: readonly string[],
): ConflictEntry[] {
  return [...paths]
    .sort()
    .map((path) => ({
      path,
      sandbox: readStackPath(sandboxLowers, path),
      subagent: readStackPath(subagentLowers, path),
    }));
}

/** The printable form of one side. */
export function describeConflictSide(version: StackPathVersion, maxChars: number = MAX_CONFLICT_CHARS): string {
  switch (version.kind) {
    case "absent":
      return "(not there)";
    case "deleted":
      return "(deleted)";
    case "dir":
      return "(a directory)";
    case "symlink":
      return `(a symlink to ${version.target})`;
    case "other":
      return "(an entry that is neither a file nor a directory)";
    case "file": {
      const bytes = version.bytes;
      if (isBinary(bytes)) return `(binary file, ${bytes.length} bytes)`;
      if (bytes.length > maxChars) {
        const head = bytes.subarray(0, maxChars).toString("utf8");
        return `${head}\n… (truncated: ${bytes.length} bytes in total, the first ${maxChars} shown)`;
      }
      return bytes.toString("utf8");
    }
  }
}

/** True when the bytes are not text: a NUL byte, or a sequence that is not valid UTF-8. */
function isBinary(bytes: Buffer): boolean {
  const check = bytes.subarray(0, Math.min(bytes.length, 8192));
  if (check.includes(0)) return true;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(check);
    return false;
  } catch {
    return true;
  }
}

/**
 * Render the Conflict report a parent orchestrator is handed in the message
 * that carries its Subagent's outcome.
 */
export function renderConflictReport(checkpointId: string, entries: readonly ConflictEntry[]): string {
  const lines: string[] = [
    `### Integration Conflict on Checkpoint ${checkpointId}`,
    "",
    "Nothing of the Checkpoint was applied: the Integration is fast-forward only, so nothing is merged " +
      "automatically. Both sides changed the paths below since the Checkpoint's base.",
  ];
  const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const shown = sorted.slice(0, MAX_CONFLICT_PATHS);
  for (const entry of shown) {
    lines.push("", `#### ${entry.path}`, "", "The Sandbox as it stands now:", "```", describeConflictSide(entry.sandbox), "```");
    lines.push("", "The Subagent's version (in its Checkpoint):", "```", describeConflictSide(entry.subagent), "```");
  }
  if (sorted.length > shown.length) {
    lines.push(
      "",
      `(${sorted.length - shown.length} more conflicting path${sorted.length - shown.length === 1 ? "" : "s"} ` +
        `not shown: ${sorted
          .slice(MAX_CONFLICT_PATHS)
          .map((entry) => entry.path)
          .join(", ")})`,
    );
  }
  lines.push(
    "",
    "To resolve it, propose a Subagent with the Tier `integration` whose brief carries both versions and what " +
      "the combined result must be; it works in its own Overlay over the Sandbox as it stands, and its " +
      "Checkpoint integrates fast-forward once its reviewer accepts it.",
  );
  return lines.join("\n");
}
