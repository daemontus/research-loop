/**
 * The `epic-issue` Workflow (ticket 33): **one GitHub issue, one pull request**,
 * bound until the human merges or closes it.
 *
 * It is the child Workflow an epic run's orchestrator starts for every issue
 * of its epic (`start_issues`), and it can also be launched on its own for a
 * single issue. One worker Agent and one reviewer Agent:
 *
 * 1. `issue_working` — the worker implements the issue in /sandbox, on the
 *    issue's own branch cut from the base branch as it is now (so a blocker's
 *    merged pull request is already in it), commits there and calls
 *    `submit_result`.
 * 2. `issue_reviewing` — the worker's Overlay is frozen into a Checkpoint; the
 *    reviewer inspects a fresh Review view of it beside its Notes and calls
 *    `accept_result` or `request_result_changes`. A rejection is a review
 *    rejection (ticket 22) and sends the worker back with the required
 *    changes.
 * 3. `issue_pull_request` — the shared delivery phase (`deliver.ts`): one pull
 *    request, watched until the human merges or closes it, then `finish_issue`.
 *
 * Three things it deliberately does **not** do:
 *
 * - it never merges: no Agent merges, and the Factory has no code path that
 *   merges a pull request. The human merges; the merged pull request wakes the
 *   worker through its Binding;
 * - it never calls `host.integrate`: the pull request is this Workflow's
 *   deliverable, not a Checkpoint in the Session's Sandbox. Parallel issue
 *   workers would otherwise Conflict on the Sandbox's `.git` bookkeeping files
 *   (index, `logs/HEAD`, `HEAD`), which have nothing to do with their work, and
 *   the Session's Sandbox stays the clone every issue branched from;
 * - it has no skill-proposal round: an issue worker's Slot is bound to the
 *   skills the Session started with.
 */
import { Type } from "typebox";

import { resultFromHandoff } from "../notifications/content.ts";
import type { ControlToolSpec, Handoff } from "../sessions/control-tools.ts";
import type { SessionIssue } from "../schema.ts";
import {
  DELIVER_STATE,
  deliverState,
  deliveryReviewNote,
  deliverySection,
  finishIssueTool,
  type DeliveryData,
} from "./deliver.ts";
import { stringListParam, stringParam, type OpeningMessage, type WorkflowDefinition } from "./index.ts";

/** The epic-issue Workflow's name. */
export const EPIC_ISSUE_WORKFLOW = "epic-issue";

/** How many times the reviewer may send one issue's work back before the Subagent fails. */
export const MAX_ISSUE_ROUNDS = 25;

/** Control tool names of the epic-issue Workflow. */
export const ISSUE_SUBMIT_RESULT = "submit_result";
export const ISSUE_ACCEPT_RESULT = "accept_result";
export const ISSUE_REQUEST_RESULT_CHANGES = "request_result_changes";

/** The branch an issue worker works on: `issue/<n>`. */
export function issueBranchName(issueNumber: number): string {
  return `issue/${issueNumber}`;
}

/** The control tools of the epic-issue Workflow, validated by the Workflow. */
export const EPIC_ISSUE_CONTROL_TOOLS: readonly ControlToolSpec[] = [
  {
    name: ISSUE_SUBMIT_RESULT,
    label: "Submit Issue Work",
    description:
      "Hand your work on this issue to your reviewer. The work must be committed on the issue's branch in " +
      "/sandbox. It ends your turn; the reviewer inspects the work and accepts it or asks for changes.",
    roles: ["worker"],
    parameters: Type.Object({
      summary: Type.String({ description: "One line: what the issue's change is." }),
      report: Type.String({
        description: "What you changed, on which branch, how you verified it, and any deviation.",
      }),
      artifacts: Type.Optional(
        Type.Array(Type.String(), { description: "Paths of the files you changed, relative to /sandbox." }),
      ),
    }),
    accepted: "Your work was submitted to the reviewer. End your turn and wait for its verdict.",
  },
  {
    name: ISSUE_REQUEST_RESULT_CHANGES,
    label: "Request Issue Changes",
    description:
      "Send the work on this issue back to the worker with the changes it must make. Use it when the work does " +
      "not yet do what the issue asks. The worker gets another round.",
    roles: ["reviewer"],
    // A review rejection (ticket 22): the engine counts these for the Session's
    // `maxReviewRejections` limit.
    reviewRejection: true,
    parameters: Type.Object({
      feedback: Type.String({ description: "What is wrong, and why." }),
      required: Type.Array(Type.String(), { description: "The concrete changes the worker must make." }),
    }),
    accepted: "Changes requested. The worker gets your required changes and another round.",
  },
  {
    name: ISSUE_ACCEPT_RESULT,
    label: "Accept Issue Work",
    description:
      "Accept the worker's work on this issue. The worker then pushes its branch, opens exactly one pull " +
      "request, binds itself to it and waits for the human to merge it. Agents never merge a pull request.",
    roles: ["reviewer"],
    parameters: Type.Object({
      feedback: Type.String({ description: "Why the work is accepted." }),
      verification: Type.Optional(Type.Array(Type.String(), { description: "What you checked to be sure." })),
    }),
    accepted: "Work accepted. The worker now pushes the branch and opens the pull request.",
  },
  finishIssueTool,
];

/** The message that starts the worker's first phase. */
export function issueTaskMessage(prompt: string, issue: SessionIssue | null = null): string {
  return [
    "## Task",
    prompt,
    "",
    ...(issue === null ? [] : [deliverySection(issue), ""]),
    `Carry out the issue in /sandbox, commit the work on the issue's branch, then call ${ISSUE_SUBMIT_RESULT} with ` +
      "your summary, report and artifacts.",
  ].join("\n");
}

/** The message that sends the worker back with the reviewer's required changes. */
export function issueChangesRequestedMessage(handoff: Handoff): string {
  const feedback = typeof handoff.params.feedback === "string" ? handoff.params.feedback : "";
  const required = stringListParam(handoff.params.required);
  const list = required.map((item) => `- ${item}`).join("\n");
  return [
    "The reviewer requested changes to your work on this issue.",
    "",
    "## Feedback",
    feedback,
    "",
    "## Required changes",
    list === "" ? "- (none listed)" : list,
    "",
    "Fix what is required in /sandbox (on the same branch), commit it, then call " +
      `${ISSUE_SUBMIT_RESULT} again with your updated report.`,
  ].join("\n");
}

/** The message that gives the reviewer the issue and the worker's submission. */
export function issueReviewerMessage(
  prompt: string,
  handoff: Handoff,
  round: number,
  issue: SessionIssue | null = null,
): string {
  const summary = typeof handoff.params.summary === "string" ? handoff.params.summary : "";
  const report = typeof handoff.params.report === "string" ? handoff.params.report : "";
  const artifacts = stringListParam(handoff.params.artifacts);
  return [
    "## Issue (what the worker was asked for)",
    prompt,
    "",
    `## The worker's submission (round ${round})`,
    `- Summary: ${summary}`,
    "",
    report,
    "",
    `- Artifacts: ${artifacts.length === 0 ? "(none given)" : artifacts.join(", ")}`,
    "",
    ...(issue === null ? [] : [deliveryReviewNote(issue), ""]),
    `Inspect the work in /sandbox (it is the Checkpoint as the worker left it; you cannot change it) and call ` +
      `${ISSUE_ACCEPT_RESULT} or ${ISSUE_REQUEST_RESULT_CHANGES}.`,
  ].join("\n");
}

/** What a transition carries from one state to the next: rebuilt by replaying the transitions. */
interface EpicIssueData extends DeliveryData {
  /** How the worker's next visit to `issue_working` opens. */
  opening: "task" | "changes-requested";
  /** How many `submit_result` calls were accepted (one Checkpoint per round). */
  submits: number;
  changes: Handoff | null;
  submission: Handoff | null;
  checkpointId: string | null;
}

/** The worker's opening for its current visit to `issue_working`. */
function workingOpening(data: EpicIssueData, prompt: string, issue: SessionIssue | null): OpeningMessage {
  if (data.opening === "changes-requested" && data.changes !== null) {
    return { purpose: "changes-requested", text: issueChangesRequestedMessage(data.changes) };
  }
  return { purpose: "issue-task", text: issueTaskMessage(prompt, issue) };
}

/** The `epic-issue` Workflow: one issue, one pull request, bound until merged or closed. */
export const EPIC_ISSUE_DEFINITION: WorkflowDefinition<EpicIssueData> = {
  name: EPIC_ISSUE_WORKFLOW,
  title:
    "Epic issue: a worker implements one GitHub issue on a branch, its reviewer accepts the work, then the worker " +
    "opens one pull request, stays bound to it and finishes when the human merges or closes it. Nothing merges " +
    "automatically.",
  deliversIssue: true,
  slots: [
    { id: "worker", role: "worker", name: "Issue worker", overlay: "persistent" },
    { id: "reviewer", role: "reviewer", name: "Reviewer", overlay: "scratch", notes: "reviewer" },
  ],
  controlTools: EPIC_ISSUE_CONTROL_TOOLS,
  defaultBindings: { worker: { definition: "worker" }, reviewer: { definition: "reviewer" } },
  initialState: "issue_working",
  initialData: (): EpicIssueData => ({
    opening: "task",
    submits: 0,
    changes: null,
    submission: null,
    checkpointId: null,
    verdict: null,
    finish: null,
  }),
  result: (data) => (data.finish === null ? null : resultFromHandoff(data.finish.params)),
  verdict: (data) => data.verdict,
  states: {
    issue_working: {
      kind: "agent",
      slot: "worker",
      legal: [ISSUE_SUBMIT_RESULT],
      opening: ({ data, prompt, host }) => workingOpening(data, prompt, host.issue),
      transition: async ({ data, handoff, host }) => {
        data.submits += 1;
        // Freeze the worker's Overlay into a Checkpoint for the reviewer's
        // Review view. It is the issue's work as the worker left it; the pull
        // request, not a Sandbox Layer, is what this Workflow delivers.
        const checkpoint = await host.checkpoint("worker", {
          key: `issue-submit:${data.submits}`,
          label: `issue work round ${data.submits}`,
        });
        data.submission = handoff;
        data.checkpointId = checkpoint.id;
        data.changes = null;
        return "issue_reviewing";
      },
    },
    issue_reviewing: {
      kind: "agent",
      slot: "reviewer",
      legal: [ISSUE_ACCEPT_RESULT, ISSUE_REQUEST_RESULT_CHANGES],
      // Every review round is a fresh Review view on the Checkpoint the worker
      // just submitted, beside the reviewer's persistent Notes.
      view: (data) => ({ kind: "review", checkpoint: data.checkpointId as string, notes: "reviewer" }),
      opening: ({ data, prompt, visit, host }) => ({
        purpose: "review",
        text: issueReviewerMessage(prompt, data.submission as Handoff, visit, host.issue),
      }),
      transition: async ({ data, handoff, host }) => {
        if (handoff.tool === ISSUE_ACCEPT_RESULT) {
          data.verdict = stringParam(handoff.params.feedback, "accepted");
          await host.deleteNotes("reviewer");
          host.log(`the reviewer accepted the issue's work: ${data.verdict}`);
          return DELIVER_STATE;
        }
        // The Workflow's own guard on one review loop, for a Session with no
        // review-rejection limit of its own (ticket 22): a Session that set
        // `maxReviewRejections` is capped by the engine instead.
        if (host.limits.maxReviewRejections === null && data.submits >= MAX_ISSUE_ROUNDS) {
          throw new Error(`the reviewer asked for changes ${MAX_ISSUE_ROUNDS} times; the issue is giving up`);
        }
        data.changes = handoff;
        data.opening = "changes-requested";
        host.log(`the reviewer requested changes to the issue's work (round ${data.submits})`);
        return "issue_working";
      },
    },
    issue_pull_request: deliverState("worker"),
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
