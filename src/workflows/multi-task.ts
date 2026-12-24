/**
 * The multi-task Workflow (tickets 20 and 21): an orchestrator splits the work
 * into **Subagents** and a reviewer decides the orchestrator's overall result.
 *
 * By default the orchestrator's Slot is `read-only`: every one of its phases
 * sees the current Sandbox stack through a throw-away view mounted read-only,
 * whatever its Agent definition allows, so it reads what the Subagents produced
 * and cannot change it. With the Workflow option **`orchestratorWrites`** the
 * Slot's overlay becomes `persistent` instead: the orchestrator gets an
 * Overlay of its own over the Sandbox, its tools write there and nowhere else,
 * and that Overlay is checkpointed and integrated fast-forward when the
 * reviewer accepts the orchestrator's result (before Final approval).
 *
 * It calls `propose_subagent` with either one Subagent (`workflow`, `brief`,
 * optional `tier`) or **several at once** (`subagents: [...]`): a batch runs in
 * parallel, each child in its own Overlay over the Sandbox as it is at
 * proposal time, with its own Agents, Checkpoints, reviewer and Notes. The
 * child is a Workflow run of its own (one-shot, planned one-shot or multi-task,
 * recursively) in the same Session. Subagent ids come from the ordinal of the
 * proposal (`sa-1`, `sa-2`, ...; `sa-1-1` for the first child of `sa-1`), taken
 * in proposal order before any child starts, so a replay derives the same ids,
 * transcripts and Checkpoint keys.
 *
 * Integration is fast-forward only and happens where a child's own Workflow
 * integrates its Slots; within a batch the Factory applies the children's
 * Integrations when the whole batch is over, in proposal order (see
 * `WorkflowHost.runSubagents`). A **Conflict** applies nothing of that
 * Checkpoint: the orchestrator is told the paths **and both versions**, and can
 * propose an integration worker — `propose_subagent { workflow, brief, tier:
 * "integration" }`, the Workflow's implicit Tier that binds the child's worker
 * Slot to the bundled `integration-worker` definition.
 *
 * **On an epic label** (ticket 33) the orchestrator runs an epic instead: the
 * Session was launched with `epic` (a launch field, `Session.epic` holds the
 * issue graph the Factory read from GitHub at launch), and the orchestrator's
 * first opening carries the epic's issues and their `blocked_by` edges. It then
 * starts the issues that can start with `start_issues`, which runs one
 * `epic-issue` Subagent per issue — bound to its issue, one pull request, bound
 * until the human merges it — in parallel or in the background, and waits with
 * `wait { "for": ["child_finished"] }` for a blocker's Subagent to finish (its
 * pull request merged) before it starts the issues it unblocks. The Factory
 * refuses a `start_issues` call whose blockers are not merged yet, an issue
 * that already has a Subagent, one in a dependency cycle and one blocked from
 * outside the epic (`host.epic.validateStart`). Nothing merges automatically:
 * the human merges every pull request.
 *
 * **Started from a GitHub issue** (`host.issue`), the accepted result is
 * delivered as one pull request: the orchestrator only reads the Sandbox, so the
 * Factory starts one `epic-issue` Subagent over it for that.
 *
 * The orchestrator finishes with `submit_result`; the Workflow's own reviewer
 * (a fresh Agent of the Session's reviewer Slot) sees the prompt, the
 * orchestrator's submission and the recorded Subagents' reports and verdicts —
 * and nothing else of them: no transcript, no Notes and no Overlay. It accepts
 * (`accept_result`) or asks for changes (`request_result_changes`, at most
 * `MAX_REVIEW_ROUNDS` rounds).
 */
import { Type } from "typebox";

import { resultFromHandoff } from "../notifications/content.ts";
import type { ControlToolSpec, Handoff } from "../sessions/control-tools.ts";
import type { Epic, SessionIssue, Tier } from "../schema.ts";
import {
  epicOpeningSection,
  issueStartRequests,
  issuesStartedMessage,
  parseIssueStarts,
  startIssuesTool,
  START_ISSUES,
} from "./epic-start.ts";
import {
  stringListParam,
  stringParam,
  validateSubagentProposals,
  type OpeningMessage,
  type SubagentOutcome,
  type SubagentRequest,
  type WorkflowDefinition,
  type WorkflowOptionSpec,
} from "./index.ts";
import { EPIC_ISSUE_WORKFLOW } from "./epic-issue.ts";
import { ONE_SHOT_CONTROL_TOOLS } from "./one-shot.ts";

/** The multi-task Workflow's name. */
export const MULTI_TASK_WORKFLOW = "multi-task";
/** How many times the reviewer may send the orchestrator's result back before the Session fails. */
const MAX_ORCHESTRATOR_ROUNDS = 25;
/** How many Subagents one `propose_subagent` call may propose (ticket 21). */
export const MAX_SUBAGENTS_PER_BATCH = 8;

/**
 * The Workflow option that gives the orchestrator its own Overlay to write in
 * (ticket 21), instead of a read-only view of the Sandbox.
 */
export const ORCHESTRATOR_WRITES_OPTION = "orchestratorWrites";

/** The multi-task Workflow's options (ticket 21). */
export const MULTI_TASK_OPTIONS: Readonly<Record<string, WorkflowOptionSpec>> = {
  [ORCHESTRATOR_WRITES_OPTION]: {
    type: "boolean",
    default: false,
    description:
      "give the orchestrator its own Overlay over the Sandbox to write in (integrated fast-forward when its " +
      "result is accepted), instead of a read-only view of the Sandbox",
  },
};

/** The name of the multi-task Workflow's implicit Tier that binds a child's worker to the integration worker. */
const INTEGRATION_TIER_NAME = "integration";

/**
 * The multi-task Workflow's implicit Tier (ticket 21): `propose_subagent
 * { workflow: "one-shot", brief, tier: "integration" }` binds the child's
 * worker Slot to the bundled `integration-worker` definition and leaves every
 * other Slot to the Session's own bindings (so its reviewer is the bundled
 * `reviewer` unless the launch's Tiers override it). A Tier the launch itself
 * defines under this name wins over the implicit one.
 */
export const INTEGRATION_TIER: Tier = {
  name: INTEGRATION_TIER_NAME,
  bindings: { worker: { definition: "integration-worker" } },
};

/** The orchestrator's control tools, plus the reviewer's, of the multi-task Workflow. */
export const PROPOSE_SUBAGENT = "propose_subagent";
export const MT_SUBMIT_RESULT = "submit_result";
export const MT_ACCEPT_RESULT = "accept_result";
export const MT_REQUEST_RESULT_CHANGES = "request_result_changes";

const submitResultTool: ControlToolSpec = {
  name: MT_SUBMIT_RESULT,
  label: "Submit Result",
  description:
    "Hand the Session's overall result to the reviewer once the work is done and the Subagents have reported. " +
    "Give a one-line summary, a report (what was done, where the artifacts are, how it was verified, any " +
    "deviation) and the artifacts. It ends your turn; the reviewer accepts it or asks for changes.",
  roles: ["orchestrator"],
  parameters: Type.Object({
    summary: Type.String({ description: "One line: what the Session achieved." }),
    report: Type.String({
      description: "What was done, where the artifacts are, how it was verified, and any deviation.",
    }),
    artifacts: Type.Optional(
      Type.Array(Type.String(), { description: "Paths of the files the work produced, relative to /sandbox." }),
    ),
  }),
  accepted: "Your result was submitted to the reviewer. End your turn and wait for its verdict.",
};

/** One Subagent a `propose_subagent` call names. */
export interface SubagentProposal {
  workflow: string;
  brief: string;
  tier?: string;
}

/**
 * What one `propose_subagent` call's arguments came to: one or more Subagents,
 * whether the orchestrator waits for them, or why the call is refused.
 */
type SubagentProposalParse =
  | { ok: true; children: SubagentProposal[]; wait: boolean }
  | { ok: false; reason: string };

/**
 * Read the arguments of a `propose_subagent` call:
 * `{ subagents: [{ workflow, brief, tier? }, ...] }`. The tool offers only this
 * form; the older single form `{ workflow, brief, tier? }` is still read
 * because a recovery replays the calls recorded in the transcripts. An empty or
 * oversized batch, an item that is not an object, and a blank workflow or brief
 * come back as a reason for the agent, which the state returns as a
 * `Correction:` (nothing changes).
 */
export function parseSubagentProposals(params: Record<string, unknown>): SubagentProposalParse {
  const readOne = (raw: unknown, where: string): SubagentProposal | string => {
    const at = where === "" ? "" : `${where}: `;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      return `${where === "" ? "the call" : where} must be an object with \`workflow\`, \`brief\` and optionally \`tier\`.`;
    }
    const item = raw as Record<string, unknown>;
    const workflow = typeof item.workflow === "string" ? item.workflow.trim() : "";
    if (workflow === "") {
      return `${at}give the child Workflow's name in \`workflow\` (this build runs: ${thisWorkflows()}).`;
    }
    const brief = typeof item.brief === "string" ? item.brief.trim() : "";
    if (brief === "") return `${at}say what the Subagent should do in \`brief\`.`;
    if (item.tier !== undefined && (typeof item.tier !== "string" || item.tier.trim() === "")) {
      return `${at}\`tier\`, when given, must name a Tier (or the Tier \`${INTEGRATION_TIER_NAME}\`).`;
    }
    const tier = typeof item.tier === "string" ? item.tier.trim() : "";
    return { workflow, brief, ...(tier === "" ? {} : { tier }) };
  };
  // `wait: false` (ticket 25) starts the Subagents in the background: the
  // orchestrator's turn goes on without them and their outcomes reach it later.
  if (params.wait !== undefined && typeof params.wait !== "boolean") {
    return { ok: false, reason: "`wait`, when given, must be true or false." };
  }
  const wait = params.wait !== false;
  const single = params.workflow !== undefined || params.brief !== undefined || params.tier !== undefined;
  if (params.subagents !== undefined) {
    if (single) {
      return {
        ok: false,
        reason:
          "list every Subagent in \`subagents\`, and give no \`workflow\`, \`brief\` or \`tier\` beside the list; not both.",
      };
    }
    if (!Array.isArray(params.subagents)) {
      return { ok: false, reason: "\`subagents\` must be a list of `{ workflow, brief, tier? }` objects." };
    }
    if (params.subagents.length === 0) return { ok: false, reason: "list at least one Subagent in \`subagents\`." };
    if (params.subagents.length > MAX_SUBAGENTS_PER_BATCH) {
      return {
        ok: false,
        reason:
          `propose at most ${MAX_SUBAGENTS_PER_BATCH} Subagents in one call; you proposed ` +
          `${params.subagents.length}. Split them into batches.`,
      };
    }
    const children: SubagentProposal[] = [];
    for (let index = 0; index < params.subagents.length; index += 1) {
      const parsed = readOne(params.subagents[index], `\`subagents[${index}]\``);
      if (typeof parsed === "string") return { ok: false, reason: parsed };
      children.push(parsed);
    }
    return { ok: true, children, wait };
  }
  if (!single) {
    return {
      ok: false,
      reason:
        "say what to delegate: \`subagents: [{ workflow, brief, tier? }, ...]\`, with one entry per Subagent.",
    };
  }
  const parsed = readOne(params, "");
  if (typeof parsed === "string") return { ok: false, reason: parsed };
  return { ok: true, children: [parsed], wait };
}

/** The Workflow names a brief may name (for the refusal message). */
function thisWorkflows(): string {
  return "`one-shot`, `planned-one-shot`, `multi-task`";
}

const proposeSubagentTool: ControlToolSpec = {
  name: PROPOSE_SUBAGENT,
  label: "Propose Subagents",
  description:
    "Delegate work to one Subagent, or to several at once. A Subagent is a child Workflow run in this Session " +
    "with its own Agents, reviewer, Checkpoints and Notes: give the child Workflow's name (`one-shot`, " +
    "`planned-one-shot` or `multi-task`), a clear brief (a goal, the paths it owns and its acceptance criteria), " +
    "and optionally the name of a Tier of this Session instead of the Session's own bindings. " +
    "List them in `subagents: [{ workflow, brief, tier? }, …]` (one to 8): several run in parallel, each in its " +
    "own Overlay over the Sandbox as it is now, and their results come back to you together. When they are all over you get each one's report, its own reviewer's " +
    "verdict and whether its Checkpoints were integrated. Integration is fast-forward only and never merges " +
    `content: a Checkpoint whose paths moved since its base is not applied, and you get those paths with both ` +
    `versions — then propose an integration worker with \`tier: \"${INTEGRATION_TIER_NAME}\"\` whose brief carries ` +
    "both versions and what the combined result must be. A control tool must be the only tool call in its turn.",
  roles: ["orchestrator"],
  startsSubagents: true,
  parameters: Type.Object({
    subagents: Type.Array(
      Type.Object({
        workflow: Type.String({
          minLength: 1,
          description: "the child Workflow: `one-shot`, `planned-one-shot` or `multi-task`",
        }),
        brief: Type.String({
          minLength: 1,
          description: "what this Subagent must do: the goal, the paths it owns, its acceptance criteria",
        }),
        tier: Type.Optional(
          Type.String({
            minLength: 1,
            description:
              "the name of a Tier from this Session's launch configuration (or the Tier " +
              `\`${INTEGRATION_TIER_NAME}\` for the bundled integration worker); omit it for the Session's own bindings`,
          }),
        ),
      }),
      {
        description:
          "the Subagents to run, at least one: several run in parallel in separate Overlays and their outcomes " +
          `come back together. At most ${MAX_SUBAGENTS_PER_BATCH} per call`,
      },
    ),
    wait: Type.Optional(
      Type.Boolean({
        description:
          "true (the default): your turn waits for the Subagents and their outcomes come back to you together. " +
          "false: they start in the background and your turn goes on at once — the ids come back, and each " +
          `outcome reaches you when it finishes (wait { "for": ["child_finished"] } sleeps until then)`,
      }),
    ),
  }),
  accepted: "The Subagent or Subagents will run now; their outcomes come back to you on your next turn.",
};

const reviewerTools = ONE_SHOT_CONTROL_TOOLS.filter(
  (tool) => tool.name === "accept_result" || tool.name === "request_result_changes",
);

const MULTI_TASK_CONTROL_TOOLS: readonly ControlToolSpec[] = [
  proposeSubagentTool,
  // The epic run's own tool: declared here (a Workflow's tool list is static)
  // and offered only in a Session launched on an epic (`needs: "epic"`).
  startIssuesTool,
  submitResultTool,
  ...reviewerTools,
];

/** How the orchestrator's next visit opens. */
type OrchestratorOpening = "task" | "subagent-result" | "changes-requested" | "spawned" | "issues-started";

/** What a transition carries from one state to the next: rebuilt by replaying the transitions. */
export interface MultiTaskData {
  opening: OrchestratorOpening;
  /** The ids of the Subagents started in the background by the last `propose_subagent` (`wait: false`). */
  spawned: string[];
  /** The GitHub issues the last `start_issues` call started in the background (`wait: false`, ticket 33). */
  spawnedIssues: number[];
  /**
   * The epic's issues that were given a Subagent (ticket 33), in the order they
   * were started: the issue's number and its Subagent's id. The Factory keeps
   * the same link durably in the issue's Binding; this is what the openings
   * and the outcomes are worded with.
   */
  issueWorkers: Array<{ issue: number; subagentId: string }>;
  /** How many Subagents were proposed so far (one handoff may propose several): the Subagent keys count from 1. */
  proposed: number;
  /** The outcomes of the last `propose_subagent` call: one for the single form, one per child for a batch. */
  lastOutcomes: SubagentOutcome[];
  /** Every Subagent outcome so far, in the order they were proposed (what the reviewer is shown). */
  outcomes: SubagentOutcome[];
  /** The submission under review (or the last one rejected). */
  submission: Handoff | null;
  /** The submission the reviewer accepted: the Session's accepted result. */
  acceptedSubmission: Handoff | null;
  /** The reviewer's `request_result_changes` handoff. */
  changes: Handoff | null;
  /** How many times the reviewer sent the orchestrator's result back. */
  rounds: number;
  /** The reviewer's verdict, once it accepted. */
  verdict: string | null;
  /** How many Subagents were started to deliver the accepted result as a pull request. */
  deliveries: number;
  /** What the delivering Subagent came to, once its pull request was merged or closed. */
  delivered: SubagentOutcome | null;
}

/**
 * The Subagent that delivers a multi-task Session's accepted result: the
 * orchestrator only reads the Sandbox, so an `epic-issue` run takes the work
 * that is already there through its branch, its review and its pull request. A
 * second attempt has a branch of its own: the first one's pull request stays
 * bound to the worker that opened it.
 */
function deliveryRequest(data: MultiTaskData, prompt: string, issue: SessionIssue): SubagentRequest {
  const submission = data.acceptedSubmission as Handoff;
  return {
    key: String(data.proposed),
    workflow: EPIC_ISSUE_WORKFLOW,
    issue: data.deliveries === 1 ? issue : { ...issue, branch: `${issue.branch}-${data.deliveries}` },
    brief: [
      "The work on this issue is **already done** and accepted; it is in /sandbox, some or all of it uncommitted. " +
        "Your part is to deliver it: put it on the issue's branch, commit it, and check that it builds and passes " +
        "its tests there. `git status` and `git log` show what there is; when switching to the branch would " +
        "overwrite uncommitted work, stash it first and apply it on the branch. Leave out what does not belong in " +
        "the repository (build output, scratch files), and change the work itself only where the branch needs it.",
      "",
      "## What was done",
      `- Summary: ${stringParam(submission.params.summary, "")}`,
      "",
      stringParam(submission.params.report, ""),
      "",
      "## What was asked for",
      prompt,
    ].join("\n"),
  };
}

/** What the orchestrator of a Session that delivers an issue is told about it. */
function deliveryNote(issue: SessionIssue): string {
  return (
    `This Session was started from GitHub issue #${issue.number} of ${issue.owner}/${issue.repo} and delivers it as ` +
    "one pull request. Neither you nor your Subagents push or open it: once your reviewer accepted your result, the " +
    `Factory starts a Subagent that commits the work in /sandbox on the branch \`${issue.branch}\`, opens the pull ` +
    `request into \`${issue.baseBranch}\` and stays with it until the human merges or closes it.`
  );
}

/**
 * The message that starts the orchestrator's work (ticket 20), with the epic's
 * issues and dependency graph appended when the Session was launched on an
 * epic label (ticket 33).
 */
function orchestratorTaskMessage(
  prompt: string,
  writes: boolean,
  epic: Epic | null,
  issue: SessionIssue | null,
): string {
  const lines = ["## Task", prompt, ""];
  if (issue !== null) lines.push(deliveryNote(issue), "");
  if (writes) {
    lines.push(
      "You are the orchestrator of this multi-task Session: you split the work into Subagents, and this Session " +
        "was launched with `orchestratorWrites`, so /sandbox is **your own Overlay** of the Sandbox: what you " +
        "write there is yours alone until it is integrated. Nothing merges automatically, so your Overlay is " +
        "integrated fast-forward when the reviewer accepts your result, and a path a Subagent changed in the " +
        "meantime that you also changed is a Conflict (nothing of yours is applied and the Session fails). " +
        "Prefer writing the files no Subagent owns.",
    );
  } else {
    lines.push(
      "You are the orchestrator of this multi-task Session: you are read-only, and you split the work into " +
        "Subagents. /sandbox is a read-only view of the Sandbox as it stands, refreshed for every turn of yours.",
    );
  }
  lines.push(
    "",
    `- Call ${PROPOSE_SUBAGENT} { subagents: [{ workflow, brief, tier? }, …] } with, for each Subagent, a child ` +
      "workflow (`one-shot`, `planned-one-shot` or `multi-task`), a clear brief (the goal, the paths it owns, its " +
      "acceptance criteria) and optionally the name of a Tier of this Session. One call may propose up to " +
      `${MAX_SUBAGENTS_PER_BATCH}: they run in parallel, each in its own Overlay over the Sandbox as it is now, ` +
      "and their outcomes come back to you together.",
    `- Each outcome carries the Subagent's report, its own reviewer's verdict and whether its Checkpoints were ` +
      "integrated. Integration is fast-forward only: a Checkpoint whose changed paths moved in the Sandbox since " +
      `its base is not applied, and you are given those paths with both versions. That is not an error — propose ` +
      `an integration worker for it: ${PROPOSE_SUBAGENT} { subagents: [{ workflow: "one-shot", brief: <both versions ` +
      `and what the combined result must be>, tier: "${INTEGRATION_TIER_NAME}" }] } — its worker is the bundled Integration Worker ` +
      "definition and its reviewer is the Session's reviewer.",
    "- Check what each Subagent really produced in /sandbox before you decide what happens next.",
    `- When the whole task is done, call ${MT_SUBMIT_RESULT} with a summary, a report and the artifacts.`,
    "- A control tool must be the only tool call in its turn.",
  );
  if (epic !== null) lines.push("", epicOpeningSection(epic));
  return lines.join("\n");
}

function outcomeLines(outcome: SubagentOutcome, issue: number | null = null): string[] {
  const lines = [
    `- ${outcome.id} (${outcome.workflow}, depth ${outcome.depth}${outcome.tier === null ? "" : `, Tier ${outcome.tier}`}): ` +
      `${outcome.status}` +
      (issue === null ? "" : ` — GitHub issue #${issue} (its pull request is bound to it)`),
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
  return lines;
}

/** The issue number whose Subagent this is, when the orchestrator started it with `start_issues` (ticket 33). */
function issueOfSubagent(data: MultiTaskData, subagentId: string): number | null {
  return data.issueWorkers.find((entry) => entry.subagentId === subagentId)?.issue ?? null;
}

/** The opening that hands one Subagent's outcome back to the orchestrator. */
function subagentOutcomeMessage(outcome: SubagentOutcome, issue: number | null = null): string {
  return [
    `## Subagent ${outcome.id} is over (${outcome.status})${issue === null ? "" : ` — issue #${issue}`}`,
    "",
    ...outcomeLines(outcome, issue),
    "",
    "Decide what happens next: propose another Subagent, or finish the work with " +
      `${MT_SUBMIT_RESULT} { summary, report, artifacts? }.`,
  ].join("\n");
}

/**
 * The opening that hands a proposal's outcomes back to the orchestrator: the
 * single form's one Subagent reads exactly as in ticket 20; a batch lists every
 * child of the batch, in the order they were proposed.
 */
function subagentOutcomesMessage(data: MultiTaskData, outcomes: readonly SubagentOutcome[]): string {
  if (outcomes.length === 1) {
    const only = outcomes[0] as SubagentOutcome;
    return subagentOutcomeMessage(only, issueOfSubagent(data, only.id));
  }
  const ids = outcomes.map((outcome) => outcome.id).join(", ");
  const lines = [`## Subagents ${ids} are over (proposed together, integrated in this order)`, ""];
  for (const outcome of outcomes) lines.push(...outcomeLines(outcome, issueOfSubagent(data, outcome.id)), "");
  lines.push(
    "Decide what happens next: propose more Subagents (for a Conflict, an integration worker with the Tier " +
      `\`${INTEGRATION_TIER_NAME}\`), or finish the work with ` +
      `${MT_SUBMIT_RESULT} { summary, report, artifacts? }.`,
  );
  return lines.join("\n");
}

/**
 * The opening that tells the orchestrator its Subagents are running in the
 * background (ticket 25: `propose_subagent { …, wait: false }`).
 */
function subagentSpawnedMessage(ids: readonly string[]): string {
  const lines = [
    ids.length === 1
      ? `## Subagent ${ids[0] as string} is running in the background`
      : `## Subagents ${ids.join(", ")} are running in the background`,
    "",
    `- ${ids.join(", ")}: started now, each in its own Overlay over the Sandbox as it was when you proposed it.`,
    "",
    "Their outcomes reach you when they finish: call the `wait` control tool with " +
      '`{ "for": ["child_finished"] }` (optionally with a `timeout`) to sleep until one does — you use no tokens, ' +
      "no Provider slot and no Container cost while you wait — or keep working, and an outcome is delivered at " +
      "your next turn boundary.",
    "",
    "When a Subagent finishes its Checkpoints are integrated fast-forward, in the order they were proposed; a " +
      "Conflict comes back to you in its outcome. Then decide what happens next: propose another Subagent, or " +
      `finish the work with ${MT_SUBMIT_RESULT} { summary, report, artifacts? }.`,
  ];
  return lines.join("\n");
}

/** The opening that sends the orchestrator back with the reviewer's required changes. */
function orchestratorChangesRequestedMessage(handoff: Handoff): string {
  const feedback = typeof handoff.params.feedback === "string" ? handoff.params.feedback : "";
  const required = stringListParam(handoff.params.required);
  const list = required.map((item) => `- ${item}`).join("\n");
  return [
    "The reviewer requested changes to your result.",
    "",
    "## Feedback",
    feedback,
    "",
    "## Required changes",
    list === "" ? "- (none listed)" : list,
    "",
    "Propose Subagents for what is still missing (or check theirs in /sandbox), then call " +
      `${MT_SUBMIT_RESULT} again with your updated report.`,
  ].join("\n");
}

/**
 * The message that gives the multi-task reviewer the prompt, the
 * orchestrator's submission and — only — the Subagents' recorded reports and
 * verdicts. Nothing of a child's transcript, Notes or other output is here.
 */
function reviewerOverallMessage(
  prompt: string,
  submission: Handoff,
  outcomes: readonly SubagentOutcome[],
  round: number,
  issue: SessionIssue | null,
): string {
  const summary = stringParam(submission.params.summary, "");
  const report = typeof submission.params.report === "string" ? submission.params.report : "";
  const artifacts = stringListParam(submission.params.artifacts);
  const lines = [
    "## Task (what the Operator asked for)",
    prompt,
    "",
    `## The orchestrator's submission (round ${round})`,
    `- Summary: ${summary}`,
    "",
    report,
    "",
    `- Artifacts: ${artifacts.length === 0 ? "(none given)" : artifacts.join(", ")}`,
    "",
  ];
  if (outcomes.length === 0) {
    lines.push("## Subagents", "No Subagent was proposed: the orchestrator did this Session's work itself.", "");
  } else {
    lines.push("## Subagents (each one's report and its own reviewer's verdict, as recorded)", "");
    for (const outcome of outcomes) lines.push(...outcomeLines(outcome), "");
  }
  if (issue !== null) {
    lines.push(
      "The work is committed and becomes a pull request only after you accept it: uncommitted files and a missing " +
        "pull request are no reason to send it back.",
      "",
    );
  }
  lines.push(
    "Inspect the Sandbox in /sandbox (read-only) and call " +
      `${MT_ACCEPT_RESULT} or ${MT_REQUEST_RESULT_CHANGES}.`,
  );
  return lines.join("\n");
}

/** The multi-task Workflow: its Slots, control tools, states and transitions. */
export const MULTI_TASK_DEFINITION: WorkflowDefinition<MultiTaskData> = {
  name: MULTI_TASK_WORKFLOW,
  title:
    "Multi-task: an orchestrator delegates to Subagents (one at a time or several in parallel) and a reviewer " +
    "accepts its overall result; the option orchestratorWrites gives the orchestrator its own Overlay to write in.",
  options: MULTI_TASK_OPTIONS,
  deliversIssue: true,
  slots: [
    {
      id: "orchestrator",
      role: "orchestrator",
      name: "Orchestrator",
      overlay: "read-only",
      // With the `orchestratorWrites` option the orchestrator writes in an
      // Overlay of its own, integrated fast-forward when its result is accepted.
      overlayWhen: { option: ORCHESTRATOR_WRITES_OPTION, overlay: "persistent" },
    },
    { id: "reviewer", role: "reviewer", name: "Reviewer", overlay: "scratch", notes: "reviewer" },
  ],
  controlTools: MULTI_TASK_CONTROL_TOOLS,
  defaultBindings: { orchestrator: { definition: "orchestrator" }, reviewer: { definition: "reviewer" } },
  initialState: "orchestrator_working",
  initialData: (): MultiTaskData => ({
    opening: "task",
    spawned: [],
    spawnedIssues: [],
    issueWorkers: [],
    proposed: 0,
    lastOutcomes: [],
    outcomes: [],
    submission: null,
    acceptedSubmission: null,
    changes: null,
    rounds: 0,
    verdict: null,
    deliveries: 0,
    delivered: null,
  }),
  result: (data) =>
    data.delivered?.result ??
    (data.acceptedSubmission === null ? null : resultFromHandoff(data.acceptedSubmission.params)),
  verdict: (data) => data.verdict,
  states: {
    orchestrator_working: {
      kind: "agent",
      slot: "orchestrator",
      legal: [PROPOSE_SUBAGENT, START_ISSUES, MT_SUBMIT_RESULT],
      // The read-only default view: `overlay: "read-only"` on the Slot mounts
      // the current Sandbox stack read-only for every one of its phases.
      opening: ({ data, prompt, host }): OpeningMessage => {
        if (data.opening === "subagent-result" && data.lastOutcomes.length > 0) {
          return { purpose: "subagent-result", text: subagentOutcomesMessage(data, data.lastOutcomes) };
        }
        if (data.opening === "spawned" && data.spawned.length > 0) {
          return { purpose: "subagent-spawned", text: subagentSpawnedMessage(data.spawned) };
        }
        if (data.opening === "issues-started" && data.spawned.length > 0) {
          const epic = host.epic.graph();
          return {
            purpose: "subagent-spawned",
            text:
              epic === null
                ? subagentSpawnedMessage(data.spawned)
                : issuesStartedMessage(epic, data.spawnedIssues, data.spawned),
          };
        }
        if (data.opening === "changes-requested" && data.changes !== null) {
          return { purpose: "changes-requested", text: orchestratorChangesRequestedMessage(data.changes) };
        }
        return {
          purpose: "task",
          text: orchestratorTaskMessage(
            prompt,
            host.options[ORCHESTRATOR_WRITES_OPTION] === true,
            host.epic.graph(),
            host.issue,
          ),
        };
      },
      validate: (tool, params, context) => {
        if (tool === PROPOSE_SUBAGENT) {
          // One call may name one Subagent or a batch: read the arguments
          // first, then let the Factory check each child (its Workflow, its
          // Tier, its bindings) and the call against the Session's tree limits
          // (ticket 22). A refusal changes nothing. The call's size goes along
          // because the limits count the whole proposal.
          const parsed = parseSubagentProposals(params);
          if (!parsed.ok) return parsed.reason;
          return validateSubagentProposals(context.host, parsed.children);
        }
        if (tool === START_ISSUES) {
          // Ticket 33: an epic run's issue workers. The Factory parses the call
          // and checks the epic's rules — the issue is one of the epic's open
          // issues, it has no Subagent yet, it can start at all, and every
          // blocker's pull request is merged — then the tree limits and the
          // children's bindings, as for any Subagent proposal. A refusal
          // changes nothing.
          const parsed = parseIssueStarts(params);
          if (!parsed.ok) return parsed.reason;
          const refusal = context.host.epic.validateStart(params);
          if (refusal !== null) return refusal;
          const epic = context.host.epic.graph();
          if (epic === null) return "this Session was not launched on an epic: there are no issues to start.";
          return validateSubagentProposals(
            context.host,
            issueStartRequests(epic, parsed.request, context.data.proposed),
          );
        }
        if (tool === MT_SUBMIT_RESULT) {
          // A result handed over now would be reviewed without their work, and
          // the end of the Session would stop them half-way.
          const running = context.host.runningSubagents();
          if (running.length > 0) {
            return (
              `${running.join(", ")} ${running.length === 1 ? "is" : "are"} still running, and the work is not in ` +
              'the Sandbox yet. Wait for it with `wait { "for": ["child_finished"] }`, look at the outcome, then ' +
              "submit the result."
            );
          }
          if (stringParam(params.summary, "") === "") return "give a one-line summary in `summary`.";
          if (stringParam(params.report, "") === "") return "say what was done and verified in `report`.";
        }
        return null;
      },
      transition: async ({ data, handoff, host }) => {
        if (handoff.tool === MT_SUBMIT_RESULT) {
          data.submission = handoff;
          data.changes = null;
          // Every Subagent of this run that finished, in proposal order — the
          // durable outcomes, so Subagents started in the background (ticket 25)
          // are in the reviewer's view too.
          data.outcomes = host.subagentOutcomes();
          host.log("the orchestrator submitted its result");
          return "reviewer_reviewing";
        }
        if (handoff.tool === START_ISSUES) {
          // Ticket 33: one `epic-issue` Subagent per issue, in the order the
          // call named them, each bound to its issue. The keys are the
          // ordinals of the Subagents in proposal order, allocated before any
          // child starts (as for `propose_subagent`), so a replay names the
          // same children, transcripts, Bindings and Checkpoint keys.
          const parsed = parseIssueStarts(handoff.params);
          if (!parsed.ok) {
            throw new Error(`the orchestrator's issue start was accepted but cannot be read: ${parsed.reason}`);
          }
          const epic = host.epic.graph();
          if (epic === null) throw new Error("the orchestrator started issues in a Session that has no epic");
          const requests = issueStartRequests(epic, parsed.request, data.proposed);
          data.proposed += requests.length;
          if (!parsed.request.wait) {
            // Background issue workers (like ticket 25's background Subagents):
            // they start now and each outcome reaches the orchestrator as the
            // wake of `wait { for: ["child_finished"] }` — its pull request
            // merged or closed — or at its next turn boundary.
            //
            // Each issue is its **own** background batch: a batch delivers its
            // outcomes together when every child of it is over (ticket 25's
            // Integration order), and an epic must go on the moment ONE
            // blocker's pull request is merged — the other issue of the same
            // call may stay open for days.
            const ids: string[] = [];
            for (const request of requests) ids.push(...host.startSubagents([request]));
            data.spawned = ids;
            data.spawnedIssues = [...parsed.request.issues];
            data.lastOutcomes = [];
            data.issueWorkers.push(...parsed.request.issues.map((issue, index) => ({ issue, subagentId: ids[index] as string })));
            data.opening = "issues-started";
            host.log(`the orchestrator started the issue workers ${ids.join(", ")} (issues ${parsed.request.issues.map((n) => `#${n}`).join(", ")})`);
            return "orchestrator_working";
          }
          const outcomes =
            requests.length === 1
              ? [await host.runSubagent(requests[0] as SubagentRequest)]
              : await host.runSubagents(requests);
          data.lastOutcomes = outcomes;
          data.outcomes.push(...outcomes);
          data.spawned = [];
          data.spawnedIssues = [];
          data.issueWorkers.push(
            ...parsed.request.issues.map((issue, index) => ({ issue, subagentId: (outcomes[index] as SubagentOutcome).id })),
          );
          data.opening = "subagent-result";
          for (const outcome of outcomes) {
            host.log(
              `the issue ${issueOfSubagent(data, outcome.id) ?? "?"} worker ${outcome.id} ended ${outcome.status}`,
            );
          }
          return "orchestrator_working";
        }
        // propose_subagent: the Subagent keys are the ordinals of the children
        // in proposal order, allocated before any child starts, so a replay
        // names the same children, transcripts and Checkpoint keys.
        const parsed = parseSubagentProposals(handoff.params);
        if (!parsed.ok) throw new Error(`the orchestrator's proposal was accepted but cannot be read: ${parsed.reason}`);
        const requests: SubagentRequest[] = parsed.children.map((child, index) => ({
          key: String(data.proposed + index + 1),
          workflow: child.workflow,
          brief: child.brief,
          ...(child.tier === undefined ? {} : { tier: child.tier }),
        }));
        data.proposed += requests.length;
        if (!parsed.wait) {
          // Background Subagents (ticket 25): they start now and this turn goes
          // on; each outcome reaches the orchestrator as the wake of
          // `wait { for: ["child_finished"] }` or at its next turn boundary.
          const ids = host.startSubagents(requests);
          data.opening = "spawned";
          data.lastOutcomes = [];
          data.spawned = ids;
          host.log(`the orchestrator started ${ids.join(", ")} in the background`);
          return "orchestrator_working";
        }
        // One Subagent runs through `runSubagent`; a batch runs in parallel
        // through `runSubagents`, which applies their Integrations in proposal
        // order once they are all over.
        const outcomes =
          requests.length === 1
            ? [await host.runSubagent(requests[0] as SubagentRequest)]
            : await host.runSubagents(requests);
        data.lastOutcomes = outcomes;
        data.outcomes.push(...outcomes);
        data.opening = "subagent-result";
        for (const outcome of outcomes) {
          host.log(
            `the Subagent ${outcome.id} (${outcome.workflow}) ended ${outcome.status}` +
              `, integration ${outcome.integration}` +
              `${outcome.conflictPaths.length === 0 ? "" : `: ${outcome.conflictPaths.join(", ")}`}`,
          );
        }
        return "orchestrator_working";
      },
    },
    reviewer_reviewing: {
      kind: "agent",
      slot: "reviewer",
      legal: [MT_ACCEPT_RESULT, MT_REQUEST_RESULT_CHANGES],
      // A fresh read-only view of the current Sandbox stack beside the
      // reviewer's Notes: it checks the integrated results and cannot change
      // the Sandbox.
      view: () => ({ kind: "read-only" }),
      opening: ({ data, prompt, visit, host }) => ({
        purpose: "review",
        text: reviewerOverallMessage(prompt, data.submission as Handoff, data.outcomes, visit, host.issue),
      }),
      transition: async ({ data, prompt, handoff, host, autoApproveFinal }) => {
        if (handoff.tool === MT_ACCEPT_RESULT) {
          data.acceptedSubmission = data.submission;
          data.verdict = stringParam(handoff.params.feedback, "accepted");
          if (host.options[ORCHESTRATOR_WRITES_OPTION] === true) {
            // With `orchestratorWrites` the orchestrator wrote in an Overlay of
            // its own: freeze it and integrate it fast-forward now, before the
            // Session's Final approval. Nothing merges automatically, so a path
            // a Subagent changed since the orchestrator's Overlay was opened that
            // the orchestrator also changed throws here (the Session fails with
            // the paths) and nothing of the orchestrator's Overlay is applied.
            const checkpoint = await host.checkpoint("orchestrator", {
              key: `orchestrator:${data.rounds}`,
              label: "the orchestrator's own work",
            });
            host.log(`the orchestrator's own Overlay was frozen into Checkpoint ${checkpoint.id}`);
            await host.integrate("orchestrator");
            host.log("the orchestrator's own Checkpoint was integrated");
          }
          host.log(`the reviewer accepted the orchestrator's result: ${data.verdict}`);
          let approval = autoApproveFinal ? "completed" : "awaiting_final_approval";
          if (host.issue !== null) {
            data.deliveries += 1;
            data.proposed += 1;
            const outcome = await host.runSubagent(deliveryRequest(data, prompt, host.issue));
            if (outcome.status !== "completed") {
              host.log(`the Subagent ${outcome.id} did not deliver the result: ${outcome.error ?? outcome.status}`);
              // The next acceptance is a new round: its own Checkpoint key.
              data.rounds += 1;
              data.lastOutcomes = [outcome];
              data.opening = "subagent-result";
              return "orchestrator_working";
            }
            data.delivered = outcome;
            // The human's merge or close was the Final approval; without a
            // pull request nobody has decided yet.
            if (outcome.pullRequest !== null) approval = "completed";
          }
          await host.deleteNotes("reviewer");
          return approval;
        }
        data.rounds += 1;
        // The Workflow's own guard on one review loop, for a Session with no
        // review-rejection limit of its own (ticket 22): a Session that set
        // `maxReviewRejections` is capped by the engine instead.
        if (host.limits.maxReviewRejections === null && data.rounds > MAX_ORCHESTRATOR_ROUNDS) {
          throw new Error(
            `the reviewer asked for changes ${MAX_ORCHESTRATOR_ROUNDS} times; the Session is giving up`,
          );
        }
        data.changes = handoff;
        data.opening = "changes-requested";
        host.log(`the reviewer requested changes to the orchestrator's result (round ${data.rounds})`);
        return "orchestrator_working";
      },
    },
    awaiting_final_approval: {
      kind: "final-approval",
      log: "awaiting Final approval",
      onApproved: () => "completed",
    },
    completed: {
      kind: "terminal",
      outcome: "completed",
      log: ({ autoApproveFinal }) =>
        `completed${autoApproveFinal ? " (Final approval auto-approved by the launch flag)" : ""}`,
    },
    failed: { kind: "terminal", outcome: "failed" },
    aborted: { kind: "terminal", outcome: "aborted" },
  },
};
