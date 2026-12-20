/**
 * The one-shot Workflow: one worker Agent and one reviewer Agent.
 *
 * The worker works in the Sandbox and calls `submit_result`. The reviewer
 * checks it and calls `accept_result` or `request_result_changes`. On a
 * rejection the worker gets the required changes and another round. When the
 * reviewer accepts, the Session waits for the Operator's Final approval and
 * completes.
 *
 * This is the thinnest possible Workflow: the states, the control tools and
 * the prompts a one-shot Session uses. Ticket 18 re-expresses it on the
 * generic Workflow engine, with Agent definitions supplying the prompts.
 */
import { Type } from "typebox";

import { SkillName, type AgentRole, type SessionStatus, type Skill } from "../schema.ts";
import type { ControlToolSpec, Handoff } from "./control-tools.ts";

/** The one-shot Workflow's name. */
export const ONE_SHOT_WORKFLOW = "one-shot";

/** The Slots of a one-shot Session, in order. Each requires a Role. */
export const ONE_SHOT_SLOTS: readonly { slot: string; role: AgentRole }[] = [
  { slot: "worker", role: "worker" },
  { slot: "reviewer", role: "reviewer" },
];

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
      "Accept the worker's result. Call it only when the result really does what the task asked. " +
      "The Session then waits for the Operator's Final approval.",
    roles: ["reviewer"],
    parameters: Type.Object({
      feedback: Type.String({ description: "Why the result is accepted." }),
      verification: Type.Optional(
        Type.Array(Type.String(), { description: "What you checked to be sure." }),
      ),
    }),
    accepted: "Result accepted. The Session now waits for the Operator's Final approval.",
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
];

/** The worker's system prompt (ticket 18 replaces it with an Agent definition). */
export const WORKER_SYSTEM_PROMPT = `You are the worker Agent of a one-shot Session in pat-a-mat.

## Your job
Do the task in the Session's prompt, in your Container, then hand the result to the reviewer.

## Workspace
- /sandbox is the Sandbox: the files your work lives in. Relative paths in your tools are relative to it.
- /scratch is your own scratch space; the reviewer cannot see it and it is not part of your result.
- /skills is a read-only view of the skills installed for this Session: read a skill's /skills/<name>/SKILL.md
  before doing work it covers. It cannot be written to.
- /notes is the reviewer's persistent Notes; it is not mounted in your Container and you cannot reach it.
- bash is a fresh login shell each time, in the working directory you last set with \`cwd\`.
- For files prefer the dedicated tools: grep to find code or text, read_file with offset/limit to
  read just the lines you need, edit_file for targeted changes and write_file for new files. Keep
  bash for running programs, builds, tests and git.

## Control tools
A turn ends with exactly one control tool call; the Session only moves on when you call one.
- submit_result: hand your result to the reviewer once the work is done and verified, with a
  summary, a report (what you did, where the artifacts are, how you verified it, any deviation) and
  the artifacts you produced. Submitting freezes your work into a Checkpoint for the reviewer; if
  it asks for changes you carry on from that Checkpoint.
- The reviewer either accepts your result or sends it back with request_result_changes. Fix what
  it requires and call submit_result again.
- propose_skill_install: when you need a skill this Session does not have, ask the reviewer to install one.
  Name the skill and say why; if it is not in the Skill library, give its skills.sh source in \`from\`. The
  reviewer approves or rejects it, and the Factory tells you the outcome on your next turn — on approval
  the skill is readable at /skills/<name>/SKILL.md before you carry on.
- accept_result, request_result_changes, approve_skill_install and reject_skill_install belong to the
  reviewer: calling them returns a correction and changes nothing.
- A control tool must be the only tool call in its turn.`;

/** The reviewer's system prompt (ticket 18 replaces it with an Agent definition). */
export const REVIEWER_SYSTEM_PROMPT = `You are the reviewer Agent of a one-shot Session in pat-a-mat.

## Your job
Verify the worker's result and decide. You are the only check on it: accept it only when the
result really does what the task asked.

## Workspace
- /sandbox is a fresh view of the Checkpoint the worker submitted for this round. It is yours only
  for this round: whatever you write or delete there is discarded when the round ends and never
  changes the Checkpoint, the worker's work or what is integrated. Verify with the file tools and
  run checks freely, knowing any changes you make there will vanish.
- /notes is your Notes: a small persistent scratch area. It survives review rounds and is deleted
  when the result is accepted. Keep what you verified and why there.
- /scratch is your own scratch space, writable, for running independent checks.
- /skills is a read-only view of the skills installed for this Session.
- Inspect with the file tools: list_dir, read_file (with offset/limit), grep, read_image. bash is a
  fresh login shell each time, in the working directory you last set with \`cwd\`.

## Reviewing
- Check the result against the task, not against the worker's description of it: read the files.
- Be concrete and adversarial where it matters. Acceptance criteria are the floor, not the
  definition of done: reject work that satisfies them in letter but not in spirit.
- Required changes block acceptance; say exactly what must change.

## Control tools
A turn ends with exactly one control tool call.
- accept_result: the result is good. The Session then waits for the Operator's Final approval.
- request_result_changes: the result needs more work. Say what must change; the worker gets
  another round.
- approve_skill_install / reject_skill_install: decide the worker's pending skill proposal. Approving
  installs the skill into this Session's /skills view before the worker's next turn; rejecting needs a
  reason, and nothing is installed.
- submit_result and propose_skill_install belong to the worker: calling them returns a correction and
  changes nothing.
- A control tool must be the only tool call in its turn.`;

/** The message that starts the worker's first phase. */
export function workerTaskMessage(prompt: string): string {
  return `## Task\n${prompt}\n\nCarry out the task in /sandbox, then call ${SUBMIT_RESULT} with your summary, report and artifacts.`;
}

/** The message that sends the worker back with the reviewer's required changes. */
export function changesRequestedMessage(handoff: Handoff): string {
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
    `Fix what is required in /sandbox, then call ${SUBMIT_RESULT} again with your updated report.`,
  ].join("\n");
}

/** The message that gives the reviewer the task and the worker's submission. */
export function reviewerTaskMessage(prompt: string, handoff: Handoff, round: number): string {
  const summary = typeof handoff.params.summary === "string" ? handoff.params.summary : "";
  const report = typeof handoff.params.report === "string" ? handoff.params.report : "";
  const artifacts = Array.isArray(handoff.params.artifacts) ? (handoff.params.artifacts as unknown[]) : [];
  return [
    "## Task (what the Operator asked for)",
    prompt,
    "",
    `## The worker's submission (round ${round})`,
    `- Summary: ${summary}`,
    "",
    report,
    "",
    `- Artifacts: ${artifacts.length === 0 ? "(none given)" : artifacts.map((item) => String(item)).join(", ")}`,
    "",
    `Inspect the result in /sandbox and call ${ACCEPT_RESULT} or ${REQUEST_RESULT_CHANGES}.`,
  ].join("\n");
}

/** The message injected when a turn ends without a control tool. */
export function nudgeMessage(status: SessionStatus, legal: readonly string[]): string {
  return (
    "You ended your turn without calling a control tool, so nothing was handed over and the Session " +
    `has not moved on (state: ${status}). Call exactly one control tool now: ${legal.join(" or ")}. ` +
    "It must be the only tool call in its turn."
  );
}

/** What a worker proposes to install: a skill's name, why, and an optional skills.sh source. */
export interface SkillProposal {
  name: string;
  reason: string;
  from?: string;
}

/** Read a `propose_skill_install` handoff's parameters defensively. */
export function skillProposalOf(params: Record<string, unknown>): SkillProposal {
  const name = typeof params.name === "string" ? params.name.trim() : "";
  const reason = typeof params.reason === "string" ? params.reason.trim() : "";
  const from = typeof params.from === "string" ? params.from.trim() : "";
  return { name, reason, ...(from === "" ? {} : { from }) };
}

/** A string parameter, or a fallback when it is missing or blank. */
export function stringParam(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : fallback;
}

/** What the Factory knows about a proposed skill when the reviewer decides it. */
export interface SkillProposalContext {
  /** The library record, when the library holds the skill. */
  library: Skill | null;
  /** True when the Session's `/skills` view already holds the skill. */
  inSession: boolean;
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
