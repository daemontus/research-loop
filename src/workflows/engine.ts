/**
 * The generic Workflow engine (ticket 18): drives one Session's state machine.
 *
 * The engine is small on purpose. It walks the Workflow's states:
 *
 * - an **Agent state** runs one phase of the Slot's Agent (`host.runPhase`):
 *   the engine hands the host the state id (which is the Session status), the
 *   legal control tools, the opening message and the view; the phase ends when
 *   the Agent calls a legal control tool (what it may call is enforced when the
 *   tool is invoked — see `src/sessions/control-tools.ts` — so an illegal call
 *   changes nothing and gets a correction), and a turn that ends without one
 *   gets a nudge. Then the state's `transition` runs (mutating the data and
 *   calling the Factory's effects) and names the next state.
 * - a **final-approval state** waits for the Operator's Final approval
 *   (`host.awaitFinalApproval`), then `onApproved` names the next state.
 * - a **terminal state** ends the run: `completed`, `failed` or `aborted`.
 *
 * **Recovery** is replay: `runWorkflow` starts again from `initialState` with
 * a fresh `initialData()` and walks the same transitions in the same order.
 * Nothing is repeated, because the host's `runPhase` reads the Agent's
 * transcript: a phase whose handoff is already recorded returns it without
 * asking the model, and the effects a transition calls are idempotent (a
 * keyed Checkpoint, an Integration that is already applied, an installed
 * skill). That is why `data` must be rebuilt by the transitions — it is the
 * only state the engine carries in memory.
 *
 * The engine also holds the shared pieces every Workflow uses: the nudge
 * text, the authoring helpers (`effectiveSlot`, `slotOverlayFor`,
 * `validateSubagentProposals`), the definition check (authoring errors fail
 * loudly when a registry is built, not in the middle of a Session) and the
 * `runWorkflow` loop itself. `src/workflows/index.ts` is the one module a
 * Workflow imports all of it from.
 */
import type { Handoff } from "../sessions/control-tools.ts";
import { reviewRejectionLimitMessage } from "../sessions/limits.ts";
import type { TranscriptPurpose } from "../schema.ts";
import type { AcceptedResult } from "../notifications/content.ts";
import type {
  AgentState,
  OpeningMessage,
  SlotOverlay,
  SlotSpec,
  TerminalState,
  ViewRequest,
  WorkflowDefinition,
  WorkflowHost,
} from "./types.ts";

/** How many turns in a row may end without a control tool before a phase fails. */
export const MAX_NUDGES = 3;

/**
 * How many model requests an Agent may make in one phase before the Factory
 * asks the Operator whether it is still getting anywhere.
 */
export const MAX_PHASE_REQUESTS = 1000;

/** Every overlay a Slot may name. */
const SLOT_OVERLAYS: readonly string[] = ["persistent", "scratch", "read-only"];

/**
 * The overlay a Slot really uses for a Session's effective options
 * (ticket 21): its declared `overlay`, or `overlayWhen.overlay` when the
 * option `overlayWhen` names is true.
 */
export function slotOverlayFor(
  slot: SlotSpec,
  options: Readonly<Record<string, boolean>> | undefined,
): SlotOverlay {
  if (slot.overlayWhen !== undefined && options?.[slot.overlayWhen.option] === true) return slot.overlayWhen.overlay;
  return slot.overlay;
}

/** A Slot as a Session with these options runs it: the same Slot with its effective overlay. */
export function effectiveSlot(slot: SlotSpec, options: Readonly<Record<string, boolean>> | undefined): SlotSpec {
  const overlay = slotOverlayFor(slot, options);
  return overlay === slot.overlay ? slot : { ...slot, overlay };
}

/**
 * The Factory's check of every child of **one** `propose_subagent` call, as
 * the whole proposal it is (ticket 22): the tree limits count the batch as the
 * batch it is, so each child is checked with `{ index, batchSize }` and the
 * first refusal is returned. A Workflow that spawns Subagents calls this from
 * the state's `validate`, so an over-limit proposal is a `Correction:` the
 * orchestrator can act on and nothing is created.
 *
 * ```ts
 * const parsed = parseSubagentProposals(params);
 * if (!parsed.ok) return parsed.reason;
 * return validateSubagentProposals(context.host, parsed.children);
 * ```
 */
export function validateSubagentProposals(
  host: WorkflowHost,
  children: readonly object[],
): string | null {
  for (let index = 0; index < children.length; index += 1) {
    const reason = host.validateSubagentProposal(
      { ...(children[index] as Record<string, unknown>) },
      { index, batchSize: children.length },
    );
    if (reason !== null) return reason;
  }
  return null;
}

/** The message injected when a turn ends without a control tool. */
export function nudgeMessage(status: string, legal: readonly string[]): string {
  return (
    "You ended your turn without calling a control tool, so nothing was handed over and the Session " +
    `has not moved on (state: ${status}). If your work is not finished, carry on with your tools. If it is finished, ` +
    `call ${legal.join(" or ")}, as the only tool call in its turn. If you are waiting for something, call \`wait\`.`
  );
}

/** One Agent phase the engine asks the host to run. */
export interface PhaseRequest {
  /** The state's id: also the Session status the phase writes. */
  state: string;
  /** The Slot whose Agent acts. */
  slot: string;
  /** The control tools legal in this state. */
  legal: readonly string[];
  /** The opening message: its purpose and its text. */
  purpose: TranscriptPurpose;
  text: string;
  /** Which visit to this state this is, 1-based. */
  round: number;
  /** The view to act in; null means the Slot's own overlay. */
  view: ViewRequest | null;
}

/**
 * What the engine needs from the Factory. Everything that touches a Container,
 * a transcript, the store or the Sandbox store is behind this seam, so the
 * engine loop itself can be tested with a fake host.
 */
export interface WorkflowEngineHost<D> {
  /** The Session's prompt. */
  prompt: string;
  autoApproveFinal: boolean;
  /**
   * The Subagent this run is, or null for the Session's own Workflow run
   * (ticket 22). It decides what the tree limits do at their cap: the
   * Session's own run is **blocked** for the Operator, a Subagent's run ends
   * with the reason and its parent orchestrator is told.
   */
  subagentId: string | null;
  /** The engine's current `data` (for argument validation inside control tools). */
  data: () => D;
  /** Run one Agent phase: returns the accepted handoff (from the transcript when a restart replays it). */
  runPhase: (request: PhaseRequest) => Promise<Handoff>;
  /** Write the Session's status (a state id). */
  setStatus: (state: string) => void;
  /** Raise the Final-approval notification and wait for the Operator's Final approval. */
  awaitFinalApproval: (state: string, result: AcceptedResult | null) => Promise<void>;
  /**
   * Called when the **Session's own** run reached its review-rejection limit
   * (ticket 22): its reviewer rejected the work as often as the Session's
   * `maxReviewRejections` allows. The Factory **blocks** the Session for the
   * Operator (pause reason `review_limit`, a needs-you item and a notice) and
   * the run's next phase parks at the pause gate, so no further model request
   * is made until the Operator resumes it. A replayed rejection is not a new
   * one: the Factory does not block again for a rejection it had already
   * counted before a restart.
   *
   * A Subagent's run never calls this: the engine ends it at the limit and the
   * Subagent's record says `failed` with the reason.
   */
  blockForReviewRejectionLimit: (detail: ReviewRejectionBlock) => void;
  /** The Factory's effects. */
  effects: WorkflowHost;
  /** A log line for the daemon log, without the Session prefix. */
  log: (line: string) => void;
}

/** Which reviewed item reached the Session's review-rejection limit, and how. */
export interface ReviewRejectionBlock {
  /** What was rejected, as the state's `reviewItem` names it. */
  item: string;
  /** How often this item was rejected since it was last accepted. */
  rejections: number;
  /** Every rejection of the run so far: it never goes back, so it tells one block from the next. */
  total: number;
  limit: number;
  tool: string;
}

/** What a run ended in. */
export interface WorkflowRunResult<D> {
  state: string;
  data: D;
  outcome: "completed" | "failed" | "aborted";
  /** Why a failed state failed. */
  message: string | null;
  /** The log line for the terminal state (already formatted, without the Session prefix). */
  log: string;
}

/**
 * Drive one Session's state machine to a terminal state. See the module
 * comment for how states run and how recovery replays them.
 */
export async function runWorkflow<D>(
  workflow: WorkflowDefinition<D>,
  host: WorkflowEngineHost<D>,
  data: D = workflow.initialData(),
): Promise<WorkflowRunResult<D>> {
  const visits = new Map<string, number>();
  let stateId = workflow.initialState;
  // How often this run's reviewers have rejected each item since it was last
  // accepted. A recovery replays the same handoffs from the transcripts, so the
  // counts rebuild themselves exactly.
  const rejected = new Map<string, number>();
  let total = 0;
  for (;;) {
    const state = workflow.states[stateId];
    if (state === undefined) {
      throw new Error(`the ${workflow.name} Workflow reached an unknown state ${JSON.stringify(stateId)}`);
    }
    if (state.kind === "terminal") {
      return {
        state: stateId,
        data,
        outcome: state.outcome,
        message: state.message ?? null,
        log: terminalLog(state, data, host.autoApproveFinal),
      };
    }
    if (state.kind === "final-approval") {
      host.setStatus(stateId);
      host.log(state.log);
      const result = workflow.result?.(data) ?? null;
      await host.awaitFinalApproval(stateId, result);
      stateId = await state.onApproved({ data, host: host.effects, prompt: host.prompt });
      continue;
    }
    const visit = (visits.get(stateId) ?? 0) + 1;
    visits.set(stateId, visit);
    const opening: OpeningMessage = state.opening({ data, prompt: host.prompt, visit, host: host.effects });
    const item = state.reviewItem?.(data) ?? "the work";
    const handoff = await host.runPhase({
      state: stateId,
      slot: state.slot,
      legal: legalHere(workflow, state, host.effects),
      purpose: opening.purpose,
      text: opening.text,
      round: visit,
      view: state.view === undefined ? null : state.view(data),
    });
    const rejection = isReviewRejection(workflow, handoff.tool);
    const itemKey = `${stateId}\u0000${item}`;
    const rejections = (rejected.get(itemKey) ?? 0) + 1;
    if (rejection) {
      rejected.set(itemKey, rejections);
      total += 1;
    } else {
      rejected.delete(itemKey);
    }
    const limit = host.effects.limits.maxReviewRejections;
    if (rejection && limit !== null && rejections >= limit && host.subagentId !== null) {
      // v1's rejection cap, for a child run: a child orchestrator's session
      // ended when the cap was reached. Here the Subagent's run fails with the
      // reason (the engine stops asking the worker), and its parent
      // orchestrator is told in the Subagent's outcome. The transition does
      // not run: nothing of this rejection is carried on.
      const message = reviewRejectionLimitMessage(limit, rejections, handoff.tool, item);
      host.log(message);
      return { state: "failed", data, outcome: "failed", message, log: message };
    }
    const next = await state.transition({
      data,
      handoff,
      host: host.effects,
      prompt: host.prompt,
      autoApproveFinal: host.autoApproveFinal,
    });
    if (workflow.states[next] === undefined) {
      throw new Error(
        `the ${workflow.name} Workflow's transition from ${JSON.stringify(stateId)} named an unknown state ${JSON.stringify(next)}`,
      );
    }
    stateId = next;
    if (rejection && limit !== null && rejections >= limit) {
      // v1's rejection cap, for the Session's own run: the main run went to
      // the human instead of looping again. The rejection stands (the worker
      // has the reviewer's required changes) and the Factory blocks the
      // Session: the next phase parks at the pause gate until the Operator
      // resumes it, and a further rejection blocks it again.
      host.blockForReviewRejectionLimit({ item, rejections, total, limit, tool: handoff.tool });
    }
  }
}

/**
 * The state's legal control tools as this run has them: a tool that is not
 * offered because the run has no epic or no issue is not named as legal either.
 */
function legalHere<D>(workflow: WorkflowDefinition<D>, state: AgentState<D>, effects: WorkflowHost): readonly string[] {
  return state.legal.filter((name) => {
    const needs = workflow.controlTools.find((spec) => spec.name === name)?.needs;
    if (needs === "epic") return effects.epic.graph() !== null;
    if (needs === "issue") return effects.issue !== null;
    return true;
  });
}

/** True when the handoff is one of the Workflow's review-rejection control tools (ticket 22). */
function isReviewRejection<D>(workflow: WorkflowDefinition<D>, tool: string): boolean {
  return workflow.controlTools.some((spec) => spec.name === tool && spec.reviewRejection === true);
}

function terminalLog<D>(state: TerminalState<D>, data: D, autoApproveFinal: boolean): string {
  if (state.log !== undefined) return state.log({ data, autoApproveFinal });
  return state.outcome;
}

/** An authoring error in a Workflow definition. */
export class WorkflowDefinitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowDefinitionError";
  }
}

/**
 * Check a Workflow definition for authoring errors before any Session runs it:
 * unique Slot ids and option names, every Agent state naming a declared Slot,
 * its legal tools declared in `controlTools` with a Role the Slot's Role has
 * and listed once, no legal tool shared by two states of one Slot (the
 * recovery rule), an `overlayWhen` naming a declared option, a terminal state
 * called `completed`, and default bindings that name declared Slots.
 */
export function validateWorkflowDefinition<D>(workflow: WorkflowDefinition<D>): void {
  const fail = (message: string): never => {
    throw new WorkflowDefinitionError(`Workflow ${JSON.stringify(workflow.name)}: ${message}`);
  };
  if (workflow.name.trim() === "") fail("has no name");
  if (workflow.slots.length === 0) fail("declares no Slots");
  const options = workflow.options ?? {};
  for (const [name, spec] of Object.entries(options)) {
    if (name.trim() === "" || name !== name.trim()) fail(`declares an option with an unusable name ${JSON.stringify(name)}`);
    if (spec.type !== "boolean") fail(`declares the option ${name} with the unknown type ${JSON.stringify(spec.type)}`);
    if (typeof spec.default !== "boolean") fail(`declares the option ${name} with a non-boolean default`);
    if (spec.description.trim() === "") fail(`declares the option ${name} with no description`);
  }
  const slots = new Map(workflow.slots.map((slot) => [slot.id, slot]));
  if (slots.size !== workflow.slots.length) fail("declares the same Slot id twice");
  for (const slot of workflow.slots) {
    if (slot.id.trim() === "" || slot.id !== slot.id.trim()) fail(`has a Slot with an unusable id ${JSON.stringify(slot.id)}`);
    if (slot.name.trim() === "") fail(`Slot ${slot.id} has no name`);
  }
  const tools = new Map(workflow.controlTools.map((tool) => [tool.name, tool]));
  if (tools.size !== workflow.controlTools.length) fail("declares the same Control tool twice");
  for (const slot of workflow.slots) {
    if (slot.notes !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(slot.notes)) {
      fail(`Slot ${slot.id} has an unusable Notes name ${JSON.stringify(slot.notes)}`);
    }
    if (!SLOT_OVERLAYS.includes(slot.overlay)) {
      fail(`Slot ${slot.id} has an unknown overlay ${JSON.stringify(slot.overlay)}`);
    }
    if (slot.overlayWhen !== undefined) {
      if (options[slot.overlayWhen.option] === undefined) {
        fail(
          `Slot ${slot.id} uses the overlay of the option ${JSON.stringify(slot.overlayWhen.option)}, which the Workflow ` +
            `does not declare (its options: ${Object.keys(options).join(", ") || "none"})`,
        );
      }
      if (!SLOT_OVERLAYS.includes(slot.overlayWhen.overlay)) {
        fail(`Slot ${slot.id} has an unknown overlayWhen overlay ${JSON.stringify(slot.overlayWhen.overlay)}`);
      }
      if (slot.overlayWhen.overlay === slot.overlay) {
        fail(`Slot ${slot.id} has an overlayWhen that names its own overlay ${JSON.stringify(slot.overlay)}`);
      }
    }
  }
  const states = Object.entries(workflow.states);
  if (workflow.states[workflow.initialState] === undefined) {
    fail(`has no initial state ${JSON.stringify(workflow.initialState)}`);
  }
  let terminalOutcomes = { completed: false, failed: false, aborted: false };
  // The legal tools each Slot already has in another state: recovery counts
  // the accepted calls of a state's legal tools in the Slot's whole
  // transcript, so two states of one Slot may not share one.
  const legalOwner = new Map<string, string>();
  for (const [id, state] of states) {
    if (id.trim() === "") fail("has a state with an empty id");
    if (state.kind === "terminal") {
      // The Factory writes the Session's status from the state the engine
      // ended in, and a Session's terminal statuses are the schema's own three
      // (`completed`, `failed`, `aborted`): a Workflow's completed terminal
      // state must be `completed` itself, or the Session would end in a
      // status no client knows.
      if (state.outcome === "completed" && id !== "completed") {
        fail(
          `has a terminal state ${JSON.stringify(id)} with the outcome completed: the state a Session completes ` +
            "in must be called `completed`",
        );
      }
      terminalOutcomes = { ...terminalOutcomes, [state.outcome]: true };
      continue;
    }
    if (state.kind === "final-approval") {
      if (state.log.trim() === "") fail(`final-approval state ${id} has no log line`);
      continue;
    }
    validateAgentState(id, state, workflow.slots, tools, fail);
    const seenTools = new Set<string>();
    for (const toolName of state.legal) {
      if (seenTools.has(toolName)) fail(`state ${id} lists ${JSON.stringify(toolName)} twice in its legal tools`);
      seenTools.add(toolName);
      const key = `${state.slot}\u0000${toolName}`;
      const owner = legalOwner.get(key);
      if (owner !== undefined) {
        fail(
          `states ${owner} and ${id} are both Slot ${JSON.stringify(state.slot)} and both list the legal tool ` +
            `${JSON.stringify(toolName)}: two states of one Slot may not share a legal tool (recovery counts ` +
            "a state's handoffs by tool in the Slot's whole transcript)",
        );
      }
      legalOwner.set(key, id);
    }
  }
  if (!terminalOutcomes.completed) fail("has no `completed` terminal state");
  for (const [slotId, binding] of Object.entries(workflow.defaultBindings ?? {})) {
    if (!slots.has(slotId)) fail(`has a default binding for an unknown Slot ${JSON.stringify(slotId)}`);
    if (binding.definition.trim() === "") fail(`has an empty default binding for Slot ${slotId}`);
  }
}

function validateAgentState<D>(
  id: string,
  state: AgentState<D>,
  slots: readonly SlotSpec[],
  tools: Map<string, { name: string; roles: readonly string[] }>,
  fail: (message: string) => never,
): void {
  const slot = slots.find((candidate) => candidate.id === state.slot);
  if (slot === undefined) fail(`state ${id} names an unknown Slot ${JSON.stringify(state.slot)}`);
  if (state.legal.length === 0) fail(`state ${id} declares no legal Control tool`);
  for (const toolName of state.legal) {
    const tool = tools.get(toolName);
    if (tool === undefined) fail(`state ${id} lists ${JSON.stringify(toolName)}, which is not a declared Control tool`);
    if (!tool.roles.includes(slot.role)) {
      fail(`state ${id} lists ${tool.name}, which the ${slot.role} Role of Slot ${slot.id} does not have`);
    }
  }
  if (typeof state.opening !== "function") fail(`state ${id} has no opening`);
  if (typeof state.transition !== "function") fail(`state ${id} has no transition`);
}
