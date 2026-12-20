import type { JSX } from "react";

import type { Session } from "../api.ts";
import { timeLabel } from "../format.ts";

/**
 * One node of a Session's task tree (ticket 11). Today a one-shot Session's
 * tree is its two Agents in Slot order (worker → reviewer). Tickets 19 and 20
 * extend `taskTreeOf` with Plan tasks and Subagent children — the renderer
 * only needs `children`, so the Session page grows with them instead of being
 * replaced.
 */
export interface TaskNode {
  /** Stable id of the node (`agent:<Agent id>` today). */
  id: string;
  label: string;
  /** What the node is: the Workflow's state or the Agent's role. */
  detail?: string;
  /** The Agent's status, when the node is an Agent. */
  status?: string;
  /** Whether the Agent's Container is up (`running` or `stopped`, ticket 12). */
  container?: string;
  /** The time the node last changed, when known. */
  updatedAt?: string;
  /** The Agent Slot whose transcript this node opens, when it is an Agent. */
  slot?: string;
  children: TaskNode[];
}

/** The task tree of a Session, as the Session page shows it. */
export function taskTreeOf(session: Session): TaskNode[] {
  return session.agents.map((agent) => ({
    id: `agent:${agent.id}`,
    label: agent.slot,
    detail: agent.role,
    status: agent.status,
    container: agent.container,
    updatedAt: agent.updatedAt,
    slot: agent.slot,
    children: [],
  }));
}

interface Props {
  session: Session;
  /** Open one Agent's transcript page. */
  onOpenTranscript: (sessionId: string, slot: string) => void;
}

/** The task tree of the Session page: the Workflow's root and its Agents, no transcript content. */
export function TaskTree({ session, onOpenTranscript }: Props): JSX.Element {
  const nodes = taskTreeOf(session);
  return (
    <div className="task-tree" data-testid="task-tree">
      <div className="task-root" data-testid="task-tree-root" data-workflow={session.workflow}>
        <span className="task-label">{session.workflow}</span>
        <span className="muted">Workflow</span>
      </div>
      <ul className="task-nodes">
        {nodes.map((node) => (
          <li key={node.id} data-testid="task-node" data-task-node={node.id} data-slot={node.slot ?? ""}>
            {node.slot === undefined ? (
              <span className="task-label">{node.label}</span>
            ) : (
              <button
                type="button"
                className="link"
                data-testid={`agent-link-${node.slot}`}
                onClick={() => onOpenTranscript(session.id, node.slot as string)}
              >
                {node.label}
              </button>
            )}
            {node.detail === undefined ? null : <span className="muted"> · {node.detail}</span>}
            {node.status === undefined || node.slot === undefined ? null : (
              <span className={`badge status-${node.status}`} data-testid={`agent-status-${node.slot}`}>
                {node.status}
              </span>
            )}
            {node.container === undefined || node.slot === undefined ? null : (
              <span
                className={`badge container-${node.container}`}
                data-testid={`agent-container-${node.slot}`}
                data-container={node.container}
              >
                container {node.container}
              </span>
            )}
            {node.updatedAt === undefined ? null : (
              <span className="muted"> · updated {timeLabel(node.updatedAt)}</span>
            )}
            {node.children.length === 0 ? null : (
              <ul className="task-children">
                {node.children.map((child) => (
                  <li key={child.id} data-testid="task-node" data-task-node={child.id}>
                    <span className="task-label">{child.label}</span>
                    {child.detail === undefined ? null : <span className="muted"> · {child.detail}</span>}
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
