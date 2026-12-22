import { useCallback, useEffect, useRef, useState, type FormEvent, type JSX } from "react";

import {
  buildEnvironment,
  checkPodman,
  completeSetup,
  createProvider,
  fetchCatalog,
  fetchEnvironments,
  fetchSetup,
  type CatalogProviderSummary,
  type Environment,
  type PodmanCheckReport,
  type SetupStatus,
} from "../api.ts";

interface Props {
  token: string;
  /** Leave the wizard: to the overview after finishing or skipping. */
  onDone: () => void;
}

/**
 * The first-run setup flow (ticket 17).
 *
 * A fresh data directory has nothing configured, so the Dashboard lands here
 * instead of on the overview. The four steps are the things a Factory needs:
 *
 * 1. **Podman** — the check runs on the daemon's host and lists every failure
 *    with what to do about it. A failure does not block anything: the Operator
 *    can retry the check and can finish or skip setup anyway (the outcome is
 *    recorded with the completion).
 * 2. **The first Provider** — a catalog Provider with its API key. The key is
 *    write-only: the answer carries `hasKey` and the masked key only.
 * 3. **The first Environment** — the built-in `default` Environment is built
 *    here (the build's log streams into the page). Any other Environment the
 *    Operator made on the Environments page counts too.
 * 4. **A Git identity** (optional) — a GitHub bot account and its fine-grained
 *    token, stored as a Secret, made on the Identities page (ticket 30). The
 *    step is done when at least one identity exists; it never holds the flow
 *    back, so the panel only points at that page.
 *
 * Finishing or skipping posts `POST /api/setup/complete`, which stores the
 * completion, and then goes to the overview.
 */
export function SetupView({ token, onDone }: Props): JSX.Element {
  const [status, setStatus] = useState<SetupStatus | null>(null);
  const [podman, setPodman] = useState<PodmanCheckReport | null>(null);
  const [catalog, setCatalog] = useState<CatalogProviderSummary[]>([]);
  const [environments, setEnvironments] = useState<Environment[]>([]);
  const [providerId, setProviderId] = useState<string>("");
  const [apiKey, setApiKey] = useState<string>("");
  const [providerNotice, setProviderNotice] = useState<string | null>(null);
  const [providerError, setProviderError] = useState<string | null>(null);
  const [buildLog, setBuildLog] = useState<string>("");
  const [buildNotice, setBuildNotice] = useState<string | null>(null);
  const [buildError, setBuildError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [building, setBuilding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);

  const load = useCallback(
    (signal?: AbortSignal) => {
      fetchSetup(token, signal)
        .then((result) => {
          if (signal?.aborted === true) return;
          setStatus(result);
          setPodman(result.podman);
        })
        .catch((cause: unknown) => {
          if (signal?.aborted === true) return;
          setError(cause instanceof Error ? cause.message : String(cause));
        });
      fetchCatalog(token, signal)
        .then((list) => {
          if (signal?.aborted === true) return;
          setCatalog(list);
        })
        .catch(() => {
          // A catalog that cannot be read leaves the Provider step for the Providers page.
        });
      fetchEnvironments(token, signal)
        .then((list) => {
          if (signal?.aborted === true) return;
          setEnvironments(list);
        })
        .catch(() => {
          // the Environment step stays empty and says so
        });
    },
    [token],
  );

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const controller = new AbortController();
    load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const stepOf = useCallback(
    (id: string) => status?.steps.find((step) => step.id === id),
    [status],
  );

  /** Retry the Podman check without recomputing the rest. */
  const retryPodman = useCallback(() => {
    setBusy(true);
    void checkPodman(token)
      .then((report) => {
        setPodman(report);
        setError(null);
      })
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setBusy(false));
  }, [token]);

  /** Add the first Provider: a catalog Provider with its API key. */
  const addProvider = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const id = providerId.trim();
      if (id === "") return;
      setBusy(true);
      setProviderError(null);
      setProviderNotice(null);
      void createProvider(token, { kind: "catalog", id, apiKey })
        .then((provider) => {
          setApiKey("");
          setProviderNotice(
            `Added ${provider.name}. Its key is stored in the secrets file and shown masked (${provider.keyMask ?? "—"}).`,
          );
          load();
        })
        .catch((cause: unknown) => setProviderError(cause instanceof Error ? cause.message : String(cause)))
        .finally(() => setBusy(false));
    },
    [apiKey, load, providerId, token],
  );

  /** The Environment this step builds: the built-in `default` when it is there, else the first one. */
  const target = environments.find((environment) => environment.id === "default") ?? environments[0] ?? null;

  /** Build the Environment, streaming its build log into the page. */
  const build = useCallback(() => {
    if (target === null) return;
    setBuilding(true);
    setBuildError(null);
    setBuildNotice(null);
    setBuildLog("");
    void buildEnvironment(token, target.id, {
      onLog: (chunk) => setBuildLog((current) => current + chunk),
    })
      .then(() => {
        setBuildNotice(`Built ${target.name}. Sessions can now run in it.`);
        load();
      })
      .catch((cause: unknown) => setBuildError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setBuilding(false));
  }, [load, target, token]);

  /** Finish (or skip) the setup flow and go to the overview. */
  const finish = useCallback(
    (skipped: boolean) => {
      setBusy(true);
      void completeSetup(token, { skipped })
        .then(() => {
          setError(null);
          onDone();
        })
        .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
        .finally(() => setBusy(false));
    },
    [onDone, token],
  );

  const podmanReport = podman ?? status?.podman ?? null;
  const podmanFailed = podmanReport !== null && !podmanReport.ok;
  const failedChecks = podmanReport === null ? [] : podmanReport.checks.filter((check) => !check.ok);
  const providerDone = stepOf("provider")?.done === true;
  const environmentDone = stepOf("environment")?.done === true;
  const identityStep = stepOf("git-identity");
  const identityDone = identityStep?.done === true;
  const unconfigured = catalog.filter((entry) => !entry.configured);

  return (
    <div className="stack" data-testid="setup-wizard" data-needed={status?.needed === true ? "true" : "false"}>
      <section className="panel">
        <h2>First-run setup</h2>
        <p className="muted">
          This Factory has nothing configured yet. These are the four things a Session needs; each one can also be
          done later from the Providers, Environments and Settings pages.
        </p>

        <ol className="setup-steps">
          {(status?.steps ?? []).map((step) => (
            <li
              key={step.id}
              data-testid="setup-step"
              data-step-id={step.id}
              data-done={step.done ? "true" : "false"}
              data-optional={step.optional ? "true" : "false"}
            >
              <strong data-testid="setup-step-title">{step.title}</strong>{" "}
              <span className="badge" data-testid="setup-step-status">
                {step.done ? "done" : step.optional ? "optional" : "to do"}
              </span>
              <div className="muted" data-testid="setup-step-detail">
                {step.detail}
              </div>
            </li>
          ))}
        </ol>
      </section>

      <section className="panel" data-testid="setup-podman" data-ok={podmanReport?.ok === true ? "true" : "false"}>
        <h3>Podman</h3>
        <p className="muted">
          Every Agent&apos;s tools run in a rootless Podman Container, and each Sandbox Overlay is mounted with
          fuse-overlayfs.
        </p>
        {podmanReport === null ? (
          <p className="status">Checking Podman…</p>
        ) : (
          <>
            <p className="status" data-testid="setup-podman-summary">
              {podmanReport.ok
                ? `Podman ${podmanReport.version ?? "(unknown version)"} is ready (${podmanReport.binary}).`
                : `${failedChecks.length} Podman check${failedChecks.length === 1 ? "" : "s"} failed (${podmanReport.binary}). Fix what is listed below, or finish setup anyway and come back later.`}
            </p>
            <ul className="setup-checks">
              {podmanReport.checks.map((check) => (
                <li key={check.name} data-testid="setup-podman-check" data-check-name={check.name} data-ok={check.ok ? "true" : "false"}>
                  <strong>{check.name}</strong>{" "}
                  <span className="badge">{check.ok ? "ok" : "failed"}</span>
                  <div className="muted" data-testid="setup-podman-check-detail">
                    {check.detail}
                  </div>
                  {check.ok ? null : (
                    <div className="error" data-testid="setup-podman-check-remediation">
                      {check.remediation}
                    </div>
                  )}
                </li>
              ))}
            </ul>
            <button type="button" data-testid="setup-podman-retry" disabled={busy} onClick={retryPodman}>
              {busy ? "Checking…" : "Check Podman again"}
            </button>
          </>
        )}
        {podmanFailed ? (
          <p className="error" role="alert" data-testid="setup-podman-error">
            Podman is not ready. You can still finish setup and fix it before the first Session.
          </p>
        ) : null}
      </section>

      <section className="panel" data-testid="setup-provider" data-done={providerDone ? "true" : "false"}>
        <h3>Add the first Provider</h3>
        {providerDone ? (
          <p className="status" data-testid="setup-provider-done">
            A Provider with an API key is configured. Add more, or edit limits and models, on the Providers page.
          </p>
        ) : (
          <form className="launch-form" onSubmit={addProvider}>
            <label htmlFor="setup-provider-id">Provider</label>
            <select
              id="setup-provider-id"
              data-testid="setup-provider-id"
              name="setupProviderId"
              value={providerId}
              onChange={(event) => setProviderId(event.target.value)}
            >
              <option value="">(choose a Provider)</option>
              {unconfigured.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.name} ({entry.modelCount} models)
                </option>
              ))}
            </select>
            <label htmlFor="setup-provider-key">API key (write-only)</label>
            <p className="muted">
              The key is stored in the owner-only secrets file (mode 0600) and never comes back from the API: the page
              only ever shows it masked.
            </p>
            <input
              id="setup-provider-key"
              data-testid="setup-provider-key"
              name="setupProviderKey"
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder="paste the key"
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
            />
            <button type="submit" data-testid="setup-add-provider" disabled={busy || providerId === ""}>
              {busy ? "Adding…" : "Add Provider"}
            </button>
          </form>
        )}
        {providerNotice !== null ? (
          <p className="status" data-testid="setup-provider-notice">
            {providerNotice}
          </p>
        ) : null}
        {providerError !== null ? (
          <p className="error" role="alert" data-testid="setup-provider-error">
            {providerError}
          </p>
        ) : null}
      </section>

      <section className="panel" data-testid="setup-environment" data-done={environmentDone ? "true" : "false"}>
        <h3>Build the first Environment</h3>
        {environmentDone ? (
          <p className="status" data-testid="setup-environment-done">
            An Environment is built: Sessions can run in it.
          </p>
        ) : target === null ? (
          <p className="status" data-testid="setup-environment-empty">
            No Environment to build yet.
          </p>
        ) : (
          <>
            <p className="muted" data-testid="setup-environment-name">
              {target.name}: {target.description}
            </p>
            <button type="button" data-testid="setup-build-environment" disabled={building} onClick={build}>
              {building ? "Building…" : `Build ${target.id}`}
            </button>
          </>
        )}
        {buildLog !== "" ? (
          <pre className="log" data-testid="setup-build-log">
            {buildLog}
          </pre>
        ) : null}
        {buildNotice !== null ? (
          <p className="status" data-testid="setup-build-notice">
            {buildNotice}
          </p>
        ) : null}
        {buildError !== null ? (
          <p className="error" role="alert" data-testid="setup-environment-error">
            {buildError}
          </p>
        ) : null}
      </section>

      <section
        className="panel"
        data-testid="setup-git-identity-step"
        data-done={identityDone ? "true" : "false"}
      >
        <h3>Add a Git identity (optional)</h3>
        <p className="muted" data-testid="setup-git-identity-note">
          {identityStep?.detail ?? "Checking whether a Git identity is stored…"}
        </p>
        <p className="muted">
          <a href="#/identities" data-testid="setup-git-identity-link">
            {identityDone ? "Open the Identities page" : "Go to the Identities page"}
          </a>
        </p>
      </section>

      <section className="panel">
        <button type="button" data-testid="setup-finish" disabled={busy} onClick={() => finish(false)}>
          {busy ? "Finishing…" : "Finish setup"}
        </button>{" "}
        <button type="button" className="link" data-testid="setup-skip" disabled={busy} onClick={() => finish(true)}>
          Skip for now
        </button>
        <p className="muted">
          Finishing marks the setup as done and opens the overview. Skipping does the same without doing the steps:
          the Providers, Environments and Settings pages stay where they are.
        </p>
        {error !== null ? (
          <p className="error" role="alert" data-testid="setup-error">
            {error}
          </p>
        ) : null}
      </section>
    </div>
  );
}
