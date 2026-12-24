import { useCallback, useEffect, useRef, useState, type FormEvent, type JSX } from "react";

import {
  buildEnvironment,
  createEnvironment,
  deleteEnvironment,
  errorText,
  fetchDefaultLimits,
  fetchEnvironments,
  updateEnvironment,
  type ContainerLimits,
  type Environment,
} from "../api.ts";
import { timeLabel } from "../format.ts";

interface Props {
  token: string;
}

/** What the editor form holds: the draft of one Environment. */
interface Draft {
  /** The id of the Environment being edited, or null for a new one. */
  id: string | null;
  newId: string;
  name: string;
  dockerfile: string;
  description: string;
  cachePaths: string;
  nestedPodman: boolean;
  /** As typed: empty is the Factory's default, 0 is no limit. */
  limits: Record<keyof ContainerLimits, string>;
}

const LIMIT_FIELDS: ReadonlyArray<{ key: keyof ContainerLimits; label: string }> = [
  { key: "memoryMb", label: "Memory (MiB)" },
  { key: "cpus", label: "CPUs" },
  { key: "pids", label: "Processes and threads" },
];

const EMPTY_DRAFT: Draft = {
  id: null,
  newId: "",
  name: "",
  dockerfile: "FROM debian:stable-slim\n",
  description: "",
  cachePaths: "",
  nestedPodman: false,
  limits: { memoryMb: "", cpus: "", pids: "" },
};

function draftOf(environment: Environment): Draft {
  return {
    id: environment.id,
    newId: environment.id,
    name: environment.name,
    dockerfile: environment.dockerfile,
    description: environment.description,
    cachePaths: environment.cachePaths.join("\n"),
    nestedPodman: environment.nestedPodman,
    limits: {
      memoryMb: String(environment.limits.memoryMb ?? ""),
      cpus: String(environment.limits.cpus ?? ""),
      pids: String(environment.limits.pids ?? ""),
    },
  };
}

function limitsOf(draft: Draft): ContainerLimits {
  const read = (key: keyof ContainerLimits): number | null => {
    const text = draft.limits[key].trim();
    return text === "" ? null : Number(text);
  };
  return { memoryMb: read("memoryMb"), cpus: read("cpus"), pids: read("pids") };
}

function cachePathsOf(draft: Draft): string[] {
  return draft.cachePaths
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/**
 * The Environments page: the Operator creates, edits and deletes Dockerfiles,
 * presses Build and reads the build log as it streams in, and sets the
 * agent-facing description, the Cache paths and the nested-Podman flag.
 */
export function EnvironmentsView({ token }: Props): JSX.Element {
  const [environments, setEnvironments] = useState<Environment[] | null>(null);
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [defaults, setDefaults] = useState<ContainerLimits | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [buildLog, setBuildLog] = useState<string>("");
  const [building, setBuilding] = useState(false);
  const [force, setForce] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    (signal: AbortSignal) => {
      fetchEnvironments(token, signal)
        .then((list) => {
          if (signal.aborted) return;
          setEnvironments(list);
          setError(null);
        })
        .catch((cause: unknown) => {
          if (signal.aborted) return;
          setError(errorText(cause));
        });
    },
    [token],
  );

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal);
    return () => controller.abort();
  }, [load]);

  useEffect(() => {
    const controller = new AbortController();
    // Only the placeholders need it: the list's own request reports a failure.
    fetchDefaultLimits(token, controller.signal).then(setDefaults, () => {});
    return () => controller.abort();
  }, [token]);

  const selected = draft.id === null ? null : (environments ?? []).find((entry) => entry.id === draft.id) ?? null;

  const open = useCallback(
    (environment: Environment) => {
      setDraft(draftOf(environment));
      setError(null);
      setNotice(null);
      setBuildLog(environment.buildLog);
    },
    [],
  );

  const startNew = useCallback(() => {
    setDraft(EMPTY_DRAFT);
    setError(null);
    setNotice(null);
    setBuildLog("");
  }, []);

  // A new Environment opens its form without a draft: the first one is the
  // built-in default, which the Operator can edit (but not delete). Only once,
  // on the first load: clicking "New Environment" clears the draft, and that
  // must leave the new-Environment form open rather than re-opening the first.
  const openedFirst = useRef(false);
  useEffect(() => {
    if (openedFirst.current) return;
    if (environments === null || draft.id !== null || environments.length === 0) return;
    openedFirst.current = true;
    const first = environments.find((entry) => entry.builtIn) ?? environments[0];
    if (first !== undefined) open(first);
  }, [draft.id, environments, open]);

  const save = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      setBusy(true);
      setError(null);
      setNotice(null);
      const change = {
        name: draft.name.trim() === "" ? draft.newId.trim() : draft.name.trim(),
        dockerfile: draft.dockerfile,
        description: draft.description,
        cachePaths: cachePathsOf(draft),
        nestedPodman: draft.nestedPodman,
        limits: limitsOf(draft),
      };
      const request =
        draft.id === null
          ? createEnvironment(token, {
              ...change,
              ...(draft.newId.trim() === "" ? {} : { id: draft.newId.trim() }),
            })
          : updateEnvironment(token, draft.id, change);
      request
        .then((environment) => {
          setDraft(draftOf(environment));
          if (draft.id === null) setBuildLog("");
          setNotice(`Saved ${environment.id}.`);
          const controller = new AbortController();
          load(controller.signal);
        })
        .catch((cause: unknown) => {
          setError(errorText(cause));
        })
        .finally(() => setBusy(false));
    },
    [draft, load, token],
  );

  const remove = useCallback(() => {
    if (draft.id === null) return;
    const id = draft.id;
    setBusy(true);
    setError(null);
    setNotice(null);
    deleteEnvironment(token, id)
      .then(() => {
        setDraft(EMPTY_DRAFT);
        setBuildLog("");
        setNotice(`Deleted ${id}. Its image stays in Podman's store.`);
        const controller = new AbortController();
        load(controller.signal);
      })
      .catch((cause: unknown) => {
        setError(errorText(cause));
      })
      .finally(() => setBusy(false));
  }, [draft.id, load, token]);

  const build = useCallback(() => {
    if (draft.id === null) return;
    const id = draft.id;
    setBuilding(true);
    setError(null);
    setNotice(null);
    setBuildLog("");
    const controller = new AbortController();
    buildEnvironment(token, id, {
      force,
      signal: controller.signal,
      onLog: (chunk) => setBuildLog((current) => current + chunk),
    })
      .then(() => {
        setNotice(`The build of ${id} is done.`);
        const reload = new AbortController();
        load(reload.signal);
      })
      .catch((cause: unknown) => {
        setError(errorText(cause));
      })
      .finally(() => setBuilding(false));
  }, [draft.id, force, load, token]);

  return (
    <div className="stack">
      <section className="panel">
        <h2>Environments</h2>
        <p className="muted">
          An Environment is a Dockerfile the Factory builds, plus what Agents are told about it. Images are tagged by
          the content hash of the Dockerfile.
        </p>
        {environments === null ? (
          <p className="status">Loading…</p>
        ) : (
          <ul className="session-list">
            {environments.map((environment) => (
              <li key={environment.id} data-testid="environment" data-environment-id={environment.id}>
                <button type="button" className="link" onClick={() => open(environment)}>
                  <span className="session-prompt">{environment.name}</span>
                </button>
                <span className="muted">{environment.id}</span>
                <span
                  className={`badge ${environment.built ? "status-completed" : "status-queued"}`}
                  data-testid="environment-built"
                >
                  {environment.built ? "built" : "needs build"}
                </span>
                {environment.nestedPodman ? <span className="badge">nested Podman</span> : null}
                {environment.cachePaths.length > 0 ? (
                  <span className="muted">
                    {environment.cachePaths.length} Cache path{environment.cachePaths.length === 1 ? "" : "s"}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        <button type="button" data-testid="new-environment" onClick={startNew}>
          New Environment
        </button>
      </section>

      <section className="panel">
        <h2>{draft.id === null ? "New Environment" : `Environment ${draft.id}`}</h2>
        <form className="launch-form" onSubmit={save}>
          {draft.id === null ? (
            <>
              <label htmlFor="environment-id">Id</label>
              <input
                id="environment-id"
                data-testid="environment-id"
                name="id"
                autoComplete="off"
                spellCheck={false}
                placeholder="rust"
                value={draft.newId}
                onChange={(event) => setDraft({ ...draft, newId: event.target.value })}
              />
            </>
          ) : null}
          <label htmlFor="environment-name">Name</label>
          <input
            id="environment-name"
            data-testid="environment-name"
            name="name"
            autoComplete="off"
            value={draft.name}
            onChange={(event) => setDraft({ ...draft, name: event.target.value })}
          />
          <label htmlFor="environment-description">Description for Agents</label>
          <p className="muted">This text is injected into the system prompt of every Agent of a Session in it.</p>
          <textarea
            id="environment-description"
            data-testid="environment-description"
            name="description"
            rows={3}
            value={draft.description}
            onChange={(event) => setDraft({ ...draft, description: event.target.value })}
          />
          <label htmlFor="environment-dockerfile">Dockerfile</label>
          <p className="muted">The only requirement is bash and coreutils; harness helpers (rg) are mounted in.</p>
          <textarea
            id="environment-dockerfile"
            data-testid="environment-dockerfile"
            name="dockerfile"
            rows={8}
            spellCheck={false}
            value={draft.dockerfile}
            onChange={(event) => setDraft({ ...draft, dockerfile: event.target.value })}
          />
          <label htmlFor="environment-cache-paths">Cache paths</label>
          <p className="muted">
            One path per line, inside /sandbox (e.g. /sandbox/target). Build output there is never part of the
            Sandbox or a Checkpoint.
          </p>
          <textarea
            id="environment-cache-paths"
            data-testid="environment-cache-paths"
            name="cachePaths"
            rows={3}
            spellCheck={false}
            placeholder="/sandbox/target"
            value={draft.cachePaths}
            onChange={(event) => setDraft({ ...draft, cachePaths: event.target.value })}
          />
          <label htmlFor="environment-nested-podman">
            <input
              id="environment-nested-podman"
              data-testid="environment-nested-podman"
              name="nestedPodman"
              type="checkbox"
              checked={draft.nestedPodman}
              onChange={(event) => setDraft({ ...draft, nestedPodman: event.target.checked })}
            />{" "}
            Nested rootless Podman (off by default)
          </label>
          <fieldset className="secret-grants">
            <legend>Limits of each Container</legend>
            <p className="muted">
              Empty is the default for this host, 0 is no limit. Several Agents run at once, each in its own Container.
            </p>
            {LIMIT_FIELDS.map(({ key, label }) => (
              <div key={key}>
                <label htmlFor={`environment-limit-${key}`}>{label}</label>
                <input
                  id={`environment-limit-${key}`}
                  data-testid={`environment-limit-${key}`}
                  type="number"
                  min={0}
                  step={key === "cpus" ? "any" : 1}
                  placeholder={defaults === null ? "default" : `default: ${defaults[key] ?? "none"}`}
                  value={draft.limits[key]}
                  onChange={(event) => setDraft({ ...draft, limits: { ...draft.limits, [key]: event.target.value } })}
                />
              </div>
            ))}
          </fieldset>
          <button type="submit" data-testid="save-environment" disabled={busy}>
            {busy ? "Saving…" : draft.id === null ? "Create" : "Save"}
          </button>
        </form>
        {notice !== null ? (
          <p className="status" data-testid="environment-notice">
            {notice}
          </p>
        ) : null}
        {error !== null ? (
          <p className="error" role="alert" data-testid="environment-error">
            {error}
          </p>
        ) : null}
        {selected !== null ? (
          <>
            <p className="muted" data-testid="environment-status">
              {selected.built
                ? `Built from the current Dockerfile (${selected.image ?? "no image"}).`
                : `Needs a build: the Dockerfile is ${selected.dockerfileHash}` +
                  (selected.builtHash === null ? " and no image was built yet." : `, the image is ${selected.builtHash}.`)}
            </p>
            <p className="muted" data-testid="environment-image">
              {selected.image ?? "(no image yet)"}
              {selected.builtAt === null ? "" : ` · built ${timeLabel(selected.builtAt)}`}
            </p>
            <div className="toolbar">
              <label htmlFor="environment-build-force">
                <input
                  id="environment-build-force"
                  data-testid="environment-build-force"
                  type="checkbox"
                  checked={force}
                  onChange={(event) => setForce(event.target.checked)}
                />{" "}
                Rebuild even when the Dockerfile did not change
              </label>
              <button type="button" data-testid="build-environment" onClick={build} disabled={building}>
                {building ? "Building…" : "Build"}
              </button>
              {selected.builtIn ? null : (
                <button type="button" data-testid="delete-environment" onClick={remove} disabled={busy}>
                  Delete
                </button>
              )}
            </div>
          </>
        ) : null}
        {buildLog !== "" || building ? (
          <pre className="log" data-testid="environment-build-log">
            {buildLog}
          </pre>
        ) : null}
      </section>
    </div>
  );
}
