/**
 * The `epic-issue` Workflow (ticket 33): **one GitHub issue, one pull request**,
 * bound until the human merges or closes it.
 *
 * It is the child Workflow an epic run's orchestrator starts for every issue
 * of its epic (`start_issues`), and it can also be launched on its own for a
 * single issue. One worker Agent and one reviewer Agent:
 *
 * 1. `issue_working` — the worker implements the issue in /sandbox, on a
 *    branch named `issue/<n>` cut from `origin/main` (so a blocker's merged
 *    pull request is already in it), commits on that branch and calls
 *    `submit_result`.
 * 2. `issue_reviewing` — the worker's Overlay is frozen into a Checkpoint; the
 *    reviewer inspects a fresh Review view of it beside its Notes and calls
 *    `accept_result` or `request_result_changes`. A rejection is a review
 *    rejection (ticket 22) and sends the worker back with the required
 *    changes.
 * 3. `issue_pull_request` — the worker pushes its branch, opens exactly one
 *    pull request with `gh`, binds itself to it with `watch`, waits for the
 *    human to merge or close it (`wait { "for": ["github_state"] }`) and then
 *    calls `finish_issue`. The Workflow **refuses** `finish_issue` while the
 *    pull request's Binding is still open: nothing starts a dependent issue on
 *    an unmerged main.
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
import { stringListParam, stringParam, type OpeningMessage, type WorkflowDefinition } from "./index.ts";

/** The epic-issue Workflow's name. */
export const EPIC_ISSUE_WORKFLOW = "epic-issue";

/** How many times the reviewer may send one issue's work back before the Subagent fails. */
export const MAX_ISSUE_ROUNDS = 25;

/** Control tool names of the epic-issue Workflow. */
export const ISSUE_SUBMIT_RESULT = "submit_result";
export const ISSUE_ACCEPT_RESULT = "accept_result";
export const ISSUE_REQUEST_RESULT_CHANGES = "request_result_changes";
export const ISSUE_FINISH = "finish_issue";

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
      "Hand your work on this issue to your reviewer. The work must be committed on the issue's branch " +
      "(`issue/<n>`, cut from `origin/main`) in /sandbox. It ends your turn; the reviewer inspects the work and " +
      "accepts it or asks for changes.",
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
  {
    name: ISSUE_FINISH,
    label: "Finish Issue",
    description:
      "Hand the issue's result back once your pull request was merged or closed. Call it only when you have been " +
      "woken that the pull request is merged or closed: the Factory refuses it while the pull request is still " +
      "open. Say what was merged (or what was done before it was closed) and what is left for the Operator. " +
      "Agents never merge a pull request: the human does.",
    roles: ["worker"],
    parameters: Type.Object({
      summary: Type.String({ description: "One line: what the pull request did." }),
      report: Type.String({
        description:
          "The issue's number and pull request URL, what was merged or closed, how it was verified, and what is " +
          "left for the Operator.",
      }),
      artifacts: Type.Optional(
        Type.Array(Type.String(), { description: "Paths of the files the change touches, relative to /sandbox." }),
      ),
    }),
    accepted: "The issue's result is handed back to the orchestrator. End your turn.",
  },
];

/** The message that starts the worker's first phase. */
export function issueTaskMessage(prompt: string): string {
  return [
    "## Task",
    prompt,
    "",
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
export function issueReviewerMessage(prompt: string, handoff: Handoff, round: number): string {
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
    `Inspect the work in /sandbox (it is the Checkpoint as the worker left it; you cannot change it) and call ` +
      `${ISSUE_ACCEPT_RESULT} or ${ISSUE_REQUEST_RESULT_CHANGES}.`,
  ].join("\n");
}

/**
 * The message that opens the phase after the work was accepted: push the
 * branch, open exactly one pull request, bind yourself to it, wait for the
 * human to merge or close it, then call `finish_issue`.
 */
export function issuePullRequestMessage(verdict: string | null, branch: string): string {
  const lines = [
    "## Your work on this issue was accepted" +
      `${verdict === null || verdict === "" ? "" : ` — your reviewer said: ${verdict}`}`,
    "",
    "Now deliver it as **one** pull request, and stay bound to it until the human merges or closes it:",
    "",
    `1. Push your branch \`${branch}\`: \`git push -u origin ${branch}\`.`,
    `2. Open exactly one pull request from it into \`main\`: ` +
      `\`gh pr create --base main --head ${branch} --title "<title>" --body "<body>"\`. It prints the pull ` +
      "request's URL — keep it.",
    `3. Bind yourself to it: \`watch { "github": "pr", "ref": "<the pull request's URL>" }\`. The Factory then ` +
      "watches it for you: comments, reviews and CI results reach you as wake messages.",
    '4. Wait for the merge: `wait { "for": ["github_state"] }`. It uses no tokens and no Provider slot, so ' +
      "waiting costs nothing — do not poll the pull request with `bash` or `sleep`.",
    `5. When you are woken that the pull request was merged or closed, call ${ISSUE_FINISH} with a summary and a ` +
      "report naming the pull request URL and what happened to it.",
    "",
    "**Agents never merge a pull request.** The merge is the human's, and the Factory has no code path that " +
      `merges one; the Factory refuses ${ISSUE_FINISH} while your pull request is still open.`,
  ];
  return lines.join("\n");
}

/** What a transition carries from one state to the next: rebuilt by replaying the transitions. */
interface EpicIssueData {
  /** How the worker's next visit to `issue_working` opens. */
  opening: "task" | "changes-requested";
  /** How many `submit_result` calls were accepted (one Checkpoint per round). */
  submits: number;
  changes: Handoff | null;
  submission: Handoff | null;
  checkpointId: string | null;
  /** The reviewer's verdict on the accepted work. */
  verdict: string | null;
  /** The worker's `finish_issue` handoff: the issue's result. */
  finish: Handoff | null;
}

/** The worker's opening for its current visit to `issue_working`. */
function workingOpening(data: EpicIssueData, prompt: string): OpeningMessage {
  if (data.opening === "changes-requested" && data.changes !== null) {
    return { purpose: "changes-requested", text: issueChangesRequestedMessage(data.changes) };
  }
  return { purpose: "issue-task", text: issueTaskMessage(prompt) };
}

/** The `epic-issue` Workflow: one issue, one pull request, bound until merged or closed. */
export const EPIC_ISSUE_DEFINITION: WorkflowDefinition<EpicIssueData> = {
  name: EPIC_ISSUE_WORKFLOW,
  title:
    "Epic issue: a worker implements one GitHub issue on a branch, its reviewer accepts the work, then the worker " +
    "opens one pull request, stays bound to it and finishes when the human merges or closes it. Nothing merges " +
    "automatically.",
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
      opening: ({ data, prompt }) => workingOpening(data, prompt),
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
      opening: ({ data, prompt, visit }) => ({
        purpose: "review",
        text: issueReviewerMessage(prompt, data.submission as Handoff, visit),
      }),
      transition: async ({ data, handoff, host }) => {
        if (handoff.tool === ISSUE_ACCEPT_RESULT) {
          data.verdict = stringParam(handoff.params.feedback, "accepted");
          await host.deleteNotes("reviewer");
          host.log(`the reviewer accepted the issue's work: ${data.verdict}`);
          return "issue_pull_request";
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
    issue_pull_request: {
      kind: "agent",
      slot: "worker",
      legal: [ISSUE_FINISH],
      opening: ({ data, prompt }) => ({
        purpose: "issue-pull-request",
        text: issuePullRequestMessage(data.verdict, issueBranchOfPrompt(prompt)),
      }),
      validate: (tool, _params, context) => {
        if (tool !== ISSUE_FINISH) return null;
        const pr = context.host.epic.bindingOf("worker", "pr");
        if (pr === null) {
          return (
            "you hold no pull request: push your branch, open exactly one pull request with `gh pr create`, and " +
            `bind yourself to it with \`watch { "github": "pr", "ref": "<the pull request's URL>" }\` before ` +
            `${ISSUE_FINISH}.`
          );
        }
        if (pr.state === "open") {
          return (
            `the pull request ${pr.url} is still open. The human merges pull requests — the Factory never does — and ` +
            `this issue is not finished until it is merged or closed. Wait for it with ` +
            `\`wait { "for": ["github_state"] }\`; you are woken when it is merged or closed.`
          );
        }
        return null;
      },
      transition: ({ data, handoff, host }) => {
        data.finish = handoff;
        const pr = host.epic.bindingOf("worker", "pr");
        host.log(
          `the issue's pull request${pr === null ? "" : ` ${pr.url}`} is ${pr?.state ?? "finished"}` +
            `${pr !== null && pr.state === "closed" ? " without being merged" : ""}`,
        );
        return "completed";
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

/**
 * The branch an issue worker works on, read from the brief (its prompt): the
 * `issue/<n>` the brief names, else the issue's number in `issue #<n>`, else
 * `issue/1`. It is only used for the words of the `issue_pull_request` opening;
 * the brief itself names the branch the worker was told to cut.
 */
export function issueBranchOfPrompt(brief: string): string {
  const match = /`issue\/(\d+)`/.exec(brief) ?? /issue #(\d+)/i.exec(brief);
  const number = match === null ? Number.NaN : Number.parseInt(match[1] as string, 10);
  return issueBranchName(Number.isFinite(number) && number > 0 ? number : 1);
}
