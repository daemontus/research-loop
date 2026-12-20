/**
 * Model strings: `<provider>/<model>`, e.g. `faux/m1`.
 *
 * This build only knows the faux provider, so that a test or a demo can run
 * the whole Factory without a real LLM. Every other provider name is refused
 * with a clear error; ticket 05 adds Providers (catalog and custom endpoints)
 * and resolves their model strings here.
 */
import { FactoryError } from "../errors.ts";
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
 * Resolve the model string one Agent runs on. `slot` matters because a
 * scripted faux model has its own turns per Slot. `consumed` is how many
 * responses this Agent's transcript already holds: a resumed Agent skips them
 * so the faux script continues where the conversation stopped.
 */
export function resolveModel(
  spec: string,
  options: { slot: string; env: NodeJS.ProcessEnv; consumed?: number },
): ResolvedModel {
  const parsed = parseModelSpec(spec);
  if (parsed === null) {
    throw new FactoryError(
      400,
      "unsupported_model",
      `invalid model string ${JSON.stringify(spec)}: it must look like \`<provider>/<model>\`, e.g. \`faux/m1\``,
    );
  }
  if (parsed.provider === FAUX_PROVIDER) {
    return resolveFauxModel(spec.trim(), {
      slot: options.slot,
      modelId: parsed.modelId,
      env: options.env,
      ...(options.consumed === undefined ? {} : { consumed: options.consumed }),
    });
  }
  throw new FactoryError(
    400,
    "unsupported_model",
    `Provider ${JSON.stringify(parsed.provider)} is not configured: this build runs only the faux Provider ` +
      `(model strings like \`faux/m1\`). Providers arrive with ticket 05.`,
  );
}
