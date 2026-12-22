/**
 * The Workflow registry (ticket 18): every Workflow this build can run.
 *
 * A Workflow is TypeScript code in the bundle, registered here by name — not
 * data, and not editable in the Dashboard. A new Workflow is added by writing
 * a module like `one-shot.ts`, adding it to `BUILTIN_WORKFLOWS` and adding its
 * name to the `WorkflowName` union in `src/schema.ts` (which the API schema and
 * the CLI's `--workflow` check both read). Tickets 19, 20 and 32 add their
 * Workflows the same way (the multi-task Workflow is ticket 20's).
 *
 * Every definition is checked when the registry is built (`validateWorkflowDefinition`):
 * an authoring mistake — a state naming a Slot that does not exist, a legal
 * tool whose Role the Slot does not have, no `completed` terminal state —
 * throws at start-up instead of in the middle of a Session. A test can pass
 * extra Workflows (`new WorkflowRegistry([testWorkflow])`), which is how the
 * engine is tested with Workflows that are not the one-shot.
 */
import { WORKFLOW_NAMES, type WorkflowInfo } from "../schema.ts";
import { validateWorkflowDefinition } from "./engine.ts";
import { EPIC_ISSUE_DEFINITION } from "./epic-issue.ts";
import { MULTI_TASK_DEFINITION } from "./multi-task.ts";
import { ONE_SHOT_DEFINITION } from "./one-shot.ts";
import { PLANNED_ONE_SHOT_DEFINITION } from "./planned-one-shot.ts";
import { PLANNER_DEFINITION } from "./planner.ts";
import type { WorkflowDefinition } from "./types.ts";

/**
 * One registered Workflow: its definition with its data type erased. Each
 * Workflow keeps its own data type inside its own transitions; the Factory
 * only ever creates the data with `initialData()` and hands it back to them.
 */
export type RegisteredWorkflow = WorkflowDefinition<any>;

/** The Workflows this build ships. */
export const BUILTIN_WORKFLOWS: readonly RegisteredWorkflow[] = [
  ONE_SHOT_DEFINITION,
  PLANNED_ONE_SHOT_DEFINITION,
  MULTI_TASK_DEFINITION,
  PLANNER_DEFINITION,
  EPIC_ISSUE_DEFINITION,
];

/** What `GET /api/workflows` reports about one Workflow. */
export function workflowInfoOf(workflow: RegisteredWorkflow): WorkflowInfo {
  return {
    name: workflow.name,
    title: workflow.title,
    slots: workflow.slots.map((slot) => ({ id: slot.id, role: slot.role, name: slot.name })),
    defaultBindings: Object.fromEntries(
      Object.entries(workflow.defaultBindings ?? {}).map(([slot, binding]) => [slot, binding.definition]),
    ),
    options: Object.entries(workflow.options ?? {}).map(([name, spec]) => ({
      name,
      type: spec.type,
      default: spec.default,
      description: spec.description,
      slots: workflow.slots.filter((slot) => slot.overlayWhen?.option === name).map((slot) => slot.id),
    })),
  };
}

/** The Workflows of one Factory, by name. */
export class WorkflowRegistry {
  #workflows = new Map<string, RegisteredWorkflow>();

  constructor(extra: readonly RegisteredWorkflow[] = []) {
    for (const workflow of [...BUILTIN_WORKFLOWS, ...extra]) {
      validateWorkflowDefinition(workflow);
      if (this.#workflows.has(workflow.name)) {
        throw new Error(`two Workflows are registered as ${JSON.stringify(workflow.name)}`);
      }
      this.#workflows.set(workflow.name, workflow);
    }
    // The API schema's `WorkflowName` union and the built-ins cannot disagree:
    // the CLI checks `--workflow` against the schema's list before it connects.
    const builtInNames = [...this.#workflows.keys()].filter((name) => BUILTIN_WORKFLOWS.some((wf) => wf.name === name));
    for (const name of WORKFLOW_NAMES) {
      if (!builtInNames.includes(name)) {
        throw new Error(`the schema names the Workflow ${JSON.stringify(name)} but no built-in Workflow has that name`);
      }
    }
    for (const name of builtInNames) {
      if (!(WORKFLOW_NAMES as readonly string[]).includes(name)) {
        throw new Error(`the built-in Workflow ${JSON.stringify(name)} is not in the schema's WorkflowName union`);
      }
    }
  }

  /** One Workflow by name, or null when this build does not have it. */
  get(name: string): RegisteredWorkflow | null {
    return this.#workflows.get(name) ?? null;
  }

  /** Every Workflow, built-ins in registration order first. */
  list(): WorkflowInfo[] {
    return [...this.#workflows.values()].map(workflowInfoOf);
  }

  /** The names of every registered Workflow. */
  names(): string[] {
    return [...this.#workflows.keys()];
  }
}
