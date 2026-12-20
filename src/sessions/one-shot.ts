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

import type { AgentRole, SessionStatus } from "../schema.ts";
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
];

/** The worker's system prompt (ticket 18 replaces it with an Agent definition). */
export const WORKER_SYSTEM_PROMPT = `You are the worker Agent of a one-shot Session in pat-a-mat.

## Your job
Do the task in the Session's prompt, in your Container, then hand the result to the reviewer.

## Workspace
- /sandbox is the Sandbox: the files your work lives in. Relative paths in your tools are relative to it.
- /scratch is your own scratch space; the reviewer cannot see it and it is not part of your result.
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
- accept_result and request_result_changes belong to the reviewer: calling them returns a
  correction and changes nothing.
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
- submit_result belongs to the worker: calling it returns a correction and changes nothing.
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
