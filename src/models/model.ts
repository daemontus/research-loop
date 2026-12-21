/**
 * Model strings: `<provider>/<model>`, e.g. `faux/m1` or
 * `anthropic/claude-fable-5`.
 *
 * A model string names a Provider *record* and one of its models (see
 * `src/providers/service.ts`). Resolving one hands the Agent loop a pi-ai
 * model descriptor and a stream function wrapped in the Provider's limits, so
 * every model request of every Agent goes through the Provider's semaphore,
 * its request budget, its adaptive backoff on throttling and v1's outage retry
 * policy.
 *
 * The built-in `faux` Provider resolves model strings of its own
 * (`faux/<anything>`): its turns come from the script named by
 * `PAT_A_MAT_FAUX_SCRIPT`, and no key or record is needed for it.
 */
import { FactoryError } from "../errors.ts";
import type { AgentHooks } from "../providers/limits.ts";
import { limitedStream } from "../providers/limits.ts";
import type { ProviderService } from "../providers/service.ts";
import type { ResolvedModel } from "../runtime/types.ts";
import { resolveFauxModel, FAUX_PROVIDER } from "./faux.ts";

/** A parsed model string. */
export interface ModelSpec {
  provider: string;
  modelId: string;
}

/** Split a model string into provider and model id. */
export function parseModelSpec(spec: string): ModelSpec | null {
  const trimmed = spec.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) return null;
  const provider = trimmed.slice(0, slash);
  const modelId = trimmed.slice(slash + 1);
  if (provider.trim() === "" || modelId.trim() === "") return null;
  return { provider, modelId };
}

/**
 * Resolve the model string one Agent runs on.
 *
 * `slot` matters because a scripted faux model has its own turns per Slot.
 * `consumed` is how many responses this Agent's transcript already holds: a
 * resumed Agent skips them so the faux script continues where the
 * conversation stopped. `providers` are the Operator's Provider records — an
 * Agent of a Session always passes them; without them only the faux Provider
 * resolves. `agent` is the Agent's side of the Provider limits: it reports
 * `queued` while the request waits and parks at the pause gate, holding no
 * slot.
 */
export function resolveModel(
  spec: string,
  options: {
    /**
     * The Agent's id: its Slot id at the root, `<subagentId>.<slot>` for a
     * Subagent's Agent (ticket 20). The faux script is keyed by it first.
     */
    slot: string;
    /** The Workflow Slot's name, when `slot` is a nested Agent id (ticket 20); the faux script falls back to it. */
    slotName?: string;
    env: NodeJS.ProcessEnv;
    consumed?: number;
    providers?: ProviderService;
    agent?: AgentHooks;
  },
): ResolvedModel {
  const parsed = parseModelSpec(spec);
  if (parsed === null) {
    throw new FactoryError(
      400,
      "unsupported_model",
      `invalid model string ${JSON.stringify(spec)}: it must look like \`<provider>/<model>\`, e.g. \`faux/m1\``,
    );
  }
  const providers = options.providers;
  if (parsed.provider === FAUX_PROVIDER) {
    // The Operator's metadata for a faux model (ticket 26): its context window
    // and output cap are what the compaction budget is computed from, so a
    // pinned pair is how a test makes a Session cross its threshold.
    const metadata = providers?.modelMetadata(FAUX_PROVIDER, parsed.modelId) ?? null;
    const base = resolveFauxModel(spec.trim(), {
      slot: options.slot,
      ...(options.slotName === undefined ? {} : { slotName: options.slotName }),
      modelId: parsed.modelId,
      env: options.env,
      ...(options.consumed === undefined ? {} : { consumed: options.consumed }),
      ...(metadata === null ? {} : { contextWindow: metadata.contextWindow, maxTokens: metadata.maxTokens }),
    });
    const limiter = providers?.limiterFor(FAUX_PROVIDER) ?? null;
    if (limiter === null) return base;
    return {
      ...base,
      streamSimple: limitedStream({
        limiter,
        modelId: parsed.modelId,
        underlying: base.streamSimple,
        ...(options.agent === undefined ? {} : { agent: options.agent }),
      }),
    };
  }
  if (providers === undefined) {
    throw new FactoryError(
      400,
      "unsupported_model",
      `Provider ${JSON.stringify(parsed.provider)} is not configured: only the faux Provider ` +
        "(`faux/m1`) resolves without the Factory's Provider records",
    );
  }
  const endpoint = providers.endpoint(parsed.provider, parsed.modelId);
  const limiter = providers.limiterFor(parsed.provider);
  const spec_ = `${parsed.provider}/${parsed.modelId}`;
  if (limiter === null) {
    return {
      spec: spec_,
      provider: parsed.provider,
      modelId: parsed.modelId,
      model: endpoint.model,
      streamSimple: endpoint.stream,
    };
  }
  return {
    spec: spec_,
    provider: parsed.provider,
    modelId: parsed.modelId,
    model: endpoint.model,
    streamSimple: limitedStream({
      limiter,
      modelId: parsed.modelId,
      underlying: endpoint.stream,
      ...(options.agent === undefined ? {} : { agent: options.agent }),
    }),
  };
}
