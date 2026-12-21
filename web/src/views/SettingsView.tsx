import { useCallback, useEffect, useRef, useState, type FormEvent, type JSX } from "react";

import { fetchSettings, saveSettings, type Settings } from "../api.ts";

interface Props {
  token: string;
}

/**
 * The Factory's settings:
 *
 * - the list of **Import roots**: the host directories a Session's Sandbox may
 *   be seeded from (`source: host-path`). One absolute path per line; every
 *   root must be an existing directory, and a change applies to the next launch
 *   without restarting the daemon;
 * - the **Container idle grace period** (ticket 12): how long an Agent must be
 *   idle before its Container is stopped (default 600 s, ten minutes). A
 *   shorter period applies at once, also to Agents that are already idle;
 * - the **disk guard's free-space threshold** (ticket 14): when the data
 *   filesystem has less free space than this, every Session that is not
 *   finished is paused and new launches are refused. Entered in gigabytes
 *   (1 GB = 1024³ bytes, the unit `df -h` prints); default 10 GB.
 */
/** 1 GB here is 1 GiB: 1024³ bytes, the unit `df -h` prints (the stored setting is bytes). */
const BYTES_PER_GB = 1024 ** 3;

export function SettingsView({ token }: Props): JSX.Element {
  const [draft, setDraft] = useState<string>("");
  const [grace, setGrace] = useState<string>("");
  const [guardGb, setGuardGb] = useState<string>("");
  const [stored, setStored] = useState<Settings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  /** True once the Operator has typed: a slow load must not overwrite their edit. */
  const edited = useRef(false);

  const load = useCallback(
    (signal: AbortSignal) => {
      fetchSettings(token, signal)
        .then((settings) => {
          if (signal.aborted) return;
          setStored(settings);
          if (!edited.current) {
            setDraft(settings.importRoots.join("\n"));
            setGrace(String(settings.idleGraceSeconds));
            setGuardGb(String(Math.round((settings.diskGuardFreeBytes / BYTES_PER_GB) * 1000) / 1000));
          }
          setError(null);
        })
        .catch((cause: unknown) => {
          if (signal.aborted) return;
          setError(cause instanceof Error ? cause.message : String(cause));
        });
    },
    [token],
  );

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const save = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const importRoots = draft
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "");
      const idleGraceSeconds = Number(grace.trim());
      const gigabytes = Number(guardGb.trim());
      setBusy(true);
      setSaved(false);
      saveSettings(token, {
        importRoots,
        ...(grace.trim() === "" || !Number.isFinite(idleGraceSeconds) ? {} : { idleGraceSeconds }),
        ...(guardGb.trim() === "" || !Number.isFinite(gigabytes) || gigabytes < 0
          ? {}
          : { diskGuardFreeBytes: Math.round(gigabytes * BYTES_PER_GB) }),
      })
        .then((settings) => {
          edited.current = false;
          setStored(settings);
          setDraft(settings.importRoots.join("\n"));
          setGrace(String(settings.idleGraceSeconds));
          setGuardGb(String(Math.round((settings.diskGuardFreeBytes / BYTES_PER_GB) * 1000) / 1000));
          setError(null);
          setSaved(true);
        })
        .catch((cause: unknown) => {
          setSaved(false);
          setError(cause instanceof Error ? cause.message : String(cause));
        })
        .finally(() => setBusy(false));
    },
    [draft, grace, guardGb, token],
  );

  return (
    <div className="stack">
      <section className="panel">
        <h2>Settings</h2>
        <form className="launch-form" onSubmit={save}>
          <label htmlFor="import-roots">Import roots</label>
          <p className="muted">
            Host directories a new Sandbox may be seeded from. One absolute path per line; a host path outside them
            is refused.
          </p>
          <textarea
            id="import-roots"
            data-testid="import-roots"
            name="importRoots"
            rows={4}
            spellCheck={false}
            placeholder="/home/me/projects"
            value={draft}
            onChange={(event) => {
              edited.current = true;
              setDraft(event.target.value);
              setSaved(false);
            }}
          />
          <label htmlFor="idle-grace-seconds">Container idle grace period (seconds)</label>
          <p className="muted">
            How long an Agent must be idle before its Container is stopped: waiting for Final approval, parked at a
            pause, or between its turns. The Container&apos;s files survive; its processes do not. Default 600 s
            (10 minutes); at least 0.1 s.
          </p>
          <input
            id="idle-grace-seconds"
            data-testid="idle-grace-seconds"
            name="idleGraceSeconds"
            type="number"
            min="0.1"
            max="86400"
            step="any"
            value={grace}
            onChange={(event) => {
              edited.current = true;
              setGrace(event.target.value);
              setSaved(false);
            }}
          />
          <label htmlFor="disk-guard-gb">Disk guard threshold (GB of free space)</label>
          <p className="muted">
            When the data filesystem has less free space than this, the disk guard pauses every Session that is not
            finished, notifies you and refuses new launches. Free space above it clears the guard; nothing resumes
            by itself. 1 GB = 1024³ bytes; default 10 GB; 0 turns the guard off.
          </p>
          <input
            id="disk-guard-gb"
            data-testid="disk-guard-gb"
            name="diskGuardGb"
            type="number"
            min="0"
            step="any"
            value={guardGb}
            onChange={(event) => {
              edited.current = true;
              setGuardGb(event.target.value);
              setSaved(false);
            }}
          />
          <button type="submit" data-testid="save-settings" disabled={busy}>
            {busy ? "Saving…" : "Save"}
          </button>
        </form>
        {saved ? (
          <p className="status" data-testid="settings-saved">
            Saved. The next launch uses these Import roots; the idle grace period applies at once.
          </p>
        ) : null}
        {error !== null ? (
          <p className="error" role="alert" data-testid="settings-error">
            {error}
          </p>
        ) : null}
        {stored !== null ? (
          <p className="muted" data-testid="import-roots-count">
            {stored.importRoots.length === 0
              ? "No Import root is configured: a host-path source is refused."
              : `${stored.importRoots.length} Import root${stored.importRoots.length === 1 ? "" : "s"} configured.`}
          </p>
        ) : null}
      </section>
    </div>
  );
}
