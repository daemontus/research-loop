/**
 * How many tokens a conversation is estimated to take, and what a model's
 * context budget is (ticket 26).
 *
 * There is exactly **one** counting rule in this build: `estimateMessageTokens`
 * — a character estimate of the message's JSON serialization, four characters
 * per token, rounded up. It is deliberately simple and deterministic:
 *
 * - the trigger (does this request need a compaction?), the strategies (does
 *   the result fit?) and the tests all call the same two functions, so the
 *   numbers a test computes are the numbers the Factory uses;
 * - an image counts as a flat `IMAGE_TOKENS`, whatever its file size: a Provider
 *   prices an image by its dimensions, and its base64 text would count a
 *   screenshot as hundreds of thousands of tokens;
 * - it does not depend on what a Provider reported as `usage` (a Provider
 *   reports nothing before the first answer, and the faux Provider's numbers
 *   are scripted), so the decision is the same on every run.
 *
 * The **budget** comes from the Agent's model metadata (`contextWindow` and
 * `maxTokens`, the Operator's overrides winning — ticket 05):
 *
 * - `outputReserve` is the room kept free for the answer:
 *   `min(maxOutputTokens, contextWindow / 4)`;
 * - `promptBudget` is what the prompt may come to: `contextWindow - outputReserve`;
 * - a request is compacted when its estimate is **greater** than `promptBudget`
 *   (`needsCompaction`), so a context that lands exactly on the budget is left
 *   alone.
 *
 * T27–T29's strategies may read `contextWindow` and `maxOutputTokens` too (the
 * threshold-summary strategy's "X% of the window"), but they must fit their
 * result to `promptBudget`: that is the number the framework checks.
 */
/** The counting rule: characters of JSON per token. */
export const CHARS_PER_TOKEN = 4;

/** What one image is estimated to cost: about what Providers charge for a full-size screenshot. */
export const IMAGE_TOKENS = 1600;

/** The context window assumed when a model's metadata says nothing (pi-ai's own faux default). */
export const DEFAULT_CONTEXT_WINDOW = 128_000;

/** The model output cap assumed when a model's metadata says nothing. */
export const DEFAULT_MAX_OUTPUT_TOKENS = 16_384;

/**
 * The largest prompt one request of a model may carry, and the threshold above
 * which a compaction runs. Built by `contextBudgetFor` and never by hand.
 */
export interface ContextBudget {
  /** The model's effective context window (`ModelMetadata.contextWindow`). */
  contextWindow: number;
  /** The model's effective output cap (`ModelMetadata.maxTokens`). */
  maxOutputTokens: number;
  /** Room kept free for the answer: `min(maxOutputTokens, contextWindow / 4)`. */
  outputReserve: number;
  /** The largest prompt estimate that needs no compaction: `contextWindow - outputReserve`. */
  promptBudget: number;
}

function wholeTokens(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.floor(value);
}

/**
 * The context budget of one model. A missing or non-positive `contextWindow`
 * falls back to `DEFAULT_CONTEXT_WINDOW`; a missing or non-positive `maxTokens`
 * to `DEFAULT_MAX_OUTPUT_TOKENS`. A budget is never negative: a model whose
 * output cap is its whole window still gets a `promptBudget` of 0, which
 * compacts every request (and the truncation strategy then keeps the bootstrap
 * and the last turn and reports the result as over budget — see
 * `docs/v2/compaction.md`).
 */
export function contextBudgetFor(model: {
  contextWindow?: number | undefined;
  maxTokens?: number | undefined;
}): ContextBudget {
  const contextWindow = wholeTokens(model.contextWindow, DEFAULT_CONTEXT_WINDOW);
  const maxOutputTokens = wholeTokens(model.maxTokens, DEFAULT_MAX_OUTPUT_TOKENS);
  const outputReserve = Math.min(maxOutputTokens, Math.floor(contextWindow / 4));
  return { contextWindow, maxOutputTokens, outputReserve, promptBudget: Math.max(0, contextWindow - outputReserve) };
}

/** How many tokens one message is estimated to take. */
export function estimateMessageTokens(message: unknown): number {
  let chars = 0;
  let images = 0;
  try {
    const text = JSON.stringify(message, (_key, value: unknown) => {
      const block = value as { type?: unknown; data?: unknown } | null;
      if (typeof block !== "object" || block?.type !== "image" || typeof block.data !== "string") return value;
      images += 1;
      return { ...block, data: "" };
    });
    chars = text?.length ?? 0;
  } catch {
    chars = 0;
  }
  return Math.ceil(chars / CHARS_PER_TOKEN) + images * IMAGE_TOKENS;
}

/** How many tokens a message list is estimated to take: the sum of its messages. */
export function estimateMessagesTokens(messages: readonly unknown[]): number {
  let total = 0;
  for (const message of messages) total += estimateMessageTokens(message);
  return total;
}

/** True when this many tokens need compacting before the request goes out. */
export function needsCompaction(tokens: number, budget: ContextBudget): boolean {
  return tokens > budget.promptBudget;
}
