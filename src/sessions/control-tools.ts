/**
 * Control tools: the only way an Agent hands control to the Workflow.
 *
 * A Workflow declares its control tools and validates every call. An Agent is
 * offered only the tools of its own Role that its run can use
 * (`offeredControlTools`). A legal call records the handoff and ends the
 * Agent's turn; an illegal one — the wrong state, a second call in the same turn, or a control
 * tool called alongside other tools — changes nothing at all and returns a
 * correction to the model, which may then call a legal tool on its own.
 *
 * Ticket 18's generic engine reuses this binder: the same validation, with
 * the states and legal tools declared by the Workflow's state machine.
 */
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { TObject } from "typebox";

import type { AgentRole } from "../schema.ts";
import { defineTool, type ToolResultBody } from "../tools/tool.ts";
import type { WaitPlan } from "./wait.ts";

/** What an Agent handed over when its control tool call was accepted. */
export interface Handoff {
  tool: string;
  params: Record<string, unknown>;
  /** When the Workflow accepted it. */
  at: string;
}

/** The state a Workflow keeps while one Agent's phase runs. */
export interface ControlState {
  /** The Session's current status: the Workflow's state name. */
  status: string;
  /** The Slot whose turn it is; only that Agent can hand off. */
  activeSlot: string | null;
  /** The control tools the active Slot may call right now. */
  legal: string[];
  /** The handoff accepted in this phase, if any. */
  handoff: Handoff | null;
  /**
   * The wait a `wait` control tool call asked for (ticket 25), until the phase
   * takes it: a sleep ends the turn like a handoff does, but it hands nothing
   * over — the Workflow's state does not move.
   */
  wait: WaitPlan | null;
}

/** A control tool a Workflow offers. */
export interface ControlToolSpec {
  name: string;
  label: string;
  description: string;
  /** The Roles whose Agents may call it. */
  roles: readonly AgentRole[];
  parameters: TObject;
  /** What the Agent is told once the handoff is accepted. */
  accepted: string;
  /**
   * True when the tool is a reviewer's **review rejection** (ticket 22): it
   * declines or sends back the work under review — `request_result_changes`,
   * `request_plan_changes`, `request_task_changes`, `reject_amendment`. The
   * engine counts the accepted calls of these tools per Workflow run, which
   * is what a Session's `maxReviewRejections` limit caps (v1's
   * `--max-subagent-rejections`). A tool that rejects something else (a skill
   * install, say) is not one.
   */
  reviewRejection?: boolean;
  /**
   * True for a control tool that ends the turn **without handing anything
   * over** (ticket 25: `wait`): it sets `state.wait` instead of `state.handoff`
   * and the phase puts the Agent to wait. `prepareSleep` reads its arguments
   * and writes `state.wait`.
   */
  sleep?: boolean;
  /**
   * True for a control tool that is legal in every state of every Workflow,
   * whatever the Agent's Role (`wait`): the state's `legal` list does not apply
   * to it. Only the "one control tool call per turn, alone
   * in its turn" rules still do.
   */
  alwaysLegal?: boolean;
  /**
   * True for a control tool that only records a subscription (ticket 31:
   * `watch`). It is legal everywhere like `wait`, but it hands nothing over,
   * changes nothing of the Workflow's state and does **not** end the turn: the
   * Agent gets the result back and goes on (normally with `wait`). Its
   * arguments are read by the Factory's own `prepareSubscribe`, exactly as
   * `wait`'s are read by `prepareSleep`.
   */
  subscribe?: boolean;
  /**
   * What the run must have for the tool to be offered at all: `epic` for a tool
   * that only means something in an epic run, `issue` for one that only does in
   * a run that delivers a GitHub issue, `git-identity` for one that needs the Session's Git identity. An Agent never sees a tool that could only ever
   * refuse it.
   */
  needs?: ControlToolNeed;
  /** True for a tool that starts Subagents: its Agent is told it can wait for one to finish. */
  startsSubagents?: boolean;
}

/** What a run may lack that makes a control tool pointless (see `ControlToolSpec.needs`). */
export type ControlToolNeed = "epic" | "issue" | "git-identity";

/** Who the control tools are for: the Agent's Role and what its run has. */
export interface ControlToolSeat {
  role: AgentRole;
  has: Readonly<Record<ControlToolNeed, boolean>>;
}

/** The control tools one Agent is offered: those of its Role that its run can use. */
export function offeredControlTools(specs: readonly ControlToolSpec[], seat: ControlToolSeat): ControlToolSpec[] {
  return specs.filter((spec) => spec.roles.includes(seat.role) && (spec.needs === undefined || seat.has[spec.needs]));
}

/** What `prepareSleep` came to: the refusal to hand back, or the accepted text. */
export type SleepPreparation = { reason: string } | { accepted: string };

/** Options for binding a Workflow's control tools to one Agent. */
export interface BindControlToolsOptions {
  /** The Slot of the Agent that gets the tools. */
  slot: string;
  /** The live Workflow state, shared with the code that runs the phase. */
  state: ControlState;
  /** How many tool calls the assistant turn being executed holds. */
  toolCallsInCurrentTurn: () => number;
  /** Called with every illegal move, for the daemon log. */
  onIllegal?: (detail: { tool: string; reason: string }) => void;
  /**
   * A Workflow's own check of a control tool's arguments, run only when the
   * call is otherwise legal (right state, alone in its turn). A
   * returned reason refuses the call with the same `Correction:` tool result an
   * illegal move gets, and changes nothing.
   */
  validateTool?: (tool: string, params: Record<string, unknown>) => string | null;
  /**
   * Called for the sleep control tool (`wait`, ticket 25) once the call is
   * otherwise legal. It reads the call's arguments: a refusal comes back as a
   * reason (the same `Correction:` an illegal move gets, and nothing changes);
   * on success it records what the Agent waits for in `state.wait` and returns
   * the text the Agent is told. A Workflow's own `validateTool` is not asked
   * about a sleep call: a wait is never a Workflow state's business.
   */
  prepareSleep?: (params: Record<string, unknown>) => SleepPreparation;
  /**
   * Called for a subscribe control tool (`watch`, ticket 31) once the call is
   * otherwise legal: a refusal is a reason (the same `Correction:`), on success
   * the text the Agent is told. The tool hands nothing over and does not end
   * the turn; the Factory's own handler records the Binding. A Workflow's
   * `validateTool` is not asked about it either.
   */
  prepareSubscribe?: (params: Record<string, unknown>) => SleepPreparation | Promise<SleepPreparation>;
}

/** A fresh control state, before any phase has begun. */
export function newControlState(): ControlState {
  return { status: "", activeSlot: null, legal: [], handoff: null, wait: null };
}

/** Why a call is illegal, or null when it is legal. */
export function invalidReason(
  spec: ControlToolSpec,
  options: BindControlToolsOptions,
): string | null {
  const { state, slot } = options;
  if (state.handoff !== null) {
    return `you already called ${state.handoff.tool} in this turn; a turn takes one control tool call.`;
  }
  // A `wait` call ends the turn like a handoff does (ticket 25): a second
  // control tool in the same turn — another `wait`, or a Workflow's own — is
  // refused, and nothing changes.
  if (state.wait !== null) {
    return `you already called ${spec.sleep === true ? spec.name : "wait"} in this turn; a turn takes one control tool call.`;
  }
  if (state.activeSlot !== slot) {
    return `it is not the ${slot}'s turn (${state.activeSlot === null ? "nothing is running" : `${state.activeSlot} is working`}).`;
  }
  if (spec.alwaysLegal !== true && !state.legal.includes(spec.name)) {
    return `${spec.name} is not a legal control tool in the state ${state.status}.`;
  }
  if (options.toolCallsInCurrentTurn() > 1) {
    return `a control tool must be the only tool call in its turn, and this turn calls ${options.toolCallsInCurrentTurn()} tools.`;
  }
  return null;
}

/**
 * Wrap the control tools one Agent is offered (`offeredControlTools`): legal calls hand over and
 * end the turn, illegal ones return a correction and change nothing.
 */
export function bindControlTools(specs: readonly ControlToolSpec[], options: BindControlToolsOptions): AgentTool[] {
  return specs.map((spec) =>
    defineTool({
      name: spec.name,
      label: spec.label,
      description: spec.description,
      parameters: spec.parameters,
      execute: async (params): Promise<ToolResultBody> => {
        // A sleep control tool (`wait`, ticket 25) and a subscribe control tool
        // (`watch`, ticket 31) are read by the Factory itself; every other
        // control tool is validated by the Workflow.
        let prepared: SleepPreparation | null = null;
        let reason = invalidReason(spec, options);
        if (reason === null) {
          if (spec.sleep === true) {
            prepared = options.prepareSleep?.(params) ?? { reason: `${spec.name} is not available in this Session.` };
            if ("reason" in prepared) reason = prepared.reason;
          } else if (spec.subscribe === true) {
            prepared = (await options.prepareSubscribe?.(params)) ?? {
              reason: `${spec.name} is not available in this Session.`,
            };
            if ("reason" in prepared) reason = prepared.reason;
          } else {
            reason = options.validateTool?.(spec.name, params) ?? null;
          }
        }
        if (reason !== null) {
          options.onIllegal?.({ tool: spec.name, reason });
          const legal = options.state.legal.length === 0 ? "none" : options.state.legal.join(", ");
          return {
            content: [
              {
                type: "text",
                text:
                  `Correction: ${reason} Nothing changed, and the Session has not moved on. ` +
                  `Legal control tools for you now: ${legal}. Call one of them as the only tool call in its turn.`,
              },
            ],
            details: {},
            isError: true,
          };
        }
        if (spec.sleep === true) {
          // The turn ends here; what the Agent waits for is in `state.wait`,
          // which the phase that called this takes.
          return {
            content: [{ type: "text", text: (prepared as { accepted: string }).accepted }],
            details: {},
            terminate: true,
          };
        }
        if (spec.subscribe === true) {
          // A subscription is recorded and nothing more: the turn goes on, so
          // the Agent gets the result back and usually calls `wait` next.
          return {
            content: [{ type: "text", text: (prepared as { accepted: string }).accepted }],
            details: {},
          };
        }
        options.state.handoff = {
          tool: spec.name,
          params: params as Record<string, unknown>,
          at: new Date().toISOString(),
        };
        return {
          content: [{ type: "text", text: spec.accepted }],
          details: {},
          terminate: true,
        };
      },
    }),
  );
}
