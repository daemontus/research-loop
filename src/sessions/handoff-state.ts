/**
 * The Session state a `handoff-restart` Compaction puts into the fresh context
 * (ticket 29; ADR-0012).
 *
 * "The new context contains the bootstrap, the note and the **Session state**."
 * The state is the Factory's to render — it holds the Workflow, the status,
 * the Plan, the Subagents and the usage — and the strategy stays a pure
 * transform: it receives the rendered text in its `CompactionRunContext` and
 * puts it in a marked `user` message.
 *
 * The rendering is one `key: value` line per fact, in a fixed order, so a test
 * can match it and a model can read it:
 *
 * ```
 * workflow: one-shot
 * session: ses_abc123
 * status: worker_working (paused: no)
 * agent: worker, role worker, agent agt_1234
 * plan: approved, version 2, "Write the notes": 1 of 2 tasks done (t1 done, t2 in_progress)
 * subagents: 2 (1 completed, 1 working)
 * usage: 12345 tokens, 700 micro-USD
 * token budget: 50000 tokens (12345 used)
 * at: 2026-05-01T12:34:56.789Z
 * ```
 *
 * Every value comes from the Session record; `at` is the only thing the clock
 * supplies (the Factory passes it), and it is last so a test can ignore it.
 * Nothing here is a secret: a Session's Secrets are names, and the names are
 * not in the state either — the Agent has its own tools for those.
 */
import type { AgentRole, Session } from "../schema.ts";

/** What `renderHandoffState` is told about the Agent the state is for. */
interface HandoffStateInput {
  /** The Session record as the Factory reports it. */
  session: Session;
  /** The Agent's key: a Slot id, or `<subagentId>.<slot>` for a Subagent's Agent. */
  slot: string;
  role: AgentRole;
  /** The Agent's row id, or null when it has none (never for a running Agent). */
  agentId: string | null;
  /** When the Factory rendered this state (ISO), from the clock. */
  at: string;
}

/** The Plan's one-line summary: its status, its title and where each task stands. */
function planLine(session: Session): string {
  const plan = session.plan;
  if (plan === null) return "plan: none";
  const tasks = plan.tasks;
  const done = tasks.filter((task) => task.status === "done").length;
  const listed = tasks.map((task) => `${task.id} ${task.status}`).join(", ");
  return (
    `plan: ${plan.status}, version ${plan.version}, ${JSON.stringify(plan.title)}: ` +
    `${done} of ${tasks.length} tasks done${listed === "" ? "" : ` (${listed})`}`
  );
}

/** The Subagents' one-line summary: how many there are and how each stands. */
function subagentsLine(session: Session): string {
  const subagents = session.subagents;
  if (subagents.length === 0) return "subagents: none";
  const counts = new Map<string, number>();
  for (const subagent of subagents) counts.set(subagent.status, (counts.get(subagent.status) ?? 0) + 1);
  const detail = [...counts.entries()].map(([status, count]) => `${count} ${status}`).join(", ");
  return `subagents: ${subagents.length} (${detail})`;
}

/**
 * Render the Session state of one Agent's handoff (ticket 29): the Workflow,
 * the Session and its status, the Agent, the Plan, the Subagents, the usage
 * and (when one is set) the token budget.
 */
export function renderHandoffState(input: HandoffStateInput): string {
  const { session } = input;
  const usage = session.usage;
  const lines = [
    `workflow: ${session.workflow}`,
    `session: ${session.id}`,
    `status: ${session.status} (paused: ${session.paused ? "yes" : "no"})`,
    `agent: ${input.slot}, role ${input.role}${input.agentId === null ? "" : `, agent ${input.agentId}`}`,
    planLine(session),
    subagentsLine(session),
    `usage: ${usage.tokens.total} tokens, ${usage.costMicros} micro-USD`,
    `token budget: ${session.tokenBudget === null ? "none" : `${session.tokenBudget} tokens (${usage.tokens.total} used)`}`,
    `at: ${input.at}`,
  ];
  return lines.join("\n");
}
