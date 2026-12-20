import { useCallback, useEffect, useState, type ChangeEvent, type FormEvent, type JSX } from "react";

import {
  fetchEnvironments,
  fetchProviders,
  fetchSecrets,
  fetchSessions,
  fetchSkills,
  launchSession,
  uploadArchive,
  type Environment,
  type Provider,
  type SandboxSourceSpec,
  type Secret,
  type Session,
  type Skill,
} from "../api.ts";
import { costLabel, sumUsage, tokensLabel } from "../cost.ts";
import { useEventView, type EventClient } from "../events.ts";
import { activeAgentsLabel, progressLabel, statusLabel, timeLabel } from "../format.ts";

/** The four Sandbox sources the launch form offers (ticket 07). */
export type SourceKind = "empty" | "clone" | "host-path" | "archive";

const SOURCE_LABELS: Record<SourceKind, string> = {
  empty: "Empty Sandbox",
  clone: "Git clone (URL and branch)",
  "host-path": "Host path inside an Import root",
  archive: "Uploaded archive (tar)",
};

interface Props {
  token: string;
  /** The page's one WebSocket client; the overview subscribes to the `overview` view. */
  events: EventClient | null;
  /**
   * Open one Session: a one-shot Session goes straight to its Agent's
   * transcript (the Session page is skipped), another Workflow to its page.
   */
  onOpen: (session: Session) => void;
}

/** Put a Session that changed into the list, newest first. */
function upsertSession(current: Session[] | null, next: Session): Session[] {
  if (current === null) return [next];
  const index = current.findIndex((session) => session.id === next.id);
  if (index >= 0) {
    const copy = [...current];
    copy[index] = next;
    return copy;
  }
  return [next, ...current];
}

/**
 * The factory overview (ticket 11): launch a Session, and every Session with
 * its status, rough progress, active Agents, its token usage and estimated
 * cost (ticket 13) and the disk placeholder ticket 14 fills in. It updates
 * live from the `overview` view of the page's one WebSocket — there is no
 * polling — and a Session's cost moves as its requests complete, because the
 * Session event carries its usage totals.
 */
export function SessionsView({ token, events, onOpen }: Props): JSX.Element {
  const [sessions, setSessions] = useState<Session[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [prompt, setPrompt] = useState("");
  const [promptFile, setPromptFile] = useState<string | null>(null);
  const [model, setModel] = useState("");
  const [providers, setProviders] = useState<Provider[]>([]);
  const [providerId, setProviderId] = useState("");
  const [environments, setEnvironments] = useState<Environment[]>([]);
  const [environmentId, setEnvironmentId] = useState("default");
  const [sourceKind, setSourceKind] = useState<SourceKind>("empty");
  const [cloneUrl, setCloneUrl] = useState("");
  const [cloneBranch, setCloneBranch] = useState("");
  const [hostPath, setHostPath] = useState("");
  const [archiveFile, setArchiveFile] = useState<File | null>(null);
  const [secrets, setSecrets] = useState<Secret[]>([]);
  const [granted, setGranted] = useState<string[]>([]);
  const [skills, setSkills] = useState<Skill[]>([]);
  const [chosenSkills, setChosenSkills] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [launchError, setLaunchError] = useState<string | null>(null);

  const refresh = useCallback(
    (signal?: AbortSignal) => {
      fetchSessions(token, signal)
        .then((list) => {
          setSessions(list);
          setError(null);
        })
        .catch((cause: unknown) => {
          if (signal?.aborted === true) return;
          setError(cause instanceof Error ? cause.message : String(cause));
        });
    },
    [token],
  );

  // The initial list comes from REST; after that only the WebSocket's events
  // update it (a reconnect or a dropped burst refetches it).
  useEffect(() => {
    const controller = new AbortController();
    refresh(controller.signal);
    return () => controller.abort();
  }, [refresh]);

  useEventView(
    events,
    { kind: "overview" },
    (event) => {
      if (event.kind !== "session") return;
      setSessions((current) => upsertSession(current, event.session));
      setError(null);
    },
    () => {
      refresh();
    },
  );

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

  // The Secrets the Operator may grant to this Session (ticket 09). A grant is
  // by name; the value never leaves the daemon.
  useEffect(() => {
    const controller = new AbortController();
    fetchSecrets(token, controller.signal)
      .then((list) => {
        if (controller.signal.aborted) return;
        setSecrets(list);
        setGranted((current) => current.filter((name) => list.some((entry) => entry.name === name)));
      })
      .catch(() => {
        // A Session can still be launched without granting anything.
      });
    return () => controller.abort();
  }, [token]);

  /** Tick or untick one Secret for the next launch. */
  const toggleGrant = useCallback((name: string, on: boolean) => {
    setGranted((current) =>
      on ? (current.includes(name) ? current : [...current, name]) : current.filter((entry) => entry !== name),
    );
  }, []);

  // The Skill library, for the launch form's multi-select (ticket 10).
  useEffect(() => {
    const controller = new AbortController();
    fetchSkills(token, controller.signal)
      .then((list) => {
        if (controller.signal.aborted) return;
        setSkills(list);
        setChosenSkills((current) => current.filter((name) => list.some((entry) => entry.name === name)));
      })
      .catch(() => {
        // A Session can still be launched without skills.
      });
    return () => controller.abort();
  }, [token]);

  // The Environments the Operator may launch in; the built-in `default` is the
  // choice until they pick another.
  useEffect(() => {
    const controller = new AbortController();
    fetchEnvironments(token, controller.signal)
      .then((list) => {
        if (controller.signal.aborted) return;
        setEnvironments(list);
        setEnvironmentId((current) => (list.some((entry) => entry.id === current) ? current : (list[0]?.id ?? "default")));
      })
      .catch(() => {
        // Without the list the launch still names the built-in default.
      });
    return () => controller.abort();
  }, [token]);

  const selectedProvider = providers.find((provider) => provider.id === providerId) ?? null;
  // The cost of the Sessions listed here: each Session's usage totals come
  // with the Session record, so the overview needs no second request.
  const totalUsage = sessions === null ? null : sumUsage(sessions.map((session) => session.usage));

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

  /** Reading a prompt file fills the prompt field; the file itself is never sent. */
  const choosePromptFile = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0] ?? null;
    if (file === null) return;
    setPromptFile(file.name);
    void file
      .text()
      .then((text) => {
        setPrompt(text);
        setLaunchError(null);
      })
      .catch((cause: unknown) => {
        setPromptFile(null);
        setLaunchError(cause instanceof Error ? cause.message : String(cause));
      });
  }, []);

  /** Is the chosen source complete enough to launch? */
  const sourceReady =
    sourceKind === "empty" ||
    (sourceKind === "clone" && cloneUrl.trim() !== "") ||
    (sourceKind === "host-path" && hostPath.trim() !== "") ||
    (sourceKind === "archive" && archiveFile !== null);

  const launch = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const trimmedPrompt = prompt.trim();
      const trimmedModel = model.trim();
      if (trimmedPrompt === "" || trimmedModel === "" || !sourceReady) return;
      setBusy(true);
      setLaunchError(null);
      const chosen: SourceKind = sourceKind;
      void (async () => {
        let source: SandboxSourceSpec;
        if (chosen === "clone") {
          source = {
            kind: "clone",
            url: cloneUrl.trim(),
            ...(cloneBranch.trim() === "" ? {} : { branch: cloneBranch.trim() }),
          };
        } else if (chosen === "host-path") {
          source = { kind: "host-path", path: hostPath.trim() };
        } else if (chosen === "archive") {
          if (archiveFile === null) throw new Error("choose an archive file first");
          const upload = await uploadArchive(token, archiveFile);
          source = { kind: "archive", upload: upload.id };
        } else {
          source = { kind: "empty" };
        }
        return await launchSession(token, {
          prompt: trimmedPrompt,
          model: trimmedModel,
          source,
          environment: environmentId,
          ...(granted.length === 0 ? {} : { secrets: granted }),
          ...(chosenSkills.length === 0 ? {} : { skills: chosenSkills }),
        });
      })()
        .then((session) => {
          setPrompt("");
          setPromptFile(null);
          setGranted([]);
          setChosenSkills([]);
          setSessions((current) => [session, ...(current ?? []).filter((item) => item.id !== session.id)]);
          onOpen(session);
        })
        .catch((cause: unknown) => {
          setLaunchError(cause instanceof Error ? cause.message : String(cause));
        })
        .finally(() => setBusy(false));
    },
    [
      archiveFile,
      chosenSkills,
      cloneBranch,
      cloneUrl,
      environmentId,
      granted,
      hostPath,
      model,
      onOpen,
      prompt,
      sourceKind,
      sourceReady,
      token,
    ],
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
            onChange={(event) => {
              setPrompt(event.target.value);
              setPromptFile(null);
            }}
          />
          <label htmlFor="launch-prompt-file">…or load a prompt file</label>
          <input
            id="launch-prompt-file"
            data-testid="launch-prompt-file"
            name="promptFile"
            type="file"
            accept=".txt,.md,text/plain,text/markdown"
            onChange={choosePromptFile}
          />
          {promptFile !== null ? (
            <p className="muted" data-testid="launch-prompt-file-name">
              Loaded the prompt from {promptFile}
            </p>
          ) : null}
          <label htmlFor="launch-source">Sandbox source</label>
          <select
            id="launch-source"
            data-testid="launch-source"
            name="source"
            value={sourceKind}
            onChange={(event) => setSourceKind(event.target.value as SourceKind)}
          >
            {(Object.keys(SOURCE_LABELS) as SourceKind[]).map((kind) => (
              <option key={kind} value={kind}>
                {SOURCE_LABELS[kind]}
              </option>
            ))}
          </select>
          {sourceKind === "clone" ? (
            <>
              <label htmlFor="launch-clone-url">Repository URL or local path</label>
              <input
                id="launch-clone-url"
                data-testid="launch-clone-url"
                name="cloneUrl"
                autoComplete="off"
                spellCheck={false}
                placeholder="https://github.com/you/project.git"
                value={cloneUrl}
                onChange={(event) => setCloneUrl(event.target.value)}
              />
              <label htmlFor="launch-clone-branch">Branch (optional)</label>
              <input
                id="launch-clone-branch"
                data-testid="launch-clone-branch"
                name="cloneBranch"
                autoComplete="off"
                spellCheck={false}
                placeholder="main"
                value={cloneBranch}
                onChange={(event) => setCloneBranch(event.target.value)}
              />
            </>
          ) : null}
          {sourceKind === "host-path" ? (
            <>
              <label htmlFor="launch-host-path">Host path (inside an Import root)</label>
              <input
                id="launch-host-path"
                data-testid="launch-host-path"
                name="hostPath"
                autoComplete="off"
                spellCheck={false}
                placeholder="/home/me/projects/thing"
                value={hostPath}
                onChange={(event) => setHostPath(event.target.value)}
              />
            </>
          ) : null}
          {sourceKind === "archive" ? (
            <>
              <label htmlFor="launch-archive">Archive file (tar or tar.gz)</label>
              <input
                id="launch-archive"
                data-testid="launch-archive"
                name="archive"
                type="file"
                accept=".tar,.tar.gz,.tgz,application/x-tar,application/gzip"
                onChange={(event) => setArchiveFile(event.target.files?.[0] ?? null)}
              />
            </>
          ) : null}
          <label htmlFor="launch-environment">Environment</label>
          <select
            id="launch-environment"
            data-testid="launch-environment"
            name="environment"
            value={environmentId}
            onChange={(event) => setEnvironmentId(event.target.value)}
          >
            {environments.length === 0 ? <option value="default">default</option> : null}
            {environments.map((environment) => (
              <option key={environment.id} value={environment.id}>
                {environment.name} ({environment.id})
                {environment.built ? "" : " — needs build"}
              </option>
            ))}
          </select>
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
          <fieldset className="secret-grants" data-testid="launch-secrets">
            <legend>Secrets to grant</legend>
            {secrets.length === 0 ? (
              <p className="muted" data-testid="launch-secrets-empty">
                No Secrets stored yet. Add one on the Secrets page to grant it to a Session.
              </p>
            ) : (
              <>
                <p className="warning" data-testid="launch-secrets-warning" role="note">
                  <strong>Agents can read every Secret you grant.</strong> A granted Secret is an environment
                  variable in the Agents&apos; tool execs: an Agent can print it, copy it into the Sandbox or
                  send it anywhere. Its literal value is redacted from tool output, but the Agent can still use
                  it. Grant only what this Session needs, and prefer a key you can rotate and cap.
                </p>
                {secrets.map((secret) => (
                  <label key={secret.name} className="secret-grant">
                    <input
                      type="checkbox"
                      data-testid="launch-secret"
                      data-secret-name={secret.name}
                      name="secrets"
                      value={secret.name}
                      checked={granted.includes(secret.name)}
                      onChange={(event) => toggleGrant(secret.name, event.target.checked)}
                    />
                    <code>{secret.name}</code>
                  </label>
                ))}
              </>
            )}
          </fieldset>
          <label htmlFor="launch-skills">Skills installed into /skills</label>
          {skills.length === 0 ? (
            <p className="muted" data-testid="launch-skills-empty">
              No skills in the library yet. Add one on the Skills page to launch with it.
            </p>
          ) : (
            <select
              id="launch-skills"
              data-testid="launch-skills"
              name="skills"
              multiple
              value={chosenSkills}
              size={Math.min(6, Math.max(2, skills.length))}
              onChange={(event) =>
                setChosenSkills(Array.from(event.target.selectedOptions, (option) => option.value))
              }
            >
              {skills.map((skill) => (
                <option key={skill.name} value={skill.name}>
                  {skill.name} — {skill.description}
                </option>
              ))}
            </select>
          )}
          <button type="submit" disabled={busy || prompt.trim() === "" || model.trim() === "" || !sourceReady}>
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
        {totalUsage === null || totalUsage.requests === 0 ? null : (
          <p className="muted" data-testid="sessions-usage-total">
            <span data-testid="sessions-total-tokens">{tokensLabel(totalUsage)}</span> in{" "}
            {totalUsage.requests} {totalUsage.requests === 1 ? "request" : "requests"}
            {" · "}
            <span data-testid="sessions-total-cost">{costLabel(totalUsage).text}</span> estimated cost
            {totalUsage.unpricedRequests > 0
              ? ` (${totalUsage.unpricedRequests} unpriced ${
                  totalUsage.unpricedRequests === 1 ? "request" : "requests"
                } not included)`
              : ""}
          </p>
        )}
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
              <li key={session.id} data-testid="session" data-session-id={session.id} className="session-row">
                <div className="session-row-head">
                  <button
                    type="button"
                    className="link"
                    data-testid="open-session"
                    onClick={() => onOpen(session)}
                  >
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
                </div>
                <dl className="session-row-facts">
                  <dt>Progress</dt>
                  <dd data-testid="session-progress">{progressLabel(session)}</dd>
                  <dt>Active Agents</dt>
                  <dd data-testid="session-active-agents">{activeAgentsLabel(session)}</dd>
                  <dt>Cost</dt>
                  <dd>
                    <span
                      data-testid="session-cost"
                      title="Estimated from the token usage and the model's price"
                    >
                      {costLabel(session.usage).text}
                    </span>{" "}
                    <span className="muted" data-testid="session-tokens">
                      {tokensLabel(session.usage)}
                    </span>
                    {costLabel(session.usage).note === null ? null : (
                      <>
                        {" "}
                        <span className="muted" data-testid="session-cost-note">
                          {costLabel(session.usage).note}
                        </span>
                      </>
                    )}
                  </dd>
                  <dt>Disk</dt>
                  <dd>
                    <span data-testid="session-disk" title="Disk usage arrives with ticket 14">
                      —
                    </span>{" "}
                    <span className="muted">not tracked yet</span>
                  </dd>
                  <dt>Launched</dt>
                  <dd className="muted">
                    {session.id} · {session.model} · {timeLabel(session.createdAt)}
                  </dd>
                </dl>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
