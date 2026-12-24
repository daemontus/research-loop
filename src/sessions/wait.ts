/**
 * `wait`: the Control tool that ends an Agent's turn and puts it to wait
 * (ticket 25).
 *
 * What an Agent waits **for** is a list of event kinds on the event bus of
 * `src/sessions/bus.ts`, and an optional timeout. The call is a control tool:
 * it must be the only tool call in its turn, it changes nothing of the
 * Workflow's state, and it is legal in every state of every Workflow — every
 * Agent of every Role may wait. Its tool result is recorded at once (the turn
 * ends with it), so a crash while the Agent waits never looks like an
 * interrupted tool call, and the Agent's transcript says exactly what it was
 * waiting for.
 *
 * This module is the pure part of that: reading the arguments, and the texts
 * the Agent is given (its tool result, and each kind of wake message).
 */
import { Type } from "typebox";

import type { SubagentOutcome } from "../workflows/types.ts";
import { WAIT_EVENT_KINDS, newWaitId, type WaitEventKind } from "./bus.ts";
import type { ControlToolSpec } from "./control-tools.ts";

/** The name of the control tool. */
export const WAIT_TOOL_NAME = "wait";

/** The longest timeout a `wait` may ask for: seven days. */
export const MAX_WAIT_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1000;

/** What one `wait` call asks for. */
export interface WaitRequest {
  /** The event kinds to wait for (the `timer` kind is added when a timeout is given). */
  kinds: WaitEventKind[];
  /** The timeout in milliseconds, or null for a wait with no deadline. */
  timeoutMs: number | null;
}

/**
 * A wait the Factory is about to register: what the call asked for, plus its
 * own id and the **absolute** deadline its timeout comes to (null when it has
 * none). The deadline is fixed when the call is accepted, so a restart re-arms
 * the timer from the deadline and never from the time that is left.
 */
export interface WaitPlan extends WaitRequest {
  waitId: string;
  deadlineAt: string | null;
}

/** What one `wait` call's arguments came to, or why they are refused. */
export type WaitParse = { ok: true; request: WaitRequest } | { ok: false; reason: string };

/** Give a wait request its id and its absolute deadline (now + timeout). */
export function planWait(request: WaitRequest, now = Date.now()): WaitPlan {
  return {
    waitId: newWaitId(),
    kinds: [...request.kinds],
    timeoutMs: request.timeoutMs,
    deadlineAt: request.timeoutMs === null ? null : new Date(now + request.timeoutMs).toISOString(),
  };
}

/** What one kind of event is called, in words an Agent reads. */
function kindWords(kind: WaitEventKind): string {
  switch (kind) {
    case "job_completed":
      return "a background Job to finish";
    case "human_message":
      return "a human message";
    case "timer":
      return "the timeout to pass";
    case "child_finished":
      return "a Subagent to finish";
    case "github_comment":
      return "a comment on the pull request or issue you watch";
    case "github_review":
      return "a review of the pull request you watch";
    case "github_ci":
      return "CI results for the pull request you watch";
    case "github_state":
      return "the pull request or issue you watch to be merged or closed";
  }
}

/**
 * Read the arguments of a `wait` call. A refusal comes back as a reason, which
 * the control-tool binder returns to the model as a `Correction:` — nothing is
 * stored and nothing changes.
 */
export function parseWaitArgs(params: Record<string, unknown>): WaitParse {
  const known = WAIT_EVENT_KINDS.map((kind) => `\`${kind}\``).join(", ");
  const raw = params.for;
  if (!Array.isArray(raw)) {
    return { ok: false, reason: `say what to wait for in \`for\`, a list of event kinds (${known}).` };
  }
  const kinds: WaitEventKind[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string" || entry.trim() === "") {
      return { ok: false, reason: `every entry of \`for\` must be an event kind (${known}).` };
    }
    const kind = entry.trim();
    if (!(WAIT_EVENT_KINDS as readonly string[]).includes(kind)) {
      return { ok: false, reason: `\`${kind}\` is not a wait event kind; the kinds are ${known}.` };
    }
    if (!kinds.includes(kind as WaitEventKind)) kinds.push(kind as WaitEventKind);
  }
  if (kinds.length === 0) {
    return { ok: false, reason: `\`for\` names no event kind; give at least one of ${known}.` };
  }
  const rawTimeout = params.timeout;
  let timeoutMs: number | null = null;
  if (rawTimeout !== undefined && rawTimeout !== null) {
    if (typeof rawTimeout !== "number" || !Number.isFinite(rawTimeout) || !Number.isInteger(rawTimeout)) {
      return { ok: false, reason: "`timeout`, when given, must be a whole number of milliseconds." };
    }
    if (rawTimeout < 1) {
      return { ok: false, reason: "`timeout`, when given, must be at least 1 ms." };
    }
    if (rawTimeout > MAX_WAIT_TIMEOUT_MS) {
      return {
        ok: false,
        reason: `\`timeout\` may be at most ${MAX_WAIT_TIMEOUT_MS} ms (seven days); it was ${rawTimeout}.`,
      };
    }
    timeoutMs = rawTimeout;
  }
  if (kinds.includes("timer") && timeoutMs === null) {
    return { ok: false, reason: "waiting for `timer` needs a `timeout` in milliseconds: the timeout is the timer." };
  }
  // A timeout is a wake of its own, whatever `for` names: waiting for a Job
  // with a timeout wakes on whichever comes first.
  if (timeoutMs !== null && !kinds.includes("timer")) kinds.push("timer");
  return { ok: true, request: { kinds, timeoutMs } };
}

/** `a background Job to finish, a human message or 120000 ms` — what a wait is waiting for. */
export function waitDescription(request: WaitRequest): string {
  const parts = request.kinds.filter((kind) => kind !== "timer").map(kindWords);
  if (request.timeoutMs !== null) parts.push(`${request.timeoutMs} ms to pass`);
  if (parts.length <= 1) return parts[0] ?? "an event";
  return `${parts.slice(0, -1).join(", ")} or ${parts[parts.length - 1] as string}`;
}

/**
 * The tool result of an accepted `wait` call. It is recorded in the Agent's
 * transcript at once: the Agent reads it as the last thing that happened, and
 * a restart while it waits is never mistaken for an interrupted tool call.
 */
export function waitAcceptedText(request: WaitRequest): string {
  return (
    `Waiting until ${waitDescription(request)}. Your turn ends here: you use no tokens and no Provider slot while ` +
    "you wait, and your Container may be stopped (your files stay in their mounts). A message wakes you and says " +
    "what happened. The Session's state does not change while you wait."
  );
}

/**
 * The wake message of a `timer`: the wait's timeout passed. The message names
 * the timeout the Agent set and says that nothing else happened.
 */
export function timerWakeText(timeoutMs: number | null): string {
  const how = timeoutMs === null ? "Your wait's timeout passed" : `${String(timeoutMs)} ms passed, the timeout you set`;
  return (
    `Your wait is over: ${how}. Nothing else happened while you waited. You are awake: carry on with the task ` +
    "from where you left off."
  );
}

/** One Subagent's outcome, as the waiting Agent is told about it. */
export function childFinishedWakeText(outcome: SubagentOutcome): string {
  const lines = [
    `## Subagent ${outcome.id} finished (${outcome.status})`,
    "",
    `- ${outcome.id} (${outcome.workflow}, depth ${outcome.depth}${outcome.tier === null ? "" : `, Tier ${outcome.tier}`}): ` +
      `${outcome.status}`,
  ];
  if (outcome.result !== null) {
    lines.push(`  - Summary: ${outcome.result.summary}`);
    lines.push(`  - Report:\n${outcome.result.report}`);
    lines.push(
      `  - Artifacts: ${outcome.result.artifacts.length === 0 ? "(none given)" : outcome.result.artifacts.join(", ")}`,
    );
  }
  if (outcome.verdict !== null) lines.push(`  - Verdict of its reviewer: ${outcome.verdict}`);
  lines.push(`  - Integration: ${outcome.integration}`);
  if (outcome.integration === "conflict") {
    lines.push(
      `  - Conflict: its Checkpoint was not applied; both sides changed: ` +
        `${outcome.conflictPaths.length === 0 ? "(no paths reported)" : outcome.conflictPaths.join(", ")}`,
    );
    if (outcome.conflictReport !== null) {
      for (const line of outcome.conflictReport.split("\n")) lines.push(`    ${line}`);
    }
  }
  if (outcome.error !== null) lines.push(`  - Why it did not complete: ${outcome.error}`);
  lines.push(
    "",
    `Your wait is over: Subagent ${outcome.id} finished. Decide what happens next: propose another Subagent, or ` +
      "finish the work.",
  );
  return lines.join("\n");
}

/**
 * The `wait` control tool as every Agent is given it (ticket 25): it is legal
 * in every state of every Workflow and for every Role, and it never hands
 * anything over. The Agent's own Agent definition's `allowedTools` does not
 * filter it: like the Workflow's own control tools, it is always offered.
 */
export function waitControlTool(): ControlToolSpec {
  return {
    name: WAIT_TOOL_NAME,
    label: "Wait",
    description:
      "End your turn and wait until something happens: a background Job finishes (`job_completed`), the Operator " +
      "sends you a message (`human_message`), a Subagent finishes (`child_finished`), something happens on the " +
      "GitHub pull request or issue you are bound to with `watch` (`github_comment`, `github_review`, `github_ci`, " +
      "`github_state`), or a timeout passes (`timer`, given as `timeout` in milliseconds). Waiting uses no tokens " +
      "and no Provider slot, and your Container may be stopped while you wait (your files stay in their mounts). " +
      "A message wakes you and says what happened. Waiting changes nothing of the Session's state: you carry on " +
      "in the state you are in. A wait must be the only tool call in its turn. A `timeout` is always a wake, " +
      "whatever `for` names; `timer` in `for` needs one. Never wait by running `sleep` in bash.",
    roles: ["worker", "reviewer", "orchestrator", "planner"],
    parameters: Type.Object({
      for: Type.Array(Type.Enum([...WAIT_EVENT_KINDS]), {
        minItems: 1,
        description:
          "what you mainly expect; a message that reaches you meanwhile wakes you too, whatever this names: " +
          "`job_completed` (a background Job finishes), `human_message` (the " +
          "Operator sends you a message), `child_finished` (a Subagent finishes), `github_comment` (a comment on " +
          "the pull request or issue you watch), `github_review` (a review of the pull request you watch), " +
          "`github_ci` (its CI results finished), `github_state` (it was merged or closed), `timer` (the timeout " +
          "passes)",
      }),
      timeout: Type.Optional(
        Type.Number({
          description:
            `how many milliseconds to wait at most (1 to ${MAX_WAIT_TIMEOUT_MS}); the timeout wakes you too, ` +
            "whatever `for` names",
        }),
      ),
    }),
    accepted: "You are waiting. A message wakes you and says what happened.",
    sleep: true,
    alwaysLegal: true,
  };
}

export { WAIT_EVENT_KINDS, newWaitId };
export type { WaitEventKind };
