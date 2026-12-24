/**
 * Tree limits and the token budget of a Session (ticket 22).
 *
 * This module is the one place that says **what a limit counts** and what a
 * refusal tells the orchestrator. The Factory asks it, the Workflows pass its
 * reasons back as a `Correction:` to the model, and the tests pin the
 * boundary values here and end to end. See `docs/v2/api.md` → "Tree limits
 * and the token budget" and `docs/v2/workflows.md` → "Tree limits".
 *
 * ## What each limit counts
 *
 * - **depth**: the depth of a Subagent. The Session's own Workflow run is
 *   depth 0; a Subagent its orchestrator proposes is depth 1; that Subagent's
 *   own Subagent is depth 2, and so on (`Subagent.depth`). A proposal made by
 *   a run at depth `d` proposes children at depth `d + 1`: `maxDepth: 1`
 *   allows a Subagent and refuses a Subagent of a Subagent.
 * - **concurrent active Agents**: Agents of the Session with status `working`
 *   or `queued`, across the whole tree, **not** counting the Agent making the
 *   proposal (its turn ends with the control tool call, so it is idle while
 *   its Subagents run), **plus one per proposed Subagent** — a child Workflow
 *   run has one Agent acting at a time. A proposal of `k` Subagents is
 *   refused when `active + k > maxConcurrentActiveAgents`.
 * - **total spawned**: the Subagent records the Session has created at every
 *   level (`Session.subagents`, nested ones included) plus the Subagents of
 *   this proposal; refused when `spawned + k > maxTotalSpawned`.
 * - **review rejections** are counted by the engine per Workflow run (see
 *   `src/workflows/engine.ts` and `reviewRejectionLimitMessage` below).
 *
 * ## Unlimited
 *
 * `null` is the unlimited marker, at launch and on the Session: the check is
 * skipped entirely. Omitting a field at launch applies the default
 * (`DEFAULT_SESSION_LIMITS`) — `0` is not a limit value (v1 wrote `0` for
 * unlimited; here the unlimited marker is `null`).
 *
 * ## Batches
 *
 * The multi-task Workflow's `propose_subagent` may name one Subagent or a
 * batch. The checks are per **call**: one that would cross a limit is refused
 * as a whole (`this proposal of 3 Subagents would …`) and nothing is created
 * for it — the same all-or-nothing rule the other proposal checks follow. A
 * batch of 3 counts as 3 towards the concurrent and the total limits, even
 * though its Subagents run in parallel and each has one Agent acting at a
 * time.
 */
import {
  DEFAULT_SESSION_LIMITS,
  MAX_MAX_CONCURRENT_AGENTS,
  MAX_MAX_DEPTH,
  MAX_MAX_REVIEW_REJECTIONS,
  MAX_MAX_TOTAL_SPAWNED,
  MAX_TOKEN_BUDGET,
  MIN_MAX_CONCURRENT_AGENTS,
  MIN_MAX_DEPTH,
  MIN_MAX_REVIEW_REJECTIONS,
  MIN_MAX_TOTAL_SPAWNED,
  MIN_TOKEN_BUDGET,
  type SessionLimits,
  type SessionLimitsRequest,
} from "../schema.ts";

/** What a launch named, checked: the effective limits, or why they cannot be used. */
type LimitsResolution = { ok: true; limits: SessionLimits } | { ok: false; reason: string };

/** The limits a Session is launched with when its launch names none. */
export function defaultSessionLimits(): SessionLimits {
  return { ...DEFAULT_SESSION_LIMITS };
}

function checkLimit(
  name: keyof SessionLimits,
  value: unknown,
  min: number,
  max: number,
  fallback: number | null,
): number | null | string {
  if (value === undefined) return fallback;
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value)) {
    return `\`limits.${name}\` must be a whole number of at least ${min}, or null for unlimited (got ${JSON.stringify(value)})`;
  }
  if (value < min || value > max) {
    return (
      `\`limits.${name}\` must be between ${min} and ${max}, or null for unlimited ` +
      `(got ${value}; 0 is not a limit — use null for unlimited)`
    );
  }
  return value;
}

/**
 * The effective limits of a launch (ticket 22): the defaults with the
 * launch's `limits` applied. Every field of `limits` is optional and `null`
 * means unlimited; a value that is not a positive whole number in the field's
 * bounds is refused (the Factory turns the reason into a `400 invalid_request`
 * before anything exists).
 */
export function resolveSessionLimits(request: SessionLimitsRequest | undefined): LimitsResolution {
  const fields: ReadonlyArray<readonly [keyof SessionLimits, number, number]> = [
    ["maxDepth", MIN_MAX_DEPTH, MAX_MAX_DEPTH],
    ["maxConcurrentActiveAgents", MIN_MAX_CONCURRENT_AGENTS, MAX_MAX_CONCURRENT_AGENTS],
    ["maxTotalSpawned", MIN_MAX_TOTAL_SPAWNED, MAX_MAX_TOTAL_SPAWNED],
    ["maxReviewRejections", MIN_MAX_REVIEW_REJECTIONS, MAX_MAX_REVIEW_REJECTIONS],
  ];
  const limits = defaultSessionLimits();
  for (const [name, min, max] of fields) {
    const raw = request === undefined ? undefined : (request as Record<string, unknown>)[name];
    const checked = checkLimit(name, raw, min, max, limits[name]);
    if (typeof checked === "string") return { ok: false, reason: checked };
    limits[name] = checked;
  }
  return { ok: true, limits };
}

/** A launch's `tokenBudget`, checked: a positive whole number, `null` (or absent) for no budget, or why not. */
export function resolveTokenBudget(
  value: unknown,
): { ok: true; tokenBudget: number | null } | { ok: false; reason: string } {
  if (value === undefined || value === null) return { ok: true, tokenBudget: null };
  if (typeof value !== "number" || !Number.isInteger(value)) {
    return {
      ok: false,
      reason:
        `\`tokenBudget\` must be a whole number of at least ${MIN_TOKEN_BUDGET} tokens, or null for no budget ` +
        `(got ${JSON.stringify(value)})`,
    };
  }
  if (value < MIN_TOKEN_BUDGET || value > MAX_TOKEN_BUDGET) {
    return {
      ok: false,
      reason: `\`tokenBudget\` must be between ${MIN_TOKEN_BUDGET} and ${MAX_TOKEN_BUDGET} tokens, or null for no budget (got ${value})`,
    };
  }
  return { ok: true, tokenBudget: value };
}

/** Stored limits read back: every field repaired to the default when it is missing or unusable. */
export function normalizeSessionLimits(raw: unknown): SessionLimits {
  const limits = defaultSessionLimits();
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return limits;
  const record = raw as Record<string, unknown>;
  const bounds: ReadonlyArray<readonly [keyof SessionLimits, number, number]> = [
    ["maxDepth", MIN_MAX_DEPTH, MAX_MAX_DEPTH],
    ["maxConcurrentActiveAgents", MIN_MAX_CONCURRENT_AGENTS, MAX_MAX_CONCURRENT_AGENTS],
    ["maxTotalSpawned", MIN_MAX_TOTAL_SPAWNED, MAX_MAX_TOTAL_SPAWNED],
    ["maxReviewRejections", MIN_MAX_REVIEW_REJECTIONS, MAX_MAX_REVIEW_REJECTIONS],
  ];
  for (const [name, min, max] of bounds) {
    const value = record[name];
    if (value === null) limits[name] = null;
    else if (typeof value === "number" && Number.isInteger(value) && value >= min && value <= max) limits[name] = value;
  }
  return limits;
}

/** What the Factory counts when it checks a Subagent proposal against the limits. */
interface SubagentLimitCounts {
  limits: SessionLimits;
  /** The depth of the run making the proposal: 0 for the Session's own Workflow run, 1 for a Subagent of it, ... */
  parentDepth: number;
  /** Agents of the Session that are `working` or `queued` right now, not counting the run making the proposal. */
  activeAgents: number;
  /** Subagent records the Session already holds, at every level. */
  spawned: number;
  /** How many Subagents this proposal names — a single one is 1. */
  proposed: number;
}

/** The depth a proposal made by a run at `parentDepth` gives its Subagents. */
export function childDepthOf(parentDepth: number): number {
  return parentDepth + 1;
}

/**
 * Why a Subagent proposal crosses one of the Session's limits, or null when it
 * does not. The reason names the limit, what the Session has now and what the
 * proposal would make it, and says what the orchestrator can do instead — it
 * is what the orchestrator reads in the `Correction:` tool result.
 *
 * The checks run in this order: depth, concurrent active Agents, total
 * spawned.
 */
export function subagentLimitRefusal(counts: SubagentLimitCounts): string | null {
  const { limits, parentDepth, activeAgents, spawned, proposed } = counts;
  const depth = childDepthOf(parentDepth);
  const what = proposed === 1 ? "this Subagent" : `this proposal of ${proposed} Subagents`;
  if (limits.maxDepth !== null && depth > limits.maxDepth) {
    return (
      `${what} would be at depth ${depth}, over this Session's maxDepth limit of ${limits.maxDepth} ` +
      `(the Session's own run is depth 0; this run is at depth ${parentDepth}). ` +
      "Do the work in this run instead of delegating it further, or finish with what you have."
    );
  }
  const concurrent = activeAgents + proposed;
  if (limits.maxConcurrentActiveAgents !== null && concurrent > limits.maxConcurrentActiveAgents) {
    const activeNow = activeAgents === 0 ? "no other Agent is working" : `${activeAgents} other Agent(s) are working`;
    const room = Math.max(0, limits.maxConcurrentActiveAgents - activeAgents);
    return (
      `${what} would make ${concurrent} concurrent active Agents (${activeNow}, plus ${proposed} ` +
      `proposed), over this Session's maxConcurrentActiveAgents limit of ${limits.maxConcurrentActiveAgents}. ` +
      (room >= 1
        ? `Propose at most ${room} Subagent(s) at a time, wait for one to finish, or do the work yourself.`
        : "Wait for another Subagent to finish, or do the work yourself.")
    );
  }
  const total = spawned + proposed;
  if (limits.maxTotalSpawned !== null && total > limits.maxTotalSpawned) {
    return (
      `${what} would bring this Session to ${total} Subagents spawned, over its maxTotalSpawned limit of ` +
      `${limits.maxTotalSpawned} (${spawned} already spawned). ` +
      "Do the rest of the work in this run, or finish with what the Subagents produced."
    );
  }
  return null;
}

/**
 * The message a run's review-rejection cap produces (ticket 22): the reviewer
 * asked for changes as often as the Session's `maxReviewRejections` limit
 * allows. v1's `--max-subagent-rejections` cap did the same: the main run went
 * to the human instead of looping again, and a child orchestrator's run ended.
 * Here the Session's own run is **blocked** for the Operator (it can be
 * resumed, and the next rejection blocks it again) and a Subagent's run fails
 * with this message, which its parent orchestrator is told.
 */
export function reviewRejectionLimitMessage(limit: number, rejections: number, tool: string, item: string): string {
  return (
    `the reviewer rejected ${item}: it called ${tool} ${rejections} time(s), reaching this Session's maxReviewRejections limit of ${limit}: ` +
    "the run stops asking the worker for changes"
  );
}
