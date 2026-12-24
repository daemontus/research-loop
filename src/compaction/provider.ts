/**
 * The Factory's side of the Compaction seam (ticket 26): the object the
 * `AgentRuntime` asks before every model request.
 *
 * One `CompactionProvider` belongs to one Agent (a Slot's Agent, or a
 * Subagent's Agent). On each request it:
 *
 * 1. estimates the messages the request would carry (`estimateMessagesTokens`)
 *    and compares the estimate with the Agent's `promptBudget`
 *    (`needsCompaction`). Over budget it compacts; at or under it, it does
 *    nothing and returns `null`.
 * 2. numbers the compaction (`seq` = the compactions this Agent already has,
 *    plus one), so the compaction record's id and the usage key of its model
 *    calls are **deterministic**: a compaction that is retried after a crash
 *    lands on the same id and the same usage keys, and its model calls are
 *    never counted twice.
 * 3. runs the Slot's strategy **once** with the messages, the budget and (when
 *    the Slot names one) a `CompactionModel` handle whose every call is
 *    recorded as usage under `aux:compaction:<session>:<slot>:<seq>:<call>` and
 *    whose cost is added to the compaction's `costMicros`. A strategy that
 *    throws is logged and the request goes out uncompacted: a compaction must
 *    never fail a Session.
 * 4. measures the result, stores the compaction record (idempotent by id) and
 *    publishes it. A result that carries a **handoff** (ticket 29) is passed on
 *    with the compaction record's id: the runtime replaces the Agent's
 *    conversation with the fresh context and records the handoff's entries.
 *
 * A `handoff` strategy (ticket 29, `handoff-restart`) writes its note with the
 * Slot's compaction model when the Slot names one and with the **Agent's own
 * model** otherwise: both arrive here as a `CompactionModelSpec`, and either
 * one's calls are recorded under the same deterministic usage keys, so the
 * note's cost is on the compaction row and counts towards the Session's token
 * budget. The record's `compactionModel` stays what the Slot named (null when
 * it named none) — the notes line says which model wrote the note.
 *
 * There is no loop: whatever the strategy returned is what the request carries,
 * even when it is still over the budget (`overBudget` true in the record). One
 * compaction per model request, and the next request starts from the Agent's
 * full transcript again.
 */
import type { Message } from "@earendil-works/pi-ai";

import type { TokenCounts } from "../usage/cost.ts";
import { NO_TOKENS } from "../usage/cost.ts";
import type { ContextBudget } from "./tokens.ts";
import { estimateMessagesTokens, needsCompaction } from "./tokens.ts";
import type {
  CompactionModel,
  CompactionOptions,
  CompactionProvider,
  CompactionRecord,
  CompactionRequestContext,
  CompactionResult,
  CompactionRunContext,
  CompactionStrategyEntry,
} from "./types.ts";

/** One raw call to the Slot's compaction model: the Factory's resolved model. */
export interface CompactionCompletionRequest {
  systemPrompt?: string;
  messages: readonly Message[];
  maxOutputTokens?: number;
}

/** What one raw call answered. */
export interface CompactionCompletionResponse {
  text: string;
  usage: TokenCounts;
}

/** How to call the Slot's compaction model once (resolved by the Factory: any Provider's model, with its limits). */
export type CompactionCompletion = (
  request: CompactionCompletionRequest,
  options?: { signal?: AbortSignal },
) => Promise<CompactionCompletionResponse>;

/** The Slot's compaction model as the provider needs it. */
export interface CompactionModelSpec {
  providerId: string;
  modelId: string;
  /** The model string as the Slot named it, e.g. `faux/m1`. */
  spec: string;
  complete: CompactionCompletion;
}

/** What one compaction wants recorded: the compaction record and any usage its model calls made. */
export interface CompactionHost {
  sessionId: string;
  agentId: string | null;
  /** The Agent's key: a Slot id, or `<subagentId>.<slot>`. */
  slot: string;
  /** How many compactions this Agent already has. */
  countCompactions(): number;
  /** Store one compaction record; the record's id makes a replay a no-op. */
  storeCompaction(record: CompactionRecord): CompactionRecord;
  /**
   * Record one compaction-model call as usage under `requestKey` (durable and
   * replay-stable: `recordUsage` refuses to count the same key twice). Returns
   * the row's `costMicros` (null when the model is unpriced), or null when the
   * call reported no tokens at all.
   */
  recordUsage(input: {
    requestKey: string;
    providerId: string;
    modelId: string;
    tokens: TokenCounts;
  }): { costMicros: number | null } | null;
  log(line: string): void;
}

export interface CompactionProviderOptions {
  host: CompactionHost;
  /** The Slot's strategy (from the registry). */
  entry: CompactionStrategyEntry;
  /** The Agent's budget, from its model's metadata. */
  budget: ContextBudget;
  /** The Slot's compaction model, when it names one. */
  compactionModel?: CompactionModelSpec | undefined;
  /**
   * The Agent's own model, as a compaction-model handle (ticket 29): what a
   * `handoff` strategy writes its note with when the Slot names no compaction
   * model. The Factory resolves it the same way as a named compaction model
   * (its faux script key is `<slot>:compaction`), so its calls get the same
   * usage keys and cost accounting.
   */
  agentModel?: CompactionModelSpec | undefined;
  /**
   * The Session state the Factory renders for a `handoff` strategy (ticket 29),
   * called once per compaction when the strategy runs. Absent for every other
   * strategy, and never called for them.
   */
  sessionState?: (() => string) | undefined;
  /**
   * The Slot's effective options for the strategy (ticket 27), as persisted on
   * its resolved binding (`ResolvedCompactionBinding.options`); omitted = `{}`.
   * The strategy gets a frozen copy as its fourth argument.
   */
  options?: CompactionOptions | undefined;
}

/** What is left of the budget after the model's window turned out to be smaller than estimated. */
const OVERFLOW_BUDGET_SHARE = 0.7;

/** The deterministic id of one compaction record. */
export function compactionRecordId(sessionId: string, slot: string, seq: number): string {
  return `cmp_${sessionId}_${slot}_${seq}`;
}

/** The base of the usage keys of one compaction's model calls. */
export function compactionUsageKey(sessionId: string, slot: string, seq: number): string {
  return `aux:compaction:${sessionId}:${slot}:${seq}`;
}

/**
 * Build the hook for one Agent. `compact` is the only method the runtime calls.
 */
export function createCompactionProvider(options: CompactionProviderOptions): CompactionProvider {
  const { host, entry } = options;
  // Shrinks when the model refuses a context the estimate said would fit; it is
  // learnt again after a restart, at the price of one refused request.
  let budget = options.budget;
  // The model the strategy calls: the Slot's compaction model, or — for a
  // `handoff` strategy whose Slot named none — the Agent's own model
  // (ticket 29). The record reports what the Slot named.
  const slotModelSpec = options.compactionModel;
  const modelSpec = slotModelSpec ?? options.agentModel;
  // The strategy's resolved options, frozen so a strategy cannot change them
  // for the next request.
  const strategyOptions: CompactionOptions = Object.freeze({ ...(options.options ?? {}) });

  return {
    strategy: entry.name,
    get budget() {
      return budget;
    },
    async compact(messages: readonly Message[], context: CompactionRequestContext) {
      const tokensBefore = estimateMessagesTokens(messages);
      if (context.overflowed === true) {
        budget = {
          ...budget,
          promptBudget: Math.floor(Math.min(tokensBefore, budget.promptBudget) * OVERFLOW_BUDGET_SHARE),
        };
        host.log(
          `session ${host.sessionId}: the context of ${host.slot} did not fit its model's window at an estimate of ` +
            `${tokensBefore} tokens; it is kept under ${budget.promptBudget} from now on`,
        );
      }
      if (!needsCompaction(tokensBefore, budget)) return null;
      const seq = host.countCompactions() + 1;
      const id = compactionRecordId(host.sessionId, host.slot, seq);
      const usageKey = modelSpec === undefined ? null : compactionUsageKey(host.sessionId, host.slot, seq);

      // The compaction model handle: every call is recorded as usage under its
      // own durable key, and its cost is added up for the compaction record.
      let calls = 0;
      let costMicros: number | null = null;
      let unpriced = false;
      const model: CompactionModel | undefined =
        modelSpec === undefined
          ? undefined
          : {
              providerId: modelSpec.providerId,
              modelId: modelSpec.modelId,
              spec: modelSpec.spec,
              complete: async (request, requestOptions) => {
                const response = await modelSpec.complete(
                  {
                    ...(request.systemPrompt === undefined ? {} : { systemPrompt: request.systemPrompt }),
                    messages: request.messages,
                    ...(request.maxOutputTokens === undefined ? {} : { maxOutputTokens: request.maxOutputTokens }),
                  },
                  requestOptions,
                );
                calls += 1;
                const tokens = normaliseTokens(response.usage);
                if (usageKey !== null) {
                  const written = host.recordUsage({
                    requestKey: `${usageKey}:${calls}`,
                    providerId: modelSpec.providerId,
                    modelId: modelSpec.modelId,
                    tokens,
                  });
                  const cost = written?.costMicros ?? null;
                  if (cost === null) unpriced = true;
                  else costMicros = (costMicros ?? 0) + cost;
                }
                return { text: response.text, usage: tokens };
              },
            };

      // What the framework knows about this run: the Session state, for a
      // `handoff` strategy only (rendering it reads the Session record).
      const runContext: CompactionRunContext = Object.freeze({
        ...(options.sessionState === undefined ? {} : { sessionState: options.sessionState() }),
      });

      let result: CompactionResult;
      try {
        result = await entry.run(messages, budget, model, strategyOptions, runContext);
      } catch (error) {
        host.log(
          `session ${host.sessionId}: the ${host.slot} compaction with strategy ${entry.name} failed, so the request ` +
            `goes out uncompacted: ${error instanceof Error ? error.message : String(error)}`,
        );
        return null;
      }
      const tokensAfter = estimateMessagesTokens(result.messages);
      const record: CompactionRecord = {
        id,
        sessionId: host.sessionId,
        agentId: host.agentId,
        slot: host.slot,
        seq,
        at: new Date().toISOString(),
        request: context.requestIndex,
        strategy: entry.name,
        tokensBefore,
        tokensAfter,
        budget: budget.promptBudget,
        overBudget: needsCompaction(tokensAfter, budget),
        compactionModel: slotModelSpec === undefined ? null : slotModelSpec.spec,
        // A compaction whose model calls were all unpriced has no cost, like an
        // unpriced request in the usage rollups; no call at all (truncation, or
        // a strategy that left the context unchanged) is null too, and so is
        // the usage key when nothing was recorded under it.
        costMicros: calls === 0 || unpriced ? null : costMicros,
        usageKey: calls === 0 ? null : usageKey,
        notes: result.notes ?? null,
      };
      const stored = host.storeCompaction(record);
      host.log(
        `session ${host.sessionId}: the ${host.slot} context was compacted with ${entry.name} ` +
          `(${record.tokensBefore} -> ${record.tokensAfter} tokens, budget ${record.budget}` +
          `${record.overBudget ? ", still over budget" : ""}` +
          `${record.compactionModel === null ? "" : `, compaction model ${record.compactionModel}`}` +
          `${record.costMicros === null ? "" : `, cost ${record.costMicros} micro-USD`})`,
      );
      return {
        messages: result.messages,
        tokensBefore: record.tokensBefore,
        tokensAfter: record.tokensAfter,
        budget: record.budget,
        overBudget: record.overBudget,
        strategy: record.strategy,
        ...(record.notes === null ? {} : { notes: record.notes }),
        costMicros: record.costMicros,
        seq: record.seq,
        id: stored.id,
        // A handoff (ticket 29): the runtime replaces the Agent's conversation
        // with these messages and records the entries under the record's id,
        // which is the id a recovered Agent finds them by.
        ...(result.handoff === undefined ? {} : { handoff: { id: stored.id, entries: result.handoff.entries } }),
      };
    },
  };
}

/** Whole, non-negative token counts; anything missing or nonsensical counts as 0. */
function normaliseTokens(usage: TokenCounts | undefined): TokenCounts {
  if (usage === undefined) return { ...NO_TOKENS };
  const whole = (value: unknown): number =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  return {
    input: whole(usage.input),
    output: whole(usage.output),
    cacheRead: whole(usage.cacheRead),
    cacheWrite: whole(usage.cacheWrite),
  };
}
