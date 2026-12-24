/**
 * The Compaction strategy seam (ticket 26; ADR-0011).
 *
 * A **Compaction strategy** is a **pure transform** from messages, a budget and
 * an optional compaction model to messages:
 *
 *     (messages, budget, compactionModel?, options?) -> messages
 *
 * "Pure" is a contract, not a suggestion: a strategy reads its arguments and
 * returns a new message list. It must not mutate the list or any message in
 * it, must not read the clock, the filesystem or the network (the compaction
 * model is its only way out), and must be deterministic — the same input must
 * give the same output, on every run and in every test.
 *
 * The framework calls a strategy **at most once per model request**, with the
 * messages the request would carry (the leading system message, then the
 * conversation), the Agent's `ContextBudget`, when the Slot has a compaction
 * model a `CompactionModel` handle, and the strategy's **resolved options**
 * (ticket 27: the Slot's options for this strategy, with the strategy's
 * defaults filled in — `{}` for a strategy that declares none). If the result
 * is still over budget the request goes out anyway: the framework never re-runs
 * a strategy on its own output (no compaction loop, no thrash). The compaction
 * changes what is **sent**, never what is recorded: the Agent's transcript
 * keeps every message.
 *
 * Four strategies are in the SPEC ("Compaction") and this build registers all
 * four, through the one registry:
 *
 * - `truncation` (ticket 26): forgets the oldest detail first, the default; no model;
 * - `threshold-summary` (ticket 27): at X% of the window, the oldest N% becomes
 *   one summary note written by the compaction model;
 * - `triage-walk` (ticket 28): the compaction model reads the whole session as
 *   a cached prefix and decides keep / keep-output / summarize / drop per
 *   interaction, about 20 per call;
 * - `handoff-restart` (ticket 29): the Agent writes its own handoff note and
 *   continues in a fresh context — the one strategy that is not a pure
 *   one-request replacement: it declares `handoff` on its entry and returns a
 *   `handoff`, and the framework replaces the Agent's conversation with the
 *   fresh context (ADR-0012).
 *
 * See `docs/v2/compaction.md` for the contract a strategy author must keep and
 * the invariant helper the tests share (`test/helpers/compaction.ts`).
 */
import type { Message } from "@earendil-works/pi-ai";

import type { TokenCounts } from "../usage/cost.ts";
import type { ContextBudget } from "./tokens.ts";

/** One message the compaction model is asked to read (a mini conversation). */
export interface CompactionModelRequest {
  /** A short instruction for the compaction model. */
  systemPrompt?: string;
  /** The messages the compaction model reads, in order. */
  messages: readonly Message[];
  /** A cap on the answer's tokens; the model's own `maxTokens` applies when absent. */
  maxOutputTokens?: number;
}

/** What one compaction-model call answered and what it cost in tokens. */
export interface CompactionModelResponse {
  /** The text the compaction model answered with (its text blocks joined by a newline). */
  text: string;
  /** The token counts the call reported; the framework records them as usage. */
  usage: TokenCounts;
}

/**
 * The handle a strategy calls when it needs a model of its own (tickets 27–29).
 *
 * The Factory builds it from the Slot's compaction model — any configured
 * Provider's model, resolved like an Agent's model, with its Provider limits
 * and its key — and records every call as usage under a durable request key
 * (`aux:compaction:<session>:<slot>:<compaction>:<call>`), so the cost appears
 * in the Session's usage totals and counts towards its token budget.
 */
export interface CompactionModel {
  /** The Provider id, e.g. `faux`. */
  readonly providerId: string;
  /** The model id, e.g. `m1`. */
  readonly modelId: string;
  /** The model string as the Slot named it, e.g. `faux/m1`. */
  readonly spec: string;
  complete(request: CompactionModelRequest, options?: { signal?: AbortSignal }): Promise<CompactionModelResponse>;
}

/** The purposes a handoff's new messages carry in the transcript (ticket 29). */
export type HandoffPurpose = "handoff-note" | "handoff-state" | "handoff-continue";

/** One message a handoff adds to the Agent's transcript, with the purpose it is recorded under. */
export interface CompactionHandoffEntry {
  purpose: HandoffPurpose;
  message: Message;
}

/**
 * What a strategy returns when its result is not a replacement for **one**
 * request but a **restart** (ticket 29, `handoff-restart`; ADR-0012): the
 * framework replaces the Agent's own conversation with `messages`, so the
 * request that triggered the handoff and every later request of that
 * conversation go out in the fresh context — and it appends `entries`, in
 * order, to the Agent's transcript, marking each one with the handoff's id.
 * The transcript keeps every earlier message: a handoff never removes a line.
 *
 * A strategy that returns no `handoff` is an ordinary pure transform: its
 * `messages` replace what one request carries and nothing else changes.
 */
export interface CompactionHandoff {
  /** The messages the fresh context adds to the transcript, in order (the note, the Session state, the instruction to continue). */
  entries: readonly CompactionHandoffEntry[];
}

/**
 * What a strategy returns: the messages the request should carry instead of
 * the ones it was given. `notes` is a short line for the compaction log (the
 * truncation strategy says how many messages it dropped); it is never sent to
 * the model. `handoff` is what makes the result a restart rather than a
 * one-request replacement (ticket 29).
 */
export interface CompactionResult {
  messages: Message[];
  notes?: string;
  handoff?: CompactionHandoff;
}

/**
 * One option a Compaction strategy declares (ticket 27): its name, what it
 * means, its default and the whole-number range a Slot may set it in.
 *
 * The option specs are how `GET /api/compaction-strategies` tells the launch
 * form (and any API client) what a strategy accepts, and how `#resolveCompaction`
 * validates a Slot's `compaction.options` at launch: an unknown name or a value
 * outside `[min, max]` is `400 invalid_compaction_option`, before anything
 * exists. Every option is a whole number in a declared range; the resolved
 * binding persists the **effective** options (the defaults filled in).
 */
export interface CompactionOptionSpec {
  /** The option's name, e.g. `thresholdPercent`: `[a-z][A-Za-z0-9]{0,31}`. */
  name: string;
  /** One line saying what the option means, for the API and the launch form. */
  description: string;
  /** The value a Slot gets when it does not set the option (must be inside the range). */
  default: number;
  min: number;
  max: number;
}

/** A strategy's resolved options: every declared option, with its default filled in. */
export type CompactionOptions = Readonly<Record<string, number>>;

/**
 * What the framework tells a strategy about the moment it runs (ticket 29).
 *
 * The strategy stays pure — it reads this and nothing else — but the Session
 * state is the Factory's to render (it holds the Workflow, the status, the
 * Plan, the usage), so it arrives here. A strategy that declares `handoff` on
 * its registry entry gets a `sessionState`; nothing else does.
 */
export interface CompactionRunContext {
  /**
   * The Session state as the Factory rendered it (`renderHandoffState`), a
   * deterministic text for the fresh context's state message. Absent in a
   * seam-3 test that does not pass one, and for every strategy that declares
   * no handoff.
   */
  sessionState?: string;
}

/** A Compaction strategy: a pure transform, synchronous or asynchronous. */
export type CompactionStrategy = (
  messages: readonly Message[],
  budget: ContextBudget,
  compactionModel?: CompactionModel,
  /** The strategy's resolved options (ticket 27): every declared option, defaults filled in. */
  options?: CompactionOptions,
  /** What the framework knows about this run (ticket 29): the Session state, for a handoff strategy. */
  context?: CompactionRunContext,
) => CompactionResult | Promise<CompactionResult>;

/** One registered Compaction strategy: its name, what it needs, its options and its transform. */
export interface CompactionStrategyEntry {
  /** The name an Operator binds to a Slot, e.g. `truncation`. */
  name: string;
  /** One line for the API and the launch form. */
  description: string;
  /**
   * True when the strategy calls the compaction model. A Slot whose strategy
   * requires a model and names none is refused at launch (`400
   * compaction_model_required`).
   */
  requiresModel: boolean;
  /** The options a Slot may set for this strategy; omitted or empty: it takes none (ticket 27). */
  options?: readonly CompactionOptionSpec[];
  /**
   * True when the strategy **restarts** the Agent in a fresh context instead
   * of replacing one request's messages (ticket 29, `handoff-restart`): the
   * framework replaces the Agent's conversation with the result, appends its
   * `handoff.entries` to the transcript, and gives the strategy what a fresh
   * context needs — the Agent's own model as the compaction-model handle when
   * the Slot names none, and the Session state in its `CompactionRunContext`.
   */
  handoff?: boolean;
  run: CompactionStrategy;
}

/** What the Factory needs from a compaction run to log it (the compaction record). */
export interface CompactionOutcome {
  /** The messages to send to the model instead of the ones the request carried. */
  messages: Message[];
  /** The estimate of the context before the compaction. */
  tokensBefore: number;
  /** The estimate of the result. */
  tokensAfter: number;
  /** The `promptBudget` that triggered the compaction. */
  budget: number;
  /** True when the result is still over the budget (the request goes out anyway). */
  overBudget: boolean;
  /** The strategy's name. */
  strategy: string;
  /** The strategy's own short note, when it made one. */
  notes?: string;
  /** The compaction model's price of the calls made, in micro-USD; null when none was made or all were unpriced. */
  costMicros: number | null;
  /** The compaction's ordinal for this Agent (1, 2, 3 …). */
  seq: number;
  /** The compaction record's id. */
  id: string;
  /**
   * Set when the compaction was a **handoff** (ticket 29): the runtime
   * replaces the Agent's conversation with `messages` and records `entries` in
   * the transcript under `id`.
   */
  handoff?: { id: string; entries: readonly CompactionHandoffEntry[] };
}

/**
 * One compaction as the Factory logs and the API reports it (ticket 26).
 *
 * `tokensBefore` and `tokensAfter` are `estimateMessagesTokens` of the request's
 * messages before and after the transform — the same counting rule as the
 * trigger (`src/compaction/tokens.ts`); `budget` is the `promptBudget` that was
 * exceeded. `costMicros` is the estimated cost of the compaction model's calls,
 * in micro-USD, and **null** when the strategy called no model (truncation) or
 * a call's model was unpriced.
 */
export interface CompactionRecord {
  /** Deterministic id: `cmp_<sessionId>_<slot>_<seq>`. */
  id: string;
  sessionId: string;
  /** The Agent's row id (the Slot's Agent, or a Subagent's Agent). */
  agentId: string | null;
  /** The Agent's key: its Slot id, or `<subagentId>.<slot>` for a Subagent's Agent. */
  slot: string;
  /** The compaction's ordinal for this Agent: 1, 2, 3 … */
  seq: number;
  at: string;
  /** Which model request of the conversation triggered it (the runtime's request counter). */
  request: number;
  strategy: string;
  tokensBefore: number;
  tokensAfter: number;
  budget: number;
  /** True when the result is still over the budget: the request went out anyway. */
  overBudget: boolean;
  /** The compaction model the Slot named (`<provider>/<model>`), or null when it named none. */
  compactionModel: string | null;
  costMicros: number | null;
  /** The base of the usage records the compaction model's calls were recorded under, or null when no call was made. */
  usageKey: string | null;
  /** The strategy's own short note. */
  notes: string | null;
}

/** What the runtime says about the request a compaction is asked for. */
export interface CompactionRequestContext {
  /** The ordinal of the model request within the conversation. */
  requestIndex: number;
  /**
   * True when the previous attempt was refused because the context did not fit
   * the model's window: the estimate was wrong, so the budget has to shrink.
   */
  overflowed?: boolean;
}

/**
 * The hook the `AgentRuntime` asks before every model request (the Factory
 * implements it; `src/compaction/provider.ts` is the implementation): given the
 * messages the request would carry, either leave them alone (`null`) or return
 * the messages to send instead.
 */
export interface CompactionProvider {
  /** The strategy this Agent compacts with. */
  readonly strategy: string;
  /** The Agent's context budget. */
  readonly budget: ContextBudget;
  compact(messages: readonly Message[], context: CompactionRequestContext): Promise<CompactionOutcome | null>;
}
