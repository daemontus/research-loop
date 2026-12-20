/**
 * Model discovery for a custom OpenAI-compatible endpoint.
 *
 * A custom Provider's model list can be typed by hand, or asked for: `GET
 * <baseUrl>/models` is the listing every OpenAI-compatible server offers
 * (llama.cpp, vLLM, Ollama's OpenAI shim, LiteLLM, a gateway, ...). Discovery
 * is only ever run when the Operator asks for it (`discoverModels: true` on
 * create, or `POST /api/providers/{id}/discover`): a Provider created with its
 * model ids typed by hand never touches the network. Whatever the endpoint
 * does not say (context window, prices) stays unknown until the Operator
 * fills it in.
 */
import { FactoryError } from "../errors.ts";
import type { ModelMetadata } from "../schema.ts";

/** One model an endpoint listed. */
export interface DiscoveredModel {
  id: string;
  name: string | null;
  contextWindow: number | null;
  maxTokens: number | null;
}

/** How long discovery waits for an endpoint before it gives up. */
export const DISCOVERY_TIMEOUT_MS = 10_000;

function asNumber(value: unknown, min: number): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= min) return Math.floor(value);
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    if (parsed >= min) return parsed;
  }
  return null;
}

/** Pull the model list out of whatever shape the endpoint answered with. */
function entriesOf(raw: unknown): unknown[] | null {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== "object" || raw === null) return null;
  for (const key of ["data", "models", "items"]) {
    const value = (raw as Record<string, unknown>)[key];
    if (Array.isArray(value)) return value;
  }
  return null;
}

/** Read a model listing, tolerating the OpenAI, OpenRouter and plain-array shapes. */
export function parseModelListing(raw: unknown): DiscoveredModel[] {
  const entries = entriesOf(raw);
  if (entries === null) return [];
  const out: DiscoveredModel[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (typeof entry === "string") {
      if (entry.trim() !== "" && !seen.has(entry.trim())) {
        seen.add(entry.trim());
        out.push({ id: entry.trim(), name: null, contextWindow: null, maxTokens: null });
      }
      continue;
    }
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    const id = typeof record.id === "string" ? record.id.trim() : typeof record.name === "string" ? record.name.trim() : "";
    if (id === "" || seen.has(id)) continue;
    seen.add(id);
    const top = (typeof record.top_provider === "object" && record.top_provider !== null
      ? record.top_provider
      : {}) as Record<string, unknown>;
    const limits = (typeof record.limits === "object" && record.limits !== null ? record.limits : {}) as Record<
      string,
      unknown
    >;
    out.push({
      id,
      name: typeof record.name === "string" && record.name.trim() !== "" ? record.name.trim() : null,
      contextWindow:
        asNumber(record.context_length, 1) ??
        asNumber(record.contextWindow, 1) ??
        asNumber(record.max_context_length, 1) ??
        asNumber(record.max_input_tokens, 1) ??
        asNumber(top.context_length, 1) ??
        asNumber(limits.context, 1),
      maxTokens:
        asNumber(record.max_completion_tokens, 1) ??
        asNumber(record.max_output_tokens, 1) ??
        asNumber(record.maxTokens, 1) ??
        asNumber(top.max_completion_tokens, 1) ??
        asNumber(limits.output, 1),
    });
  }
  return out;
}

/** The metadata a discovered model implies: only the model id is certain. */
export function metadataOfDiscovered(model: DiscoveredModel): ModelMetadata {
  return {
    id: model.id,
    name: model.name,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    reasoningLevels: [],
    cost: null,
    overrides: [],
  };
}

/** The URL a custom endpoint's model list lives at. */
export function modelsUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  return trimmed.endsWith("/models") ? trimmed : `${trimmed}/models`;
}

/**
 * Ask a custom endpoint for its model list. Fails with a `FactoryError` that
 * says what went wrong — never with a body or a header that could carry the
 * key.
 */
export async function discoverEndpointModels(options: {
  baseUrl: string;
  apiKey?: string | null;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}): Promise<DiscoveredModel[]> {
  const doFetch = options.fetch ?? globalThis.fetch;
  const url = modelsUrl(options.baseUrl);
  let url_: URL;
  try {
    url_ = new URL(url);
  } catch {
    throw new FactoryError(400, "discovery_failed", `cannot ask ${JSON.stringify(options.baseUrl)} for its models: not a URL`);
  }
  const headers: Record<string, string> = { Accept: "application/json" };
  if (options.apiKey !== undefined && options.apiKey !== null && options.apiKey !== "") {
    headers.Authorization = `Bearer ${options.apiKey}`;
  }
  let response: Response;
  try {
    response = await doFetch(url_.toString(), {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(options.timeoutMs ?? DISCOVERY_TIMEOUT_MS),
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new FactoryError(
      400,
      "discovery_failed",
      `cannot ask ${url_.toString()} for its models: ${reason}. ` +
        "Type the model ids instead (`models`), or check the base URL.",
    );
  }
  if (!response.ok) {
    throw new FactoryError(
      400,
      "discovery_failed",
      `${url_.toString()} answered ${response.status} ${response.statusText}`.trim() +
        ". Type the model ids instead (`models`), or check the base URL and the API key.",
    );
  }
  let body: unknown;
  try {
    body = (await response.json()) as unknown;
  } catch {
    throw new FactoryError(400, "discovery_failed", `${url_.toString()} did not answer with a JSON model list`);
  }
  const models = parseModelListing(body);
  if (models.length === 0) {
    throw new FactoryError(
      400,
      "discovery_failed",
      `${url_.toString()} listed no models. Type the model ids instead (\`models\`).`,
    );
  }
  return models;
}
