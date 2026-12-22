/**
 * Compaction (tickets 26–28): the strategies (`truncation`,
 * `threshold-summary`, `triage-walk`), the budget, the option specs and the
 * registry, in one import for a strategy author (tickets 28–29) and for the
 * Factory itself.
 *
 * See `docs/v2/compaction.md` for the contract a strategy keeps, the budget and
 * counting rules, and the invariant helper the tests share.
 */
export type {
  CompactionModel,
  CompactionModelRequest,
  CompactionModelResponse,
  CompactionOptionSpec,
  CompactionOptions,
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
  COMPACTION_OPTION_NAME,
  COMPACTION_STRATEGY_NAME,
  CompactionRegistry,
  DEFAULT_COMPACTION_STRATEGY,
  PLANNED_COMPACTION_STRATEGIES,
  checkOptionSpecs,
  defaultCompactionRegistry,
  resolveCompactionOptions,
  truncationEntry,
} from "./registry.ts";
export {
  DEFAULT_OLDEST_PERCENT,
  DEFAULT_THRESHOLD_PERCENT,
  MAX_PERCENT,
  MIN_PERCENT,
  OLDEST_PERCENT_OPTION,
  THRESHOLD_PERCENT_OPTION,
  THRESHOLD_SUMMARY_NOTE_PREFIX,
  THRESHOLD_SUMMARY_OPTIONS,
  THRESHOLD_SUMMARY_PROMPT,
  THRESHOLD_SUMMARY_STRATEGY,
  isThresholdSummaryNote,
  oldestUnitCount,
  thresholdSummaryEntry,
  thresholdSummaryNote,
  thresholdSummaryNoteText,
  thresholdSummaryStrategy,
} from "./threshold-summary.ts";
export { historyStartOf, interactionUnits } from "./units.ts";
export {
  DEFAULT_WINDOW_SIZE,
  MAX_WINDOW_SIZE,
  MIN_WINDOW_SIZE,
  TRIAGE_NOTE_PREFIX,
  TRIAGE_SESSION_HEADER,
  TRIAGE_WALK_OPTIONS,
  TRIAGE_WALK_PROMPT,
  TRIAGE_WALK_STRATEGY,
  WINDOW_SIZE_OPTION,
  interactionId,
  isTriageNote,
  parseTriageWindowAnswer,
  renderTriageMessage,
  renderTriageSession,
  triageNote,
  triageNoteText,
  triageWalkEntry,
  triageWalkStrategy,
  triageWindowQuestion,
} from "./triage-walk.ts";
export type { TriageDecision, TriageDecisionKind, TriageWindowAnswer } from "./triage-walk.ts";
export type { CompactionCompletion, CompactionHost, CompactionModelSpec, CompactionProviderOptions } from "./provider.ts";
export { compactionRecordId, compactionUsageKey, createCompactionProvider } from "./provider.ts";
