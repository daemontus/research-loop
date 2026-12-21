import type { JSX } from "react";

import type { Plan } from "../api.ts";
import { planProgressLabel, planStatusLabel, planTaskStatusLabel } from "../format.ts";

interface Props {
  plan: Plan;
}

/**
 * A Session's **Plan** (ticket 19), on the Session page: the Plan's title and
 * summary, its status and version, and every task in the order the worker
 * carries them out, with its id, title, description, acceptance criteria and a
 * **status per task** (`pending`, `in progress`, `done`, or `removed` when an
 * approved amendment took it out of the Plan).
 *
 * The Plan is part of the Session record (`Session.plan`), so it moves live
 * with the `session` events of the page's one WebSocket: no polling, and no
 * transcript content.
 */
export function PlanView({ plan }: Props): JSX.Element {
  return (
    <div className="plan" data-testid="plan" data-plan-status={plan.status} data-plan-version={String(plan.version)}>
      <p className="plan-head">
        <strong data-testid="plan-title">{plan.title === "" ? "(untitled)" : plan.title}</strong>{" "}
        <span className={`badge plan-${plan.status}`} data-testid="plan-status">
          {planStatusLabel(plan.status)}
        </span>{" "}
        <span className="muted" data-testid="plan-version">
          version {plan.version}
        </span>{" "}
        <span className="muted" data-testid="plan-progress">
          {planProgressLabel(plan)}
        </span>
      </p>
      {plan.summary === "" ? null : (
        <p className="plan-summary" data-testid="plan-summary">
          {plan.summary}
        </p>
      )}
      {plan.tasks.length === 0 ? (
        <p className="muted" data-testid="plan-tasks-empty">
          No tasks yet: the worker is still collecting the Plan.
        </p>
      ) : (
        <ol className="plan-tasks" data-testid="plan-tasks">
          {plan.tasks.map((task) => (
            <li
              key={task.id}
              className={`plan-task plan-task-${task.status}`}
              data-testid="plan-task"
              data-task-id={task.id}
              data-status={task.status}
            >
              <p>
                <code data-testid="plan-task-id">{task.id}</code>{" "}
                <span className="plan-task-title" data-testid="plan-task-title">
                  {task.title}
                </span>{" "}
                <span
                  className={`badge plan-task-status-${task.status}`}
                  data-testid="plan-task-status"
                  data-status={task.status}
                >
                  {planTaskStatusLabel(task.status)}
                </span>
              </p>
              <p className="muted" data-testid="plan-task-description">
                {task.description}
              </p>
              <ul className="plan-task-criteria" data-testid="plan-task-criteria">
                {task.acceptanceCriteria.map((criterion, index) => (
                  <li key={index} data-testid="plan-task-criterion">
                    {criterion}
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
