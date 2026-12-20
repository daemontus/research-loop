import { useCallback, useEffect, useState, type FormEvent, type JSX } from "react";

import {
  createSecret,
  deleteSecret,
  fetchSecrets,
  setSecretValue,
  type Secret,
} from "../api.ts";
import { timeLabel } from "../format.ts";

interface Props {
  token: string;
}

/**
 * The Secrets page: the named Secrets the Operator stores, and the warning
 * that an Agent granted one can read it.
 *
 * **Values are write-only.** The API never returns a value — there is no mask
 * either — so no page can show one: the value fields start empty, are cleared
 * the moment the request succeeds, and nothing but the name, the environment
 * variable and the timestamps is ever rendered.
 */
export function SecretsView({ token }: Props): JSX.Element {
  const [secrets, setSecrets] = useState<Secret[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The "new Secret" form: name and value. The value is cleared after saving.
  const [newName, setNewName] = useState("");
  const [newValue, setNewValue] = useState("");
  // One write-only replacement value per Secret, keyed by name; cleared on save.
  const [drafts, setDrafts] = useState<Record<string, string>>({});

  const load = useCallback(
    (signal: AbortSignal) => {
      fetchSecrets(token, signal)
        .then((list) => {
          if (signal.aborted) return;
          setSecrets(list);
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
      const name = newName.trim();
      if (name === "" || newValue === "") return;
      setBusy(true);
      setError(null);
      setNotice(null);
      createSecret(token, name, newValue)
        .then((secret) => {
          // The value is gone from the page the moment it is stored.
          setNewName("");
          setNewValue("");
          setSecrets((current) => [...(current ?? []).filter((entry) => entry.name !== secret.name), secret]);
          reload(`Stored ${secret.name}. Its value is not shown again.`);
        })
        .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
        .finally(() => setBusy(false));
    },
    [newName, newValue, reload, token],
  );

  const replaceValue = useCallback(
    (name: string) => {
      const value = drafts[name] ?? "";
      if (value === "") return;
      setBusy(true);
      setError(null);
      setNotice(null);
      setSecretValue(token, name, value)
        .then((secret) => {
          setDrafts((current) => ({ ...current, [name]: "" }));
          setSecrets((current) => (current ?? []).map((entry) => (entry.name === name ? secret : entry)));
          reload(`Replaced the value of ${name}.`);
        })
        .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
        .finally(() => setBusy(false));
    },
    [drafts, reload, token],
  );

  const remove = useCallback(
    (name: string) => {
      setBusy(true);
      setError(null);
      setNotice(null);
      deleteSecret(token, name)
        .then(() => {
          setDrafts((current) => {
            const next = { ...current };
            delete next[name];
            return next;
          });
          setSecrets((current) => (current ?? []).filter((entry) => entry.name !== name));
          reload(`Deleted ${name}. A Session that was granted it gets no value for it any more.`);
        })
        .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
        .finally(() => setBusy(false));
    },
    [reload, token],
  );

  return (
    <div className="stack">
      <section className="panel">
        <h2>Secrets</h2>
        <p className="warning" data-testid="secrets-warning" role="note">
          An Agent granted a Secret can read its value: it can print it, copy it into the Sandbox or send it
          anywhere the Container can reach. Grant a Session only what it needs, and use credentials you can
          rotate and cap (a per-service key with a spend or scope limit, not a password that unlocks everything).
        </p>
        <p className="muted">
          A Secret is stored once, in the owner-only secrets file on this machine. Its name is the environment
          variable it is injected as into the tool execs of a Session that was granted it; its value is never
          returned by the API, never written to the database, and is redacted from all tool output.
        </p>
      </section>

      <section className="panel">
        <h3>Add a Secret</h3>
        <form className="launch-form" onSubmit={create}>
          <label htmlFor="new-secret-name">Name (also the environment variable)</label>
          <input
            id="new-secret-name"
            data-testid="new-secret-name"
            name="secretName"
            autoComplete="off"
            spellCheck={false}
            placeholder="OPENALEX_KEY"
            value={newName}
            onChange={(event) => setNewName(event.target.value)}
          />
          <label htmlFor="new-secret-value">Value (write-only)</label>
          <input
            id="new-secret-value"
            data-testid="new-secret-value"
            name="secretValue"
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder="at least 8 characters"
            value={newValue}
            onChange={(event) => setNewValue(event.target.value)}
          />
          <button type="submit" data-testid="create-secret" disabled={busy || newName.trim() === "" || newValue === ""}>
            {busy ? "Saving…" : "Store Secret"}
          </button>
        </form>
      </section>

      <section className="panel">
        <h3>Stored Secrets</h3>
        {error !== null ? (
          <p className="error" role="alert" data-testid="secrets-error">
            {error}
          </p>
        ) : null}
        {notice !== null ? (
          <p className="status" data-testid="secrets-notice">
            {notice}
          </p>
        ) : null}
        {secrets === null ? (
          <p className="status">Loading…</p>
        ) : secrets.length === 0 ? (
          <p className="muted" data-testid="secrets-empty">
            No Secrets stored yet.
          </p>
        ) : (
          <ul className="secret-list">
            {secrets.map((secret) => (
              <li key={secret.name} data-testid="secret" data-secret-name={secret.name}>
                <div className="secret-head">
                  <strong data-testid="secret-name">{secret.name}</strong>{" "}
                  <span className="muted">
                    injected as <code data-testid="secret-variable">{secret.envVar}</code>
                    {secret.updatedAt === null ? "" : ` · set ${timeLabel(secret.updatedAt)}`}
                  </span>
                </div>
                <div className="secret-row">
                  <input
                    aria-label={`New value for ${secret.name}`}
                    data-testid="secret-replace-value"
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="replace the value"
                    value={drafts[secret.name] ?? ""}
                    onChange={(event) =>
                      setDrafts((current) => ({ ...current, [secret.name]: event.target.value }))
                    }
                  />
                  <button
                    type="button"
                    data-testid="save-secret-value"
                    disabled={busy || (drafts[secret.name] ?? "") === ""}
                    onClick={() => replaceValue(secret.name)}
                  >
                    Replace value
                  </button>
                  <button
                    type="button"
                    className="danger"
                    data-testid="delete-secret"
                    disabled={busy}
                    onClick={() => remove(secret.name)}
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
