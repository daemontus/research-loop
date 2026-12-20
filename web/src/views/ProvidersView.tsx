import { useCallback, useEffect, useState, type FormEvent, type JSX } from "react";

import {
  createProvider,
  deleteModelMetadata,
  deleteProvider,
  deleteProviderKey,
  discoverModels,
  fetchCatalog,
  fetchProviders,
  putModelMetadata,
  setProviderKey,
  setProviderLimits,
  type CatalogProviderSummary,
  type ModelMetadata,
  type ModelMetadataPatch,
  type Provider,
} from "../api.ts";

interface Props {
  token: string;
}

/** How a Provider's limits read at a glance. */
function limitsSummary(provider: Provider): string {
  const parts: string[] = [];
  parts.push(provider.limits.concurrency === null ? "no concurrency cap" : `${provider.limits.concurrency} at once`);
  if (provider.limits.requestBudget !== null) {
    parts.push(`${provider.limits.requestBudget.requests} per ${provider.limits.requestBudget.windowMs} ms`);
  }
  const overrides = Object.keys(provider.limits.perModel).length;
  if (overrides > 0) parts.push(`${overrides} per-model override${overrides === 1 ? "" : "s"}`);
  return parts.join(" · ");
}

function numberOrNull(value: string): number | null {
  const trimmed = value.trim();
  if (trimmed === "") return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function levelsOf(value: string): string[] {
  return value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

/** One model's metadata, with the fields the Operator can pin. */
function ModelRow({
  token,
  provider,
  model,
  onChanged,
  onError,
}: {
  token: string;
  provider: Provider;
  model: ModelMetadata;
  onChanged: (provider: Provider) => void;
  onError: (message: string | null) => void;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [contextWindow, setContextWindow] = useState(model.contextWindow === null ? "" : String(model.contextWindow));
  const [maxTokens, setMaxTokens] = useState(model.maxTokens === null ? "" : String(model.maxTokens));
  const [levels, setLevels] = useState(model.reasoningLevels.join(", "));
  const [name, setName] = useState(model.name ?? "");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setContextWindow(model.contextWindow === null ? "" : String(model.contextWindow));
    setMaxTokens(model.maxTokens === null ? "" : String(model.maxTokens));
    setLevels(model.reasoningLevels.join(", "));
    setName(model.name ?? "");
  }, [model]);

  const save = useCallback(() => {
    // Only what the Operator changed is pinned: a field left as it was keeps
    // following discovery.
    const patch: ModelMetadataPatch = {};
    if (name.trim() !== (model.name ?? "")) patch.name = name.trim() === "" ? null : name.trim();
    const window = numberOrNull(contextWindow);
    if (window !== model.contextWindow) patch.contextWindow = window;
    const output = numberOrNull(maxTokens);
    if (output !== model.maxTokens) patch.maxTokens = output;
    const levelList = levelsOf(levels);
    if (levelList.join(",") !== model.reasoningLevels.join(",")) patch.reasoningLevels = levelList;
    if (Object.keys(patch).length === 0) {
      setOpen(false);
      return;
    }
    setBusy(true);
    putModelMetadata(token, provider.id, model.id, patch)
      .then((next) => {
        onChanged(next);
        onError(null);
        setOpen(false);
      })
      .catch((cause: unknown) => onError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setBusy(false));
  }, [contextWindow, levels, maxTokens, model, onChanged, onError, provider.id, token]);

  const remove = useCallback(() => {
    setBusy(true);
    deleteModelMetadata(token, provider.id, model.id)
      .then((next) => {
        onChanged(next);
        onError(null);
      })
      .catch((cause: unknown) => onError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setBusy(false));
  }, [model.id, onChanged, onError, provider.id, token]);

  return (
    <li data-testid="provider-model" data-model-id={model.id}>
      <div className="model-head">
        <code>{model.id}</code>
        {model.name === null ? null : <span className="muted">{model.name}</span>}
        <span className="muted">
          context {model.contextWindow === null ? "unknown" : model.contextWindow} · max output{" "}
          {model.maxTokens === null ? "unknown" : model.maxTokens} · reasoning{" "}
          {model.reasoningLevels.length === 0 ? "none" : model.reasoningLevels.join(", ")}
        </span>
        {model.overrides.length > 0 ? (
          <span className="badge" data-testid="model-pinned">
            pinned: {model.overrides.join(", ")}
          </span>
        ) : null}
        <button type="button" className="link" onClick={() => setOpen((value) => !value)}>
          {open ? "Close" : "Edit"}
        </button>
      </div>
      {open ? (
        <div className="model-edit">
          <label htmlFor={`model-name-${model.id}`}>Name</label>
          <input
            id={`model-name-${model.id}`}
            data-testid="model-name"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
          <label htmlFor={`model-context-${model.id}`}>Context window</label>
          <input
            id={`model-context-${model.id}`}
            data-testid="model-context-window"
            inputMode="numeric"
            placeholder="unknown"
            value={contextWindow}
            onChange={(event) => setContextWindow(event.target.value)}
          />
          <label htmlFor={`model-output-${model.id}`}>Max output tokens</label>
          <input
            id={`model-output-${model.id}`}
            data-testid="model-max-output"
            inputMode="numeric"
            placeholder="unknown"
            value={maxTokens}
            onChange={(event) => setMaxTokens(event.target.value)}
          />
          <label htmlFor={`model-levels-${model.id}`}>Reasoning levels</label>
          <input
            id={`model-levels-${model.id}`}
            data-testid="model-reasoning-levels"
            placeholder="low, medium, high"
            value={levels}
            onChange={(event) => setLevels(event.target.value)}
          />
          <div className="row-actions">
            <button type="button" data-testid="save-model-metadata" disabled={busy} onClick={save}>
              Save model
            </button>
            <button type="button" className="danger" data-testid="delete-model" disabled={busy} onClick={remove}>
              Remove model
            </button>
          </div>
          <p className="muted">An empty field unpins it: the discovered value applies again.</p>
        </div>
      ) : null}
    </li>
  );
}

/** One Provider's key, limits and models. */
function ProviderEditor({
  token,
  provider,
  onChanged,
  onError,
}: {
  token: string;
  provider: Provider;
  onChanged: (provider: Provider) => void;
  onError: (message: string | null) => void;
}): JSX.Element {
  const [key, setKey] = useState("");
  const [concurrency, setConcurrency] = useState(
    provider.limits.concurrency === null ? "" : String(provider.limits.concurrency),
  );
  const [budgetRequests, setBudgetRequests] = useState(
    provider.limits.requestBudget === null ? "" : String(provider.limits.requestBudget.requests),
  );
  const [budgetWindow, setBudgetWindow] = useState(
    provider.limits.requestBudget === null ? "" : String(provider.limits.requestBudget.windowMs),
  );
  const [throttleBase, setThrottleBase] = useState(String(provider.limits.throttle.baseMs));
  const [throttleRetries, setThrottleRetries] = useState(String(provider.limits.throttle.maxRetries));
  const [outageBase, setOutageBase] = useState(String(provider.limits.outage.baseMs));
  const [outageBudget, setOutageBudget] = useState(String(provider.limits.outage.budgetMs));
  const [modelConcurrency, setModelConcurrency] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setConcurrency(provider.limits.concurrency === null ? "" : String(provider.limits.concurrency));
    setBudgetRequests(provider.limits.requestBudget === null ? "" : String(provider.limits.requestBudget.requests));
    setBudgetWindow(provider.limits.requestBudget === null ? "" : String(provider.limits.requestBudget.windowMs));
    setThrottleBase(String(provider.limits.throttle.baseMs));
    setThrottleRetries(String(provider.limits.throttle.maxRetries));
    setOutageBase(String(provider.limits.outage.baseMs));
    setOutageBudget(String(provider.limits.outage.budgetMs));
    setModelConcurrency({});
  }, [provider]);

  const saveKey = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (key.trim() === "") return;
      setBusy(true);
      setProviderKey(token, provider.id, key.trim())
        .then((next) => {
          onChanged(next);
          setKey("");
          onError(null);
        })
        .catch((cause: unknown) => onError(cause instanceof Error ? cause.message : String(cause)))
        .finally(() => setBusy(false));
    },
    [key, onChanged, onError, provider.id, token],
  );

  const removeKey = useCallback(() => {
    setBusy(true);
    deleteProviderKey(token, provider.id)
      .then((next) => {
        onChanged(next);
        onError(null);
      })
      .catch((cause: unknown) => onError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setBusy(false));
  }, [onChanged, onError, provider.id, token]);

  const saveLimits = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const requests = numberOrNull(budgetRequests);
      const windowMs = numberOrNull(budgetWindow);
      const perModel: Record<string, { concurrency: number }> = {};
      for (const [modelId, value] of Object.entries(modelConcurrency)) {
        const parsed = numberOrNull(value);
        if (parsed !== null && parsed > 0) perModel[modelId] = { concurrency: parsed };
      }
      const body: Record<string, unknown> = {
        concurrency: numberOrNull(concurrency),
        requestBudget: requests === null || windowMs === null ? null : { requests, windowMs },
        throttle: {
          ...provider.limits.throttle,
          baseMs: numberOrNull(throttleBase) ?? provider.limits.throttle.baseMs,
          maxRetries: numberOrNull(throttleRetries) ?? provider.limits.throttle.maxRetries,
        },
        outage: {
          ...provider.limits.outage,
          baseMs: numberOrNull(outageBase) ?? provider.limits.outage.baseMs,
          budgetMs: numberOrNull(outageBudget) ?? provider.limits.outage.budgetMs,
        },
        ...(Object.keys(perModel).length === 0 ? {} : { perModel }),
      };
      setBusy(true);
      setProviderLimits(token, provider.id, body)
        .then((next) => {
          onChanged(next);
          onError(null);
        })
        .catch((cause: unknown) => onError(cause instanceof Error ? cause.message : String(cause)))
        .finally(() => setBusy(false));
    },
    [
      budgetRequests,
      budgetWindow,
      concurrency,
      modelConcurrency,
      onChanged,
      onError,
      outageBase,
      outageBudget,
      provider,
      throttleBase,
      throttleRetries,
      token,
    ],
  );

  const discover = useCallback(() => {
    setBusy(true);
    discoverModels(token, provider.id)
      .then((next) => {
        onChanged(next);
        onError(null);
      })
      .catch((cause: unknown) => onError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setBusy(false));
  }, [onChanged, onError, provider.id, token]);

  return (
    <div className="provider-editor" data-testid="provider-editor" data-provider-id={provider.id}>
      <h3>
        {provider.name} <code>{provider.id}</code>
      </h3>
      <p className="muted">
        {provider.kind} Provider
        {provider.baseUrl === null ? null : (
          <>
            {" · "}
            <code>{provider.baseUrl}</code>
          </>
        )}
        {provider.api === null ? null : ` · api ${provider.api}`}
      </p>

      <h4>API key</h4>
      <p className="muted" data-testid="provider-key-state">
        {provider.hasKey ? `API key ${provider.keyMask ?? ""} (kept in the owner-only secrets file)` : "no API key"}
      </p>
      <form className="inline-form" onSubmit={saveKey}>
        <input
          aria-label={`API key for ${provider.id}`}
          data-testid="provider-key-input"
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder={provider.hasKey ? "replace the key" : "paste the key"}
          value={key}
          onChange={(event) => setKey(event.target.value)}
        />
        <button type="submit" data-testid="save-provider-key" disabled={busy || key.trim() === ""}>
          Save key
        </button>
        {provider.hasKey ? (
          <button type="button" className="danger" data-testid="remove-provider-key" disabled={busy} onClick={removeKey}>
            Remove key
          </button>
        ) : null}
      </form>

      <h4>Provider limits</h4>
      <form className="limits-form" onSubmit={saveLimits}>
        <label htmlFor={`concurrency-${provider.id}`}>Concurrent requests (empty = unlimited)</label>
        <input
          id={`concurrency-${provider.id}`}
          data-testid="limits-concurrency"
          inputMode="numeric"
          placeholder="unlimited"
          value={concurrency}
          onChange={(event) => setConcurrency(event.target.value)}
        />
        <label htmlFor={`budget-requests-${provider.id}`}>Request budget: requests per window (ms)</label>
        <div className="inline-form">
          <input
            id={`budget-requests-${provider.id}`}
            data-testid="limits-budget-requests"
            inputMode="numeric"
            placeholder="none"
            value={budgetRequests}
            onChange={(event) => setBudgetRequests(event.target.value)}
          />
          <input
            aria-label="Budget window in milliseconds"
            data-testid="limits-budget-window"
            inputMode="numeric"
            placeholder="window ms"
            value={budgetWindow}
            onChange={(event) => setBudgetWindow(event.target.value)}
          />
        </div>
        <label htmlFor={`throttle-base-${provider.id}`}>Throttle backoff: base ms, retries (429 and usage limits)</label>
        <div className="inline-form">
          <input
            id={`throttle-base-${provider.id}`}
            data-testid="limits-throttle-base"
            inputMode="numeric"
            value={throttleBase}
            onChange={(event) => setThrottleBase(event.target.value)}
          />
          <input
            aria-label="Throttle retries"
            data-testid="limits-throttle-retries"
            inputMode="numeric"
            value={throttleRetries}
            onChange={(event) => setThrottleRetries(event.target.value)}
          />
        </div>
        <label htmlFor={`outage-base-${provider.id}`}>Outage retry: base ms, budget ms (v1&apos;s policy)</label>
        <div className="inline-form">
          <input
            id={`outage-base-${provider.id}`}
            data-testid="limits-outage-base"
            inputMode="numeric"
            value={outageBase}
            onChange={(event) => setOutageBase(event.target.value)}
          />
          <input
            aria-label="Outage retry budget"
            data-testid="limits-outage-budget"
            inputMode="numeric"
            value={outageBudget}
            onChange={(event) => setOutageBudget(event.target.value)}
          />
        </div>
        {provider.models.length === 0 ? null : (
          <>
            <label htmlFor={`per-model-${provider.id}`}>Per-model concurrency override (model id: n)</label>
            <input
              id={`per-model-${provider.id}`}
              data-testid="limits-per-model"
              placeholder="m1: 1"
              value={Object.entries(modelConcurrency)
                .map(([modelId, value]) => `${modelId}: ${value}`)
                .join(", ")}
              onChange={(event) => {
                const next: Record<string, string> = {};
                for (const part of event.target.value.split(",")) {
                  const [modelId, value] = part.split(":");
                  if (modelId !== undefined && value !== undefined && modelId.trim() !== "") {
                    next[modelId.trim()] = value.trim();
                  }
                }
                setModelConcurrency(next);
              }}
            />
          </>
        )}
        <button type="submit" data-testid="save-provider-limits" disabled={busy}>
          Save limits
        </button>
      </form>

      <h4>
        Models ({provider.models.length}){" "}
        {!provider.builtIn && provider.kind === "custom" ? (
          <button type="button" className="link" data-testid="discover-models" disabled={busy} onClick={discover}>
            Ask the endpoint for its models
          </button>
        ) : null}
      </h4>
      {provider.models.length === 0 ? (
        <p className="muted">
          {provider.kind === "faux"
            ? "The faux Provider answers any model id from its script, e.g. faux/m1."
            : "This Provider has no models yet."}
        </p>
      ) : (
        <ul className="model-list">
          {provider.models.slice(0, 40).map((model) => (
            <ModelRow
              key={model.id}
              token={token}
              provider={provider}
              model={model}
              onChanged={onChanged}
              onError={onError}
            />
          ))}
        </ul>
      )}
      {provider.models.length > 40 ? (
        <p className="muted">Showing the first 40 of {provider.models.length} models; the API lists them all.</p>
      ) : null}
    </div>
  );
}

/**
 * The Providers page: add, edit and delete Providers, keep their API keys in
 * the owner-only secrets file, and set Provider limits and model metadata.
 */
export function ProvidersView({ token }: Props): JSX.Element {
  const [providers, setProviders] = useState<Provider[] | null>(null);
  const [catalog, setCatalog] = useState<CatalogProviderSummary[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [kind, setKind] = useState<"catalog" | "custom">("catalog");
  const [catalogId, setCatalogId] = useState("");
  const [customId, setCustomId] = useState("");
  const [customName, setCustomName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [models, setModels] = useState("");
  const [discover, setDiscover] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(
    (signal: AbortSignal) => {
      fetchProviders(token, signal)
        .then((list) => {
          setProviders(list);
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
    fetchCatalog(token, controller.signal)
      .then((list) => {
        setCatalog(list);
        setCatalogId((current) => current || (list[0]?.id ?? ""));
      })
      .catch(() => {
        // The catalog only feeds the add form's choice list.
      });
    return () => controller.abort();
  }, [refresh, token]);

  const replace = useCallback((next: Provider) => {
    setProviders((current) => (current ?? []).map((provider) => (provider.id === next.id ? next : provider)));
  }, []);

  const add = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const id = kind === "catalog" ? catalogId : customId.trim();
      if (id === "") return;
      setBusy(true);
      const body =
        kind === "catalog"
          ? {
              kind: "catalog" as const,
              id,
              ...(apiKey.trim() === "" ? {} : { apiKey: apiKey.trim() }),
            }
          : {
              kind: "custom" as const,
              id,
              ...(customName.trim() === "" ? {} : { name: customName.trim() }),
              baseUrl: baseUrl.trim(),
              ...(models.trim() === ""
                ? {}
                : {
                    models: models
                      .split(",")
                      .map((model) => model.trim())
                      .filter((model) => model !== ""),
                  }),
              ...(discover ? { discoverModels: true } : {}),
              ...(apiKey.trim() === "" ? {} : { apiKey: apiKey.trim() }),
            };
      createProvider(token, body)
        .then((provider) => {
          setProviders((current) => [...(current ?? []).filter((entry) => entry.id !== provider.id), provider]);
          setSelected(provider.id);
          setApiKey("");
          setCustomId("");
          setCustomName("");
          setModels("");
          setDiscover(false);
          setError(null);
        })
        .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
        .finally(() => setBusy(false));
    },
    [apiKey, baseUrl, catalogId, customId, customName, discover, kind, models, token],
  );

  const remove = useCallback(
    (id: string) => {
      setBusy(true);
      deleteProvider(token, id)
        .then(() => {
          setProviders((current) => (current ?? []).filter((provider) => provider.id !== id));
          setSelected((current) => (current === id ? null : current));
          setError(null);
        })
        .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
        .finally(() => setBusy(false));
    },
    [token],
  );

  const current = (providers ?? []).find((provider) => provider.id === selected) ?? null;

  return (
    <div className="stack">
      <section className="panel">
        <h2>Providers</h2>
        {error !== null ? (
          <p className="error" role="alert" data-testid="provider-error">
            {error}
          </p>
        ) : null}
        {providers === null ? (
          <p className="status">Loading…</p>
        ) : (
          <ul className="provider-list">
            {providers.map((provider) => (
              <li key={provider.id} data-testid="provider" data-provider-id={provider.id}>
                <div className="provider-head">
                  <button type="button" className="link" onClick={() => setSelected(provider.id)}>
                    <span className="provider-name" data-testid="provider-name">
                      {provider.name}
                    </span>
                  </button>
                  <span className="badge" data-testid="provider-kind">
                    {provider.kind}
                  </span>
                  <span className="muted" data-testid="provider-key-mask">
                    {provider.hasKey ? provider.keyMask : "no key"}
                  </span>
                </div>
                <div className="muted">
                  <code>{provider.id}</code> · {provider.models.length} models · {limitsSummary(provider)}
                </div>
                <div className="row-actions">
                  <button type="button" className="link" onClick={() => setSelected(provider.id)}>
                    Edit
                  </button>
                  {provider.builtIn ? null : (
                    <button
                      type="button"
                      className="link danger"
                      data-testid="delete-provider"
                      disabled={busy}
                      onClick={() => remove(provider.id)}
                    >
                      Delete
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="panel">
        <h2>Add a Provider</h2>
        <form className="add-provider-form" onSubmit={add}>
          <label htmlFor="provider-kind-select">Kind</label>
          <select
            id="provider-kind-select"
            data-testid="provider-kind-select"
            value={kind}
            onChange={(event) => setKind(event.target.value === "custom" ? "custom" : "catalog")}
          >
            <option value="catalog">catalog (from pi-ai)</option>
            <option value="custom">custom OpenAI-compatible endpoint</option>
          </select>
          {kind === "catalog" ? (
            <>
              <label htmlFor="provider-catalog-id">Provider</label>
              <select
                id="provider-catalog-id"
                data-testid="provider-catalog-id"
                value={catalogId}
                onChange={(event) => setCatalogId(event.target.value)}
              >
                {catalog.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.name} ({entry.modelCount} models{entry.configured ? ", configured" : ""})
                  </option>
                ))}
              </select>
            </>
          ) : (
            <>
              <label htmlFor="provider-custom-id">Id</label>
              <input
                id="provider-custom-id"
                data-testid="provider-custom-id"
                placeholder="local-llama"
                value={customId}
                onChange={(event) => setCustomId(event.target.value)}
              />
              <label htmlFor="provider-custom-name">Name</label>
              <input
                id="provider-custom-name"
                data-testid="provider-custom-name"
                placeholder="local llama"
                value={customName}
                onChange={(event) => setCustomName(event.target.value)}
              />
              <label htmlFor="provider-base-url">Base URL</label>
              <input
                id="provider-base-url"
                data-testid="provider-base-url"
                placeholder="http://127.0.0.1:11434/v1"
                value={baseUrl}
                onChange={(event) => setBaseUrl(event.target.value)}
              />
              <label htmlFor="provider-models">Models (comma separated)</label>
              <input
                id="provider-models"
                data-testid="provider-models"
                placeholder="llama-3.2-3b, qwen2.5-7b"
                value={models}
                onChange={(event) => setModels(event.target.value)}
              />
              <label className="check" htmlFor="provider-discover">
                <input
                  id="provider-discover"
                  data-testid="provider-discover"
                  type="checkbox"
                  checked={discover}
                  onChange={(event) => setDiscover(event.target.checked)}
                />{" "}
                Ask the endpoint for its model list (GET &lt;base URL&gt;/models)
              </label>
            </>
          )}
          <label htmlFor="provider-api-key">API key (kept in the owner-only secrets file)</label>
          <input
            id="provider-api-key"
            data-testid="provider-api-key"
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder="paste the key"
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
          />
          <button type="submit" data-testid="save-provider" disabled={busy}>
            Add Provider
          </button>
        </form>
      </section>

      {current === null ? null : (
        <section className="panel">
          <ProviderEditor token={token} provider={current} onChanged={replace} onError={setError} />
        </section>
      )}
    </div>
  );
}
