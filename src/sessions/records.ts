/**
 * The API records of Sessions, Agents and Tombstones, made from the store's rows.
 */
import { Value } from "typebox/value";
import type { AgentRow, BindingRow, SessionRow, TombstoneRow } from "../daemon/store.ts";
import { errorMessage } from "../errors.ts";
import {
  type AgentRole,
  type AgentStatus,
  type AgentSummary,
  type ContainerState,
  type Session,
  type SessionLimits,
  type SessionStatus,
  type Subagent,
  TERMINAL_SESSION_STATUSES,
  type Tombstone,
  type UsageTotals,
  UsageTotals as UsageTotalsSchema,
  type WorkflowName,
} from "../schema.ts";
import type { WorkflowBinding } from "../workflows/types.ts";

/** True when a Session is over: it never runs again. */
export function isTerminalStatus(status: string): boolean {
  return (TERMINAL_SESSION_STATUSES as readonly string[]).includes(status);
}

/**
 * True when an Agent's recorded status is one a run puts back to `idle` when it
 * stops: it was working, queued for a Provider slot, or waiting on the event
 * bus (ticket 25).
 */
export function isBusyStatus(status: string): boolean {
  return status === "working" || status === "queued" || status === "waiting";
}

export function toTombstone(row: TombstoneRow): Tombstone {
  let usage: unknown;
  try {
    usage = JSON.parse(row.usage);
  } catch (error) {
    throw new Error(`the Tombstone of ${row.sessionId} holds unreadable usage: ${errorMessage(error)}`);
  }
  if (!Value.Check(UsageTotalsSchema, usage)) {
    throw new Error(`the Tombstone of ${row.sessionId} holds usage that does not match the UsageTotals schema`);
  }
  let prLinks: unknown = [];
  try {
    prLinks = JSON.parse(row.prLinks);
  } catch (error) {
    void error;
  }
  return {
    sessionId: row.sessionId,
    workflow: row.workflow as WorkflowName,
    model: row.model,
    title: row.title,
    project: row.project,
    createdAt: row.createdAt,
    finishedAt: row.finishedAt,
    archivedAt: row.archivedAt,
    deletedAt: row.deletedAt,
    outcome: { status: row.outcomeStatus as SessionStatus, error: row.outcomeError },
    usage,
    prLinks: Array.isArray(prLinks) ? prLinks.filter((link): link is string => typeof link === "string") : [],
  };
}

export function toAgentSummary(row: AgentRow, container: ContainerState, usage: UsageTotals): AgentSummary {
  return {
    id: row.id,
    sessionId: row.sessionId,
    slot: row.slot,
    role: row.role as AgentRole,
    model: row.model,
    status: row.status as AgentStatus,
    container,
    usage,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function toSession(
  row: SessionRow,
  agents: AgentSummary[],
  subagents: Subagent[],
  usage: UsageTotals,
  talk: Pick<Session, "approach" | "questions">,
): Session {
  return {
    id: row.id,
    workflow: row.workflow as WorkflowName,
    prompt: row.prompt,
    model: row.model,
    project: row.project,
    identity: row.identity,
    autoApproveFinal: row.autoApproveFinal,
    status: row.status as SessionStatus,
    paused: row.paused,
    pauseReason: row.pauseReason as Session["pauseReason"],
    pauseDetail: row.pauseDetail,
    recipients: row.recipients,
    archived: row.archived,
    archivedAt: row.archivedAt,
    finishedAt: row.finishedAt,
    environment: row.environment,
    image: row.image,
    secrets: row.secrets,
    skills: row.skills.map((entry) => ({ name: entry.name, contentHash: entry.contentHash })),
    error: row.error,
    usage,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    bindings: row.bindings,
    limits: { ...row.limits },
    tokenBudget: row.tokenBudget,
    plan: row.plan,
    issueSet: row.issueSet,
    epic: row.epic,
    issue: row.issue,
    approach: talk.approach,
    questions: talk.questions,
    tiers: row.tiers,
    options: { ...row.options },
    subagents,
    agents,
  };
}

/** One Binding row as a Workflow sees it (ticket 33). */
export function toWorkflowBinding(row: BindingRow): WorkflowBinding {
  return { kind: row.kind, owner: row.owner, repo: row.repo, number: row.number, url: row.url, state: row.state };
}

/** A Session's limits in one log line (ticket 22): `null` (unlimited) as `unlimited`. */
export function limitsSummary(limits: SessionLimits): string {
  const show = (value: number | null): string => (value === null ? "unlimited" : String(value));
  return (
    `depth ${show(limits.maxDepth)}, concurrent active Agents ${show(limits.maxConcurrentActiveAgents)}, ` +
    `total spawned ${show(limits.maxTotalSpawned)}, review rejections ${show(limits.maxReviewRejections)}`
  );
}
