/**
 * The Workflow authoring API (R2): the one module a Workflow imports
 * everything it needs from.
 *
 * A Workflow is TypeScript code in the bundle, under `src/workflows/` (see
 * `docs/v2/SPEC.md` → Out of Scope: a Workflow is never data). Write one
 * against this module:
 *
 * ```ts
 * import type { WorkflowDefinition } from "./index.ts";
 * import { stringParam, validateSubagentProposals } from "./index.ts";
 * ```
 *
 * It exports, and nothing else:
 *
 * - **what a Workflow is**: `WorkflowDefinition<D>` with its `SlotSpec`s
 *   (`SlotOverlay`, `SlotOverlayWhen`, `WorkflowOptionSpec`), its
 *   `ControlToolSpec`s, the `Handoff` a transition is handed, its
 *   states (`AgentState`, `FinalApprovalState`, `TerminalState`, `WorkflowState`,
 *   `ViewRequest`) and the contexts they run in (`OpeningContext`,
 *   `TransitionContext`, `ValidateContext`, `FinalApprovalContext`,
 *   `TerminalLogContext`, `OpeningMessage`, `OpeningPurpose`);
 * - **the Factory's effects**: `WorkflowHost` (`checkpoint`, `integrate`,
 *   `deleteNotes`, `installSkill`, `skillLookup`, `savePlan`, `saveIssueSet`,
 *   `epic`, `validateSkillProposal`, `validateSubagentProposal`, `runSubagent`,
 *   `runSubagents`, `startSubagents`, `subagentOutcomes`, `options`, `limits`,
 *   `log`) and their payloads
 *   (`SkillProposal`, `SkillInstallOutcome`, `SkillProposalContext`,
 *   `SubagentRequest`, `SubagentOutcome`, `SubagentProposalContext`,
 *   `EpicHost`, `WorkflowBinding`);
 * - **the engine**: `runWorkflow`, `WorkflowEngineHost` (the Factory's side of
 *   a run; a fake one tests a Workflow without Podman), `PhaseRequest`,
 *   `WorkflowRunResult`, and the authoring helpers `validateWorkflowDefinition`,
 *   `WorkflowDefinitionError`, `effectiveSlot`, `slotOverlayFor`,
 *   `validateSubagentProposals`, `nudgeMessage`, `MAX_NUDGES`;
 * - **reading handoff arguments**: `stringParam`, `stringListParam`.
 *
 * The built-in Workflows are not re-exported here (this module imports
 * nothing from them, so a Workflow module can import it without a cycle):
 * `BUILTIN_WORKFLOWS`, `WorkflowRegistry` and `workflowInfoOf` are in
 * `registry.ts`, the Plan model is in `plan.ts` and the planner Workflow's
 * issue-set model is in `issue-set.ts`.
 *
 * `docs/v2/workflows.md` is the guide; its example is compiled by
 * `test/workflow-author-api.test.ts`, which also checks that every name
 * exported here is documented there.
 */
export type {
  AgentState,
  EpicHost,
  FinalApprovalContext,
  FinalApprovalState,
  OpeningContext,
  OpeningMessage,
  OpeningPurpose,
  SkillInstallOutcome,
  SkillProposal,
  SkillProposalContext,
  SlotOverlay,
  SlotOverlayWhen,
  SlotSpec,
  SubagentOutcome,
  SubagentProposalContext,
  SubagentRequest,
  TerminalLogContext,
  TerminalState,
  TransitionContext,
  ValidateContext,
  ViewRequest,
  WorkflowBinding,
  WorkflowDefinition,
  WorkflowHost,
  WorkflowOptionSpec,
  WorkflowState,
} from "./types.ts";
export {
  effectiveSlot,
  MAX_NUDGES,
  MAX_PHASE_REQUESTS,
  nudgeMessage,
  runWorkflow,
  slotOverlayFor,
  validateSubagentProposals,
  validateWorkflowDefinition,
  WorkflowDefinitionError,
  type PhaseRequest,
  type WorkflowEngineHost,
  type WorkflowRunResult,
} from "./engine.ts";
export { stringListParam, stringParam } from "./params.ts";
export { changesRequestedText, requiredChanges } from "./review-loop.ts";
export type { ControlToolSpec, Handoff } from "../sessions/control-tools.ts";
