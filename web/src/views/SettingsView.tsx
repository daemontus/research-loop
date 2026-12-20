import { useCallback, useEffect, useRef, useState, type FormEvent, type JSX } from "react";

import { fetchSettings, saveSettings, type Settings } from "../api.ts";

interface Props {
  token: string;
}

/**
 * The Factory's settings. Today that is the list of **Import roots**: the host
 * directories a Session's Sandbox may be seeded from (`source: host-path`).
 * One absolute path per line; every root must be an existing directory, and a
 * change applies to the next launch without restarting the daemon.
 */
export function SettingsView({ token }: Props): JSX.Element {
  const [draft, setDraft] = useState<string>("");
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
          if (!edited.current) setDraft(settings.importRoots.join("\n"));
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
      setBusy(true);
      setSaved(false);
      saveSettings(token, { importRoots })
        .then((settings) => {
          edited.current = false;
          setStored(settings);
          setDraft(settings.importRoots.join("\n"));
          setError(null);
          setSaved(true);
        })
        .catch((cause: unknown) => {
          setSaved(false);
          setError(cause instanceof Error ? cause.message : String(cause));
        })
        .finally(() => setBusy(false));
    },
    [draft, token],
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
          <button type="submit" data-testid="save-settings" disabled={busy}>
            {busy ? "Saving…" : "Save"}
          </button>
        </form>
        {saved ? (
          <p className="status" data-testid="settings-saved">
            Saved. The next launch uses these Import roots.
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
