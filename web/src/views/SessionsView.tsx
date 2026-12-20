import { useCallback, useEffect, useState, type FormEvent, type JSX } from "react";

import { fetchProviders, fetchSessions, launchSession, type Provider, type Session } from "../api.ts";
import { statusLabel, timeLabel } from "../format.ts";

/** How often the page asks the daemon for the Session list (ticket 11 replaces this with a WebSocket). */
const POLL_MS = 2000;

interface Props {
  token: string;
  /** Go to one Session's page. */
  onOpen: (sessionId: string) => void;
}

/** The factory overview: launch a Session, and the list of every Session. */
export function SessionsView({ token, onOpen }: Props): JSX.Element {
  const [sessions, setSessions] = useState<Session[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [prompt, setPrompt] = useState("");
  const [model, setModel] = useState("");
  const [providers, setProviders] = useState<Provider[]>([]);
  const [providerId, setProviderId] = useState("");
  const [busy, setBusy] = useState(false);
  const [launchError, setLaunchError] = useState<string | null>(null);

  const refresh = useCallback(
    (signal: AbortSignal) => {
      fetchSessions(token, signal)
        .then((list) => {
          setSessions(list);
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
    refresh(controller.signal);
    const timer = window.setInterval(() => {
      refresh(controller.signal);
    }, POLL_MS);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [refresh]);

  // The Provider choice and the model suggestions come from the API, once.
  useEffect(() => {
    const controller = new AbortController();
    fetchProviders(token, controller.signal)
      .then((list) => {
        if (controller.signal.aborted) return;
        setProviders(list);
        setProviderId((current) => current || (list[0]?.id ?? ""));
      })
      .catch(() => {
        // A Session can still be launched by typing a model string.
      });
    return () => controller.abort();
  }, [token]);

  const selectedProvider = providers.find((provider) => provider.id === providerId) ?? null;

  /** Choosing a Provider offers its first model, so the form stays one click. */
  const chooseProvider = useCallback(
    (id: string) => {
      setProviderId(id);
      const provider = providers.find((entry) => entry.id === id);
      const first = provider?.models[0]?.id;
      if (first !== undefined) setModel(`${id}/${first}`);
    },
    [providers],
  );

  /** A model string typed in full also moves the Provider choice along. */
  const chooseModel = useCallback(
    (value: string) => {
      setModel(value);
      const slash = value.indexOf("/");
      if (slash > 0) {
        const prefix = value.slice(0, slash);
        if (providers.some((provider) => provider.id === prefix)) setProviderId(prefix);
      }
    },
    [providers],
  );

  const launch = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const trimmedPrompt = prompt.trim();
      const trimmedModel = model.trim();
      if (trimmedPrompt === "" || trimmedModel === "") return;
      setBusy(true);
      setLaunchError(null);
      launchSession(token, { prompt: trimmedPrompt, model: trimmedModel })
        .then((session) => {
          setPrompt("");
          setSessions((current) => [session, ...(current ?? []).filter((item) => item.id !== session.id)]);
          onOpen(session.id);
        })
        .catch((cause: unknown) => {
          setLaunchError(cause instanceof Error ? cause.message : String(cause));
        })
        .finally(() => setBusy(false));
    },
    [model, onOpen, prompt, token],
  );

  return (
    <div className="stack">
      <section className="panel">
        <h2>Launch a Session</h2>
        <form className="launch-form" onSubmit={launch}>
          <label htmlFor="launch-prompt">Prompt</label>
          <textarea
            id="launch-prompt"
            data-testid="launch-prompt"
            name="prompt"
            rows={4}
            placeholder="What should the Session do?"
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
          />
          <label htmlFor="launch-provider">Provider</label>
          <select
            id="launch-provider"
            data-testid="launch-provider"
            name="provider"
            value={providerId}
            onChange={(event) => chooseProvider(event.target.value)}
          >
            {providers.length === 0 ? <option value="">(no Provider configured)</option> : null}
            {providers.map((provider) => (
              <option key={provider.id} value={provider.id}>
                {provider.name} ({provider.id})
                {provider.hasKey ? "" : " — no key"}
              </option>
            ))}
          </select>
          <label htmlFor="launch-model">Model</label>
          <input
            id="launch-model"
            data-testid="launch-model"
            name="model"
            autoComplete="off"
            spellCheck={false}
            list="launch-model-options"
            placeholder="faux/m1"
            value={model}
            onChange={(event) => chooseModel(event.target.value)}
          />
          <datalist id="launch-model-options" data-testid="launch-model-options">
            {(selectedProvider?.models ?? []).map((entry) => (
              <option key={entry.id} value={`${selectedProvider?.id ?? ""}/${entry.id}`} />
            ))}
          </datalist>
          <button type="submit" disabled={busy || prompt.trim() === "" || model.trim() === ""}>
            {busy ? "Launching…" : "Launch"}
          </button>
        </form>
        {launchError !== null ? (
          <p className="error" role="alert">
            {launchError}
          </p>
        ) : null}
      </section>

      <section className="panel">
        <h2>Sessions</h2>
        {error !== null ? (
          <p className="error" role="alert">
            {error}
          </p>
        ) : null}
        {sessions === null ? (
          <p className="status">Loading…</p>
        ) : sessions.length === 0 ? (
          <p className="status">No Sessions yet. Launch one above.</p>
        ) : (
          <ul className="session-list">
            {sessions.map((session) => (
              <li key={session.id} data-testid="session" data-session-id={session.id}>
                <button type="button" className="link" onClick={() => onOpen(session.id)}>
                  <span className="session-prompt">{session.prompt}</span>
                </button>
                <span className={`badge status-${session.status}`} data-testid="session-status">
                  {statusLabel(session.status)}
                </span>
                {session.paused ? (
                  <span className="badge status-paused" data-testid="session-paused">
                    paused
                  </span>
                ) : null}
                <span className="muted">
                  {session.id} · {session.model} · {timeLabel(session.createdAt)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
