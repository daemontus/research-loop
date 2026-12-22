import { useCallback, useEffect, useState, type FormEvent, type JSX } from "react";

import {
  createGitIdentity,
  deleteGitIdentity,
  fetchGitIdentities,
  updateGitIdentity,
  type GitIdentity,
} from "../api.ts";
import { timeLabel } from "../format.ts";

interface Props {
  token: string;
}

/**
 * The Git identities page (ticket 30): the GitHub bot users Sessions act as.
 *
 * An identity is a GitHub bot user plus a fine-grained token stored as a named
 * Secret. **The token is write-only**: no route returns it — the page shows
 * which Secret holds it (`tokenSecret`) and whether it is there (`hasToken`),
 * the token fields start empty and are cleared the moment a request succeeds.
 */
export function IdentitiesView({ token }: Props): JSX.Element {
  const [identities, setIdentities] = useState<GitIdentity[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The "new identity" form. The token is cleared after a successful create.
  const [newLogin, setNewLogin] = useState("");
  const [newName, setNewName] = useState("");
  const [newEmail, setNewEmail] = useState("");
  const [newHost, setNewHost] = useState("");
  const [newTokenSecret, setNewTokenSecret] = useState("");
  const [newToken, setNewToken] = useState("");
  // One write-only replacement token per identity, keyed by id; cleared on save.
  const [tokens, setTokens] = useState<Record<string, string>>({});

  const load = useCallback(
    (signal: AbortSignal) => {
      fetchGitIdentities(token, signal)
        .then((list) => {
          if (signal.aborted) return;
          setIdentities(list);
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

  const reload = useCallback(
    (message: string) => {
      setNotice(message);
      const controller = new AbortController();
      load(controller.signal);
    },
    [load],
  );

  const create = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const login = newLogin.trim();
      if (login === "" || newToken === "") return;
      setBusy(true);
      setError(null);
      setNotice(null);
      createGitIdentity(token, {
        login,
        token: newToken,
        ...(newName.trim() === "" ? {} : { name: newName.trim() }),
        ...(newEmail.trim() === "" ? {} : { email: newEmail.trim() }),
        ...(newHost.trim() === "" ? {} : { host: newHost.trim() }),
        ...(newTokenSecret.trim() === "" ? {} : { tokenSecret: newTokenSecret.trim() }),
      })
        .then((identity) => {
          // The token leaves the page the moment it is stored.
          setNewLogin("");
          setNewName("");
          setNewEmail("");
          setNewHost("");
          setNewTokenSecret("");
          setNewToken("");
          setIdentities((current) => [...(current ?? []).filter((entry) => entry.id !== identity.id), identity]);
          reload(`Registered the Git identity ${identity.id} as ${identity.login}. Its token is not shown again.`);
        })
        .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
        .finally(() => setBusy(false));
    },
    [newEmail, newHost, newLogin, newName, newToken, newTokenSecret, reload, token],
  );

  const rotate = useCallback(
    (id: string) => {
      const value = tokens[id] ?? "";
      if (value === "") return;
      setBusy(true);
      setError(null);
      setNotice(null);
      updateGitIdentity(token, id, { token: value })
        .then((identity) => {
          setTokens((current) => ({ ...current, [id]: "" }));
          setIdentities((current) => (current ?? []).map((entry) => (entry.id === id ? identity : entry)));
          reload(`Rotated the token of ${identity.id}; a running Session picks it up on its next tool call.`);
        })
        .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
        .finally(() => setBusy(false));
    },
    [reload, token, tokens],
  );

  const remove = useCallback(
    (id: string) => {
      setBusy(true);
      setError(null);
      setNotice(null);
      deleteGitIdentity(token, id)
        .then(() => {
          setTokens((current) => {
            const next = { ...current };
            delete next[id];
            return next;
          });
          setIdentities((current) => (current ?? []).filter((entry) => entry.id !== id));
          reload(`Deleted the Git identity ${id} and the Secret its token lived in.`);
        })
        .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
        .finally(() => setBusy(false));
    },
    [reload, token],
  );

  return (
    <div className="stack">
      <section className="panel">
        <h2>Git identities</h2>
        <p className="muted">
          A Git identity is a GitHub bot user plus a fine-grained token. The token is stored as a named Secret
          (<code>GH_TOKEN</code> unless the identity names another) and is never returned by the API. A Session
          launched with an identity is granted that Secret, gets a git credential helper and <code>gh</code>
          authentication inside its Containers, and the bundled <code>github</code> skill.
        </p>
      </section>

      <section className="panel">
        <h3>Add an identity</h3>
        <form className="launch-form" onSubmit={create}>
          <label htmlFor="new-identity-login">GitHub login (the bot user)</label>
          <input
            id="new-identity-login"
            data-testid="new-identity-login"
            name="identityLogin"
            autoComplete="off"
            spellCheck={false}
            placeholder="pat-a-mat-bot"
            value={newLogin}
            onChange={(event) => setNewLogin(event.target.value)}
          />
          <label htmlFor="new-identity-name">Commit name (optional)</label>
          <input
            id="new-identity-name"
            data-testid="new-identity-name"
            name="identityName"
            autoComplete="off"
            spellCheck={false}
            placeholder="the login"
            value={newName}
            onChange={(event) => setNewName(event.target.value)}
          />
          <label htmlFor="new-identity-email">Commit email (optional)</label>
          <input
            id="new-identity-email"
            data-testid="new-identity-email"
            name="identityEmail"
            autoComplete="off"
            spellCheck={false}
            placeholder="<login>@users.noreply.github.com"
            value={newEmail}
            onChange={(event) => setNewEmail(event.target.value)}
          />
          <label htmlFor="new-identity-host">Host (optional)</label>
          <input
            id="new-identity-host"
            data-testid="new-identity-host"
            name="identityHost"
            autoComplete="off"
            spellCheck={false}
            placeholder="github.com"
            value={newHost}
            onChange={(event) => setNewHost(event.target.value)}
          />
          <label htmlFor="new-identity-token-secret">Token Secret name (optional)</label>
          <input
            id="new-identity-token-secret"
            data-testid="new-identity-token-secret"
            name="identityTokenSecret"
            autoComplete="off"
            spellCheck={false}
            placeholder="GH_TOKEN"
            value={newTokenSecret}
            onChange={(event) => setNewTokenSecret(event.target.value)}
          />
          <label htmlFor="new-identity-token">Fine-grained token (write-only)</label>
          <input
            id="new-identity-token"
            data-testid="new-identity-token"
            name="identityToken"
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder="github_pat_…"
            value={newToken}
            onChange={(event) => setNewToken(event.target.value)}
          />
          <button
            type="submit"
            data-testid="create-identity"
            disabled={busy || newLogin.trim() === "" || newToken === ""}
          >
            {busy ? "Saving…" : "Register identity"}
          </button>
        </form>
      </section>

      <section className="panel">
        <h3>Registered identities</h3>
        {error !== null ? (
          <p className="error" role="alert" data-testid="identities-error">
            {error}
          </p>
        ) : null}
        {notice !== null ? (
          <p className="status" data-testid="identities-notice">
            {notice}
          </p>
        ) : null}
        {identities === null ? (
          <p className="status">Loading…</p>
        ) : identities.length === 0 ? (
          <p className="muted" data-testid="identities-empty">
            No Git identities yet.
          </p>
        ) : (
          <ul className="secret-list">
            {identities.map((identity) => (
              <li key={identity.id} data-testid="identity" data-identity-id={identity.id}>
                <div className="secret-head">
                  <strong data-testid="identity-id">{identity.id}</strong>{" "}
                  <span className="muted">
                    <span data-testid="identity-login">{identity.login}</span> · commits as{" "}
                    <span data-testid="identity-commit">{`${identity.name} <${identity.email}>`}</span> · host{" "}
                    <span data-testid="identity-host-name">{identity.host}</span> · token in{" "}
                    <code data-testid="identity-token-secret-name">{identity.tokenSecret}</code>{" "}
                    <span data-testid="identity-has-token" data-has-token={identity.hasToken ? "yes" : "no"}>
                      {identity.hasToken ? "(stored)" : "(missing)"}
                    </span>
                    {identity.updatedAt === "" ? "" : ` · ${timeLabel(identity.updatedAt)}`}
                  </span>
                </div>
                <div className="secret-row">
                  <input
                    aria-label={`New token for ${identity.id}`}
                    data-testid="identity-replace-token"
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="rotate the token"
                    value={tokens[identity.id] ?? ""}
                    onChange={(event) => setTokens((current) => ({ ...current, [identity.id]: event.target.value }))}
                  />
                  <button
                    type="button"
                    data-testid="rotate-identity-token"
                    disabled={busy || (tokens[identity.id] ?? "") === ""}
                    onClick={() => rotate(identity.id)}
                  >
                    Rotate token
                  </button>
                  <button
                    type="button"
                    className="danger"
                    data-testid="delete-identity"
                    disabled={busy}
                    onClick={() => remove(identity.id)}
                  >
                    Delete
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
