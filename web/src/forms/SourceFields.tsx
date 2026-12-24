import type { JSX } from "react";

/** The Sandbox sources the launch form offers. */
export type SourceKind = "empty" | "clone" | "host-path" | "archive";

export interface SourceDraft {
  kind: SourceKind;
  cloneUrl: string;
  cloneBranch: string;
  hostPath: string;
  archive: File | null;
}

export const EMPTY_SOURCE: SourceDraft = { kind: "empty", cloneUrl: "", cloneBranch: "", hostPath: "", archive: null };

const LABELS: Record<SourceKind, string> = {
  empty: "Empty Sandbox",
  clone: "Git clone (URL and branch)",
  "host-path": "Host path inside an Import root",
  archive: "Uploaded archive (tar)",
};

/** Is the chosen source complete enough to launch? */
export function sourceReady(source: SourceDraft): boolean {
  if (source.kind === "clone") return source.cloneUrl.trim() !== "";
  if (source.kind === "host-path") return source.hostPath.trim() !== "";
  if (source.kind === "archive") return source.archive !== null;
  return true;
}

/** Where the Sandbox's bottom Layer comes from. */
export function SourceFields({
  source,
  onChange,
}: {
  source: SourceDraft;
  onChange: (next: SourceDraft) => void;
}): JSX.Element {
  return (
    <>
      <label htmlFor="launch-source">Sandbox source</label>
      <select
        id="launch-source"
        data-testid="launch-source"
        name="source"
        value={source.kind}
        onChange={(event) => onChange({ ...source, kind: event.target.value as SourceKind })}
      >
        {(Object.keys(LABELS) as SourceKind[]).map((kind) => (
          <option key={kind} value={kind}>
            {LABELS[kind]}
          </option>
        ))}
      </select>
      {source.kind === "clone" ? (
        <>
          <label htmlFor="launch-clone-url">Repository URL or local path</label>
          <input
            id="launch-clone-url"
            data-testid="launch-clone-url"
            name="cloneUrl"
            autoComplete="off"
            spellCheck={false}
            placeholder="https://github.com/you/project.git"
            value={source.cloneUrl}
            onChange={(event) => onChange({ ...source, cloneUrl: event.target.value })}
          />
          <label htmlFor="launch-clone-branch">Branch (optional)</label>
          <input
            id="launch-clone-branch"
            data-testid="launch-clone-branch"
            name="cloneBranch"
            autoComplete="off"
            spellCheck={false}
            placeholder="main"
            value={source.cloneBranch}
            onChange={(event) => onChange({ ...source, cloneBranch: event.target.value })}
          />
        </>
      ) : null}
      {source.kind === "host-path" ? (
        <>
          <label htmlFor="launch-host-path">Host path (inside an Import root)</label>
          <input
            id="launch-host-path"
            data-testid="launch-host-path"
            name="hostPath"
            autoComplete="off"
            spellCheck={false}
            placeholder="/home/me/projects/thing"
            value={source.hostPath}
            onChange={(event) => onChange({ ...source, hostPath: event.target.value })}
          />
        </>
      ) : null}
      {source.kind === "archive" ? (
        <>
          <label htmlFor="launch-archive">Archive file (tar or tar.gz)</label>
          <input
            id="launch-archive"
            data-testid="launch-archive"
            name="archive"
            type="file"
            accept=".tar,.tar.gz,.tgz,application/x-tar,application/gzip"
            onChange={(event) => onChange({ ...source, archive: event.target.files?.[0] ?? null })}
          />
        </>
      ) : null}
    </>
  );
}
