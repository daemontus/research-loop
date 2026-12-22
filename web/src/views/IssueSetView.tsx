import type { JSX } from "react";

import type { IssueSet, IssueSetIssue } from "../api.ts";
import { issueSetProgressLabel, issueSetStatusLabel } from "../format.ts";

interface Props {
  issueSet: IssueSet;
}

/** The labels one issue of a set carries on GitHub: the epic's, then its own. */
function labelsOf(issueSet: IssueSet, issue: IssueSetIssue): string[] {
  const labels = [`epic`, `epic/${issueSet.epic}`];
  for (const label of issue.labels) if (!labels.includes(label)) labels.push(label);
  return labels;
}

/**
 * A planner Session's **issue set** (ticket 32), on the Session page: the
 * epic's labels, the set's status and version, and every issue with its title,
 * what it asks for, its acceptance criteria, its labels, the issues that block
 * it and — once the reviewer approved the set and the planner created them —
 * the number each issue got on GitHub.
 *
 * The issue set is part of the Session record (`Session.issueSet`), so it moves
 * live with the `session` events of the page's one WebSocket: no polling.
 */
export function IssueSetView({ issueSet }: Props): JSX.Element {
  return (
    <div
      className="issue-set"
      data-testid="issue-set"
      data-issue-set-status={issueSet.status}
      data-issue-set-version={String(issueSet.version)}
    >
      <p className="plan-head">
        <strong data-testid="issue-set-title">{issueSet.title === "" ? "(untitled)" : issueSet.title}</strong>{" "}
        <span className={`badge plan-${issueSet.status}`} data-testid="issue-set-status">
          {issueSetStatusLabel(issueSet.status)}
        </span>{" "}
        <span className="muted" data-testid="issue-set-version">
          version {issueSet.version}
        </span>{" "}
        <span className="muted" data-testid="issue-set-progress">
          {issueSetProgressLabel(issueSet)}
        </span>
      </p>
      <p className="muted" data-testid="issue-set-labels">
        Epic labels: {`epic, epic/${issueSet.epic}`}
      </p>
      {issueSet.summary === "" ? null : (
        <p className="plan-summary" data-testid="issue-set-summary">
          {issueSet.summary}
        </p>
      )}
      {issueSet.issues.length === 0 ? (
        <p className="muted" data-testid="issue-set-issues-empty">
          No issues yet: the planner is still collecting the issue set.
        </p>
      ) : (
        <ol className="plan-tasks" data-testid="issue-set-issues">
          {issueSet.issues.map((issue) => (
            <li
              key={issue.id}
              className={`plan-task ${issue.created === null ? "" : "plan-task-done"}`}
              data-testid="issue-set-issue"
              data-issue-id={issue.id}
              data-created-number={issue.created === null ? "" : String(issue.created.number)}
            >
              <p>
                <code data-testid="issue-set-issue-id">{issue.id}</code>{" "}
                <span className="plan-task-title" data-testid="issue-set-issue-title">
                  {issue.title}
                </span>{" "}
                {issue.created === null ? null : (
                  <span className="badge status-completed" data-testid="issue-set-issue-number">
                    #{issue.created.number}
                  </span>
                )}
              </p>
              <p className="muted" data-testid="issue-set-issue-description">
                {issue.description}
              </p>
              <ul className="plan-task-criteria" data-testid="issue-set-issue-criteria">
                {issue.acceptanceCriteria.map((criterion, index) => (
                  <li key={index} data-testid="issue-set-issue-criterion">
                    {criterion}
                  </li>
                ))}
              </ul>
              <p className="muted" data-testid="issue-set-issue-labels">
                Labels: {labelsOf(issueSet, issue).join(", ")}
              </p>
              <p className="muted" data-testid="issue-set-issue-blocked-by">
                Blocked by: {issue.dependsOn.length === 0 ? "(nothing)" : issue.dependsOn.join(", ")}
              </p>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
