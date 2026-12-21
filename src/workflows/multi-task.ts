/**
 * The multi-task Workflow (ticket 20): a read-only orchestrator splits the
 * work into **Subagents** and a reviewer decides the orchestrator's overall
 * result.
 *
 * The orchestrator's Slot is `read-only`: every one of its phases sees the
 * current Sandbox stack through a throw-away view mounted read-only, whatever
 * its Agent definition allows, so it reads what the Subagents produced and
 * cannot change it. It calls `propose_subagent { workflow, brief, tier? }`;
 * the child is a Workflow run of its own (one-shot, planned one-shot or
 * multi-task, recursively) in the same Session, with its own Agents,
 * Checkpoints, reviewer and Notes. In this ticket Subagents run **one at a
 * time**: the child runs to a terminal state inside the transition, and its
 * report, its own reviewer's verdict and whether its Checkpoints integrated
 * come back to the orchestrator in the opening message of its next visit.
 *
 * The orchestrator finishes with `submit_result`; the Workflow's own reviewer
 * (a fresh Agent of the Session's reviewer Slot, or of the parent Subagent's)
 * sees the prompt, the orchestrator's submission and the recorded Subagents'
 * reports and verdicts — and nothing else of them: no transcript, no Notes and
 * no Overlay. It accepts (`accept_result`) or asks for changes
 * (`request_result_changes`, at most `MAX_REVIEW_ROUNDS` rounds).
 *
 * Integration happens where each Subagent is accepted: the child Workflow's
 * own transitions call `host.integrate` on its Slots, fast-forward only. An
 * Integration Conflict does not fail the Session: the conflicting Checkpoint
 * is not applied and the orchestrator is told the paths (ticket 21 adds an
 * integration worker for them). The orchestrator itself owns no Overlay, so
 * acceptance has nothing to integrate.
 */
import { Type } from "typebox";

import { resultFromHandoff } from "../notifications/content.ts";
import type { ControlToolSpec, Handoff } from "../sessions/control-tools.ts";
import { ONE_SHOT_CONTROL_TOOLS, stringParam } from "./one-shot.ts";
import type { OpeningMessage, SubagentOutcome, WorkflowDefinition } from "./types.ts";

/** The multi-task Workflow's name. */
const MULTI_TASK_WORKFLOW = "multi-task";
/** How many times the reviewer may send the orchestrator's result back before the Session fails. */
const MAX_ORCHESTRATOR_ROUNDS = 25;

/** The orchestrator's control tools, plus the reviewer's, of the multi-task Workflow. */
export const PROPOSE_SUBAGENT = "propose_subagent";
export const MT_SUBMIT_RESULT = "submit_result";
export const MT_ACCEPT_RESULT = "accept_result";
export const MT_REQUEST_RESULT_CHANGES = "request_result_changes";

const submitResultTool: ControlToolSpec = {
  name: MT_SUBMIT_RESULT,
  label: "Submit Result",
  description:
    "Hand the Session's overall result to the reviewer once the work is done and the Subagents have reported. " +
    "Give a one-line summary, a report (what was done, where the artifacts are, how it was verified, any " +
    "deviation) and the artifacts. It ends your turn; the reviewer accepts it or asks for changes.",
  roles: ["orchestrator"],
  parameters: Type.Object({
    summary: Type.String({ description: "One line: what the Session achieved." }),
    report: Type.String({
      description: "What was done, where the artifacts are, how it was verified, and any deviation.",
    }),
    artifacts: Type.Optional(
      Type.Array(Type.String(), { description: "Paths of the files the work produced, relative to /sandbox." }),
    ),
  }),
  accepted: "Your result was submitted to the reviewer. End your turn and wait for its verdict.",
};

const proposeSubagentTool: ControlToolSpec = {
  name: PROPOSE_SUBAGENT,
  label: "Propose Subagent",
  description:
    "Delegate one unit of work to a Subagent: a child Workflow run in this Session with its own Agents, " +
    "reviewer and Checkpoints. Give the child Workflow's name (`one-shot`, `planned-one-shot` or `multi-task`), " +
    "a clear brief (a goal, the paths it owns and its acceptance criteria), and optionally the name of a Tier " +
    "from this Session's launch configuration instead of the Session's own bindings. The Subagent runs to " +
    "completion before you act again; its report, its own reviewer's verdict and whether it integrated are " +
    "handed back to you. A control tool must be the only tool call in its turn.",
  roles: ["orchestrator"],
  parameters: Type.Object({
    workflow: Type.String({
      minLength: 1,
      description: "the child Workflow's name: `one-shot`, `planned-one-shot` or `multi-task`",
    }),
    brief: Type.String({
      minLength: 1,
      description: "what the Subagent must do: the goal, the paths it owns, and its acceptance criteria",
    }),
    tier: Type.Optional(
      Type.String({
        minLength: 1,
        description: "the name of a Tier from this Session's launch configuration, or omit it for the Session's own bindings",
      }),
    ),
  }),
  accepted: "The Subagent will run now; its outcome comes back to you on your next turn.",
};

const reviewerTools = ONE_SHOT_CONTROL_TOOLS.filter(
  (tool) => tool.name === "accept_result" || tool.name === "request_result_changes",
);

const MULTI_TASK_CONTROL_TOOLS: readonly ControlToolSpec[] = [
  proposeSubagentTool,
  submitResultTool,
  ...reviewerTools,
];

/** How the orchestrator's next visit opens. */
type OrchestratorOpening = "task" | "subagent-result" | "changes-requested";

/** What a transition carries from one state to the next: rebuilt by replaying the transitions. */
export interface MultiTaskData {
  opening: OrchestratorOpening;
  /** How many `propose_subagent` handoffs were accepted: the Subagent keys count from 1. */
  proposed: number;
  /** The outcome of the last Subagent the orchestrator proposed. */
  lastOutcome: SubagentOutcome | null;
  /** Every Subagent outcome so far, in the order they were proposed (what the reviewer is shown). */
  outcomes: SubagentOutcome[];
  /** The submission under review (or the last one rejected). */
  submission: Handoff | null;
  /** The submission the reviewer accepted: the Session's accepted result. */
  acceptedSubmission: Handoff | null;
  /** The reviewer's `request_result_changes` handoff. */
  changes: Handoff | null;
  /** How many times the reviewer sent the orchestrator's result back. */
  rounds: number;
  /** The reviewer's verdict, once it accepted. */
  verdict: string | null;
}

/** The message that starts the orchestrator's work. */
function orchestratorTaskMessage(prompt: string): string {
  return [
    "## Task",
    prompt,
    "",
    "You are the orchestrator of this multi-task Session: you are read-only, and you split the work into Subagents.",
    "",
    `- Call ${PROPOSE_SUBAGENT} with a child workflow (\`one-shot\`, \`planned-one-shot\` or \`multi-task\`), a clear ` +
      "brief (the goal, the paths it owns, its acceptance criteria) and optionally the name of a Tier of this " +
      "Session. One Subagent runs at a time; its report, its own reviewer's verdict and whether its Checkpoints " +
      "integrated come back to you on your next turn.",
    "- Check what each Subagent really produced in /sandbox before you decide what happens next.",
    `- When the whole task is done, call ${MT_SUBMIT_RESULT} with a summary, a report and the artifacts.`,
    "- A control tool must be the only tool call in its turn.",
  ].join("\n");
}

function outcomeLines(outcome: SubagentOutcome): string[] {
  const lines = [
    `- ${outcome.id} (${outcome.workflow}, depth ${outcome.depth}${outcome.tier === null ? "" : `, Tier ${outcome.tier}`}): ` +
      `${outcome.status}`,
  ];
  if (outcome.result !== null) {
    lines.push(`  - Summary: ${outcome.result.summary}`);
    lines.push(`  - Report:\n${outcome.result.report}`);
    lines.push(
      `  - Artifacts: ${outcome.result.artifacts.length === 0 ? "(none given)" : outcome.result.artifacts.join(", ")}`,
    );
  }
  if (outcome.verdict !== null) lines.push(`  - Verdict of its reviewer: ${outcome.verdict}`);
  lines.push(`  - Integration: ${outcome.integration}`);
  if (outcome.integration === "conflict") {
    lines.push(
      `  - Conflict: its Checkpoint was not applied; both sides changed: ` +
        `${outcome.conflictPaths.length === 0 ? "(no paths reported)" : outcome.conflictPaths.join(", ")}`,
    );
  }
  if (outcome.error !== null) lines.push(`  - Why it did not complete: ${outcome.error}`);
  return lines;
}

/** The opening that hands a Subagent's outcome back to the orchestrator. */
function subagentOutcomeMessage(outcome: SubagentOutcome): string {
  return [
    `## Subagent ${outcome.id} is over (${outcome.status})`,
    "",
    ...outcomeLines(outcome),
    "",
    "Decide what happens next: propose another Subagent, or finish the work with " +
      `${MT_SUBMIT_RESULT} { summary, report, artifacts? }.`,
  ].join("\n");
}

/** The opening that sends the orchestrator back with the reviewer's required changes. */
function orchestratorChangesRequestedMessage(handoff: Handoff): string {
  const feedback = typeof handoff.params.feedback === "string" ? handoff.params.feedback : "";
  const required = Array.isArray(handoff.params.required) ? (handoff.params.required as unknown[]) : [];
  const list = required.map((item) => `- ${String(item)}`).join("\n");
  return [
    "The reviewer requested changes to your result.",
    "",
    "## Feedback",
    feedback,
    "",
    "## Required changes",
    list === "" ? "- (none listed)" : list,
    "",
    "Propose Subagents for what is still missing (or check theirs in /sandbox), then call " +
      `${MT_SUBMIT_RESULT} again with your updated report.`,
  ].join("\n");
}

/**
 * The message that gives the multi-task reviewer the prompt, the
 * orchestrator's submission and — only — the Subagents' recorded reports and
 * verdicts. Nothing of a child's transcript, Notes or other output is here.
 */
function reviewerOverallMessage(
  prompt: string,
  submission: Handoff,
  outcomes: readonly SubagentOutcome[],
  round: number,
): string {
  const summary = stringParam(submission.params.summary, "");
  const report = typeof submission.params.report === "string" ? submission.params.report : "";
  const artifacts = Array.isArray(submission.params.artifacts) ? (submission.params.artifacts as unknown[]) : [];
  const lines = [
    "## Task (what the Operator asked for)",
    prompt,
    "",
    `## The orchestrator's submission (round ${round})`,
    `- Summary: ${summary}`,
    "",
    report,
    "",
    `- Artifacts: ${artifacts.length === 0 ? "(none given)" : artifacts.map((item) => String(item)).join(", ")}`,
    "",
  ];
  if (outcomes.length === 0) {
    lines.push("## Subagents", "No Subagent was proposed: the orchestrator did this Session's work itself.", "");
  } else {
    lines.push("## Subagents (each one's report and its own reviewer's verdict, as recorded)", "");
    for (const outcome of outcomes) lines.push(...outcomeLines(outcome), "");
  }
  lines.push(
    "Inspect the Sandbox in /sandbox (read-only) and call " +
      `${MT_ACCEPT_RESULT} or ${MT_REQUEST_RESULT_CHANGES}.`,
  );
  return lines.join("\n");
}

/** The multi-task Workflow: its Slots, control tools, states and transitions. */
export const MULTI_TASK_DEFINITION: WorkflowDefinition<MultiTaskData> = {
  name: MULTI_TASK_WORKFLOW,
  title:
    "Multi-task: a read-only orchestrator delegates to Subagents one at a time, and a reviewer accepts its overall result.",
  slots: [
    { id: "orchestrator", role: "orchestrator", name: "Orchestrator", overlay: "read-only" },
    { id: "reviewer", role: "reviewer", name: "Reviewer", overlay: "scratch", notes: "reviewer" },
  ],
  controlTools: MULTI_TASK_CONTROL_TOOLS,
  defaultBindings: { orchestrator: { definition: "orchestrator" }, reviewer: { definition: "reviewer" } },
  initialState: "orchestrator_working",
  initialData: (): MultiTaskData => ({
    opening: "task",
    proposed: 0,
    lastOutcome: null,
    outcomes: [],
    submission: null,
    acceptedSubmission: null,
    changes: null,
    rounds: 0,
    verdict: null,
  }),
  result: (data) =>
    data.acceptedSubmission === null ? null : resultFromHandoff(data.acceptedSubmission.params),
  verdict: (data) => data.verdict,
  states: {
    orchestrator_working: {
      kind: "agent",
      slot: "orchestrator",
      legal: [PROPOSE_SUBAGENT, MT_SUBMIT_RESULT],
      // The read-only default view: `overlay: "read-only"` on the Slot mounts
      // the current Sandbox stack read-only for every one of its phases.
      opening: ({ data, prompt }): OpeningMessage => {
        if (data.opening === "subagent-result" && data.lastOutcome !== null) {
          return { purpose: "subagent-result", text: subagentOutcomeMessage(data.lastOutcome) };
        }
        if (data.opening === "changes-requested" && data.changes !== null) {
          return { purpose: "changes-requested", text: orchestratorChangesRequestedMessage(data.changes) };
        }
        return { purpose: "task", text: orchestratorTaskMessage(prompt) };
      },
      validate: (tool, params, context) => {
        if (tool === PROPOSE_SUBAGENT) return context.host.validateSubagentProposal(params);
        if (tool === MT_SUBMIT_RESULT) {
          if (stringParam(params.summary, "") === "") return "give a one-line summary in `summary`.";
          if (stringParam(params.report, "") === "") return "say what was done and verified in `report`.";
        }
        return null;
      },
      transition: async ({ data, handoff, host }) => {
        if (handoff.tool === MT_SUBMIT_RESULT) {
          data.submission = handoff;
          data.changes = null;
          host.log("the orchestrator submitted its result");
          return "reviewer_reviewing";
        }
        // propose_subagent: the accepted call's ordinal is the Subagent's
        // deterministic key, so a replay names the same child, transcripts
        // and Checkpoint keys.
        const workflow = stringParam(handoff.params.workflow, "");
        const brief = typeof handoff.params.brief === "string" ? handoff.params.brief.trim() : "";
        const tier = stringParam(handoff.params.tier, "");
        data.proposed += 1;
        const outcome = await host.runSubagent({
          key: String(data.proposed),
          workflow,
          brief,
          ...(tier === "" ? {} : { tier }),
        });
        data.lastOutcome = outcome;
        data.outcomes.push(outcome);
        data.opening = "subagent-result";
        host.log(
          `the Subagent ${outcome.id} (${outcome.workflow}) ended ${outcome.status}` +
            `, integration ${outcome.integration}` +
            `${outcome.conflictPaths.length === 0 ? "" : `: ${outcome.conflictPaths.join(", ")}`}`,
        );
        return "orchestrator_working";
      },
    },
    reviewer_reviewing: {
      kind: "agent",
      slot: "reviewer",
      legal: [MT_ACCEPT_RESULT, MT_REQUEST_RESULT_CHANGES],
      // A fresh read-only view of the current Sandbox stack beside the
      // reviewer's Notes: it checks the integrated results and cannot change
      // the Sandbox.
      view: () => ({ kind: "read-only" }),
      opening: ({ data, prompt, visit }) => ({
        purpose: "review",
        text: reviewerOverallMessage(prompt, data.submission as Handoff, data.outcomes, visit),
      }),
      transition: async ({ data, handoff, host, autoApproveFinal }) => {
        if (handoff.tool === MT_ACCEPT_RESULT) {
          data.acceptedSubmission = data.submission;
          data.verdict = stringParam(handoff.params.feedback, "accepted");
          await host.deleteNotes("reviewer");
          host.log(`the reviewer accepted the orchestrator's result: ${data.verdict}`);
          return autoApproveFinal ? "completed" : "awaiting_final_approval";
        }
        data.rounds += 1;
        if (data.rounds > MAX_ORCHESTRATOR_ROUNDS) {
          throw new Error(
            `the reviewer asked for changes ${MAX_ORCHESTRATOR_ROUNDS} times; the Session is giving up`,
          );
        }
        data.changes = handoff;
        data.opening = "changes-requested";
        host.log(`the reviewer requested changes to the orchestrator's result (round ${data.rounds})`);
        return "orchestrator_working";
      },
    },
    awaiting_final_approval: {
      kind: "final-approval",
      log: "awaiting Final approval",
      onApproved: () => "completed",
    },
    completed: {
      kind: "terminal",
      outcome: "completed",
      log: ({ autoApproveFinal }) =>
        `completed${autoApproveFinal ? " (Final approval auto-approved by the launch flag)" : ""}`,
    },
    failed: { kind: "terminal", outcome: "failed" },
    aborted: { kind: "terminal", outcome: "aborted" },
  },
};
