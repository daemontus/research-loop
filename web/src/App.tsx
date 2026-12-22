import { useCallback, useEffect, useRef, useState, type FormEvent, type JSX } from "react";

import {
  fetchHealth,
  fetchInbox,
  fetchNotices,
  fetchSetup,
  forgetToken,
  markNoticeRead,
  storeToken,
  storedToken,
  type Health,
  type OwnerNotice,
  type Session,
} from "./api.ts";
import { EventClient, type ConnectionStatus } from "./events.ts";
import { primaryAgentSlot, skipsSessionPage } from "./format.ts";
import { showBrowserNotification } from "./browser-notifications.ts";
import { AgentsView } from "./views/AgentsView.tsx";
import { InboxView } from "./views/InboxView.tsx";
import { EnvironmentsView } from "./views/EnvironmentsView.tsx";
import { IdentitiesView } from "./views/IdentitiesView.tsx";
import { ProjectsView } from "./views/ProjectsView.tsx";
import { ProvidersView } from "./views/ProvidersView.tsx";
import { SecretsView } from "./views/SecretsView.tsx";
import { SessionView } from "./views/SessionView.tsx";
import { SessionsView } from "./views/SessionsView.tsx";
import { SettingsView } from "./views/SettingsView.tsx";
import { SetupView } from "./views/SetupView.tsx";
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
 *   #/inbox (ticket 15: the needs-you inbox — Final approvals and blocked Sessions),
 *   #/usage (ticket 13: what the model requests used and cost),
 *   #/agents (ticket 18: the Agent definitions), #/providers, #/secrets, #/environments, #/skills, #/settings,
 *   #/projects and #/identities (ticket 30: Projects and the Git identities Sessions act as)
 *
 * And #/setup is the first-run setup flow (ticket 17): a fresh data directory
 * has nothing configured, so the page goes there instead of the overview until
 * the Operator finishes or skips it (or configures a Provider and an
 * Environment some other way).
 *
 * One WebSocket per unlocked page (`/api/events`) carries live events for the
 * view the page is showing; there is no polling.
 */
type Route =
  | { view: "sessions" }
  | { view: "setup" }
  | { view: "inbox" }
  | { view: "agents" }
  | { view: "usage" }
  | { view: "providers" }
  | { view: "secrets" }
  | { view: "environments" }
  | { view: "skills" }
  | { view: "projects" }
  | { view: "identities" }
  | { view: "settings" }
  | { view: "session"; sessionId: string }
  | { view: "transcript"; sessionId: string; slot: string };

function parseHash(hash: string): Route {
  const parts = hash.replace(/^#\/?/, "").split("/").filter((part) => part !== "");
  if (parts[0] === "inbox") return { view: "inbox" };
  if (parts[0] === "agents") return { view: "agents" };
  if (parts[0] === "usage") return { view: "usage" };
  if (parts[0] === "providers") return { view: "providers" };
  if (parts[0] === "secrets") return { view: "secrets" };
  if (parts[0] === "environments") return { view: "environments" };
  if (parts[0] === "skills") return { view: "skills" };
  if (parts[0] === "projects") return { view: "projects" };
  if (parts[0] === "identities") return { view: "identities" };
  if (parts[0] === "settings") return { view: "settings" };
  if (parts[0] === "setup") return { view: "setup" };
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
  if (route.view === "inbox") return "#/inbox";
  if (route.view === "agents") return "#/agents";
  if (route.view === "usage") return "#/usage";
  if (route.view === "providers") return "#/providers";
  if (route.view === "secrets") return "#/secrets";
  if (route.view === "environments") return "#/environments";
  if (route.view === "skills") return "#/skills";
  if (route.view === "projects") return "#/projects";
  if (route.view === "identities") return "#/identities";
  if (route.view === "settings") return "#/settings";
  if (route.view === "setup") return "#/setup";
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
  /** Unread owner notices (ticket 14: the disk guard's), shown as a banner on every page. */
  const [notices, setNotices] = useState<OwnerNotice[]>([]);
  /** What the Session page reported about a Session that is gone (a delete or a purge). */
  const [removedNotice, setRemovedNotice] = useState<string | null>(null);
  /** How many items the needs-you inbox holds right now — what the header badge shows (ticket 15). */
  const [inboxCount, setInboxCount] = useState(0);
  const inboxTimer = useRef<number | null>(null);

  useEffect(() => {
    const onHashChange = (): void => setRoute(parseHash(window.location.hash));
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  const navigate = useCallback((next: Route) => {
    const hash = routeHash(next);
    if (window.location.hash !== hash) window.location.hash = hash;
    setRoute(next);
    // A notice about the page the Operator just left does not follow them.
    // (The Session page's own removal notice is set right after this call, so
    // it is not lost.)
    setRemovedNotice(null);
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

  // Unread owner notices come from REST when the page unlocks, then from the
  // page's one WebSocket: a `notice` event reaches the `inbox` view (ticket 14,
  // ticket 15), and a resync refetches the list.
  useEffect(() => {
    if (token === "" || health === null) {
      setNotices([]);
      return;
    }
    const controller = new AbortController();
    const load = (): void => {
      fetchNotices(token, controller.signal)
        .then((list) => {
          if (controller.signal.aborted) return;
          setNotices(list.filter((notice) => notice.readAt === null));
        })
        .catch(() => {
          // A notice the Operator cannot load must not break the page.
        });
    };
    load();
    return () => controller.abort();
  }, [token, health]);

  // The needs-you inbox's count, for the header badge (ticket 15): read once
  // when the page unlocks, then refetched (coalesced at 250 ms) whenever an
  // event says the inbox may have changed — a notification, an owner notice, a
  // Session's change or removal — and after a resync. There is no polling.
  const refreshInbox = useCallback(() => {
    fetchInbox(token)
      .then((inbox) => setInboxCount(inbox.count))
      .catch(() => {
        // A count that cannot be read leaves the last one; the page still works.
      });
  }, [token]);

  const refreshInboxSoon = useCallback(() => {
    if (inboxTimer.current !== null) return;
    inboxTimer.current = window.setTimeout(() => {
      inboxTimer.current = null;
      refreshInbox();
    }, 250);
  }, [refreshInbox]);

  useEffect(() => {
    if (token === "" || health === null) {
      setInboxCount(0);
      return;
    }
    refreshInbox();
    return () => {
      if (inboxTimer.current !== null) {
        window.clearTimeout(inboxTimer.current);
        inboxTimer.current = null;
      }
    };
  }, [health, refreshInbox, token]);

  // First-run setup (ticket 17): a fresh data directory has nothing configured,
  // so the page opens the setup flow instead of the overview. This happens once
  // per unlock, and only when the Operator landed on the overview: a deep link
  // (`#/sessions/<id>`, `#/providers`) is a place they asked for.
  const setupCheckedFor = useRef<string | null>(null);
  useEffect(() => {
    if (token === "" || health === null) return;
    if (setupCheckedFor.current === token) return;
    setupCheckedFor.current = token;
    const controller = new AbortController();
    fetchSetup(token, controller.signal)
      .then((status) => {
        if (controller.signal.aborted) return;
        if (status.needed && window.location.hash.replace(/^#\/?/, "") === "") navigate({ view: "setup" });
      })
      .catch(() => {
        // A setup state that cannot be read leaves the Operator on the overview.
      });
    return () => controller.abort();
  }, [health, navigate, token]);

  // The shell follows the Factory's own news on every page: the needs-you
  // badge, the owner-notice banner and the browser notifications are not tied
  // to the page the Operator happens to be on, so the page subscribes to the
  // `inbox` view beside whatever view its content uses (ticket 15; the inbox
  // view is R1's — notifications used to be broadcast to every subscription).
  useEffect(() => {
    if (events === null) return;
    return events.subscribe({ kind: "inbox" });
  }, [events]);

  useEffect(() => {
    if (events === null) return;
    const offEvent = events.onEvent((event) => {
      if (event.kind === "notification") {
        // A browser notification for every notification the Factory raises,
        // while the Operator has them enabled (ticket 15); clicking it opens
        // the Session it is about (or the inbox, for an owner-only notice).
        showBrowserNotification(event.notification, (href) => {
          window.location.hash = href;
        });
        refreshInboxSoon();
        return;
      }
      if (event.kind === "notice") {
        const notice = event.notice;
        setNotices((current) =>
          current.some((entry) => entry.id === notice.id)
            ? current.map((entry) => (entry.id === notice.id ? notice : entry))
            : [notice, ...current],
        );
        refreshInboxSoon();
        return;
      }
      // A Session's status change or removal can open or clear an inbox item.
      if (event.kind === "session" || event.kind === "session.removed") refreshInboxSoon();
    });
    const offResync = events.onResync(() => {
      fetchNotices(token)
        .then((list) => setNotices(list.filter((notice) => notice.readAt === null)))
        .catch(() => {
          // ignore: the banner simply keeps what it has
        });
      refreshInbox();
    });
    return () => {
      offEvent();
      offResync();
    };
  }, [events, refreshInbox, refreshInboxSoon, token]);

  /** Dismiss one notice: it is marked read in the daemon and leaves the banner. */
  const dismissNotice = useCallback(
    (id: string) => {
      setNotices((current) => current.filter((notice) => notice.id !== id));
      void markNoticeRead(token, id)
        .then(() => refreshInbox())
        .catch(() => {
          // The notice stays dismissed in this page view; a reload shows it again.
        });
    },
    [refreshInbox, token],
  );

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

  /** Open a Session from the inbox: the Session page works for every Workflow. */
  const openSessionById = useCallback(
    (sessionId: string) => {
      navigate({ view: "session", sessionId });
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
        {health === null ? null : (
          <button
            type="button"
            className="inbox-badge"
            data-testid="inbox-badge"
            data-count={inboxCount}
            title="The needs-you inbox: Final approvals and blocked Sessions"
            onClick={() => navigate({ view: "inbox" })}
          >
            Needs you: <span data-testid="inbox-badge-count">{inboxCount}</span>
          </button>
        )}
      </header>

      {health === null || removedNotice === null ? null : (
        <section className="notice-banner" data-testid="removed-banner" role="status">
          <div className="notice">
            <span data-testid="removed-message">{removedNotice}</span>{" "}
            <button type="button" className="link" data-testid="removed-dismiss" onClick={() => setRemovedNotice(null)}>
              Dismiss
            </button>
          </div>
        </section>
      )}

      {health === null || notices.length === 0 ? null : (
        <section className="notice-banner" data-testid="notice-banner" role="status">
          {notices.map((notice) => (
            <div key={notice.id} className="notice" data-testid="notice" data-kind={notice.kind} data-notice-id={notice.id}>
              <strong data-testid="notice-title">{notice.title}</strong>{" "}
              <span data-testid="notice-message">{notice.message}</span>{" "}
              <button
                type="button"
                className="link"
                data-testid="notice-dismiss"
                onClick={() => dismissNotice(notice.id)}
              >
                Dismiss
              </button>
            </div>
          ))}
        </section>
      )}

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
        ) : route.view === "inbox" ? (
          <InboxView
            token={token}
            events={events}
            onOpenSession={openSessionById}
            onChanged={refreshInbox}
          />
        ) : route.view === "setup" ? (
          <SetupView token={token} onDone={() => navigate({ view: "sessions" })} />
        ) : route.view === "sessions" ? (
          <SessionsView token={token} events={events} onOpen={openSession} />
        ) : route.view === "agents" ? (
          <AgentsView token={token} />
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
        ) : route.view === "projects" ? (
          <ProjectsView token={token} />
        ) : route.view === "identities" ? (
          <IdentitiesView token={token} />
        ) : route.view === "settings" ? (
          <SettingsView token={token} onOpenSetup={() => navigate({ view: "setup" })} />
        ) : route.view === "session" ? (
          <SessionView
            token={token}
            sessionId={route.sessionId}
            events={events}
            onOpenTranscript={(sessionId, slot) => navigate({ view: "transcript", sessionId, slot })}
            onBack={() => navigate({ view: "sessions" })}
            onNotice={(message) => setRemovedNotice(message)}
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
              data-testid="nav-inbox"
              onClick={() => navigate({ view: "inbox" })}
            >
              Needs you{inboxCount === 0 ? "" : ` (${inboxCount})`}
            </button>
            <button
              type="button"
              className="link"
              data-testid="nav-agents"
              onClick={() => navigate({ view: "agents" })}
            >
              Agents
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
              data-testid="nav-projects"
              onClick={() => navigate({ view: "projects" })}
            >
              Projects
            </button>
            <button
              type="button"
              className="link"
              data-testid="nav-identities"
              onClick={() => navigate({ view: "identities" })}
            >
              Git identities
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
