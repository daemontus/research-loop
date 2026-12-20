/**
 * pi-ai's model catalog, as the Factory sees it.
 *
 * A catalog Provider is one of the Providers pi-ai ships (Anthropic, OpenAI,
 * OpenRouter, OpenCode, Bedrock, ...). Its model list, context windows, output
 * caps, reasoning levels and prices are the catalog's: the Factory never
 * writes them by hand. `GET /api/providers/catalog` offers this list so the
 * Dashboard can offer a choice when the Operator adds a Provider, and adding
 * one copies its model metadata into the Provider's record where the Operator
 * can pin values that differ.
 */
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { Api, Model, Provider as PiProvider } from "@earendil-works/pi-ai";

import type { ModelMetadata, ModelPricing } from "../schema.ts";

/** One Provider of the catalog, with everything the Factory needs about it. */
export interface CatalogProvider {
  id: string;
  name: string;
  baseUrl: string | null;
  api: string | null;
  models: ModelMetadata[];
}

let cachedProviders: PiProvider[] | null = null;
let cachedCatalog: Map<string, CatalogProvider> | null = null;

function piProviders(): PiProvider[] {
  cachedProviders ??= builtinProviders();
  return cachedProviders;
}

/** The price of a model, when the catalog states one. */
function pricingOf(model: Model<Api>): ModelPricing | null {
  const cost = model.cost as Partial<ModelPricing> | undefined;
  if (cost === undefined) return null;
  const pick = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
  return {
    input: pick(cost.input),
    output: pick(cost.output),
    cacheRead: pick(cost.cacheRead),
    cacheWrite: pick(cost.cacheWrite),
  };
}

/**
 * The reasoning levels the catalog says a model supports. A model that does
 * not reason supports none (`getSupportedThinkingLevels` reports `off` alone,
 * which is the absence of a level, not a level).
 */
export function reasoningLevelsOf(model: Model<Api>): string[] {
  return getSupportedThinkingLevels(model).filter((level) => level !== "off");
}

/** One catalog model's metadata, as the Factory stores it. */
export function metadataOfCatalogModel(model: Model<Api>): ModelMetadata {
  return {
    id: model.id,
    name: typeof model.name === "string" && model.name !== "" ? model.name : model.id,
    contextWindow: typeof model.contextWindow === "number" ? model.contextWindow : null,
    maxTokens: typeof model.maxTokens === "number" ? model.maxTokens : null,
    reasoningLevels: reasoningLevelsOf(model),
    cost: pricingOf(model),
    overrides: [],
  };
}

/** Every Provider of the catalog, by id. Loaded once per process. */
function catalog(): Map<string, CatalogProvider> {
  if (cachedCatalog !== null) return cachedCatalog;
  const out = new Map<string, CatalogProvider>();
  for (const provider of piProviders()) {
    let models: Model<Api>[] = [];
    try {
      models = [...provider.getModels()];
    } catch {
      // A provider whose catalog throws has no models; `Models` treats it the
      // same way. The Provider can still be listed.
      models = [];
    }
    out.set(provider.id, {
      id: provider.id,
      name: provider.name,
      baseUrl: typeof provider.baseUrl === "string" ? provider.baseUrl : (models[0]?.baseUrl ?? null),
      api: typeof models[0]?.api === "string" ? (models[0]?.api ?? null) : null,
      models: models.map(metadataOfCatalogModel),
    });
  }
  cachedCatalog = out;
  return out;
}

/** Every catalog Provider id, sorted. */
export function catalogProviderIds(): string[] {
  return [...catalog().keys()].sort();
}

/** One catalog Provider, or null when the catalog does not know it. */
export function catalogProvider(id: string): CatalogProvider | null {
  return catalog().get(id) ?? null;
}

/** The pi-ai `Model` of a catalog Provider's model, or null. */
export function catalogModel(providerId: string, modelId: string): Model<Api> | null {
  const provider = catalogProvider(providerId);
  if (provider === null) return null;
  const provider_ = piProviders().find((candidate) => candidate.id === providerId);
  if (provider_ === undefined) return null;
  return provider_.getModels().find((model) => model.id === modelId) ?? null;
}

/** The pi-ai Provider of a catalog id: its `streamSimple` is how a model is called. */
export function catalogPiProvider(providerId: string): PiProvider | null {
  return piProviders().find((candidate) => candidate.id === providerId) ?? null;
}
