/**
 * The planned one-shot Workflow (ticket 19): a worker and a reviewer, with a
 * **Plan** in the middle — an ordered list of tasks, each with an id, a title,
 * a description and acceptance criteria (`src/workflows/plan.ts`).
 *
 * 1. **The Plan phase** (`worker_planning`). The worker submits the Plan in
 *    chunks: `begin_plan` (title and summary), then `add_plan_tasks` any
 *    number of times, then `submit_plan`. Every chunk is one visit to the
 *    state: a legal control tool call ends the turn, and the transition names
 *    the same state again until `submit_plan` hands the Plan over.
 * 2. **Plan review** (`reviewer_plan_review`). The reviewer approves the Plan
 *    (`approve_plan`) or sends it back with the changes it must make
 *    (`request_plan_changes`). Until it is approved the Plan stays editable.
 * 3. **Task execution** (`worker_task`). The worker carries out the Plan's
 *    tasks **in order**: the lowest-index task that is not done is the task it
 *    is on (`in_progress`). `complete_task` names that task — any other task is
 *    refused with a `Correction:` and nothing changes — freezes the worker's
 *    Overlay into a keyed Checkpoint and hands it to the reviewer.
 * 4. **Task review** (`reviewer_task_review`). The reviewer inspects a fresh
 *    Review view of that Checkpoint (with its Notes), and approves the task
 *    (`approve_task`, which marks it `done`) or asks for changes
 *    (`request_task_changes`, which gives the worker another round on it).
 * 5. **Amendments** (`reviewer_amendment_review`). `propose_plan_amendment`
 *    asks for a Plan change: add a task, remove a task that is not done, or
 *    change one that is not done. The reviewer approves
 *    (`approve_amendment`, which applies the amendment and bumps the Plan's
 *    version) or rejects it (`reject_amendment`); a rejected amendment leaves
 *    the Plan as it was. A finished (done) task can never be changed.
 * 6. **Completion.** When the last task is approved the reviewer's Notes go,
 *    every Checkpoint the worker's Overlay froze is integrated fast-forward,
 *    and the Session waits for the Operator's Final approval — or completes at
 *    once when the launch auto-approved it. A Session started from a GitHub
 *    issue delivers the work as one pull request instead (`deliver.ts`). There
 *    is no separate `submit_result` step: the last approved task is the accepted
 *    result (`complete_task`'s summary, report and artifacts), and the Plan
 *    itself is `Session.plan`.
 *
 * The Plan lives in the Workflow's `data` (rebuilt by replaying the
 * transitions) and is saved to the Session with `host.savePlan` whenever it
 * changes, so the API and the Dashboard show it live and it survives a restart.
 */
import { Type } from "typebox";

import type { Plan, PlanTask, SessionIssue } from "../schema.ts";
import type { ControlToolSpec, Handoff } from "../sessions/control-tools.ts";
import { resultFromHandoff } from "../notifications/content.ts";
import {
  applyAmendment,
  checkAmendment,
  checkNewTasks,
  currentTaskOf,
  MAX_PLAN_SUMMARY,
  MAX_PLAN_TITLE,
  newPlan,
  planStatusLabel,
  renderPlan,
  taskById,
  type PlanOperation,
} from "./plan.ts";
import type { OpeningMessage, WorkflowDefinition } from "./index.ts";
import {
  afterAcceptance,
  deliverState,
  deliveryReviewNote,
  deliverySection,
  finishSessionIssueTool,
  integrateDelivery,
  type DeliveryData,
} from "./deliver.ts";

/** The planned one-shot Workflow's name. */
export const PLANNED_ONE_SHOT_WORKFLOW = "planned-one-shot";
/** How many times the reviewer may send the Plan back before the Session fails. */
export const MAX_PLAN_ROUNDS = 25;
/** How many rounds the reviewer may ask for on one task before the Session fails. */
export const MAX_TASK_ROUNDS = 25;

/** Control tool names of the planned one-shot Workflow. */
export const BEGIN_PLAN = "begin_plan";
export const ADD_PLAN_TASKS = "add_plan_tasks";
export const SUBMIT_PLAN = "submit_plan";
export const APPROVE_PLAN = "approve_plan";
export const REQUEST_PLAN_CHANGES = "request_plan_changes";
export const COMPLETE_TASK = "complete_task";
export const APPROVE_TASK = "approve_task";
export const REQUEST_TASK_CHANGES = "request_task_changes";
export const PROPOSE_PLAN_AMENDMENT = "propose_plan_amendment";
export const APPROVE_AMENDMENT = "approve_amendment";
export const REJECT_AMENDMENT = "reject_amendment";

/** A task as `begin_plan`'s sibling tools take it: the id, title, description and acceptance criteria. */
const PlanTaskInputSchema = Type.Object({
  id: Type.String({
    description: "the task's id: letters, digits, dashes and underscores, at most 32 characters (e.g. `t1`)",
  }),
  title: Type.String({ description: "one line: what the task is" }),
  description: Type.String({ description: "what the worker must do" }),
  acceptanceCriteria: Type.Array(Type.String(), {
    description: "what must be true when the task is done, one line each (at least one)",
  }),
});

/** One operation of an amendment, as the tool takes it. */
const PlanOperationSchema = Type.Object({
  op: Type.Union([Type.Literal("add"), Type.Literal("remove"), Type.Literal("modify")], {
    description: "add a task, remove a task that is not done, or modify one that is not done",
  }),
  taskId: Type.Optional(
    Type.String({ description: "the task's id: the new task's for `add`, the existing task's for `remove`/`modify`" }),
  ),
  title: Type.Optional(Type.String({ description: "a new title (modify; also required for add)" })),
  description: Type.Optional(Type.String({ description: "a new description (modify; also required for add)" })),
  acceptanceCriteria: Type.Optional(
    Type.Array(Type.String(), { description: "new acceptance criteria (modify; also required for add)" }),
  ),
});

/** The control tools a planned one-shot Session offers, validated by the Workflow. */
export const PLANNED_ONE_SHOT_CONTROL_TOOLS: readonly ControlToolSpec[] = [
  {
    name: BEGIN_PLAN,
    label: "Begin Plan",
    description:
      "Start the Plan for this Session with a title and a short summary. It ends your turn: next add its tasks " +
      `with ${ADD_PLAN_TASKS} (one or more calls), then finish with ${SUBMIT_PLAN}. Calling it again while the Plan ` +
      "is not approved starts the Plan over and discards its tasks.",
    roles: ["worker"],
    parameters: Type.Object({
      title: Type.String({ description: "one line: what the Plan is for" }),
      summary: Type.String({ description: "a few lines: what the Plan does, in order" }),
    }),
    accepted: `The Plan is started. Add its tasks with ${ADD_PLAN_TASKS}, then finish with ${SUBMIT_PLAN}.`,
  },
  {
    name: ADD_PLAN_TASKS,
    label: "Add Plan Tasks",
    description:
      "Append one or more tasks to the Plan, in the order they will be carried out. Call it as many times as you " +
      `like while the Plan is being collected, then finish with ${SUBMIT_PLAN}. Task ids must be unique in the Plan ` +
      "and a Plan holds at most 20 tasks that are not done.",
    roles: ["worker"],
    parameters: Type.Object({
      tasks: Type.Array(PlanTaskInputSchema, { description: "the tasks to append, in order" }),
    }),
    accepted: `The tasks were added to the Plan. Add more with ${ADD_PLAN_TASKS}, or finish with ${SUBMIT_PLAN}.`,
  },
  {
    name: SUBMIT_PLAN,
    label: "Submit Plan",
    description:
      "Hand the Plan to the reviewer. A Plan needs at least one task. The reviewer approves it or asks for changes; " +
      "until it is approved the Plan stays editable.",
    roles: ["worker"],
    parameters: Type.Object({
      note: Type.Optional(Type.String({ description: "anything the reviewer should know about the Plan (optional)" })),
    }),
    accepted: "The Plan was handed to the reviewer. End your turn and wait for its verdict.",
  },
  {
    name: APPROVE_PLAN,
    label: "Approve Plan",
    description:
      "Approve the worker's Plan. The worker then carries its tasks out in order and you review each task's " +
      "completion. A control tool must be the only tool call in its turn.",
    roles: ["reviewer"],
    parameters: Type.Object({
      feedback: Type.String({ description: "why the Plan is approved" }),
    }),
    accepted: "Plan approved. The worker starts on its first task.",
  },
  {
    name: REQUEST_PLAN_CHANGES,
    label: "Request Plan Changes",
    description:
      "Send the Plan back to the worker with the changes it must make. Use it when the Plan does not yet cover the " +
      "task well enough. The worker revises the Plan and submits it again.",
    roles: ["reviewer"],
    parameters: Type.Object({
      feedback: Type.String({ description: "what is wrong with the Plan, and why" }),
      required: Type.Array(Type.String(), { description: "the concrete changes the worker must make" }),
    }),
    accepted: "Plan changes requested. The worker revises the Plan and submits it again.",
    // A review rejection (ticket 22): the engine counts these for the Session's
    // `maxReviewRejections` limit.
    reviewRejection: true,
  },
  {
    name: COMPLETE_TASK,
    label: "Complete Task",
    description:
      "Hand the task you are on to the reviewer: name its id and report what you did. Carry the Plan's tasks out " +
      "in order — only the task you are on may be completed; any other is refused with a Correction and nothing " +
      "changes. It ends your turn: the reviewer inspects the Sandbox and approves the task or asks for changes.",
    roles: ["worker"],
    parameters: Type.Object({
      taskId: Type.String({ description: "the id of the task you are on" }),
      summary: Type.String({ description: "one line: what you did for this task" }),
      report: Type.String({
        description: "what you did, where the artifacts are, how you verified it, and any deviation",
      }),
      artifacts: Type.Optional(
        Type.Array(Type.String(), { description: "paths of the files you produced, relative to /sandbox" }),
      ),
    }),
    accepted: "Your task is handed to the reviewer. End your turn and wait for its verdict.",
  },
  {
    name: APPROVE_TASK,
    label: "Approve Task",
    description:
      "Approve the completion of the task under review. When the last task is approved the Session waits for the " +
      "Operator's Final approval. A control tool must be the only tool call in its turn.",
    roles: ["reviewer"],
    parameters: Type.Object({
      taskId: Type.String({ description: "the id of the task under review" }),
      feedback: Type.String({ description: "why the task is done" }),
      verification: Type.Optional(
        Type.Array(Type.String(), { description: "what you checked to be sure (optional)" }),
      ),
    }),
    accepted:
      "Task approved. The worker moves on to the next task of the Plan, or the Session waits for the Operator's " +
      "Final approval when no task is left.",
  },
  {
    name: REQUEST_TASK_CHANGES,
    label: "Request Task Changes",
    description:
      "Send the task under review back to the worker with the changes it must make. Use it when the task is not yet " +
      "done. The worker gets another round on the same task.",
    roles: ["reviewer"],
    parameters: Type.Object({
      taskId: Type.String({ description: "the id of the task under review" }),
      feedback: Type.String({ description: "what is wrong, and why" }),
      required: Type.Array(Type.String(), { description: "the concrete changes the worker must make" }),
    }),
    accepted: "Changes requested. The worker gets your required changes and another round on this task.",
    reviewRejection: true,
  },
  {
    name: PROPOSE_PLAN_AMENDMENT,
    label: "Propose Plan Amendment",
    description:
      "Ask the reviewer to change the Plan: add a task, remove a task that is not done, or modify one that is not " +
      "done. Give a reason and one or more operations; a task that is already done cannot be changed. Nothing " +
      "changes until the reviewer approves the amendment. A control tool must be the only tool call in its turn.",
    roles: ["worker"],
    parameters: Type.Object({
      reason: Type.String({ description: "why the Plan should change" }),
      operations: Type.Array(PlanOperationSchema, { description: "the changes the Plan needs, in order" }),
    }),
    accepted: "Your amendment was handed to the reviewer. End your turn and wait for its verdict.",
  },
  {
    name: APPROVE_AMENDMENT,
    label: "Approve Amendment",
    description:
      "Approve the worker's Plan amendment. The Plan is updated, its version goes up by one, and the worker carries " +
      "on with the amended Plan. A control tool must be the only tool call in its turn.",
    roles: ["reviewer"],
    parameters: Type.Object({
      note: Type.Optional(Type.String({ description: "why the amendment is approved (optional)" })),
    }),
    accepted: "Amendment approved. The Plan is updated and the worker carries on with it.",
  },
  {
    name: REJECT_AMENDMENT,
    label: "Reject Amendment",
    description:
      "Reject the worker's Plan amendment. The Plan is unchanged and the worker carries on with it as it was. A " +
      "control tool must be the only tool call in its turn.",
    roles: ["reviewer"],
    parameters: Type.Object({
      reason: Type.String({ description: "why the amendment is rejected" }),
    }),
    accepted: "Amendment rejected. The Plan is unchanged; the worker carries on with it.",
    reviewRejection: true,
  },
  finishSessionIssueTool,
];

/** A trimmed string parameter, or `""`. */
function textOf(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** The `required` list of a review handoff, as a Markdown list; `""` when empty. */
function requiredList(value: unknown): string {
  if (!Array.isArray(value)) return "";
  const items = value
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter((item) => item !== "")
    .map((item) => `- ${item}`);
  return items.join("\n");
}

/** The artifacts list of a submission, as one line. */
function artifactsList(value: unknown): string {
  if (!Array.isArray(value)) return "(none given)";
  const items = value
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter((item) => item !== "");
  return items.length === 0 ? "(none given)" : items.join(", ");
}

/** How the worker's next visit to `worker_planning` opens. */
type PlanningOpening = "new" | "collecting" | "changes-requested";
/** How the worker's next visit to `worker_task` opens. */
type TaskOpening = "plan-approved" | "next-task" | "task-changes" | "amendment-approved" | "amendment-rejected";

/** A Plan amendment as the worker proposed it. */
export interface PlanAmendment {
  reason: string;
  operations: PlanOperation[];
}

/** What a transition carries from one state to the next: rebuilt by replaying the transitions. */
export interface PlannedOneShotData extends DeliveryData {
  /** The Plan as it stands; null until the worker's first `begin_plan`. */
  plan: Plan | null;
  planningOpening: PlanningOpening;
  /** The reviewer's `request_plan_changes` handoff. */
  planChanges: Handoff | null;
  /** How many times the reviewer has sent the Plan back. */
  planRounds: number;
  taskOpening: TaskOpening;
  /** The reviewer's `request_task_changes` handoff. */
  taskChanges: Handoff | null;
  /** How many rounds the reviewer has asked for on the task it is on. */
  taskRounds: number;
  /** The amendment waiting for the reviewer's decision. */
  amendment: PlanAmendment | null;
  /** Why the reviewer rejected the last amendment. */
  amendmentRejection: string | null;
  /** How many `complete_task` handoffs were accepted: the Checkpoint keys count from it. */
  completions: number;
  /** The `complete_task` handoff of the task under review. */
  completion: Handoff | null;
  /** The Checkpoint the task under review was frozen into. */
  checkpointId: string | null;
  /** The id of the task under review. */
  reviewingTaskId: string | null;
  /** The last approved task's completion: the Session's accepted result. */
  acceptedCompletion: Handoff | null;
}

/** The message that starts the Plan phase. */
export function planTaskMessage(prompt: string, issue: SessionIssue | null = null): string {
  return [
    "## Task",
    prompt,
    "",
    ...(issue === null ? [] : [deliverySection(issue), ""]),
    "Write a Plan for this task before doing any of it: an ordered list of tasks, each with an id, a title, a " +
      "description and its acceptance criteria.",
    "",
    `- Call ${BEGIN_PLAN} with the Plan's title and a short summary.`,
    `- Add its tasks with ${ADD_PLAN_TASKS}, one or more tasks per call, as many calls as you need.`,
    `- Finish with ${SUBMIT_PLAN}. A Plan needs at least one task.`,
    "",
    "The reviewer approves the Plan or asks for changes. Once it is approved you carry its tasks out in order, one " +
      `at a time, and call ${COMPLETE_TASK} for each one.`,
  ].join("\n");
}

/** The message that asks for the next chunk of the Plan. */
export function planCollectingMessage(plan: Plan): string {
  return [
    "The Plan so far:",
    "",
    renderPlan(plan),
    "",
    `Add more tasks with ${ADD_PLAN_TASKS}, or finish with ${SUBMIT_PLAN}. (${BEGIN_PLAN} starts the Plan over and ` +
      "discards its tasks.)",
  ].join("\n");
}

/** The message that sends the Plan back with the reviewer's required changes. */
export function planChangesRequestedMessage(plan: Plan | null, handoff: Handoff): string {
  const feedback = textOf(handoff.params.feedback);
  const required = requiredList(handoff.params.required);
  return [
    "The reviewer requested changes to your Plan.",
    "",
    "## Feedback",
    feedback === "" ? "(no feedback given)" : feedback,
    "",
    "## Required changes",
    required === "" ? "- (none listed)" : required,
    "",
    "## The Plan as it stands",
    plan === null ? "(no Plan yet)" : renderPlan(plan),
    "",
    `Revise it: ${ADD_PLAN_TASKS} appends tasks, ${BEGIN_PLAN} starts the Plan over, and ${SUBMIT_PLAN} hands the ` +
      "revised Plan to the reviewer again.",
  ].join("\n");
}

/** The message that gives the reviewer the task and the Plan the worker submitted. */
function reviewerPlanMessage(prompt: string, plan: Plan, round: number): string {
  return [
    "## Task (what the Operator asked for)",
    prompt,
    "",
    `## The Plan (round ${round})`,
    "",
    renderPlan(plan),
    "",
    "Decide it as a control tool, the only tool call in your turn:",
    `- ${APPROVE_PLAN} with feedback: the worker carries the tasks out in order, and you review each one.`,
    `- ${REQUEST_PLAN_CHANGES} with feedback and the required changes: the worker revises the Plan and submits it ` +
      "again.",
  ].join("\n");
}

/** One task as the worker is told about it: what to do and how it will be judged. */
function taskBlock(task: PlanTask): string {
  return [
    `## Task ${task.id} — ${task.title}`,
    task.description,
    "",
    "Acceptance criteria:",
    ...task.acceptanceCriteria.map((criterion) => `- ${criterion}`),
  ].join("\n");
}

/** The message that opens a visit to `worker_task`: which task the worker is on, and why. */
export function workerTaskMessage(data: PlannedOneShotData, prompt: string): string {
  const plan = data.plan as Plan;
  const task = currentTaskOf(plan) as PlanTask;
  const finish = `Do the work in /sandbox, then call ${COMPLETE_TASK} with the task's id "${task.id}".`;
  switch (data.taskOpening) {
    case "plan-approved":
      return [
        "The reviewer approved your Plan. You carry its tasks out in order, one at a time.",
        "",
        taskBlock(task),
        "",
        "## The Plan",
        renderPlan(plan),
        "",
        finish,
      ].join("\n");
    case "next-task":
      return [
        "The reviewer approved the last task. You are on the next task of the Plan.",
        "",
        taskBlock(task),
        "",
        "## The Plan",
        renderPlan(plan),
        "",
        finish,
      ].join("\n");
    case "task-changes": {
      const handoff = data.taskChanges as Handoff;
      const feedback = textOf(handoff.params.feedback);
      const required = requiredList(handoff.params.required);
      return [
        `The reviewer requested changes to task ${task.id}.`,
        "",
        "## Feedback",
        feedback === "" ? "(no feedback given)" : feedback,
        "",
        "## Required changes",
        required === "" ? "- (none listed)" : required,
        "",
        taskBlock(task),
        "",
        `Fix what is required in /sandbox, then call ${COMPLETE_TASK} with the task's id "${task.id}" again.`,
      ].join("\n");
    }
    case "amendment-approved":
      return [
        `The reviewer approved your Plan amendment: ${data.amendment?.reason ?? "(no reason given)"}.`,
        "",
        "## The Plan now",
        renderPlan(plan),
        "",
        taskBlock(task),
        "",
        finish,
      ].join("\n");
    default:
      return [
        `The reviewer rejected your Plan amendment: ${data.amendmentRejection ?? "(no reason given)"}. The Plan is ` +
          "unchanged.",
        "",
        "## The Plan",
        renderPlan(plan),
        "",
        taskBlock(task),
        "",
        finish,
      ].join("\n");
  }
}

/** The message that gives the reviewer the task under review and the worker's submission. */
export function reviewerTaskMessage(
  prompt: string,
  plan: Plan,
  task: PlanTask,
  handoff: Handoff,
  round: number,
  issue: SessionIssue | null = null,
): string {
  const summary = textOf(handoff.params.summary);
  const report = textOf(handoff.params.report);
  return [
    "## Task (what the Operator asked for)",
    prompt,
    "",
    "## The Plan",
    renderPlan(plan),
    "",
    `## Task under review: ${task.id} — ${task.title} (round ${round})`,
    task.description,
    "",
    "Acceptance criteria:",
    ...task.acceptanceCriteria.map((criterion) => `- ${criterion}`),
    "",
    "### The worker's submission",
    `- Summary: ${summary === "" ? "(no summary given)" : summary}`,
    "",
    report === "" ? "(no report given)" : report,
    "",
    `- Artifacts: ${artifactsList(handoff.params.artifacts)}`,
    "",
    ...(issue === null ? [] : [deliveryReviewNote(issue), ""]),
    `Inspect the result in /sandbox and call ${APPROVE_TASK} or ${REQUEST_TASK_CHANGES} with the task's id ` +
      `"${task.id}".`,
  ].join("\n");
}

/** One operation of an amendment, in words, for the reviewer's message. */
function describeOperation(operation: PlanOperation): string {
  switch (operation.op) {
    case "add":
      return (
        `add ${operation.taskId} — ${operation.title ?? ""}: ${operation.description ?? ""} ` +
        `(acceptance criteria: ${(operation.acceptanceCriteria ?? []).join("; ")})`
      );
    case "remove":
      return `remove ${operation.taskId}`;
    default: {
      const changes: string[] = [];
      if (operation.title !== undefined) changes.push(`title → ${operation.title}`);
      if (operation.description !== undefined) changes.push(`description → ${operation.description}`);
      if (operation.acceptanceCriteria !== undefined) {
        changes.push(`acceptance criteria → ${operation.acceptanceCriteria.join("; ")}`);
      }
      return `modify ${operation.taskId}: ${changes.join("; ")}`;
    }
  }
}

/** The message that asks the reviewer to decide a Plan amendment. */
function reviewerAmendmentMessage(plan: Plan, amendment: PlanAmendment, round: number): string {
  const amended = applyAmendment(plan, amendment.operations);
  return [
    `## A Plan amendment (round ${round})`,
    "The worker proposes to change the Plan. Nothing changes until you approve the amendment.",
    "",
    `- Why: ${amendment.reason}`,
    "",
    "## The operations",
    ...amendment.operations.map((operation) => `- ${describeOperation(operation)}`),
    "",
    "## The Plan as it stands",
    renderPlan(plan),
    "",
    "## The Plan if you approve",
    renderPlan(amended),
    "",
    "Decide it as a control tool, the only tool call in your turn:",
    `- ${APPROVE_AMENDMENT}: the Plan is updated to the amended version and the worker carries on with it.`,
    `- ${REJECT_AMENDMENT} with a reason: the Plan is unchanged and the worker carries on with it as it was.`,
  ].join("\n");
}

/** The worker's opening for `worker_planning`. */
function planningMessage(data: PlannedOneShotData, prompt: string, issue: SessionIssue | null): OpeningMessage {
  switch (data.planningOpening) {
    case "collecting":
      return { purpose: "plan", text: planCollectingMessage(data.plan as Plan) };
    case "changes-requested":
      return {
        purpose: "plan",
        text: planChangesRequestedMessage(data.plan, data.planChanges as Handoff),
      };
    default:
      return { purpose: "plan", text: planTaskMessage(prompt, issue) };
  }
}

/** The state's own check of the Plan phase's chunks: a reason to refuse, or null. */
function validatePlanning(tool: string, params: Record<string, unknown>, data: PlannedOneShotData): string | null {
  const plan = data.plan;
  if (tool === BEGIN_PLAN) {
    if (plan !== null && plan.status === "approved") {
      return `the Plan is approved: change it with ${PROPOSE_PLAN_AMENDMENT} instead of ${BEGIN_PLAN}.`;
    }
    const title = textOf(params.title);
    if (title === "") return `${BEGIN_PLAN} needs a title: one line saying what the Plan is for.`;
    if (title.length > MAX_PLAN_TITLE) {
      return `${BEGIN_PLAN} has a title longer than ${MAX_PLAN_TITLE} characters.`;
    }
    const summary = textOf(params.summary);
    if (summary === "") return `${BEGIN_PLAN} needs a summary: a few lines saying what the Plan does.`;
    if (summary.length > MAX_PLAN_SUMMARY) {
      return `${BEGIN_PLAN} has a summary longer than ${MAX_PLAN_SUMMARY} characters.`;
    }
    return null;
  }
  if (tool === ADD_PLAN_TASKS) {
    if (plan === null) return `there is no Plan yet: call ${BEGIN_PLAN} before ${ADD_PLAN_TASKS}.`;
    if (plan.status === "in_review") {
      return (
        "the Plan was submitted and is with the reviewer: you cannot add tasks to it until the reviewer answers."
      );
    }
    const checked = checkNewTasks(plan, params.tasks, ADD_PLAN_TASKS);
    return checked.ok ? null : checked.reason;
  }
  // submit_plan
  if (plan === null) return `there is no Plan yet: call ${BEGIN_PLAN} before ${SUBMIT_PLAN}.`;
  if (plan.status === "in_review") return "the Plan was already submitted and is with the reviewer.";
  if (plan.tasks.length === 0) {
    return `the Plan has no tasks yet: add at least one with ${ADD_PLAN_TASKS} before ${SUBMIT_PLAN}.`;
  }
  return null;
}

/** The state's own check of the Plan review's verdicts. */
function validatePlanReview(tool: string, params: Record<string, unknown>, data: PlannedOneShotData): string | null {
  const plan = data.plan;
  if (plan === null) return `there is no Plan to review: the worker has not submitted one.`;
  if (tool === APPROVE_PLAN) {
    if (plan.status !== "in_review") {
      return `the Plan is not waiting for your decision (it is ${planStatusLabel(plan.status)}).`;
    }
    if (textOf(params.feedback) === "") return `${APPROVE_PLAN} needs feedback: say why the Plan is approved.`;
    return null;
  }
  if (textOf(params.feedback) === "") {
    return `${REQUEST_PLAN_CHANGES} needs feedback: say what is wrong with the Plan.`;
  }
  if (requiredList(params.required) === "") {
    return `${REQUEST_PLAN_CHANGES} needs at least one required change.`;
  }
  return null;
}

/** The state's own check of the worker's task moves: in-order completion and Plan amendments. */
function validateWorkerTask(tool: string, params: Record<string, unknown>, data: PlannedOneShotData): string | null {
  const plan = data.plan;
  if (plan === null) return "there is no Plan: the worker cannot be on a task.";
  if (tool === PROPOSE_PLAN_AMENDMENT) {
    if (plan.status !== "approved") {
      return `the Plan is not approved yet, so it cannot be amended.`;
    }
    const checked = checkAmendment(plan, params.reason, params.operations);
    return checked.ok ? null : checked.reason;
  }
  // complete_task: only the task the worker is on may be completed.
  const taskId = textOf(params.taskId);
  if (taskId === "") return `${COMPLETE_TASK} needs the id of the task you are on.`;
  const task = taskById(plan, taskId);
  if (task === null) return `there is no task "${taskId}" in the Plan.`;
  if (task.status === "done") return `task "${taskId}" is already done.`;
  if (task.status === "removed") return `task "${taskId}" was removed from the Plan.`;
  const current = currentTaskOf(plan);
  if (current === null) return "the Plan has no task left to complete.";
  if (current.id !== taskId) {
    return (
      `task "${taskId}" is not the task you are on: the Plan's tasks are carried out in order, and task ` +
      `"${current.id}" is not done yet.`
    );
  }
  return null;
}

/** The state's own check of the reviewer's verdicts on a task. */
function validateTaskReview(tool: string, params: Record<string, unknown>, data: PlannedOneShotData): string | null {
  const underReview = data.reviewingTaskId;
  if (data.plan === null || underReview === null) return "no task is under review.";
  const taskId = textOf(params.taskId);
  if (taskId === "") return `${tool} needs the id of the task under review ("${underReview}").`;
  if (taskId !== underReview) {
    return `task "${taskId}" is not the task under review: task "${underReview}" is.`;
  }
  if (textOf(params.feedback) === "") return `${tool} needs feedback: say why.`;
  if (tool === REQUEST_TASK_CHANGES && requiredList(params.required) === "") {
    return `${REQUEST_TASK_CHANGES} needs at least one required change.`;
  }
  return null;
}

/** The state's own check of the reviewer's verdict on a Plan amendment. */
function validateAmendmentReview(tool: string, params: Record<string, unknown>, data: PlannedOneShotData): string | null {
  if (data.amendment === null) return "there is no Plan amendment to decide.";
  if (tool === REJECT_AMENDMENT && textOf(params.reason) === "") {
    return `${REJECT_AMENDMENT} needs a reason: say why the amendment is rejected.`;
  }
  return null;
}

/** The task the worker is on, marked `in_progress`; null when the Plan has no task left to do. */
function startNextTask(plan: Plan): PlanTask | null {
  const task = currentTaskOf(plan);
  if (task !== null && task.status === "pending") task.status = "in_progress";
  return task;
}

/** The amendment a `propose_plan_amendment` handoff carries, read defensively. */
function amendmentOf(params: Record<string, unknown>): PlanAmendment {
  const reason = textOf(params.reason);
  const raw = Array.isArray(params.operations) ? (params.operations as unknown[]) : [];
  const operations: PlanOperation[] = [];
  for (const entry of raw) {
    const record = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
    const op = textOf(record.op);
    if (op !== "add" && op !== "remove" && op !== "modify") continue;
    const taskId = textOf(record.taskId);
    const operation: PlanOperation = { op, taskId };
    if (typeof record.title === "string" && record.title.trim() !== "") operation.title = record.title.trim();
    if (typeof record.description === "string" && record.description.trim() !== "") {
      operation.description = record.description.trim();
    }
    if (Array.isArray(record.acceptanceCriteria)) {
      const criteria = record.acceptanceCriteria
        .map((item) => (typeof item === "string" ? item.trim() : ""))
        .filter((item) => item !== "");
      if (criteria.length > 0) operation.acceptanceCriteria = criteria;
    }
    operations.push(operation);
  }
  return { reason, operations };
}

/** The message the terminal state logs. */
function completedLog(autoApproveFinal: boolean): string {
  return `completed${autoApproveFinal ? " (Final approval auto-approved by the launch flag)" : ""}`;
}

/**
 * The planned one-shot Workflow: its Slots, control tools, states and
 * transitions.
 */
export const PLANNED_ONE_SHOT_DEFINITION: WorkflowDefinition<PlannedOneShotData> = {
  name: PLANNED_ONE_SHOT_WORKFLOW,
  title: "Planned one-shot: the worker submits a Plan, the reviewer approves it, and the worker completes its tasks in order.",
  deliversIssue: true,
  slots: [
    { id: "worker", role: "worker", name: "Worker", overlay: "persistent" },
    { id: "reviewer", role: "reviewer", name: "Reviewer", overlay: "scratch", notes: "reviewer" },
  ],
  controlTools: PLANNED_ONE_SHOT_CONTROL_TOOLS,
  defaultBindings: { worker: { definition: "worker" }, reviewer: { definition: "reviewer" } },
  initialState: "worker_planning",
  initialData: (): PlannedOneShotData => ({
    plan: null,
    planningOpening: "new",
    planChanges: null,
    planRounds: 0,
    taskOpening: "plan-approved",
    taskChanges: null,
    taskRounds: 0,
    amendment: null,
    amendmentRejection: null,
    completions: 0,
    completion: null,
    checkpointId: null,
    reviewingTaskId: null,
    acceptedCompletion: null,
    verdict: null,
    finish: null,
  }),
  result: (data) => {
    const accepted = data.finish ?? data.acceptedCompletion;
    return accepted === null ? null : resultFromHandoff(accepted.params);
  },
  verdict: (data) => data.verdict,
  states: {
    worker_planning: {
      kind: "agent",
      slot: "worker",
      legal: [BEGIN_PLAN, ADD_PLAN_TASKS, SUBMIT_PLAN],
      opening: ({ data, prompt, host }) => planningMessage(data, prompt, host.issue),
      validate: (tool, params, context) => validatePlanning(tool, params, context.data),
      transition: async ({ data, handoff, host }) => {
        if (handoff.tool === BEGIN_PLAN) {
          data.plan = newPlan(textOf(handoff.params.title), textOf(handoff.params.summary));
          data.planningOpening = "collecting";
          await host.savePlan(data.plan);
          host.log(`the worker began a Plan: ${data.plan.title}`);
          return "worker_planning";
        }
        if (handoff.tool === ADD_PLAN_TASKS) {
          const plan = data.plan as Plan;
          const checked = checkNewTasks(plan, handoff.params.tasks, ADD_PLAN_TASKS);
          if (checked.ok) {
            plan.tasks = [...plan.tasks, ...checked.tasks.map((task) => ({ ...task, status: "pending" as const }))];
          }
          data.planningOpening = "collecting";
          await host.savePlan(plan);
          host.log(
            `the worker added ${checked.ok ? checked.tasks.length : 0} task(s) to the Plan ` +
              `(now ${plan.tasks.length}: ${plan.tasks.map((task) => task.id).join(", ")})`,
          );
          return "worker_planning";
        }
        // submit_plan
        const plan = data.plan as Plan;
        plan.status = "in_review";
        await host.savePlan(plan);
        host.log(`the worker submitted the Plan (${plan.tasks.length} tasks)`);
        return "reviewer_plan_review";
      },
    },
    reviewer_plan_review: {
      kind: "agent",
      slot: "reviewer",
      legal: [APPROVE_PLAN, REQUEST_PLAN_CHANGES],
      // The Plan is text: the reviewer reads it, not the Sandbox, in a
      // throw-away view discarded with the turn.
      view: () => ({ kind: "scratch", id: "planreview", label: "plan review" }),
      opening: ({ data, prompt, visit }) => ({
        purpose: "plan-review",
        text: reviewerPlanMessage(prompt, data.plan as Plan, visit),
      }),
      validate: (tool, params, context) => validatePlanReview(tool, params, context.data),
      transition: async ({ data, handoff, host }) => {
        const plan = data.plan as Plan;
        if (handoff.tool === APPROVE_PLAN) {
          plan.status = "approved";
          const task = startNextTask(plan);
          await host.savePlan(plan);
          data.taskOpening = "plan-approved";
          host.log(
            `the reviewer approved the Plan (${plan.tasks.length} tasks: ${plan.tasks.map((entry) => entry.id).join(", ")}` +
              `${task === null ? "" : `; the worker starts on ${task.id}`})`,
          );
          return "worker_task";
        }
        data.planRounds += 1;
        // The Workflow's own guard on one review loop, for a Session with no
        // review-rejection limit of its own (ticket 22): a Session that set
        // `maxReviewRejections` is capped by the engine instead.
        if (host.limits.maxReviewRejections === null && data.planRounds > MAX_PLAN_ROUNDS) {
          throw new Error(`the reviewer asked for Plan changes ${MAX_PLAN_ROUNDS} times; the Session is giving up`);
        }
        plan.status = "changes_requested";
        await host.savePlan(plan);
        data.planChanges = handoff;
        data.planningOpening = "changes-requested";
        host.log(`the reviewer requested changes to the Plan (round ${data.planRounds})`);
        return "worker_planning";
      },
    },
    worker_task: {
      kind: "agent",
      slot: "worker",
      legal: [COMPLETE_TASK, PROPOSE_PLAN_AMENDMENT],
      opening: ({ data, prompt }) => ({ purpose: "task", text: workerTaskMessage(data, prompt) }),
      validate: (tool, params, context) => validateWorkerTask(tool, params, context.data),
      transition: async ({ data, handoff, host }) => {
        if (handoff.tool === COMPLETE_TASK) {
          // The Plan was checked when the call was accepted: the worker is on
          // the lowest-index task that is not done, and that is the task it
          // just named.
          const task = currentTaskOf(data.plan as Plan) as PlanTask;
          data.completions += 1;
          // Freeze the worker's Overlay into a keyed Checkpoint: the store
          // removes nothing, the Factory removes the worker's Container first
          // so no running mount is pulled out from under it.
          const checkpoint = await host.checkpoint("worker", {
            key: `task:${data.completions}:${task.id}`,
            label: `task ${task.id} round ${data.completions}`,
          });
          data.completion = handoff;
          data.checkpointId = checkpoint.id;
          data.reviewingTaskId = task.id;
          host.log(`the worker completed task ${task.id}; froze Checkpoint ${checkpoint.id}`);
          return "reviewer_task_review";
        }
        data.amendment = amendmentOf(handoff.params);
        host.log(
          `the worker proposed a Plan amendment: ${data.amendment.reason} ` +
            `(${data.amendment.operations.map(describeOperation).join("; ")})`,
        );
        return "reviewer_amendment_review";
      },
    },
    reviewer_task_review: {
      kind: "agent",
      slot: "reviewer",
      legal: [APPROVE_TASK, REQUEST_TASK_CHANGES],
      // Every review round is a fresh Review view on the Checkpoint the worker
      // just completed the task into, beside the reviewer's persistent Notes.
      view: (data) => ({ kind: "review", checkpoint: data.checkpointId as string, notes: "reviewer" }),
      opening: ({ data, prompt, host }) => {
        const plan = data.plan as Plan;
        const task = taskById(plan, data.reviewingTaskId as string) as PlanTask;
        // The round is how many times the reviewer has sent *this task* back:
        // the state's visit counts every task of the Plan.
        return {
          purpose: "task-review",
          text: reviewerTaskMessage(prompt, plan, task, data.completion as Handoff, data.taskRounds + 1, host.issue),
        };
      },
      validate: (tool, params, context) => validateTaskReview(tool, params, context.data),
      transition: async ({ data, handoff, host, autoApproveFinal }) => {
        const plan = data.plan as Plan;
        const task = taskById(plan, data.reviewingTaskId as string) as PlanTask;
        if (handoff.tool === APPROVE_TASK) {
          task.status = "done";
          data.taskRounds = 0;
          data.acceptedCompletion = data.completion;
          data.verdict = textOf(handoff.params.feedback) || "approved";
          const next = startNextTask(plan);
          await host.savePlan(plan);
          host.log(`the reviewer approved task ${task.id}${next === null ? "" : `; the worker moves on to ${next.id}`}`);
          if (next === null) {
            // Every task is approved: the Notes go and every Checkpoint the
            // worker's Overlay froze is integrated fast-forward, in order.
            await host.deleteNotes("reviewer");
            if (host.issue === null) await host.integrate("worker");
            return afterAcceptance(host, autoApproveFinal);
          }
          data.taskOpening = "next-task";
          return "worker_task";
        }
        data.taskRounds += 1;
        if (host.limits.maxReviewRejections === null && data.taskRounds > MAX_TASK_ROUNDS) {
          throw new Error(
            `the reviewer asked for changes to task ${task.id} ${MAX_TASK_ROUNDS} times; the Session is giving up`,
          );
        }
        data.taskChanges = handoff;
        data.taskOpening = "task-changes";
        host.log(`the reviewer requested changes to task ${task.id} (round ${data.taskRounds})`);
        return "worker_task";
      },
    },
    reviewer_amendment_review: {
      kind: "agent",
      slot: "reviewer",
      legal: [APPROVE_AMENDMENT, REJECT_AMENDMENT],
      // An amendment is a text decision: a throw-away view over the current
      // stack, discarded with the turn.
      view: () => ({ kind: "scratch", id: "amendmentreview", label: "amendment review" }),
      opening: ({ data, visit }) => ({
        purpose: "amendment-review",
        text: reviewerAmendmentMessage(data.plan as Plan, data.amendment as PlanAmendment, visit),
      }),
      validate: (tool, params, context) => validateAmendmentReview(tool, params, context.data),
      transition: async ({ data, handoff, host, autoApproveFinal }) => {
        const plan = data.plan as Plan;
        const amendment = data.amendment as PlanAmendment;
        if (handoff.tool === APPROVE_AMENDMENT) {
          data.plan = applyAmendment(plan, amendment.operations);
          await host.savePlan(data.plan);
          const next = startNextTask(data.plan);
          host.log(
            `the reviewer approved the Plan amendment (${amendment.operations.map(describeOperation).join("; ")}); ` +
              `the Plan is now version ${data.plan.version}` +
              `${next === null ? "" : `, the worker is on ${next.id}`}`,
          );
          if (next === null) {
            // The amendment removed the last task the worker had left: the
            // Plan is done, and the Session is accepted as a whole.
            await host.deleteNotes("reviewer");
            if (host.issue === null) await host.integrate("worker");
            return afterAcceptance(host, autoApproveFinal);
          }
          data.taskOpening = "amendment-approved";
          return "worker_task";
        }
        data.amendmentRejection = textOf(handoff.params.reason);
        data.taskOpening = "amendment-rejected";
        host.log(`the reviewer rejected the Plan amendment: ${data.amendmentRejection}`);
        return "worker_task";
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
      log: ({ autoApproveFinal }) => completedLog(autoApproveFinal),
    },
    failed: { kind: "terminal", outcome: "failed" },
    aborted: { kind: "terminal", outcome: "aborted" },
  },
};
