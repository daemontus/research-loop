import { useCallback, useEffect, useState, type FormEvent, type JSX } from "react";
import { fetchHealth, forgetToken, storeToken, storedToken, type Health } from "./api.ts";

/**
 * The Dashboard shell. This ticket shows only the Factory title and the daemon
 * version; ticket 11 replaces the body with the three-level lazy Dashboard.
 */
export function App(): JSX.Element {
  const [token, setToken] = useState<string>(() => storedToken() ?? "");
  const [draft, setDraft] = useState<string>("");
  const [health, setHealth] = useState<Health | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (token === "") return;
    const controller = new AbortController();
    setBusy(true);
    fetchHealth(token, controller.signal)
      .then((result) => {
        setHealth(result);
        setError(null);
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        setHealth(null);
        setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
    return () => controller.abort();
  }, [token]);

  const unlock = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const value = draft.trim();
      if (value === "") return;
      storeToken(value);
      setToken(value);
      setDraft("");
    },
    [draft],
  );

  const lock = useCallback(() => {
    forgetToken();
    setToken("");
    setHealth(null);
    setError(null);
  }, []);

  return (
    <div className="app">
      <header className="header">
        <h1>Factory</h1>
        <p className="subtitle">pat-a-mat</p>
      </header>

      <main className="main">
        {health === null ? (
          <section className="panel">
            <h2>Unlock the Dashboard</h2>
            <p>
              Paste the API token from the Factory&apos;s data directory
              (<code>&lt;data dir&gt;/token</code>).
            </p>
            <form className="token-form" onSubmit={unlock}>
              <input
                aria-label="API token"
                name="token"
                type="password"
                autoComplete="off"
                spellCheck={false}
                placeholder="pat_..."
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
              />
              <button type="submit" disabled={draft.trim() === ""}>
                Unlock
              </button>
            </form>
            {busy ? <p className="status">Checking the token…</p> : null}
            {error !== null ? (
              <p className="error" role="alert">
                {error}
              </p>
            ) : null}
          </section>
        ) : (
          <section className="panel">
            <h2>Running</h2>
            <dl className="facts">
              <dt>Version</dt>
              <dd data-testid="daemon-version">
                {health.name} {health.version}
              </dd>
              <dt>Status</dt>
              <dd>{health.status}</dd>
              <dt>Started</dt>
              <dd>{health.startedAt}</dd>
            </dl>
            <p className="status">
              Sessions, Sandboxes and the rest of the Factory arrive with the next tickets.
            </p>
            <button type="button" onClick={lock}>
              Lock
            </button>
          </section>
        )}
      </main>
    </div>
  );
}
