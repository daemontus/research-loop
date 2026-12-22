/**
 * The shared invariant helper of the Compaction strategies (ticket 26, seam 3).
 *
 * Every strategy of tickets 27–29 is a **pure transform** from messages, a
 * budget and an optional compaction model to messages. This helper is what a
 * seam-3 test runs a strategy through, so all four are checked against the same
 * contract (`docs/v2/compaction.md`):
 *
 * - **the input is not touched**: the messages are deep-frozen before the
 *   strategy runs and compared byte for byte afterwards (a strategy that
 *   mutates its input throws, because the modules are strict);
 * - **the bootstrap is kept**: the leading messages before the first assistant
 *   message — the system prompt and the Session's opening — are the first
 *   messages of the result, unchanged;
 * - **tool calls and their results stay paired**: every `toolCall` of an
 *   assistant message has its `toolResult`, and no `toolResult` answers a call
 *   that is gone — for one call per message and for many;
 * - **the result fits the budget** (`expectFits`, the default): the estimate of
 *   the result is at most `budget.promptBudget`, by the one counting rule;
 * - **the strategy is deterministic**: a second run on the same input gives the
 *   same output (`twice`, the default).
 *
 * `fauxCompactionModel` is the seam-3 compaction model: it answers from a
 * script of texts, counts its calls and hands out token counts, so a strategy
 * that compacts with a model is tested without a Provider, a daemon or a
 * network.
 *
 * Ticket 29's `handoff-restart` keeps every invariant above and adds one of
 * its own: a result that carries a `handoff` **replaces the conversation**, so
 * its `messages` are the fresh context — the bootstrap first, then the note,
 * the Session state and the instruction to continue — and `handoff.entries`
 * are exactly those new messages, in order.
 */
import assert from "node:assert/strict";
import type { Message } from "@earendil-works/pi-ai";

import type {
  CompactionModel,
  CompactionModelRequest,
  CompactionModelResponse,
  CompactionOptions,
  CompactionResult,
  CompactionRunContext,
  CompactionStrategy,
} from "../../src/compaction/types.ts";
import type { ContextBudget } from "../../src/compaction/tokens.ts";
import { estimateMessagesTokens } from "../../src/compaction/tokens.ts";
import { handoffBootstrap } from "../../src/compaction/handoff-restart.ts";
import type { TokenCounts } from "../../src/usage/cost.ts";

/** Freeze every message (and the array) so a strategy that mutates throws instead of passing. */
export function deepFreezeMessages<T extends readonly Message[]>(messages: T): T {
  for (const message of messages) deepFreeze(message);
  return Object.freeze(messages) as T;
}

function deepFreeze(value: unknown): void {
  if (value === null || typeof value !== "object") return;
  if (Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
}

/** The bootstrap of a conversation: every message before the first assistant message. */
export function bootstrapOf(messages: readonly Message[]): Message[] {
  const end = messages.findIndex((message) => message?.role === "assistant");
  return end === -1 ? [...messages] : messages.slice(0, end);
}

/** Every pairing problem of a message list: tool calls without results, and results without calls. */
export function pairingProblems(messages: readonly Message[]): string[] {
  const problems: string[] = [];
  const calls = new Map<string, number>();
  const results = new Map<string, number>();
  for (const message of messages) {
    if (message?.role === "assistant") {
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (block?.type === "toolCall" && typeof block.id === "string") {
          calls.set(block.id, (calls.get(block.id) ?? 0) + 1);
        }
      }
    } else if (message?.role === "toolResult" && typeof message.toolCallId === "string") {
      results.set(message.toolCallId, (results.get(message.toolCallId) ?? 0) + 1);
    }
  }
  for (const [id, count] of calls) {
    const answered = results.get(id) ?? 0;
    if (count > 1) problems.push(`the tool call ${id} appears ${count} times`);
    if (answered === 0) problems.push(`the tool call ${id} has no result`);
    if (answered > 1) problems.push(`the tool call ${id} has ${answered} results`);
  }
  for (const id of results.keys()) {
    if (!calls.has(id)) problems.push(`the tool result ${id} answers a call that is not there`);
  }
  return problems;
}

export interface CompactionInvariantInput {
  /** The messages the request would carry (the system prompt and the conversation). */
  messages: readonly Message[];
  /** The Agent's budget. */
  budget: ContextBudget;
  /** The compaction model, when the Slot names one. */
  model?: CompactionModel;
  /** The strategy's resolved options (ticket 27), as its Slot's binding would carry them. */
  options?: CompactionOptions;
  /**
   * What the framework tells the strategy about this run (ticket 29): the
   * Session state a `handoff-restart` compaction puts in its fresh context.
   */
  context?: CompactionRunContext;
  /** False when the strategy is allowed to leave the result over the budget (a budget too small for the bootstrap). */
  expectFits?: boolean;
  /** False to skip the determinism run (a strategy whose script is consumed once). */
  twice?: boolean;
}

/**
 * Run a strategy and check every invariant of the seam. Returns the result, so
 * a test can go on asserting what the strategy actually did.
 */
export async function expectCompaction(
  strategy: CompactionStrategy,
  input: CompactionInvariantInput,
): Promise<CompactionResult> {
  const original = JSON.stringify(input.messages);
  const frozen = deepFreezeMessages([...input.messages]);
  const copied: Record<string, number> = { ...(input.options ?? {}) };
  deepFreeze(copied);
  const options: CompactionOptions = copied;
  const runContext: CompactionRunContext = Object.freeze({ ...(input.context ?? {}) });
  const result = await strategy(frozen, input.budget, input.model, options, runContext);
  assert.equal(JSON.stringify(input.messages), original, "a strategy must not touch the messages it was given");

  // The bootstrap stays, unchanged and first. A handoff result (ticket 29)
  // keeps the Agent's **own** bootstrap — what is before the first assistant
  // message, minus the previous handoff's messages — and replaces the rest.
  const bootstrap = result.handoff === undefined ? bootstrapOf(input.messages) : handoffBootstrap(input.messages);
  const gotBootstrap = result.messages.slice(0, bootstrap.length);
  assert.deepEqual(
    JSON.parse(JSON.stringify(gotBootstrap)),
    JSON.parse(JSON.stringify(bootstrap)),
    "the bootstrap (the system prompt and the Session's opening) must be kept",
  );

  // Tool calls and their results pair up.
  assert.deepEqual(pairingProblems(result.messages), [], "tool calls and their results must stay paired");
  // …and the strategy added no message that pairs with nothing.
  assert.deepEqual(pairingProblems(input.messages), [], "the fixture itself must pair up");

  if (input.expectFits !== false) {
    const estimate = estimateMessagesTokens(result.messages);
    assert.ok(
      estimate <= input.budget.promptBudget,
      `the result must fit the budget: ${estimate} tokens > ${input.budget.promptBudget}`,
    );
  }
  if (input.twice !== false) {
    const again = await strategy(deepFreezeMessages([...input.messages]), input.budget, input.model, options, runContext);
    assert.equal(
      JSON.stringify(again.messages),
      JSON.stringify(result.messages),
      "a strategy must be deterministic: the same input gives the same output",
    );
  }
  return result;
}

/** One answer a faux compaction model is scripted to give. */
export interface FauxCompactionAnswer {
  text: string;
  usage?: Partial<TokenCounts>;
}

/**
 * The seam-3 compaction model: answers from a script of texts (in order) and
 * counts its calls. It never reaches a Provider, so a strategy that compacts
 * with a model is unit-testable.
 */
export class FauxCompactionModel implements CompactionModel {
  readonly providerId = "faux";
  readonly modelId = "compact";
  readonly spec = "faux/compact";
  /** Every request the strategy made, in order. */
  readonly requests: CompactionModelRequest[] = [];
  #answers: FauxCompactionAnswer[];

  constructor(answers: FauxCompactionAnswer[] | string[] = [{ text: "a summary" }]) {
    this.#answers = answers.map((answer) => (typeof answer === "string" ? { text: answer } : answer));
  }

  get calls(): number {
    return this.requests.length;
  }

  complete(request: CompactionModelRequest): Promise<CompactionModelResponse> {
    this.requests.push(request);
    const answer = this.#answers[this.requests.length - 1] ?? this.#answers[this.#answers.length - 1];
    if (answer === undefined) throw new Error("the faux compaction model has no more answers queued");
    return Promise.resolve({
      text: answer.text,
      usage: {
        input: answer.usage?.input ?? 120,
        output: answer.usage?.output ?? 30,
        cacheRead: answer.usage?.cacheRead ?? 0,
        cacheWrite: answer.usage?.cacheWrite ?? 0,
      },
    });
  }
}

/** A message fixture: a user message with one text block. */
export function userMessage(text: string, timestamp = 1): Message {
  return { role: "user", content: [{ type: "text", text }], timestamp } as Message;
}

/** A message fixture: an assistant message with text and any tool calls. */
export function assistantMessage(
  text: string,
  toolCalls: Array<{ id: string; name?: string; arguments?: Record<string, unknown> }> = [],
  timestamp = 2,
): Message {
  return {
    role: "assistant",
    content: [
      ...(text === "" ? [] : [{ type: "text" as const, text }]),
      ...toolCalls.map((call) => ({
        type: "toolCall" as const,
        id: call.id,
        name: call.name ?? "bash",
        arguments: call.arguments ?? { command: "ls" },
      })),
    ],
    api: "faux",
    provider: "faux",
    model: "m1",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "toolUse",
    timestamp,
  } as unknown as Message;
}

/** A message fixture: the result of one tool call. */
export function toolResultMessage(toolCallId: string, text: string, timestamp = 3): Message {
  return {
    role: "toolResult",
    toolCallId,
    toolName: "bash",
    isError: false,
    content: [{ type: "text", text }],
    timestamp,
  } as Message;
}
