import { useCallback, useEffect, useState, type FormEvent, type JSX } from "react";

import { fetchHealth, forgetToken, storeToken, storedToken, type Health } from "./api.ts";
import { EnvironmentsView } from "./views/EnvironmentsView.tsx";
import { ProvidersView } from "./views/ProvidersView.tsx";
import { SecretsView } from "./views/SecretsView.tsx";
import { SessionView } from "./views/SessionView.tsx";
import { SessionsView } from "./views/SessionsView.tsx";
import { SettingsView } from "./views/SettingsView.tsx";
import { SkillsView } from "./views/SkillsView.tsx";
import { TranscriptView } from "./views/TranscriptView.tsx";

/**
 * The route the page shows, kept in the URL fragment:
 *   #/                                the factory overview (launch + Session list)
 *   #/sessions/<id>                   one Session
 *   #/sessions/<id>/agents/<slot>     one Agent's transcript
 *   #/providers                       Providers, their keys, limits and models
 *   #/secrets                         the named Secrets an Operator grants to a Session
 *   #/environments                    Environments: Dockerfiles, descriptions, Cache paths
 *   #/settings                        the Operator's settings (Import roots)
 *   #/skills                          the Skill library (ticket 10)
 *
 * Ticket 11 replaces this minimal Dashboard with the three-level lazy one,
 * with real routes and a WebSocket instead of polling.
 */
type Route =
  | { view: "sessions" }
  | { view: "providers" }
  | { view: "secrets" }
  | { view: "environments" }
  | { view: "skills" }
  | { view: "settings" }
  | { view: "session"; sessionId: string }
  | { view: "transcript"; sessionId: string; slot: string };

function parseHash(hash: string): Route {
  const parts = hash.replace(/^#\/?/, "").split("/").filter((part) => part !== "");
  if (parts[0] === "providers") return { view: "providers" };
  if (parts[0] === "secrets") return { view: "secrets" };
  if (parts[0] === "environments") return { view: "environments" };
  if (parts[0] === "skills") return { view: "skills" };
  if (parts[0] === "settings") return { view: "settings" };
  if (parts[0] === "sessions" && parts[1] !== undefined && parts[1] !== "") {
    const sessionId = decodeURIComponent(parts[1]);
    if (parts[2] === "agents" && parts[3] !== undefined && parts[3] !== "") {
      return { view: "transcript", sessionId, slot: decodeURIComponent(parts[3]) };
    }
    return { view: "session", sessionId };
  }
  return { view: "sessions" };
}

function routeHash(route: Route): string {
  if (route.view === "providers") return "#/providers";
  if (route.view === "secrets") return "#/secrets";
  if (route.view === "environments") return "#/environments";
  if (route.view === "skills") return "#/skills";
  if (route.view === "settings") return "#/settings";
  if (route.view === "session") return `#/sessions/${encodeURIComponent(route.sessionId)}`;
  if (route.view === "transcript") {
    return `#/sessions/${encodeURIComponent(route.sessionId)}/agents/${encodeURIComponent(route.slot)}`;
  }
  return "#/";
}

/**
 * The Dashboard shell. The Operator unlocks it with the Factory's API token;
 * the page then shows the Session list, a launch form, and each Session's
 * Agents and transcripts.
 */
export function App(): JSX.Element {
  const [token, setToken] = useState<string>(() => storedToken() ?? "");
  const [draft, setDraft] = useState<string>("");
  const [health, setHealth] = useState<Health | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [route, setRoute] = useState<Route>(() => parseHash(window.location.hash));

  useEffect(() => {
    const onHashChange = (): void => setRoute(parseHash(window.location.hash));
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  const navigate = useCallback((next: Route) => {
    const hash = routeHash(next);
    if (window.location.hash !== hash) window.location.hash = hash;
    setRoute(next);
  }, []);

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
    navigate({ view: "sessions" });
  }, [navigate]);

  return (
    <div className="app">
      <header className="header">
        <h1>Factory</h1>
        <p className="subtitle">
          pat-a-mat
          {health === null ? null : (
            <>
              {" · "}
              <span data-testid="daemon-version">
                {health.name} {health.version}
              </span>
            </>
          )}
        </p>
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
        ) : route.view === "sessions" ? (
          <SessionsView token={token} onOpen={(sessionId) => navigate({ view: "session", sessionId })} />
        ) : route.view === "providers" ? (
          <ProvidersView token={token} />
        ) : route.view === "secrets" ? (
          <SecretsView token={token} />
        ) : route.view === "environments" ? (
          <EnvironmentsView token={token} />
        ) : route.view === "skills" ? (
          <SkillsView token={token} />
        ) : route.view === "settings" ? (
          <SettingsView token={token} />
        ) : route.view === "session" ? (
          <SessionView
            token={token}
            sessionId={route.sessionId}
            onOpenTranscript={(sessionId, slot) => navigate({ view: "transcript", sessionId, slot })}
            onBack={() => navigate({ view: "sessions" })}
          />
        ) : (
          <TranscriptView
            token={token}
            sessionId={route.sessionId}
            slot={route.slot}
            onBack={() => navigate({ view: "session", sessionId: route.sessionId })}
          />
        )}
      </main>

      {health === null ? (
        <footer className="footer" />
      ) : (
        <footer className="footer">
          <nav className="nav">
            <button
              type="button"
              className="link"
              data-testid="nav-sessions"
              onClick={() => navigate({ view: "sessions" })}
            >
              Sessions
            </button>
            <button
              type="button"
              className="link"
              data-testid="nav-providers"
              onClick={() => navigate({ view: "providers" })}
            >
              Providers
            </button>
            <button
              type="button"
              className="link"
              data-testid="nav-secrets"
              onClick={() => navigate({ view: "secrets" })}
            >
              Secrets
            </button>
            <button
              type="button"
              className="link"
              data-testid="nav-environments"
              onClick={() => navigate({ view: "environments" })}
            >
              Environments
            </button>
            <button
              type="button"
              className="link"
              data-testid="nav-skills"
              onClick={() => navigate({ view: "skills" })}
            >
              Skills
            </button>
            <button
              type="button"
              className="link"
              data-testid="nav-settings"
              onClick={() => navigate({ view: "settings" })}
            >
              Settings
            </button>
          </nav>
          <button type="button" className="link" onClick={lock}>
            Lock
          </button>
        </footer>
      )}
    </div>
  );
}
