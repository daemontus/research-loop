/**
 * Providers: the records the Operator configures, their API keys, their model
 * metadata and their limits.
 *
 * Two kinds of Provider can be added: a **catalog** Provider of pi-ai's model
 * catalog (id, name, API, base URL and model metadata come from the catalog)
 * and a **custom** OpenAI-compatible endpoint (base URL, key and model ids).
 * The built-in **faux** Provider of tests and demos is seeded by the daemon
 * and cannot be created or deleted. Ticket 09's named Secrets and ticket 13's
 * usage records are not here.
 *
 * **Keys** live in the owner-only secrets file (`<data dir>/secrets.json`,
 * mode `0600`), one entry per Provider under `provider/<id>`. A key is never
 * part of an API response: `Provider` carries `hasKey` and `keyMask` (the last
 * four characters of a key of eight characters or more, `••••` otherwise), and
 * no log line ever holds one.
 *
 * **Model metadata** keeps what discovery found apart from what the Operator
 * pinned: an effective field is the override when there is one, the discovered
 * value otherwise. Clearing an override (`null` in the request) hands the
 * field back to discovery.
 *
 * **Limits** are the Provider's, with optional per-model overrides. The
 * semaphores, budget windows and retry bookkeeping live in `limits.ts`, in
 * limiters that outlive a Session so that every Session of the daemon shares
 * them; a limits change takes effect for the next request.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import { streamSimple as openAiCompletionsStreamSimple } from "@earendil-works/pi-ai/api/openai-completions";

import type { FactoryStore, ProviderModelRow, ProviderRow } from "../daemon/store.ts";
import { FactoryError, conflict, notFound } from "../errors.ts";
import type { AgentHooks, LimiterHooks } from "./limits.ts";
import { ProviderLimiters, defaultLimits, fauxLimits, limitedStream } from "./limits.ts";
import { maskKey, providerKeyName, SecretFile } from "../secrets/secrets-file.ts";
import {
  MODEL_METADATA_FIELDS,
  PROVIDER_ID_PATTERN,
  ProviderLimits as ProviderLimitsSchema,
  type CatalogProvider as CatalogProviderBody,
  type CatalogProviderSummary,
  type CreateProviderRequest,
  type DiscoverModelsResponse,
  type LimitOverrides,
  type ModelMetadata,
  type ModelMetadataPatch,
  type ModelPricing,
  type Provider,
  type ProviderKind,
  type ProviderLimits,
  type ProviderLimitsRequest,
  type UpdateProviderRequest,
} from "../schema.ts";
import { Value } from "typebox/value";
import { catalogProvider, catalogProviderIds, catalogModel, catalogPiProvider } from "./catalog.ts";
import { discoverEndpointModels } from "./discovery.ts";

/** The model string of a Provider and a model id: `<provider>/<model>`. */
export function modelString(providerId: string, modelId: string): string {
  return `${providerId}/${modelId}`;
}

/** The discovered half of a model's metadata. */
type DiscoveredFields = Omit<ModelMetadata, "id" | "overrides">;

/** The metadata fields an Operator can pin, with their types. */
function emptyDiscovered(): DiscoveredFields {
  return { name: null, contextWindow: null, maxTokens: null, reasoningLevels: [], cost: null };
}

function parseJson<T>(text: string, fallback: T): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

function discoveredOf(row: ProviderModelRow): DiscoveredFields {
  const raw = parseJson<Partial<DiscoveredFields>>(row.discovered, {});
  return {
    name: typeof raw.name === "string" ? raw.name : null,
    contextWindow: typeof raw.contextWindow === "number" ? raw.contextWindow : null,
    maxTokens: typeof raw.maxTokens === "number" ? raw.maxTokens : null,
    reasoningLevels: Array.isArray(raw.reasoningLevels) ? raw.reasoningLevels.filter((l) => typeof l === "string") : [],
    cost: raw.cost !== null && typeof raw.cost === "object" ? (raw.cost as ModelPricing) : null,
  };
}

function overridesOf(row: ProviderModelRow): Partial<DiscoveredFields> {
  const raw = parseJson<Record<string, unknown>>(row.overrides, {});
  const out: Partial<DiscoveredFields> = {};
  if (typeof raw.name === "string") out.name = raw.name;
  if (typeof raw.contextWindow === "number") out.contextWindow = raw.contextWindow;
  if (typeof raw.maxTokens === "number") out.maxTokens = raw.maxTokens;
  if (Array.isArray(raw.reasoningLevels)) out.reasoningLevels = raw.reasoningLevels.filter((l) => typeof l === "string");
  if (raw.cost !== null && typeof raw.cost === "object") out.cost = raw.cost as ModelPricing;
  return out;
}

/** The effective metadata of one stored model: overrides win, field by field. */
export function metadataOf(row: ProviderModelRow): ModelMetadata {
  const discovered = discoveredOf(row);
  const overrides = overridesOf(row);
  const pinned = MODEL_METADATA_FIELDS.filter((field) => overrides[field] !== undefined);
  return {
    id: row.modelId,
    name: overrides.name ?? discovered.name ?? row.name ?? null,
    contextWindow: overrides.contextWindow ?? discovered.contextWindow,
    maxTokens: overrides.maxTokens ?? discovered.maxTokens,
    reasoningLevels: overrides.reasoningLevels ?? discovered.reasoningLevels,
    cost: overrides.cost ?? discovered.cost,
    overrides: [...pinned],
  };
}

/** A `ModelMetadata` with no pinned fields: what discovery produced. */
function discoveredOnly(metadata: ModelMetadata): DiscoveredFields {
  return {
    name: metadata.name,
    contextWindow: metadata.contextWindow,
    maxTokens: metadata.maxTokens,
    reasoningLevels: metadata.reasoningLevels,
    cost: metadata.cost,
  };
}

/** Provider ids the API paths reserve for themselves. */
const RESERVED_PROVIDER_IDS = new Set(["catalog"]);

function checkProviderId(id: string): void {
  if (RESERVED_PROVIDER_IDS.has(id)) {
    throw new FactoryError(400, "invalid_request", `the Provider id ${JSON.stringify(id)} is reserved by the API`);
  }
  if (!PROVIDER_ID_PATTERN.test(id)) {
    throw new FactoryError(
      400,
      "invalid_request",
      `invalid Provider id ${JSON.stringify(id)}: use lower-case letters, digits and dashes (e.g. \`local-llama\`)`,
    );
  }
}

/** What a Provider needs to resolve one of its models into a request. */
export interface ProviderEndpoint {
  /** The pi-ai model descriptor handed to the Agent loop. */
  model: Model<Api>;
  /** The Provider's own stream function, with the stored key — no limits yet. */
  stream: Parameters<typeof limitedStream>[0]["underlying"];
  /** The Provider's limits as they are now. */
  limits: ProviderLimits;
}

/** Options for the Provider records service. */
export interface ProviderServiceOptions {
  store: FactoryStore;
  /** The owner-only secrets file. */
  secrets: SecretFile;
  /** Where the log goes. Never pass a key here. */
  log?: (line: string) => void;
  /** The delay randomiser of the limiters (tests pass a constant). */
  random?: () => number;
  /** The clock of the limiters. */
  now?: () => number;
  /** The fetch used for discovery; tests point it at a loopback stub. */
  fetch?: typeof globalThis.fetch;
}

export class ProviderService {
  readonly secrets: SecretFile;
  readonly limiters: ProviderLimiters;
  #store: FactoryStore;
  #log: (line: string) => void;
  #fetch: typeof globalThis.fetch | undefined;

  constructor(options: ProviderServiceOptions) {
    this.#store = options.store;
    this.secrets = options.secrets;
    this.#log = options.log ?? (() => {});
    this.#fetch = options.fetch;
    const hooks: LimiterHooks = {
      log: this.#log,
      ...(options.random === undefined ? {} : { random: options.random }),
      ...(options.now === undefined ? {} : { now: options.now }),
    };
    this.limiters = new ProviderLimiters(hooks);
  }

  /**
   * Seed the built-in faux Provider. It is a real record with real limits —
   * an Operator can cap its concurrency or set a budget — but it needs no key
   * and cannot be deleted. Existing limits are left alone.
   */
  ensureBuiltinProviders(): void {
    if (this.#store.getProvider("faux") !== null) return;
    this.#store.createProvider({
      id: "faux",
      kind: "faux",
      name: "Faux (scripted turns for tests and demos)",
      baseUrl: null,
      api: "faux",
      limits: JSON.stringify(fauxLimits()),
    });
    this.#log("provider faux: created the built-in scripted Provider");
  }

  // -- reading ------------------------------------------------------------

  #limitsOf(row: ProviderRow): ProviderLimits {
    const raw = parseJson<Partial<ProviderLimits>>(row.limits, {});
    const base = row.kind === "faux" ? fauxLimits() : defaultLimits();
    return {
      concurrency: raw.concurrency === undefined ? base.concurrency : raw.concurrency,
      requestBudget: raw.requestBudget === undefined ? base.requestBudget : raw.requestBudget,
      throttle: { ...base.throttle, ...(raw.throttle ?? {}) },
      outage: { ...base.outage, ...(raw.outage ?? {}) },
      perModel: raw.perModel ?? {},
    };
  }

  #toProvider(row: ProviderRow): Provider {
    const key = this.#keyOf(row.id);
    return {
      id: row.id,
      name: row.name,
      kind: row.kind as ProviderKind,
      baseUrl: row.baseUrl,
      api: row.api,
      models: this.#store.listProviderModels(row.id).map(metadataOf),
      limits: this.#limitsOf(row),
      hasKey: key !== null,
      keyMask: key === null ? null : maskKey(key),
      builtIn: row.kind === "faux",
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  /** Every Provider, ordered by id. */
  list(): Provider[] {
    return this.#store.listProviders().map((row) => this.#toProvider(row));
  }

  /** One Provider. Throws a 404 `FactoryError` when there is none with that id. */
  get(id: string): Provider {
    return this.#toProvider(this.#require(id));
  }

  #require(id: string): ProviderRow {
    const row = this.#store.getProvider(id);
    if (row === null) throw notFound(`no Provider ${JSON.stringify(id)}`);
    return row;
  }

  /** True when a Provider record exists. */
  has(id: string): boolean {
    return this.#store.getProvider(id) !== null;
  }

  /** The stored API key of a Provider, or null. Never logged, never returned by the API. */
  #keyOf(id: string): string | null {
    return this.secrets.get(providerKeyName(id));
  }

  /** The stored API key of a Provider — for the request path only. */
  keyOf(id: string): string | null {
    return this.#keyOf(id);
  }

  // -- catalog ------------------------------------------------------------

  /** The Providers this build can add from pi-ai's catalog. */
  catalogList(): CatalogProviderSummary[] {
    return catalogProviderIds()
      .map((id) => catalogProvider(id))
      .filter((entry) => entry !== null)
      .map((entry) => ({
        id: entry.id,
        name: entry.name,
        baseUrl: entry.baseUrl,
        modelCount: entry.models.length,
        configured: this.#store.getProvider(entry.id) !== null,
      }));
  }

  /** One catalog Provider with its models' metadata. */
  catalogOne(id: string): CatalogProviderBody {
    const entry = catalogProvider(id);
    if (entry === null) throw notFound(`no catalog Provider ${JSON.stringify(id)}`);
    return { id: entry.id, name: entry.name, baseUrl: entry.baseUrl, models: entry.models };
  }

  // -- writing ------------------------------------------------------------

  async create(request: CreateProviderRequest): Promise<Provider> {
    checkProviderId(request.id);
    if (this.#store.getProvider(request.id) !== null) {
      throw conflict("already_exists", `a Provider with the id ${JSON.stringify(request.id)} already exists`);
    }
    if (request.kind === "catalog") {
      return this.#createCatalog(request);
    }
    return await this.#createCustom(request);
  }

  #createCatalog(request: CreateProviderRequest): Provider {
    const entry = catalogProvider(request.id);
    if (entry === null) {
      throw new FactoryError(
        400,
        "unknown_provider",
        `${JSON.stringify(request.id)} is not a Provider of pi-ai's catalog. ` +
          "`GET /api/providers/catalog` lists the ones this build knows.",
      );
    }
    if (request.baseUrl !== undefined) {
      throw new FactoryError(400, "invalid_request", "a catalog Provider's base URL comes from the catalog");
    }
    if (request.models !== undefined || request.discoverModels === true) {
      throw new FactoryError(
        400,
        "invalid_request",
        "a catalog Provider's models come from the catalog; only a custom Provider takes `models` or `discoverModels`",
      );
    }
    this.#store.createProvider({
      id: request.id,
      kind: "catalog",
      name: request.name ?? entry.name,
      baseUrl: entry.baseUrl,
      api: entry.api,
      limits: JSON.stringify(defaultLimits()),
    });
    for (const model of entry.models) {
      this.#store.upsertProviderModel({
        providerId: request.id,
        modelId: model.id,
        name: model.name,
        discovered: JSON.stringify(discoveredOnly(model)),
        overrides: JSON.stringify({}),
      });
    }
    if (request.apiKey !== undefined) this.secrets.set(providerKeyName(request.id), request.apiKey);
    this.#log(
      `provider ${request.id}: added from the catalog (${entry.models.length} models, ` +
        `${request.apiKey === undefined ? "no API key yet" : `API key ${maskKey(request.apiKey)}`})`,
    );
    return this.get(request.id);
  }

  async #createCustom(request: CreateProviderRequest): Promise<Provider> {
    if (request.baseUrl === undefined) {
      throw new FactoryError(400, "invalid_request", "a custom Provider needs a `baseUrl`");
    }
    const baseUrl = checkBaseUrl(request.baseUrl);
    const typed = request.models ?? [];
    if (typed.length === 0 && request.discoverModels !== true) {
      throw new FactoryError(
        400,
        "invalid_request",
        "a custom Provider needs model ids (`models`) or `discoverModels: true`",
      );
    }
    // Discover before storing anything: a failed discovery leaves no record behind.
    const discovered =
      request.discoverModels === true
        ? await discoverEndpointModels({
            baseUrl,
            apiKey: request.apiKey ?? null,
            ...(this.#fetch === undefined ? {} : { fetch: this.#fetch }),
          })
        : [];
    this.#store.createProvider({
      id: request.id,
      kind: "custom",
      name: request.name ?? request.id,
      baseUrl,
      api: "openai-completions",
      limits: JSON.stringify(defaultLimits()),
    });
    if (request.apiKey !== undefined) this.secrets.set(providerKeyName(request.id), request.apiKey);
    const seen = new Set<string>();
    for (const model of discovered) {
      seen.add(model.id);
      this.#store.upsertProviderModel({
        providerId: request.id,
        modelId: model.id,
        name: model.name,
        discovered: JSON.stringify({
          name: model.name,
          contextWindow: model.contextWindow,
          maxTokens: model.maxTokens,
          reasoningLevels: [],
          cost: null,
        } satisfies DiscoveredFields),
        overrides: JSON.stringify({}),
      });
    }
    for (const modelId of typed) {
      if (seen.has(modelId)) continue;
      seen.add(modelId);
      this.#upsertModel(request.id, modelId, { name: null, contextWindow: null, maxTokens: null, reasoningLevels: [], cost: null });
    }
    this.#log(
      `provider ${request.id}: added a custom endpoint at ${baseUrl} ` +
        `(${seen.size} models${request.apiKey === undefined ? ", no API key yet" : ", API key set"})`,
    );
    return this.get(request.id);
  }

  #upsertModel(providerId: string, modelId: string, discovered: DiscoveredFields): void {
    const existing = this.#store.getProviderModel(providerId, modelId);
    this.#store.upsertProviderModel({
      providerId,
      modelId,
      name: discovered.name,
      discovered: JSON.stringify(discovered),
      overrides: existing === null ? JSON.stringify({}) : existing.overrides,
    });
  }

  /** Rename a Provider, or point a custom one at another base URL. */
  update(id: string, request: UpdateProviderRequest): Provider {
    const row = this.#require(id);
    if (row.kind !== "custom" && request.baseUrl !== undefined) {
      throw new FactoryError(
        400,
        "invalid_request",
        `the base URL of ${row.kind === "faux" ? "the built-in faux Provider" : "a catalog Provider"} is fixed`,
      );
    }
    this.#store.updateProvider(id, {
      ...(request.name === undefined ? {} : { name: request.name }),
      ...(request.baseUrl === undefined ? {} : { baseUrl: checkBaseUrl(request.baseUrl) }),
    });
    return this.get(id);
  }

  /** Delete a Provider: its record, its models and its API key. */
  delete(id: string): void {
    const row = this.#require(id);
    if (row.kind === "faux") {
      throw conflict("invalid_state", "the faux Provider is built in and cannot be deleted");
    }
    this.#store.deleteProvider(id);
    this.secrets.delete(providerKeyName(id));
    this.limiters.remove(id);
    this.#log(`provider ${id}: deleted`);
  }

  /** Set a Provider's API key. The key never comes back out. */
  setKey(id: string, apiKey: string): Provider {
    this.#require(id);
    this.secrets.set(providerKeyName(id), apiKey);
    this.#store.updateProvider(id, {});
    this.#log(`provider ${id}: API key set (${maskKey(apiKey)})`);
    return this.get(id);
  }

  /** Forget a Provider's API key. */
  deleteKey(id: string): Provider {
    this.#require(id);
    this.secrets.delete(providerKeyName(id));
    this.#store.updateProvider(id, {});
    this.#log(`provider ${id}: API key removed`);
    return this.get(id);
  }

  /** Change some limits and keep the rest. `perModel` replaces the whole override map. */
  setLimits(id: string, request: ProviderLimitsRequest): Provider {
    const row = this.#require(id);
    const current = this.#limitsOf(row);
    const next: ProviderLimits = {
      concurrency: request.concurrency === undefined ? current.concurrency : request.concurrency,
      requestBudget: request.requestBudget === undefined ? current.requestBudget : request.requestBudget,
      throttle: request.throttle === undefined ? current.throttle : request.throttle,
      outage: request.outage === undefined ? current.outage : request.outage,
      perModel: request.perModel === undefined ? current.perModel : cleanPerModel(request.perModel),
    };
    if (!Value.Check(ProviderLimitsSchema, next)) {
      throw new FactoryError(400, "invalid_request", "the limits do not match the ProviderLimits schema");
    }
    this.#store.updateProvider(id, { limits: JSON.stringify(next) });
    this.#log(`provider ${id}: Provider limits updated`);
    return this.get(id);
  }

  /**
   * Add a model to a Provider, or pin metadata fields of one that is there.
   * `null` clears a pin and hands the field back to discovery.
   */
  putModel(id: string, modelId: string, patch: ModelMetadataPatch): Provider {
    const row = this.#require(id);
    const existing = this.#store.getProviderModel(id, modelId);
    if (existing === null) {
      const discovered = emptyDiscovered();
      const overrides: Record<string, unknown> = {};
      applyPatch(overrides, {}, patch);
      this.#store.upsertProviderModel({
        providerId: id,
        modelId,
        name: patch.name ?? null,
        discovered: JSON.stringify(discovered),
        overrides: JSON.stringify(overrides),
      });
      this.#log(`provider ${id}: model ${modelId} added`);
      return this.get(id);
    }
    const discovered = discoveredOf(existing);
    const overrides = overridesOf(existing);
    applyPatch(overrides, discovered, patch);
    this.#store.upsertProviderModel({
      providerId: id,
      modelId,
      name: existing.name,
      discovered: existing.discovered,
      overrides: JSON.stringify(overrides),
    });
    this.#log(`provider ${row.id}: model ${modelId} metadata updated`);
    return this.get(id);
  }

  /** Drop a model from a Provider. */
  deleteModel(id: string, modelId: string): Provider {
    this.#require(id);
    if (!this.#store.deleteProviderModel(id, modelId)) {
      throw notFound(`the Provider ${JSON.stringify(id)} has no model ${JSON.stringify(modelId)}`);
    }
    this.#log(`provider ${id}: model ${modelId} removed`);
    return this.get(id);
  }

  /** Ask a custom endpoint for its model list and record what it says. */
  async discover(id: string): Promise<DiscoverModelsResponse> {
    const row = this.#require(id);
    if (row.kind !== "custom" || row.baseUrl === null) {
      throw new FactoryError(
        400,
        "invalid_request",
        `the ${row.kind} Provider ${JSON.stringify(id)} has no endpoint to ask for a model list`,
      );
    }
    const discovered = await discoverEndpointModels({
      baseUrl: row.baseUrl,
      apiKey: this.#keyOf(id),
      ...(this.#fetch === undefined ? {} : { fetch: this.#fetch }),
    });
    const listed = new Set<string>();
    for (const model of discovered) {
      listed.add(model.id);
      const existing = this.#store.getProviderModel(id, model.id);
      const previous = existing === null ? emptyDiscovered() : discoveredOf(existing);
      this.#store.upsertProviderModel({
        providerId: id,
        modelId: model.id,
        name: model.name ?? previous.name,
        discovered: JSON.stringify({
          name: model.name ?? previous.name,
          contextWindow: model.contextWindow ?? previous.contextWindow,
          maxTokens: model.maxTokens ?? previous.maxTokens,
          reasoningLevels: previous.reasoningLevels,
          cost: previous.cost,
        } satisfies DiscoveredFields),
        overrides: existing === null ? JSON.stringify({}) : existing.overrides,
      });
    }
    const kept = this.#store.listProviderModels(id).filter((model) => !listed.has(model.modelId)).length;
    this.#log(`provider ${id}: discovered ${listed.size} models (${kept} kept from before)`);
    return { provider: this.get(id), discovered: discovered.map((model) => model.id), kept };
  }

  // -- model resolution ---------------------------------------------------

  /**
   * Everything needed to call one model of one Provider: the pi-ai model, the
   * Provider's own stream function (with the stored key) and the limits.
   *
   * A Provider that is not configured — no record, or no API key — is refused
   * here with a clear error before any request is made, so a missing key can
   * never turn into an attempt to call an endpoint without one.
   */
  endpoint(providerId: string, modelId: string): ProviderEndpoint {
    const row = this.#store.getProvider(providerId);
    if (row === null) {
      const knownCatalog = catalogProvider(providerId) !== null;
      throw new FactoryError(
        400,
        "provider_not_configured",
        knownCatalog
          ? `Provider ${JSON.stringify(providerId)} is not configured: add it with \`POST /api/providers\` ` +
              "(`{\"kind\":\"catalog\",\"id\":\"" + providerId + "\",\"apiKey\":\"…\"}`) and give it an API key"
          : `no Provider ${JSON.stringify(providerId)} is configured: \`GET /api/providers\` lists the ones that are, ` +
              "`GET /api/providers/catalog` the ones this build can add",
      );
    }
    const stored = this.#store.getProviderModel(providerId, modelId);
    if (stored === null) {
      const models = this.#store.listProviderModels(providerId).map((model) => model.modelId);
      const preview = models.slice(0, 6).join(", ");
      throw new FactoryError(
        400,
        "unsupported_model",
        `the Provider ${JSON.stringify(providerId)} has no model ${JSON.stringify(modelId)}; it has: ` +
          `${preview === "" ? "(none)" : `${preview}${models.length > 6 ? ", …" : ""}`}`,
      );
    }
    const key = this.#keyOf(providerId);
    if (row.kind !== "faux" && key === null) {
      throw new FactoryError(
        400,
        "provider_not_configured",
        `Provider ${JSON.stringify(providerId)} has no API key: set one with ` +
          `\`PUT /api/providers/${providerId}/key\``,
      );
    }
    const metadata = metadataOf(stored);
    const limits = this.#limitsOf(row);
    if (row.kind === "catalog") {
      const model = catalogModel(providerId, modelId);
      const provider = catalogPiProvider(providerId);
      if (model === null || provider === null) {
        throw new FactoryError(
          400,
          "unsupported_model",
          `pi-ai's catalog no longer carries ${modelString(providerId, modelId)}`,
        );
      }
      const applied = withMetadata(model, metadata);
      return {
        model: applied,
        stream: (requested, context, options) =>
          provider.streamSimple(requested, context, { ...options, apiKey: key ?? undefined }),
        limits,
      };
    }
    if (row.kind === "faux") {
      throw new FactoryError(400, "unsupported_model", "the faux Provider is resolved by the faux model resolver");
    }
    if (row.baseUrl === null) {
      throw new FactoryError(
        400,
        "provider_not_configured",
        `the custom Provider ${JSON.stringify(providerId)} has no base URL`,
      );
    }
    const model = customModel(providerId, row.baseUrl, metadata);
    return {
      model,
      stream: (requested, context, options) =>
        openAiCompletionsStreamSimple(requested as Model<"openai-completions">, context, {
          ...options,
          ...conversationHeader(row.baseUrl, options?.sessionId),
          apiKey: key ?? undefined,
        }),
      limits,
    };
  }

  /**
   * The price of one model as it stands now — the Operator's pin when they
   * pinned one, otherwise the price discovery recorded (the catalog's) — or
   * null when the model has no price. Ticket 13 reads it when a request is
   * recorded, so the row keeps the price that applied then.
   */
  modelPrice(providerId: string, modelId: string): ModelPricing | null {
    const stored = this.#store.getProviderModel(providerId, modelId);
    if (stored === null) return null;
    return metadataOf(stored).cost;
  }

  /**
   * The Operator's metadata for one model as it stands now (the pins over
   * whatever discovery recorded), or null when the Provider has no such model
   * row. The faux Provider has no `endpoint()` (its model comes from pi-ai's
   * faux provider), so this is how `resolveModel` reads the `contextWindow`
   * and `maxTokens` an Operator pinned for a faux model — which is what a test
   * uses to make a Session cross its compaction threshold.
   */
  modelMetadata(providerId: string, modelId: string): ModelMetadata | null {
    const stored = this.#store.getProviderModel(providerId, modelId);
    if (stored === null) return null;
    return metadataOf(stored);
  }

  /** The limiter of one Provider, or null when there is no such record. */
  limiterFor(providerId: string): ReturnType<ProviderLimiters["for"]> | null {
    const row = this.#store.getProvider(providerId);
    if (row === null) return null;
    return this.limiters.for(providerId, this.#limitsOf(row));
  }

  /** The limits record of one Provider, or the defaults when there is no record. */
  limitsOf(providerId: string): ProviderLimits | null {
    const row = this.#store.getProvider(providerId);
    return row === null ? null : this.#limitsOf(row);
  }
}

/** Strip an empty override so "no override" and "empty override" mean the same thing. */
function cleanPerModel(perModel: Record<string, LimitOverrides>): Record<string, LimitOverrides> {
  const out: Record<string, LimitOverrides> = {};
  for (const [modelId, override] of Object.entries(perModel)) {
    const cleaned: LimitOverrides = {};
    if (override.concurrency !== undefined) cleaned.concurrency = override.concurrency;
    if (override.requestBudget !== undefined) cleaned.requestBudget = override.requestBudget;
    if (override.throttle !== undefined) cleaned.throttle = override.throttle;
    if (override.outage !== undefined) cleaned.outage = override.outage;
    if (Object.keys(cleaned).length > 0) out[modelId] = cleaned;
  }
  return out;
}

/** A base URL a custom endpoint can be asked for: http or https, never empty. */
function checkBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new FactoryError(400, "invalid_request", `invalid base URL ${JSON.stringify(raw)}: it must be a URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new FactoryError(
      400,
      "invalid_request",
      `invalid base URL ${JSON.stringify(raw)}: it must be an http:// or https:// URL`,
    );
  }
  return trimmed.replace(/\/+$/, "");
}

/** Apply a metadata patch: a value pins a field, `null` hands it back to discovery. */
function applyPatch(
  overrides: Partial<DiscoveredFields>,
  discovered: Partial<DiscoveredFields>,
  patch: ModelMetadataPatch,
): void {
  for (const field of MODEL_METADATA_FIELDS) {
    const value = (patch as Record<string, unknown>)[field];
    if (value === undefined) continue;
    const target = overrides as Record<string, unknown>;
    if (value === null) {
      delete target[field];
      continue;
    }
    if (field === "name" && typeof value === "string") target.name = value;
    if ((field === "contextWindow" || field === "maxTokens") && typeof value === "number") target[field] = value;
    if (field === "reasoningLevels" && Array.isArray(value)) target.reasoningLevels = value;
    if (field === "cost" && typeof value === "object" && value !== null) target.cost = value;
  }
  void discovered;
}

/** Copy the Operator's metadata over the catalog's model descriptor. */
function withMetadata(model: Model<Api>, metadata: ModelMetadata): Model<Api> {
  return {
    ...model,
    name: metadata.name ?? model.name,
    contextWindow: metadata.contextWindow ?? model.contextWindow,
    maxTokens: metadata.maxTokens ?? model.maxTokens,
    reasoning: metadata.reasoningLevels.length > 0,
    cost:
      metadata.cost === null
        ? model.cost
        : { ...model.cost, ...metadata.cost },
  };
}

/**
 * The header OpenCode routes a conversation by, so that its requests reach the
 * same prompt cache. pi-ai adds it for its own `opencode` Provider only; an
 * Operator may reach the same service through a custom endpoint.
 */
export function conversationHeader(
  baseUrl: string | null,
  conversationId: string | undefined,
): { headers?: Record<string, string> } {
  if (baseUrl === null || conversationId === undefined) return {};
  const host = new URL(baseUrl).hostname;
  return host === "opencode.ai" || host.endsWith(".opencode.ai")
    ? { headers: { "x-opencode-session": conversationId } }
    : {};
}

/** Build the pi-ai model descriptor of a custom OpenAI-compatible endpoint's model. */
function customModel(providerId: string, baseUrl: string, metadata: ModelMetadata): Model<Api> {
  const cost = metadata.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const levels = metadata.reasoningLevels;
  const thinkingLevelMap: Record<string, string | null> = {};
  for (const level of levels) thinkingLevelMap[level] = level;
  if (levels.length === 0) thinkingLevelMap.off = null;
  return {
    id: metadata.id,
    name: metadata.name ?? metadata.id,
    api: "openai-completions",
    provider: providerId,
    baseUrl,
    reasoning: levels.length > 0,
    ...(levels.length === 0 ? {} : { thinkingLevelMap }),
    input: ["text"],
    cost: { ...cost },
    contextWindow: metadata.contextWindow ?? 128_000,
    maxTokens: metadata.maxTokens ?? 16_384,
  } as Model<Api>;
}

/** The agent-side hooks a limiter needs for one Agent. */
export type { AgentHooks };
