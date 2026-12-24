/**
 * Turning what the API returns into what the Dashboard shows.
 */
import type {
  IssueSet,
  IssueSetStatus,
  Plan,
  PlanStatus,
  PlanTaskStatus,
  Session,
  TranscriptEntry,
} from "./api.ts";

/** `awaiting_final_approval` reads as "awaiting final approval". */
export function statusLabel(status: string): string {
  return status.replace(/_/g, " ");
}

/** The statuses a Session never leaves: it is over. */
export function isTerminalStatus(status: string): boolean {
  return status === "completed" || status === "failed" || status === "aborted";
}

/** A short local time for an ISO timestamp. */
export function timeLabel(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleTimeString();
}

/** The GitHub issue a Session was started from and delivers as one pull request; null for any other Session. */
export function issueOf(session: Session): { owner: string; repo: string; number: number; url: string } | null {
  // Optional here: a daemon older than the field does not send it.
  return (session as { issue?: { owner: string; repo: string; number: number; url: string } | null }).issue ?? null;
}

/** A short local date and time for an ISO timestamp, for what may be days old. */
export function dateTimeLabel(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" });
}

/** One block of a message's content. */
interface Block {
  type?: unknown;
  text?: unknown;
  thinking?: unknown;
  name?: unknown;
  arguments?: unknown;
  mimeType?: unknown;
}

function blocksOf(content: unknown): Block[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? (content as Block[]) : [];
}

/** What one transcript entry holds, in the shape the page renders. */
export interface MessageView {
  /** Text the message carries: the prompt, the Agent's words, or a tool's output. */
  text: string;
  /** Thinking blocks, when the model sent any. */
  thinking: string;
  /** Tool calls of an assistant turn, with their arguments pretty-printed. */
  toolCalls: Array<{ name: string; arguments: string }>;
  /** A tool result: which tool, and whether it failed. */
  tool?: { name: string; isError: boolean };
  /** How many image blocks the message carries. */
  images: number;
}

/** Read the pi-ai message object inside a transcript entry, defensively. */
export function readMessage(entry: TranscriptEntry): MessageView {
  const message = (typeof entry.message === "object" && entry.message !== null ? entry.message : {}) as {
    content?: unknown;
    toolName?: unknown;
    isError?: unknown;
  };
  const blocks = blocksOf(message.content);
  const view: MessageView = { text: "", thinking: "", toolCalls: [], images: 0 };
  const texts: string[] = [];
  for (const block of blocks) {
    if (block.type === "text" && typeof block.text === "string") texts.push(block.text);
    else if (block.type === "thinking" && typeof block.thinking === "string") view.thinking += block.thinking;
    else if (block.type === "toolCall" && typeof block.name === "string") {
      let args: string;
      try {
        args = JSON.stringify(block.arguments ?? {}, null, 2);
      } catch {
        args = String(block.arguments);
      }
      view.toolCalls.push({ name: block.name, arguments: args });
    } else if (block.type === "image") view.images += 1;
  }
  view.text = texts.join("\n");
  if (entry.role === "toolResult") {
    view.tool = { name: typeof message.toolName === "string" ? message.toolName : "tool", isError: message.isError === true };
  }
  return view;
}

/**
 * One-shot Sessions skip the Session page (ticket 11): the overview and the
 * launch form open the Agent transcript directly. Workflows with a task tree
 * worth a page of its own (planned one-shot, multi-task) do not skip it.
 */
export function skipsSessionPage(workflow: string): boolean {
  return workflow === "one-shot";
}

/** The Agent a Session's direct link opens: one that is working, queued or waiting, else the first Slot. */
export function primaryAgentSlot(session: Session): string {
  const active = session.agents.find(
    (agent) => agent.status === "working" || agent.status === "queued" || agent.status === "waiting",
  );
  return active?.slot ?? session.agents[0]?.slot ?? "worker";
}

/** Rough progress of a Session, derived honestly from its status (the phase it is in). */
export function progressLabel(session: Session): string {
  switch (session.status) {
    case "worker_working":
      return "worker working on the task";
    case "reviewer_reviewing":
      return "reviewer reviewing the worker's result";
    case "reviewer_skill_review":
      return "reviewer deciding a skill install";
    case "worker_planning":
      return "worker writing the Plan";
    case "reviewer_plan_review":
      return "reviewer reviewing the Plan";
    case "worker_task":
      return "worker on a Plan task";
    case "reviewer_task_review":
      return "reviewer reviewing a Plan task";
    case "reviewer_amendment_review":
      return "reviewer deciding a Plan amendment";
    case "orchestrator_working":
      return "orchestrator splitting the work into Subagents";
    case "issue_working":
      return "issue worker implementing its issue";
    case "issue_reviewing":
      return "reviewer reviewing the issue's work";
    case "issue_pull_request":
      return "issue worker opening its pull request and waiting for the merge";
    case "planner_planning":
      return "planner writing the issue set";
    case "reviewer_issue_review":
      return "reviewer reviewing the issue set";
    case "planner_creating":
      return "planner creating the approved issues on GitHub";
    case "awaiting_final_approval":
      return "waiting for your Final approval";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "aborted":
      return "stopped by the Operator";
    default:
      return statusLabel(String(session.status));
  }
}

/**
 * The Agents that are working, queued or waiting right now, as a short label.
 * A waiting Agent (ticket 25) is not working, but it is not finished either:
 * the Session page says it is waiting rather than claiming it is idle.
 */
export function activeAgentsLabel(session: Session): string {
  const active = session.agents.filter(
    (agent) => agent.status === "working" || agent.status === "queued" || agent.status === "waiting",
  );
  if (active.length === 0) return "none";
  return active.map((agent) => `${agent.slot} (${agent.status})`).join(", ");
}

/** What the Session page says about this Session's review (ticket 11: no transcript content is loaded there). */
export function reviewSummary(session: Session): string {
  switch (session.status) {
    case "worker_working":
      return "Review starts after the worker submits its result.";
    case "reviewer_reviewing":
      return "The reviewer is reviewing the worker's result.";
    case "reviewer_skill_review":
      return "The reviewer is deciding a skill install proposal.";
    case "worker_planning":
      return "The reviewer reviews the Plan once the worker submits it.";
    case "reviewer_plan_review":
      return "The reviewer is reviewing the Plan.";
    case "worker_task":
      return "The reviewer reviews each task's completion, in the Plan's order.";
    case "reviewer_task_review":
      return "The reviewer is reviewing the task the worker just completed.";
    case "reviewer_amendment_review":
      return "The reviewer is deciding a Plan amendment the worker proposed.";
    case "orchestrator_working":
      return "Each Subagent has its own reviewer; the Session's reviewer decides the orchestrator's overall result.";
    case "issue_working":
      return "The reviewer reviews the issue's work once the worker submits it.";
    case "issue_reviewing":
      return "The reviewer is accepting the issue's work or asking for changes.";
    case "issue_pull_request":
      return "The work was accepted: the worker opens one pull request and waits for the human to merge it.";
    case "planner_planning":
      return "The reviewer reviews the issue set once the planner submits it; nothing is created on GitHub before that.";
    case "reviewer_issue_review":
      return "The reviewer is approving the issue set or asking for changes.";
    case "planner_creating":
      return "The reviewer approved the issue set; the planner creates the issues on GitHub.";
    case "awaiting_final_approval":
      return "The reviewer accepted the result; the Session waits for your Final approval.";
    case "completed":
      return "The reviewer accepted the result and the Session is completed.";
    case "failed":
      return "The Session failed before a review finished.";
    case "aborted":
      return "The Session was stopped by the Operator.";
    default:
      return statusLabel(String(session.status));
  }
}

/** The body text a transcript entry carries, for tests and list rows. */
export function entryRoleTitle(role: string): string {
  switch (role) {
    case "system":
      return "system prompt";
    case "user":
      return "Factory";
    case "assistant":
      return "Agent";
    case "toolResult":
      return "tool";
    default:
      return role;
  }
}

/**
 * A byte count for a page: "0 B", "512 B", "12.3 kB", "1.5 GB" (ticket 14).
 * Binary units, like `du -h` and `df -h`.
 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "kB", "MB", "GB", "TB", "PB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return unit === 0 ? `${value} B` : `${value.toFixed(1)} ${units[unit] as string}`;
}

/** A task's status in words (ticket 19): `in_progress` reads as "in progress". */
export function planTaskStatusLabel(status: PlanTaskStatus): string {
  return status.replace(/_/g, " ");
}

/** A Plan's status in words (ticket 19). */
export function planStatusLabel(status: PlanStatus): string {
  return status.replace(/_/g, " ");
}

/** "2 of 3 tasks done" for a Plan, with removed tasks left out of the count. */
/** A one-word label for an issue set's status (ticket 32). */
export function issueSetStatusLabel(status: IssueSetStatus): string {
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
      return "created";
  }
}

/** How far an issue set is: "3 issues, 2 created" (ticket 32). */
export function issueSetProgressLabel(issueSet: IssueSet): string {
  const total = issueSet.issues.length;
  const created = issueSet.issues.filter((issue) => issue.created !== null).length;
  const noun = total === 1 ? "issue" : "issues";
  return created === 0 ? `${total} ${noun}` : `${total} ${noun}, ${created} created`;
}

export function planProgressLabel(plan: Plan): string {
  const counted = plan.tasks.filter((task) => task.status !== "removed");
  const done = counted.filter((task) => task.status === "done").length;
  const removed = plan.tasks.length - counted.length;
  return `${done} of ${counted.length} task${counted.length === 1 ? "" : "s"} done${removed === 0 ? "" : `, ${removed} removed`}`;
}
