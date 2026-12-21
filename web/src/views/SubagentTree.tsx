import type { JSX } from "react";

import type { Session, Subagent } from "../api.ts";
import { timeLabel } from "../format.ts";

interface Props {
  session: Session;
  /** Open one Agent's transcript page: a nested Agent's id is `<subagentId>.<slot>`. */
  onOpenTranscript: (sessionId: string, slot: string) => void;
}

/**
 * The Subagent tree of a Session page (ticket 20): every Subagent the
 * orchestrator proposed, nested by `parent`, with its own Workflow, status,
 * Tier, brief, report, its own reviewer's verdict and whether its Checkpoints
 * integrated. Each Subagent's own Agents are listed with a link to their
 * transcript (their Agent id is `<subagentId>.<slot>`); the Session page
 * still loads no transcript content. Live over the page's `session` events.
 */
export function SubagentTree({ session, onOpenTranscript }: Props): JSX.Element {
  const childrenOf = (parent: string | null): Subagent[] =>
    session.subagents.filter((subagent) => subagent.parent === parent);

  const renderNode = (subagent: Subagent): JSX.Element => {
    const children = childrenOf(subagent.id);
    return (
      <li
        key={subagent.id}
        data-testid="subagent-node"
        data-subagent-id={subagent.id}
        data-parent={subagent.parent ?? ""}
        data-workflow={subagent.workflow}
        data-status={subagent.status}
        data-depth={String(subagent.depth)}
        data-integration={subagent.integration}
      >
        <div className="subagent-head">
          <strong data-testid="subagent-id">{subagent.id}</strong>{" "}
          <span className="muted" data-testid="subagent-workflow">
            {subagent.workflow}
          </span>{" "}
          <span className={`badge status-${subagent.status}`} data-testid="subagent-status">
            {subagent.status.replace(/_/g, " ")}
          </span>
          {subagent.tier === null ? null : (
            <>
              {" "}
              <span className="badge tier-badge" data-testid="subagent-tier">
                Tier {subagent.tier}
              </span>
            </>
          )}
          <span className="muted" data-testid="subagent-integration" data-integration={subagent.integration}>
            {" "}
            · integration: {subagent.integration}
            {subagent.conflictPaths.length === 0 ? "" : ` (${subagent.conflictPaths.join(", ")})`}
          </span>
          <span className="muted"> · updated {timeLabel(subagent.updatedAt)}</span>
        </div>
        <p className="muted" data-testid="subagent-brief">
          {subagent.brief}
        </p>
        {subagent.result === null ? null : (
          <div className="subagent-result">
            <span data-testid="subagent-result-summary">{subagent.result.summary}</span>
            <p data-testid="subagent-report">{subagent.result.report}</p>
            {subagent.result.artifacts.length === 0 ? null : (
              <p className="muted" data-testid="subagent-artifacts">
                artifacts: {subagent.result.artifacts.join(", ")}
              </p>
            )}
          </div>
        )}
        {subagent.verdict === null ? null : (
          <p data-testid="subagent-verdict">
            <span className="muted">Reviewer&apos;s verdict: </span>
            {subagent.verdict}
          </p>
        )}
        {subagent.error === null ? null : (
          <p className="error" role="alert" data-testid="subagent-error">
            {subagent.error}
          </p>
        )}
        <ul className="subagent-agents" data-testid="subagent-agents">
          {subagent.agents.map((agent) => (
            <li key={agent.id} data-testid="subagent-agent" data-agent-id={agent.slot} data-role={agent.role}>
              <button
                type="button"
                className="link"
                data-testid="subagent-agent-link"
                data-agent-key={agent.slot}
                onClick={() => onOpenTranscript(session.id, agent.slot)}
              >
                {agent.slot}
              </button>{" "}
              <span className="muted">{agent.role}</span>{" "}
              <span className={`badge status-${agent.status}`} data-testid="subagent-agent-status">
                {agent.status}
              </span>{" "}
              <span className="muted">{agent.model}</span>
            </li>
          ))}
        </ul>
        {children.length === 0 ? null : (
          <ul className="subagent-children" data-testid="subagent-children">
            {children.map(renderNode)}
          </ul>
        )}
      </li>
    );
  };

  const roots = childrenOf(null);
  return (
    <section className="subagent-tree" data-testid="subagent-tree">
      {session.subagents.length === 0 ? (
        <p className="muted" data-testid="subagent-tree-empty">
          No Subagents. An orchestrator proposes them with <code>propose_subagent</code>.
        </p>
      ) : (
        <ul className="subagent-nodes">
          {roots.map(renderNode)}
        </ul>
      )}
    </section>
  );
}
