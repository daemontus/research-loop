/**
 * Compaction (ticket 26): the strategies, the budget and the registry, in one
 * import for a strategy author (tickets 27–29) and for the Factory itself.
 *
 * See `docs/v2/compaction.md` for the contract a strategy keeps, the budget and
 * counting rules, and the invariant helper the tests share.
 */
export type {
  CompactionModel,
  CompactionModelRequest,
  CompactionModelResponse,
  CompactionOutcome,
  CompactionProvider,
  CompactionRecord,
  CompactionResult,
  CompactionStrategy,
  CompactionStrategyEntry,
} from "./types.ts";
export type { ContextBudget } from "./tokens.ts";
export {
  CHARS_PER_TOKEN,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_OUTPUT_TOKENS,
  contextBudgetFor,
  estimateMessageTokens,
  estimateMessagesTokens,
  needsCompaction,
} from "./tokens.ts";
export {
  COMPACTION_MARKER_PREFIX,
  COMPACTION_NOTE_RESERVE_TOKENS,
  COMPACTION_NOTE_SHRUNK,
  MAX_TOOL_ARG_STRING,
  MESSAGES_DROPPED_PREFIX,
  RECENT_TOOL_RESULT_MAX_CHARS,
  TOOL_ARGS_OMITTED,
  TOOL_OUTPUT_CLIPPED,
  TOOL_OUTPUT_OMITTED,
  clipToolResultContent,
  isCompactionMarker,
  lastTurnToolCallIds,
  messagesDroppedNote,
  previousSessionStartIndex,
  repairPairing,
  shrinkCompactionNote,
  stripAssistantReasoning,
  stripAssistantToolArgs,
  stripToolResultContent,
  trimToTokenBudget,
  trimToTokenBudgetWithCount,
  truncateMessages,
  truncationNotes,
  truncationStrategy,
  userMessageText,
} from "./truncate.ts";
export {
  COMPACTION_STRATEGY_NAME,
  CompactionRegistry,
  DEFAULT_COMPACTION_STRATEGY,
  PLANNED_COMPACTION_STRATEGIES,
  defaultCompactionRegistry,
  truncationEntry,
} from "./registry.ts";
export type { CompactionCompletion, CompactionHost, CompactionModelSpec, CompactionProviderOptions } from "./provider.ts";
export { compactionRecordId, compactionUsageKey, createCompactionProvider } from "./provider.ts";
