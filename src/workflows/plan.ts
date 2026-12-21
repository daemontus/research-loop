/**
 * The Plan (ticket 19): the ordered list of tasks a planned one-shot Session's
 * worker proposes and its reviewer approves.
 *
 * This module is the Plan's model: what a task is, how a task and a chunk of
 * tasks are checked (the Workflow's `validate` hooks return these reasons as
 * `Correction:` tool results, so nothing changes on a refusal), how an approved
 * amendment is applied, and the one function that renders a Plan as Markdown
 * for the Agents' messages (`renderPlan`).
 *
 * A task is `{ id, title, description, acceptanceCriteria, status }`:
 *
 * - `id` is a short safe token, unique within the Plan;
 * - `title` is one line; `description` says what to do;
 * - `acceptanceCriteria` is a list of lines, each saying what must be true when
 *   the task is done (a list, so a task can have several and the reviewer can
 *   check them one by one);
 * - `status` is `pending`, `in_progress`, `done` or `removed`.
 *
 * At most `MAX_PLAN_TASKS` tasks may be not done at once (pending or in
 * progress); a Plan that would hold more is refused with a reason the model can
 * act on.
 */
import type { Plan, PlanTask, PlanTaskStatus } from "../schema.ts";

/** How many tasks of a Plan may be not done at once (pending or in progress). */
export const MAX_PLAN_TASKS = 20;
/** A task's id: letters, digits, dashes and underscores, at most 32 characters. */
const PLAN_TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
export const MAX_PLAN_TITLE = 200;
export const MAX_PLAN_SUMMARY = 2000;
const MAX_TASK_TITLE = 200;
const MAX_TASK_DESCRIPTION = 4000;
const MAX_TASK_CRITERIA = 20;
const MAX_CRITERION_LENGTH = 1000;

/** A task as a worker gives it: what the Plan records, without its status. */
interface PlanTaskInput {
  id: string;
  title: string;
  description: string;
  acceptanceCriteria: string[];
}

/** One operation of a Plan amendment: add a task, remove one or change one. */
export interface PlanOperation {
  op: "add" | "remove" | "modify";
  /** The task's id: the new task's for `add`, the existing task's for `remove` and `modify`. */
  taskId: string;
  title?: string;
  description?: string;
  acceptanceCriteria?: string[];
}

/** A checked task, or why it was refused. */
type TaskCheck = { ok: true; task: PlanTaskInput } | { ok: false; reason: string };

/** A checked chunk of tasks, or why it was refused. */
type ChunkCheck = { ok: true; tasks: PlanTaskInput[] } | { ok: false; reason: string };

/** A checked amendment, or why it was refused. */
type AmendmentCheck = { ok: true; operations: PlanOperation[] } | { ok: false; reason: string };

/** A string parameter, trimmed; empty when it is missing or not a string. */
function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** A list of string parameters, each trimmed; anything that is not a string is dropped. */
function strings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => (typeof entry === "string" ? entry.trim() : ""));
}

/** The Plan's tasks that are not done and not removed: the ones the worker still has to do. */
function unfinishedTasks(plan: Plan): PlanTask[] {
  return plan.tasks.filter((task) => task.status === "pending" || task.status === "in_progress");
}

/** The task the worker is on: the lowest-index task that is not done and not removed. */
export function currentTaskOf(plan: Plan): PlanTask | null {
  return unfinishedTasks(plan)[0] ?? null;
}

/** One task of a Plan by id, or null when the Plan has no such task. */
export function taskById(plan: Plan, id: string): PlanTask | null {
  return plan.tasks.find((task) => task.id === id) ?? null;
}

/**
 * Check one task's fields. `where` names it in the reason (a task's id when it
 * has one, else its position in the chunk).
 */
function checkTaskFields(raw: unknown, where: string): TaskCheck {
  const record = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const id = text(record.id);
  if (id === "") {
    return {
      ok: false,
      reason:
        `${where} has no id: give every task an id of letters, digits, dashes and underscores ` +
        "(at most 32 characters), e.g. `t1` or `scaffold-store`.",
    };
  }
  if (!PLAN_TASK_ID_PATTERN.test(id)) {
    return {
      ok: false,
      reason:
        `task "${id}" has an unusable id: a task id is letters, digits, dashes and underscores, ` +
        "at most 32 characters, starting with a letter or a digit.",
    };
  }
  const title = text(record.title);
  if (title === "") return { ok: false, reason: `task "${id}" has no title: give it one line saying what the task is.` };
  if (title.length > MAX_TASK_TITLE) {
    return { ok: false, reason: `task "${id}" has a title longer than ${MAX_TASK_TITLE} characters.` };
  }
  const description = text(record.description);
  if (description === "") {
    return { ok: false, reason: `task "${id}" has no description: say what the worker must do.` };
  }
  if (description.length > MAX_TASK_DESCRIPTION) {
    return { ok: false, reason: `task "${id}" has a description longer than ${MAX_TASK_DESCRIPTION} characters.` };
  }
  const criteria = strings(record.acceptanceCriteria);
  if (criteria.length === 0) {
    return {
      ok: false,
      reason:
        `task "${id}" has no acceptance criteria: give at least one line saying what must be true when the task ` +
        "is done.",
    };
  }
  if (criteria.length > MAX_TASK_CRITERIA) {
    return { ok: false, reason: `task "${id}" has more than ${MAX_TASK_CRITERIA} acceptance criteria.` };
  }
  if (criteria.some((criterion) => criterion === "")) {
    return { ok: false, reason: `task "${id}" has an empty acceptance criterion.` };
  }
  const long = criteria.find((criterion) => criterion.length > MAX_CRITERION_LENGTH);
  if (long !== undefined) {
    return {
      ok: false,
      reason: `task "${id}" has an acceptance criterion longer than ${MAX_CRITERION_LENGTH} characters.`,
    };
  }
  return { ok: true, task: { id, title, description, acceptanceCriteria: criteria } };
}

/**
 * Check a chunk of new tasks against the Plan they are added to: every task is
 * valid, every id is new (the Plan's own ids and the chunk's are all
 * different), and the Plan does not grow past `MAX_PLAN_TASKS` tasks that are
 * not done.
 */
export function checkNewTasks(plan: Plan, rawTasks: unknown, tool: string): ChunkCheck {
  if (!Array.isArray(rawTasks) || rawTasks.length === 0) {
    return { ok: false, reason: `${tool} needs at least one task.` };
  }
  const taken = new Set(plan.tasks.map((task) => task.id));
  const tasks: PlanTaskInput[] = [];
  for (const [index, raw] of rawTasks.entries()) {
    const checked = checkTaskFields(raw, `task ${index + 1}`);
    if (!checked.ok) return checked;
    const { task } = checked;
    if (taken.has(task.id)) {
      return {
        ok: false,
        reason:
          `the Plan already has a task with the id "${task.id}" (or this chunk names it twice): ` +
          "task ids must be unique in a Plan.",
      };
    }
    taken.add(task.id);
    tasks.push(task);
  }
  const unfinished = unfinishedTasks(plan).length + tasks.length;
  if (unfinished > MAX_PLAN_TASKS) {
    return {
      ok: false,
      reason:
        `a Plan may hold at most ${MAX_PLAN_TASKS} tasks that are not done, and this would make it ${unfinished}: ` +
        "finish a task first, or leave it out of the Plan.",
    };
  }
  return { ok: true, tasks };
}

/** Check a `propose_plan_amendment`'s operations against the Plan as it stands. */
export function checkAmendment(plan: Plan, rawReason: unknown, rawOperations: unknown): AmendmentCheck {
  if (text(rawReason) === "") {
    return { ok: false, reason: "propose_plan_amendment needs a reason: say why the Plan should change." };
  }
  if (!Array.isArray(rawOperations) || rawOperations.length === 0) {
    return {
      ok: false,
      reason: "propose_plan_amendment needs at least one operation: add, remove or modify a task.",
    };
  }
  const named = new Set<string>();
  const operations: PlanOperation[] = [];
  let added = 0;
  for (const [index, raw] of rawOperations.entries()) {
    const record = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
    const op = text(record.op);
    const taskId = text(record.taskId);
    if (op !== "add" && op !== "remove" && op !== "modify") {
      return {
        ok: false,
        reason: `operation ${index + 1} has no op: an operation is add, remove or modify.`,
      };
    }
    if (taskId === "") {
      return {
        ok: false,
        reason: `operation ${index + 1} (${op}) has no taskId: name the task it is about.`,
      };
    }
    if (named.has(taskId)) {
      return {
        ok: false,
        reason: `the amendment names the task "${taskId}" twice: give one operation per task.`,
      };
    }
    named.add(taskId);
    if (op === "add") {
      if (!PLAN_TASK_ID_PATTERN.test(taskId)) {
        return {
          ok: false,
          reason:
            `task "${taskId}" has an unusable id: a task id is letters, digits, dashes and underscores, ` +
            "at most 32 characters, starting with a letter or a digit.",
        };
      }
      if (taskById(plan, taskId) !== null) {
        return {
          ok: false,
          reason: `the Plan already has a task with the id "${taskId}": an added task needs a new id.`,
        };
      }
      const checked = checkTaskFields({ ...record, id: taskId }, `task "${taskId}"`);
      if (!checked.ok) return checked;
      added += 1;
      operations.push({ op, taskId, ...fieldsOf(checked.task) });
      continue;
    }
    const task = taskById(plan, taskId);
    if (task === null) {
      return { ok: false, reason: `there is no task "${taskId}" in the Plan.` };
    }
    if (task.status === "done") {
      return {
        ok: false,
        reason: `task "${taskId}" is done: a Plan amendment may not change or remove a finished task.`,
      };
    }
    if (task.status === "removed") {
      return { ok: false, reason: `task "${taskId}" was already removed from the Plan.` };
    }
    if (op === "remove") {
      operations.push({ op, taskId });
      continue;
    }
    // modify: at least one field, each of them valid on its own.
    const changes: Partial<PlanTaskInput> = {};
    if (record.title !== undefined) {
      const title = text(record.title);
      if (title === "") return { ok: false, reason: `task "${taskId}" has no title: a modification needs one.` };
      if (title.length > MAX_TASK_TITLE) {
        return { ok: false, reason: `task "${taskId}" has a title longer than ${MAX_TASK_TITLE} characters.` };
      }
      changes.title = title;
    }
    if (record.description !== undefined) {
      const description = text(record.description);
      if (description === "") {
        return { ok: false, reason: `task "${taskId}" has no description: a modification needs one.` };
      }
      if (description.length > MAX_TASK_DESCRIPTION) {
        return {
          ok: false,
          reason: `task "${taskId}" has a description longer than ${MAX_TASK_DESCRIPTION} characters.`,
        };
      }
      changes.description = description;
    }
    if (record.acceptanceCriteria !== undefined) {
      const criteria = strings(record.acceptanceCriteria);
      if (criteria.length === 0) {
        return {
          ok: false,
          reason: `task "${taskId}" would have no acceptance criteria: a modification needs at least one.`,
        };
      }
      if (criteria.length > MAX_TASK_CRITERIA) {
        return { ok: false, reason: `task "${taskId}" has more than ${MAX_TASK_CRITERIA} acceptance criteria.` };
      }
      if (criteria.some((criterion) => criterion === "")) {
        return { ok: false, reason: `task "${taskId}" has an empty acceptance criterion.` };
      }
      changes.acceptanceCriteria = criteria;
    }
    if (Object.keys(changes).length === 0) {
      return {
        ok: false,
        reason:
          `modifying task "${taskId}" changes nothing: give a title, a description or acceptance criteria ` +
          "(or remove it instead).",
      };
    }
    operations.push({ op, taskId, ...changes });
  }
  const unfinished = unfinishedTasks(plan).length + added;
  if (unfinished > MAX_PLAN_TASKS) {
    return {
      ok: false,
      reason:
        `a Plan may hold at most ${MAX_PLAN_TASKS} tasks that are not done, and this would make it ${unfinished}: ` +
        "finish a task first, or leave it out of the amendment.",
    };
  }
  return { ok: true, operations };
}

/** The task fields of a checked task, without its id. */
function fieldsOf(task: PlanTaskInput): { title: string; description: string; acceptanceCriteria: string[] } {
  return { title: task.title, description: task.description, acceptanceCriteria: [...task.acceptanceCriteria] };
}

/**
 * Apply an approved amendment to the Plan: a new Plan, one version higher, with
 * the operations applied in order. An `add` appends its task at the end of the
 * list; a `remove` marks its task `removed` (it stays in the list, so the
 * Session page shows what happened to it); a `modify` replaces the fields it
 * names. The operations were checked when the worker proposed them, so an
 * operation that no longer fits is skipped rather than guessed at.
 */
export function applyAmendment(plan: Plan, operations: readonly PlanOperation[]): Plan {
  const tasks: PlanTask[] = plan.tasks.map((task) => ({
    ...task,
    acceptanceCriteria: [...task.acceptanceCriteria],
  }));
  for (const operation of operations) {
    if (operation.op === "add") {
      tasks.push({
        id: operation.taskId,
        title: operation.title ?? "",
        description: operation.description ?? "",
        acceptanceCriteria: [...(operation.acceptanceCriteria ?? [])],
        status: "pending",
      });
      continue;
    }
    const task = tasks.find((entry) => entry.id === operation.taskId);
    if (task === undefined) continue;
    if (operation.op === "remove") {
      task.status = "removed";
      continue;
    }
    if (operation.title !== undefined) task.title = operation.title;
    if (operation.description !== undefined) task.description = operation.description;
    if (operation.acceptanceCriteria !== undefined) task.acceptanceCriteria = [...operation.acceptanceCriteria];
  }
  return { ...plan, version: plan.version + 1, tasks };
}

/** The Plan a `begin_plan` starts: version 1, draft, no tasks yet. */
export function newPlan(title: string, summary: string): Plan {
  return { version: 1, status: "draft", title, summary, tasks: [] };
}

/** A task's status in words, for prompts and the Dashboard. */
function taskStatusLabel(status: PlanTaskStatus): string {
  switch (status) {
    case "pending":
      return "pending";
    case "in_progress":
      return "in progress";
    case "done":
      return "done";
    case "removed":
      return "removed";
    default:
      return String(status);
  }
}

/** A Plan's status in words. */
export function planStatusLabel(status: Plan["status"]): string {
  switch (status) {
    case "draft":
      return "draft";
    case "in_review":
      return "in review";
    case "changes_requested":
      return "changes requested";
    case "approved":
      return "approved";
    default:
      return String(status);
  }
}

/**
 * A Plan as Markdown, for the Agents' messages. This is the one function that
 * renders a Plan for a prompt (its output is pinned in a unit test, so a change
 * to what the Agents are told shows up in a diff):
 *
 * ```markdown
 * ### Plan: Ship the notes (version 2, approved)
 *
 * Two tasks: write the notes, then extend them.
 *
 * 1. t1 — Write notes.txt [done]
 *    Description: Create notes.txt with a first line.
 *    Acceptance criteria:
 *    - notes.txt exists in /sandbox
 * 2. t2 — Extend notes.txt [in progress]
 *    Description: Append a second line.
 *    Acceptance criteria:
 *    - notes.txt has a second line
 * ```
 *
 * A removed task stays in the list marked `[removed]`; a task's description
 * keeps its line breaks, each line indented under `Description:`.
 */
export function renderPlan(plan: Plan): string {
  const lines: string[] = [];
  lines.push(`### Plan: ${plan.title === "" ? "(untitled)" : plan.title} (version ${plan.version}, ${planStatusLabel(plan.status)})`);
  lines.push("");
  lines.push(plan.summary === "" ? "(no summary given)" : plan.summary);
  lines.push("");
  if (plan.tasks.length === 0) {
    lines.push("No tasks yet.");
    return lines.join("\n");
  }
  for (const [index, task] of plan.tasks.entries()) {
    lines.push(`${index + 1}. ${task.id} — ${task.title} [${taskStatusLabel(task.status)}]`);
    const description = task.description.split("\n").map((line) => line.trimEnd());
    lines.push(`   Description: ${description[0] ?? ""}`);
    for (const line of description.slice(1)) lines.push(`     ${line}`);
    lines.push("   Acceptance criteria:");
    for (const criterion of task.acceptanceCriteria) lines.push(`   - ${criterion}`);
  }
  return lines.join("\n");
}
