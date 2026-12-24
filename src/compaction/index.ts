/**
 * Compaction (tickets 26–29): the strategies (`truncation`,
 * `threshold-summary`, `triage-walk`, `handoff-restart`), the budget, the
 * option specs and the registry, in one import for a strategy author and for
 * the Factory itself.
 *
 * See `docs/v2/compaction.md` for the contract a strategy keeps, the budget and
 * counting rules, and the invariant helper the tests share.
 */
export type {
  CompactionHandoff,
  CompactionHandoffEntry,
  CompactionModel,
  CompactionModelRequest,
  CompactionModelResponse,
  CompactionOptionSpec,
  CompactionOptions,
  CompactionOutcome,
  CompactionProvider,
  CompactionRecord,
  CompactionResult,
  CompactionRunContext,
  CompactionStrategy,
  CompactionStrategyEntry,
  HandoffPurpose,
} from "./types.ts";
export type { ContextBudget } from "./tokens.ts";
export {
  CHARS_PER_TOKEN,
  IMAGE_TOKENS,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_OUTPUT_TOKENS,
  contextBudgetFor,
  estimateMessageTokens,
  estimateMessagesTokens,
  needsCompaction,
} from "./tokens.ts";
export {
  MAX_TOOL_ARG_STRING,
  MESSAGES_DROPPED_PREFIX,
  RECENT_TOOL_RESULT_MAX_CHARS,
  TOOL_ARGS_OMITTED,
  TOOL_OUTPUT_CLIPPED,
  TOOL_OUTPUT_OMITTED,
  clipToolResultContent,
  messagesDroppedNote,
  repairPairing,
  stripAssistantReasoning,
  stripAssistantToolArgs,
  stripToolResultContent,
  TRUNCATION_TARGET_SHARE,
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
  HANDOFF_CONTINUE_TEXT,
  HANDOFF_EMPTY_NOTE_TEXT,
  HANDOFF_MIN_NOTE_CHARS,
  HANDOFF_MIN_STATE_CHARS,
  HANDOFF_NO_STATE_TEXT,
  HANDOFF_NOTE_CLIPPED,
  HANDOFF_NOTE_HEADER,
  HANDOFF_NOTE_PREFIX,
  HANDOFF_NOTE_PROMPT,
  HANDOFF_RESTART_STRATEGY,
  HANDOFF_STATE_CLIPPED,
  HANDOFF_STATE_HEADER,
  HANDOFF_STATE_PREFIX,
  handoffBootstrap,
  handoffContinueMessage,
  handoffFreshContext,
  handoffNoteMessage,
  handoffRestartEntry,
  handoffRestartStrategy,
  handoffStateMessage,
  isHandoffContinue,
  isHandoffMessage,
  isHandoffNote,
  isHandoffState,
  normaliseHandoffNote,
} from "./handoff-restart.ts";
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
