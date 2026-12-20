import { useCallback, useEffect, useState, type FormEvent, type JSX } from "react";

import {
  fetchHealth,
  forgetToken,
  storeToken,
  storedToken,
  type Health,
  type Session,
} from "./api.ts";
import { EventClient, type ConnectionStatus } from "./events.ts";
import { primaryAgentSlot, skipsSessionPage } from "./format.ts";
import { EnvironmentsView } from "./views/EnvironmentsView.tsx";
import { ProvidersView } from "./views/ProvidersView.tsx";
import { SecretsView } from "./views/SecretsView.tsx";
import { SessionView } from "./views/SessionView.tsx";
import { SessionsView } from "./views/SessionsView.tsx";
import { SettingsView } from "./views/SettingsView.tsx";
import { SkillsView } from "./views/SkillsView.tsx";
import { TranscriptView } from "./views/TranscriptView.tsx";
import { UsageView } from "./views/UsageView.tsx";

/**
 * The route the page shows, kept in the URL fragment. The Dashboard has
 * three levels (ticket 11):
 *   #/                                level 1: the factory overview — launch + every Session
 *   #/sessions/<id>                   level 2: one Session's task tree, Plans, statuses, reviews
 *                                     (no transcripts). A one-shot Session skips it: the
 *                                     overview and the launcher open its Agent transcript directly.
 *   #/sessions/<id>/agents/<slot>     level 3: one Agent's transcript, windowed and paged by cursor
 *
 * The other pages stay reachable from the footer:
 *   #/usage (ticket 13: what the model requests used and cost),
 *   #/providers, #/secrets, #/environments, #/skills, #/settings
 *
 * One WebSocket per unlocked page (`/api/events`) carries live events for the
 * view the page is showing; there is no polling.
 */
type Route =
  | { view: "sessions" }
  | { view: "usage" }
  | { view: "providers" }
  | { view: "secrets" }
  | { view: "environments" }
  | { view: "skills" }
  | { view: "settings" }
  | { view: "session"; sessionId: string }
  | { view: "transcript"; sessionId: string; slot: string };

function parseHash(hash: string): Route {
  const parts = hash.replace(/^#\/?/, "").split("/").filter((part) => part !== "");
  if (parts[0] === "usage") return { view: "usage" };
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
  if (route.view === "usage") return "#/usage";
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
  const [events, setEvents] = useState<EventClient | null>(null);
  const [connection, setConnection] = useState<ConnectionStatus>("connecting");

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

  // One WebSocket per unlocked page (ticket 11). The token is its first frame,
  // never part of the URL; the socket is closed and replaced when the token
  // changes or the page locks.
  useEffect(() => {
    if (token === "" || health === null) {
      setEvents(null);
      return;
    }
    setConnection("connecting");
    const client = new EventClient(token, { onStatus: (status) => setConnection(status) });
    setEvents(client);
    return () => {
      client.close();
      setEvents((current) => (current === client ? null : current));
    };
  }, [token, health]);

  /**
   * Open a Session from the overview or after a launch. A one-shot Session
   * skips the Session page and goes straight to its Agent's transcript; a
   * Workflow with a task tree worth a page opens that page.
   */
  const openSession = useCallback(
    (session: Session) => {
      if (skipsSessionPage(session.workflow)) {
        navigate({ view: "transcript", sessionId: session.id, slot: primaryAgentSlot(session) });
        return;
      }
      navigate({ view: "session", sessionId: session.id });
    },
    [navigate],
  );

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
          <SessionsView token={token} events={events} onOpen={openSession} />
        ) : route.view === "usage" ? (
          <UsageView token={token} events={events} />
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
            events={events}
            onOpenTranscript={(sessionId, slot) => navigate({ view: "transcript", sessionId, slot })}
            onBack={() => navigate({ view: "sessions" })}
          />
        ) : (
          <TranscriptView
            token={token}
            sessionId={route.sessionId}
            slot={route.slot}
            events={events}
            onOpenTranscript={(sessionId, slot) => navigate({ view: "transcript", sessionId, slot })}
            onOpenSession={(sessionId) => navigate({ view: "session", sessionId })}
            onBack={() => navigate({ view: "sessions" })}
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
              data-testid="nav-usage"
              onClick={() => navigate({ view: "usage" })}
            >
              Usage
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
          <span
            className={`conn conn-${connection}`}
            data-testid="connection-status"
            data-status={connection}
            title="Live updates over the page's one WebSocket"
          >
            {connection}
          </span>
          <button type="button" className="link" onClick={lock}>
            Lock
          </button>
        </footer>
      )}
    </div>
  );
}
