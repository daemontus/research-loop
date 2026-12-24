/**
 * The one-shot Workflow (ticket 18): one worker Agent and one reviewer Agent,
 * expressed on the generic Workflow engine.
 *
 * The worker works in its persistent Overlay and calls `submit_result`; the
 * reviewer checks a fresh Review view of the Checkpoint and calls
 * `accept_result` or `request_result_changes`. On a rejection the worker gets
 * the required changes and another round. A skill proposal
 * (`propose_skill_install`) sends the reviewer to a `reviewer_skill_review`
 * decision before the worker carries on. When the reviewer accepts, the
 * worker's Checkpoints are integrated fast-forward, the Notes are deleted and
 * the Session waits for the Operator's Final approval (unless the launch
 * auto-approved it) and completes. A Session started from a GitHub issue
 * delivers the accepted work as one pull request instead (`deliver.ts`).
 *
 * This is the worked example of `docs/v2/workflows.md`: the Slots, the
 * control tools, the states and their transitions, the effects (`checkpoint`,
 * `deleteNotes`, `integrate`, `installSkill`) and the message that opens each
 * visit. The Agents' system prompts are not here: they are Agent definitions
 * (`src/agents/bundled.ts`), bound to the `worker` and `reviewer` Slots at
 * launch.
 */
import type { ControlToolSpec, Handoff } from "../sessions/control-tools.ts";
import { SkillName, type SessionIssue } from "../schema.ts";
import { Type } from "typebox";
import { resultFromHandoff } from "../notifications/content.ts";
import {
  stringListParam,
  stringParam,
  type OpeningMessage,
  type SkillProposal,
  type SkillProposalContext,
  type WorkflowDefinition,
} from "./index.ts";
import {
  afterAcceptance,
  deliverState,
  deliveryReviewNote,
  deliverySection,
  finishSessionIssueTool,
  integrateDelivery,
  type DeliveryData,
} from "./deliver.ts";

/** The one-shot Workflow's name. */
export const ONE_SHOT_WORKFLOW = "one-shot";
/** How many times the reviewer may send the result back before the Session fails. */
export const MAX_REVIEW_ROUNDS = 25;

/** Control tool names of the one-shot Workflow. */
export const SUBMIT_RESULT = "submit_result";
export const ACCEPT_RESULT = "accept_result";
export const REQUEST_RESULT_CHANGES = "request_result_changes";
/** Ticket 10: the worker asks for another skill; the reviewer approves or rejects. */
export const PROPOSE_SKILL_INSTALL = "propose_skill_install";
export const APPROVE_SKILL_INSTALL = "approve_skill_install";
export const REJECT_SKILL_INSTALL = "reject_skill_install";

/** The control tools a one-shot Session offers, validated by the Workflow. */
export const ONE_SHOT_CONTROL_TOOLS: readonly ControlToolSpec[] = [
  {
    name: SUBMIT_RESULT,
    label: "Submit Result",
    description:
      "Hand your result to the reviewer. Call it when the work in /sandbox is done and verified. " +
      "It ends your turn; the reviewer then inspects the Sandbox and accepts or asks for changes.",
    roles: ["worker"],
    parameters: Type.Object({
      summary: Type.String({ description: "One line: what you did." }),
      report: Type.String({
        description: "What you did, where the artifacts are, how you verified it, and any deviation.",
      }),
      artifacts: Type.Optional(
        Type.Array(Type.String(), { description: "Paths of the files you produced, relative to /sandbox." }),
      ),
    }),
    accepted: "Your result was submitted to the reviewer. End your turn and wait for its verdict.",
  },
  {
    name: REQUEST_RESULT_CHANGES,
    label: "Request Result Changes",
    description:
      "Send the result back to the worker with the changes it must make. Use it when the result " +
      "does not yet do what the task asked. The worker gets another round.",
    roles: ["reviewer"],
    // A review rejection (ticket 22): the engine counts these for the Session's
    // `maxReviewRejections` limit. The multi-task Workflow shares this tool.
    reviewRejection: true,
    parameters: Type.Object({
      feedback: Type.String({ description: "What is wrong, and why." }),
      required: Type.Array(Type.String(), { description: "The concrete changes the worker must make." }),
    }),
    accepted: "Changes requested. The worker gets your required changes and another round.",
  },
  {
    name: ACCEPT_RESULT,
    label: "Accept Result",
    description:
      "Accept the worker's result. Call it only when the result really does what the task asked. The Session then " +
      "waits for the Operator's Final approval; when it was started from a GitHub issue, the worker opens the pull " +
      "request instead.",
    roles: ["reviewer"],
    parameters: Type.Object({
      feedback: Type.String({ description: "Why the result is accepted." }),
      verification: Type.Optional(
        Type.Array(Type.String(), { description: "What you checked to be sure." }),
      ),
    }),
    accepted: "Result accepted. End your turn.",
  },
  {
    name: PROPOSE_SKILL_INSTALL,
    label: "Propose Skill Install",
    description:
      "Ask the reviewer to install another skill into this Session. Give the skill's name and why you need it; " +
      "when it is not in the Skill library, also give its skills.sh source in `from` (for example " +
      "`owner/repo` or `owner/repo@skill`). It ends your turn: the reviewer approves or rejects, and the Factory " +
      "tells you on your next turn. A control tool must be the only tool call in its turn.",
    roles: ["worker"],
    parameters: Type.Object({
      name: SkillName,
      reason: Type.String({ minLength: 1, description: "Why this Session needs the skill." }),
      from: Type.Optional(
        Type.String({
          description:
            "The skill's skills.sh source when it is not in the Skill library: `owner/repo`, `owner/repo@skill` or a URL.",
        }),
      ),
    }),
    accepted: "Skill proposal handed to the reviewer. End your turn and wait for its decision.",
  },
  {
    name: APPROVE_SKILL_INSTALL,
    label: "Approve Skill Install",
    description:
      "Approve the worker's pending skill proposal. The Factory installs the skill into this Session's " +
      "read-only /skills view and tells the worker on its next turn. A control tool must be the only tool call " +
      "in its turn.",
    roles: ["reviewer"],
    parameters: Type.Object({
      note: Type.Optional(Type.String({ description: "Why you approved it (optional)." })),
    }),
    accepted: "Skill installation approved. The Factory installs the skill into /skills; the worker is told on its next turn.",
  },
  {
    name: REJECT_SKILL_INSTALL,
    label: "Reject Skill Install",
    description:
      "Reject the worker's pending skill proposal. Nothing is installed, the skill stays unavailable in this " +
      "Session, and the worker is told why on its next turn. A control tool must be the only tool call in its turn.",
    roles: ["reviewer"],
    parameters: Type.Object({
      reason: Type.String({ minLength: 1, description: "Why the skill is not wanted or cannot be installed." }),
    }),
    accepted: "Skill installation rejected. Nothing is installed; the worker is told why on its next turn.",
  },
  finishSessionIssueTool,
];

/** The message that starts the worker's first phase. */
export function workerTaskMessage(prompt: string, issue: SessionIssue | null = null): string {
  return [
    "## Task",
    prompt,
    "",
    ...(issue === null ? [] : [deliverySection(issue), ""]),
    `Carry out the task in /sandbox, then call ${SUBMIT_RESULT} with your summary, report and artifacts.`,
  ].join("\n");
}

/** The message that sends the worker back with the reviewer's required changes. */
export function changesRequestedMessage(handoff: Handoff): string {
  const feedback = typeof handoff.params.feedback === "string" ? handoff.params.feedback : "";
  const required = stringListParam(handoff.params.required);
  const list = required.map((item) => `- ${item}`).join("\n");
  return [
    "The reviewer requested changes to your result.",
    "",
    "## Feedback",
    feedback,
    "",
    "## Required changes",
    list === "" ? "- (none listed)" : list,
    "",
    `Fix what is required in /sandbox, then call ${SUBMIT_RESULT} again with your updated report.`,
  ].join("\n");
}

/** The message that gives the reviewer the task and the worker's submission. */
export function reviewerTaskMessage(
  prompt: string,
  handoff: Handoff,
  round: number,
  issue: SessionIssue | null = null,
): string {
  const summary = typeof handoff.params.summary === "string" ? handoff.params.summary : "";
  const report = typeof handoff.params.report === "string" ? handoff.params.report : "";
  const artifacts = stringListParam(handoff.params.artifacts);
  return [
    "## Task (what the Operator asked for)",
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
    `Inspect the result in /sandbox and call ${ACCEPT_RESULT} or ${REQUEST_RESULT_CHANGES}.`,
  ].join("\n");
}

/** Read a `propose_skill_install` handoff's parameters defensively. */
function skillProposalOf(params: Record<string, unknown>): SkillProposal {
  const name = typeof params.name === "string" ? params.name.trim() : "";
  const reason = typeof params.reason === "string" ? params.reason.trim() : "";
  const from = typeof params.from === "string" ? params.from.trim() : "";
  return { name, reason, ...(from === "" ? {} : { from }) };
}

/**
 * The message that asks the reviewer to decide a skill proposal. It carries
 * the proposal (name, reason, source) and what the Factory knows about it, so
 * the decision needs no other tool call.
 */
export function reviewerSkillProposalMessage(
  proposal: SkillProposal,
  round: number,
  context: SkillProposalContext,
): string {
  const library =
    context.library === null
      ? "no — it is not in the Skill library" +
        (proposal.from === undefined
          ? ", and the worker gave no skills.sh source, so it cannot be installed"
          : `; the worker gave the skills.sh source ${proposal.from}`)
      : `yes — ${context.library.description} (source: ${context.library.source.kind} ${context.library.source.ref}` +
        `${context.library.source.skill === undefined ? "" : ` skill ${context.library.source.skill}`}; ` +
        `version ${context.library.version}${context.library.pinned ? "; pinned" : ""})`;
  return [
    `## A skill proposal (round ${round})`,
    "The worker asks for another skill to be installed into this Session.",
    "",
    `- Skill: ${proposal.name}`,
    `- Why: ${proposal.reason || "(no reason given)"}`,
    `- skills.sh source: ${proposal.from ?? "(none given; it must already be in the Skill library)"}`,
    "",
    "What the Factory knows about it:",
    `- In the Skill library: ${library}`,
    `- Already in this Session: ${context.inSession ? `yes — /skills/${proposal.name}/SKILL.md` : "no"}`,
    "",
    "Decide it as a control tool, the only tool call in your turn:",
    `- ${APPROVE_SKILL_INSTALL}: the Factory installs the skill into this Session's /skills view, and the worker is told on its next turn.`,
    `- ${REJECT_SKILL_INSTALL} with a reason: nothing is installed, and the worker is told why on its next turn.`,
  ].join("\n");
}

/** The worker's message when the reviewer approved a skill and the Factory installed it. */
export function skillApprovedMessage(skill: { name: string; description: string }): string {
  return [
    `The reviewer approved installing the skill ${skill.name}, and the Factory installed it into this Session.`,
    "",
    `- ${skill.name}: ${skill.description} — /skills/${skill.name}/SKILL.md`,
    "",
    `It is readable now at /skills/${skill.name}/ (read-only). Read its SKILL.md before you use it, then carry on ` +
      "with the task.",
  ].join("\n");
}

/** The worker's message when the reviewer approved a skill but the Factory could not install it. */
export function skillInstallFailedMessage(name: string, error: string): string {
  return (
    `The reviewer approved installing the skill ${name}, but the Factory could not install it: ${error}. ` +
    "The skill is not available in this Session; carry on without it."
  );
}

/** The worker's message when the reviewer rejected its skill proposal. */
export function skillRejectedMessage(name: string, reason: string): string {
  return (
    `The reviewer rejected your proposal to install the skill ${name}: ${reason}. Nothing was installed; the skill ` +
    "is not available in this Session, so carry on without it."
  );
}

/** How the worker's next visit to `worker_working` opens (chosen by the transition that led there). */
type WorkerOpening = "task" | "changes-requested" | "skill-approved" | "skill-rejected";

/** What the Factory made of an approved (or rejected) skill proposal. */
type SkillOutcome =
  | { ok: true; name: string; description: string }
  | { ok: false; name: string; error: string; reason?: string };

/** What a transition carries from one state to the next: rebuilt by replaying the transitions. */
interface OneShotData extends DeliveryData {
  workerOpening: WorkerOpening;
  /** The latest submission's Checkpoint round (how many `submit_result` calls were accepted). */
  submits: number;
  changes: Handoff | null;
  submission: Handoff | null;
  checkpointId: string | null;
  proposal: SkillProposal | null;
  skillOutcome: SkillOutcome | null;
}

function workerOpeningMessage(data: OneShotData, prompt: string, issue: SessionIssue | null): OpeningMessage {
  switch (data.workerOpening) {
    case "task":
      return { purpose: "task", text: workerTaskMessage(prompt, issue) };
    case "changes-requested":
      return { purpose: "changes-requested", text: changesRequestedMessage(data.changes as Handoff) };
    case "skill-approved": {
      const outcome = data.skillOutcome;
      if (outcome !== null && outcome.ok) {
        return {
          purpose: "skill-approved",
          text: skillApprovedMessage({ name: outcome.name, description: outcome.description }),
        };
      }
      return {
        purpose: "skill-approved",
        text: skillInstallFailedMessage(
          outcome?.name ?? "",
          outcome !== null && !outcome.ok ? outcome.error : "unknown error",
        ),
      };
    }
    default: {
      const outcome = data.skillOutcome;
      return {
        purpose: "skill-rejected",
        text: skillRejectedMessage(
          outcome?.name ?? "",
          outcome !== null && !outcome.ok && typeof outcome.reason === "string" ? outcome.reason : "(no reason given)",
        ),
      };
    }
  }
}

/** The one-shot Workflow: its Slots, control tools, states and transitions. */
export const ONE_SHOT_DEFINITION: WorkflowDefinition<OneShotData> = {
  name: ONE_SHOT_WORKFLOW,
  title: "One-shot: a worker carries out the task, and a reviewer accepts it or asks for changes.",
  deliversIssue: true,
  slots: [
    { id: "worker", role: "worker", name: "Worker", overlay: "persistent" },
    { id: "reviewer", role: "reviewer", name: "Reviewer", overlay: "scratch", notes: "reviewer" },
  ],
  controlTools: ONE_SHOT_CONTROL_TOOLS,
  defaultBindings: { worker: { definition: "worker" }, reviewer: { definition: "reviewer" } },
  initialState: "worker_working",
  initialData: (): OneShotData => ({
    workerOpening: "task",
    submits: 0,
    changes: null,
    submission: null,
    checkpointId: null,
    proposal: null,
    skillOutcome: null,
    verdict: null,
    finish: null,
  }),
  result: (data) => {
    const accepted = data.finish ?? data.submission;
    return accepted === null ? null : resultFromHandoff(accepted.params);
  },
  verdict: (data) => data.verdict,
  states: {
    worker_working: {
      kind: "agent",
      slot: "worker",
      legal: [SUBMIT_RESULT, PROPOSE_SKILL_INSTALL],
      opening: ({ data, prompt, host }) => workerOpeningMessage(data, prompt, host.issue),
      validate: (tool, params, context) =>
        tool === PROPOSE_SKILL_INSTALL ? context.host.validateSkillProposal(params) : null,
      transition: async ({ data, handoff, host }) => {
        if (handoff.tool === SUBMIT_RESULT) {
          data.submits += 1;
          // Freeze the worker's Overlay into a Checkpoint: the store removes
          // nothing; the Factory removes the worker's Container first so no
          // running mount is pulled out from under it.
          const checkpoint = await host.checkpoint("worker", {
            key: `submit:${data.submits}`,
            label: `worker round ${data.submits}`,
          });
          data.submission = handoff;
          data.checkpointId = checkpoint.id;
          data.changes = null;
          return "reviewer_reviewing";
        }
        data.proposal = skillProposalOf(handoff.params);
        return "reviewer_skill_review";
      },
    },
    reviewer_skill_review: {
      kind: "agent",
      slot: "reviewer",
      legal: [APPROVE_SKILL_INSTALL, REJECT_SKILL_INSTALL],
      // A skill review reads the proposal, not the Sandbox: a throw-away view
      // over the current stack, discarded with the turn.
      view: () => ({ kind: "scratch", id: "skillreview", label: "skill review" }),
      opening: ({ data, visit, host }) => {
        const proposal = data.proposal as SkillProposal;
        return {
          purpose: "skill-review",
          text: reviewerSkillProposalMessage(proposal, visit, host.skillLookup(proposal.name)),
        };
      },
      transition: async ({ data, handoff, host }) => {
        const proposal = data.proposal as SkillProposal;
        if (handoff.tool === APPROVE_SKILL_INSTALL) {
          const outcome = await host.installSkill(proposal);
          data.skillOutcome = outcome.ok
            ? { ok: true, name: outcome.name, description: outcome.description }
            : { ok: false, name: proposal.name, error: outcome.error };
          data.workerOpening = "skill-approved";
          host.log(
            `the reviewer approved installing the skill ${proposal.name}` +
              (outcome.ok ? "; it is in the Session's /skills view" : `; the install failed: ${outcome.error}`),
          );
        } else {
          const reason = stringParam(handoff.params.reason, "(no reason given)");
          data.skillOutcome = { ok: false, name: proposal.name, error: "", reason };
          data.workerOpening = "skill-rejected";
          host.log(`the reviewer rejected installing the skill ${proposal.name}: ${reason}`);
        }
        return "worker_working";
      },
    },
    reviewer_reviewing: {
      kind: "agent",
      slot: "reviewer",
      legal: [ACCEPT_RESULT, REQUEST_RESULT_CHANGES],
      // Every review round is a fresh Review view on the Checkpoint the
      // worker just submitted, beside the reviewer's persistent Notes.
      view: (data) => ({ kind: "review", checkpoint: data.checkpointId as string, notes: "reviewer" }),
      opening: ({ data, prompt, visit, host }) => ({
        purpose: "review",
        text: reviewerTaskMessage(prompt, data.submission as Handoff, visit, host.issue),
      }),
      transition: async ({ data, handoff, host, autoApproveFinal }) => {
        if (handoff.tool === ACCEPT_RESULT) {
          // The reviewer accepted: the Notes go, and every Checkpoint the
          // worker's Overlay froze is integrated fast-forward, in order.
          data.verdict = stringParam(handoff.params.feedback, "accepted");
          await host.deleteNotes("reviewer");
          if (host.issue === null) await host.integrate("worker");
          return afterAcceptance(host, autoApproveFinal);
        }
        // The Workflow's own guard on one review loop, for a Session with no
        // review-rejection limit of its own (ticket 22): a Session that set
        // `maxReviewRejections` is capped by the engine instead.
        if (host.limits.maxReviewRejections === null && data.submits >= MAX_REVIEW_ROUNDS) {
          throw new Error(`the reviewer asked for changes ${MAX_REVIEW_ROUNDS} times; the Session is giving up`);
        }
        data.changes = handoff;
        data.workerOpening = "changes-requested";
        return "worker_working";
      },
    },
    issue_pull_request: deliverState("worker", (host) => integrateDelivery(host, "worker")),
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
