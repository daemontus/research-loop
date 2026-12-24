/**
 * Starting the issue workers of an epic run (ticket 33): the `start_issues`
 * control tool of the multi-task Workflow's orchestrator, the brief one issue's
 * Subagent is given, and the words the orchestrator reads about its epic.
 *
 * An epic run is the multi-task Workflow launched with an `epic` label: its
 * orchestrator reads the epic's issues and their `blocked_by` graph
 * (`host.epic.graph()`), starts one `epic-issue` Subagent per issue whose
 * blockers are merged, and waits for the Subagents to finish — a Subagent
 * finishes only once the human merged (or closed) its pull request.
 *
 * The **branch** an issue worker works on is `issue/<number>`, cut from
 * `origin/main` inside its own Container as the worker's first step: that is
 * where the git credential helper lives, so the Factory never runs git against
 * Sandbox content on the host (ticket 14's hardening rule). Because a blocked
 * issue's Subagent is not started until its blocker's pull request was merged,
 * its `origin/main` already holds the blocker's work when it fetches.
 */
import { Type } from "typebox";

import { MAX_ISSUE_BODY_CHARS } from "../github/api.ts";
import type { Epic, EpicIssue } from "../schema.ts";
import type { ControlToolSpec } from "../sessions/control-tools.ts";
import { EPIC_ISSUE_WORKFLOW, issueBranchName } from "./epic-issue.ts";
import { canNeverStart, epicWaves } from "../epic/graph.ts";
import type { SubagentRequest } from "./types.ts";

/** The control tool that starts one or more issue workers of an epic run. */
export const START_ISSUES = "start_issues";

/** How many issues one `start_issues` call may start (the same bound as one Subagent proposal batch). */
export const MAX_ISSUES_PER_START = 8;

/** What a `start_issues` call asked for. */
interface IssueStartRequest {
  /** The GitHub issue numbers to start, in the order given (no duplicates). */
  issues: number[];
  /** True (the default) when the orchestrator's turn waits for the Subagents; false starts them in the background. */
  wait: boolean;
}

/** What a `start_issues` call's arguments came to, or why the call cannot be read. */
type IssueStartParse = { ok: true; request: IssueStartRequest } | { ok: false; reason: string };

/**
 * Read the arguments of a `start_issues` call: `{ issues: [<number>, …], wait? }`.
 * At least one issue, at most `MAX_ISSUES_PER_START`, whole positive numbers,
 * no duplicates; `wait`, when given, a boolean. Nothing else is read.
 */
export function parseIssueStarts(params: Record<string, unknown>): IssueStartParse {
  if (params.wait !== undefined && typeof params.wait !== "boolean") {
    return { ok: false, reason: "`wait`, when given, must be true or false." };
  }
  const wait = params.wait !== false;
  const raw = params.issues;
  if (!Array.isArray(raw)) {
    return {
      ok: false,
      reason:
        "name the issues to start in `issues`: a list of GitHub issue numbers, e.g. `{ \"issues\": [1, 3] }`. " +
        "One call starts them all, in parallel.",
    };
  }
  if (raw.length === 0) return { ok: false, reason: "list at least one issue in `issues`." };
  if (raw.length > MAX_ISSUES_PER_START) {
    return {
      ok: false,
      reason:
        `start at most ${MAX_ISSUES_PER_START} issues in one call; you named ${raw.length}. Split them into ` +
        "batches.",
    };
  }
  const issues: number[] = [];
  for (const entry of raw) {
    if (typeof entry !== "number" || !Number.isInteger(entry) || entry <= 0) {
      return {
        ok: false,
        reason: "`issues` must be GitHub issue numbers: whole numbers greater than zero, e.g. `[1, 3]`.",
      };
    }
    if (issues.includes(entry)) {
      return { ok: false, reason: `issue #${entry} is listed twice: an issue gets one Subagent.` };
    }
    issues.push(entry);
  }
  return { ok: true, request: { issues, wait } };
}

/** The control tool the orchestrator starts issue workers with (ticket 33). */
export const startIssuesTool: ControlToolSpec = {
  name: START_ISSUES,
  label: "Start Issues",
  description:
    "Start this epic's issue workers: one Subagent per GitHub issue you name, each bound to its issue. An issue's " +
    "Subagent works the issue on a branch of its own cut from `origin/main`, its reviewer accepts the work, then it " +
    "pushes the branch, opens exactly one pull request, binds itself to it and stays bound until the human merges " +
    "or closes it — **agents never merge a pull request**. Name several issues in one call (at most 8) and they " +
    "run in parallel. An issue may only start once the pull request of **every** issue that blocks it is merged: " +
    "the Factory refuses the call otherwise and says why. `wait: false` starts them in the background and your " +
    "turn goes on — each outcome then reaches you when its Subagent finishes (`wait { \"for\": " +
    "[\"child_finished\"] }` sleeps until one does); without it your turn waits for all of them. A control tool " +
    "must be the only tool call in its turn.",
  roles: ["orchestrator"],
  needs: "epic",
  startsSubagents: true,
  parameters: Type.Object({
    issues: Type.Array(Type.Integer({ minimum: 1 }), {
      description: "the GitHub issue numbers to start, e.g. [1, 3] — at most 8 in one call",
    }),
    wait: Type.Optional(
      Type.Boolean({
        description:
          "true (the default): your turn waits for the Subagents and their outcomes come back to you together. " +
          "false: they start in the background and your turn goes on at once — their ids come back, and each " +
          "outcome reaches you when its issue's pull request was merged or closed",
      }),
    ),
  }),
  accepted: "The issue workers will start now; their outcomes come back to you when their pull requests are settled.",
};

/** Clip an issue's description the way the issue prompt does, with the note saying how much was cut. */
function clippedBody(body: string): string {
  const trimmed = body.trim();
  if (trimmed === "") return "(the issue has no description)";
  if (trimmed.length <= MAX_ISSUE_BODY_CHARS) return trimmed;
  const rest = trimmed.length - MAX_ISSUE_BODY_CHARS;
  return `${trimmed.slice(0, MAX_ISSUE_BODY_CHARS)}\n\n[the rest of the issue description was clipped: ${rest} characters]`;
}

/**
 * The brief one issue's Subagent is given: the issue itself (its number, title,
 * URL, author, labels and description), the branch it works on, and the road
 * from the branch to its pull request. It is the child Workflow run's prompt,
 * so the issue worker's `issue_working` opening quotes it.
 */
export function issueWorkerBrief(epic: Epic, issue: EpicIssue): string {
  const branch = issueBranchName(issue.number);
  const lines = [
    `## Epic \`${epic.label}\` — issue #${issue.number} of ${epic.owner}/${epic.repo}`,
    "",
    `Work on GitHub issue #${issue.number} of ${epic.owner}/${epic.repo}: ${issue.title}`,
    issue.url,
    `Opened by: ${issue.author === "" ? "(unknown)" : issue.author}`,
    `Labels: ${issue.labels.length === 0 ? "(none)" : issue.labels.join(", ")}`,
    "",
    clippedBody(issue.body),
    "",
    "## Your branch and your pull request",
    "",
    `- Work on a branch named \`${branch}\`, cut from \`origin/main\`: run ` +
      `\`git fetch origin && git checkout -B ${branch} origin/main\` in /sandbox before your first change. Your ` +
      "clone's `origin/main` is the repository's main **as it is now**, so the work of the issues that were merged " +
      "before yours is already in it.",
    `- Commit your work on that branch and call \`submit_result\`. Your own reviewer accepts it or asks for changes.`,
    `- Once it is accepted: push the branch (\`git push -u origin ${branch}\`), open exactly **one** pull request ` +
      `into \`main\` with \`gh pr create --base main --head ${branch} --title "<title>" --body "<body>"\`, then bind ` +
      `yourself to it with \`watch { "github": "pr", "ref": "<the pull request's URL>" }\`.`,
    "- Nothing merges automatically: **agents never merge a pull request** — the human merges it. Stay bound to " +
      'yours: wait with `wait { "for": ["github_state"] }`, and when you are woken that it was merged or closed, ' +
      "call `finish_issue` with a summary and a report naming the pull request URL.",
    "- You are one of this epic's issue workers: change only what your issue asks for, and do not create issues, " +
      "labels or branches for other issues.",
  ];
  return lines.join("\n");
}

/**
 * The Subagent requests one `start_issues` call comes to (ticket 33): one
 * `epic-issue` Subagent per issue, in the order the call named them, each with
 * its own key (allocated from `proposed`, the number of Subagents proposed so
 * far, so a replay derives the same ids) and bound to its issue.
 */
export function issueStartRequests(epic: Epic, request: IssueStartRequest, proposed: number): SubagentRequest[] {
  return request.issues.map((number, index) => {
    const issue = epic.issues.find((entry) => entry.number === number);
    if (issue === undefined) {
      throw new Error(`issue #${number} is not an open issue of the epic ${JSON.stringify(epic.label)}`);
    }
    return {
      key: String(proposed + index + 1),
      workflow: EPIC_ISSUE_WORKFLOW,
      brief: issueWorkerBrief(epic, issue),
      binding: { github: "issue", ref: issue.url },
    };
  });
}

/** How an issue stands in the orchestrator's opening, from the graph alone. */
function issueLine(issue: EpicIssue): string {
  const blocked = issue.blockedBy.length === 0 ? "" : `blocked by ${issue.blockedBy.map((n) => `#${n}`).join(", ")}`;
  const external =
    issue.externalBlockers.length === 0
      ? ""
      : `blocked by ${issue.externalBlockers.map((n) => `#${n}`).join(", ")}, which ${
          issue.externalBlockers.length === 1 ? "is" : "are"
        } open and not part of this epic`;
  const stuck = issue.inCycle ? "in a dependency cycle" : "";
  const problems = [blocked, external, stuck].filter((part) => part !== "");
  const tail = problems.length === 0 ? "no blockers — it can start now" : problems.join("; ");
  return `- #${issue.number} — ${issue.title} — ${tail}`;
}

/**
 * The `## The epic …` section the multi-task orchestrator's first opening
 * carries when the Session was launched on an epic label (ticket 33): the
 * issues and their dependency graph as the Factory read them at launch, the
 * waves they can start in, and the rules of an epic run.
 */
export function epicOpeningSection(epic: Epic): string {
  const lines = [
    `## The epic \`${epic.label}\` (${epic.owner}/${epic.repo})`,
    "",
    `This Session was launched on the epic label \`${epic.label}\`. These are its open issues and what blocks ` +
      "them, as the Factory read them from the GitHub API at launch:",
    "",
    ...epic.issues.map(issueLine),
    "",
  ];
  const waves = epicWaves(epic);
  const stuck = epic.issues.filter(canNeverStart);
  if (waves.length > 0) {
    lines.push(
      "They can start in this order, one wave after another: " +
        waves.map((wave) => wave.map((issue) => `#${issue.number}`).join(" and ")).join(", then ") +
        ".",
      "",
    );
  }
  if (stuck.length > 0) {
    lines.push(
      `Issues that can never start in this run: ${stuck.map((issue) => `#${issue.number}`).join(", ")}. Do not ` +
        "try to start them: report them in your result.",
      "",
    );
  }
  lines.push(
    "How an epic run works:",
    "",
    "- **One Subagent per issue** (`epic-issue`): it works the issue on a branch `issue/<number>` cut from " +
      "`origin/main`, its own reviewer accepts the work, then it pushes the branch, opens exactly one pull " +
      "request, binds itself to that pull request and stays bound until the human merges or closes it. It is over " +
      "only then.",
    `- Start the issues that can start now in ONE call, in the background: \`${START_ISSUES} { "issues": [<numbers>], ` +
      '"wait": false }\`, then `wait { "for": ["child_finished", "human_message"] }`. Their Subagents then run ' +
      "in parallel and you use no tokens while waiting; naming `human_message` wakes you too, when the Operator " +
      "sends you a message while you wait.",
    "- An issue whose blocker is not merged yet **waits**: the `child_finished` wake you get when a blocker's " +
      "Subagent finishes is what tells you that its pull request was merged (or closed without being merged). Then " +
      `start the issues it unblocks with \`${START_ISSUES}\`. The Factory refuses an issue whose blockers are not ` +
      "merged yet, and says which one and why.",
    "- `start_issues` also refuses an issue that already has a Subagent (one Subagent per issue), an issue that is " +
      "in a dependency cycle and an issue blocked from outside the epic: report those in your result.",
    "- **Nothing merges automatically**: agents never merge a pull request — the human does, and the Factory has no " +
      "code path that merges one. Never merge one, and never open a second pull request for an issue.",
    "- When every issue of the epic has a finished Subagent, call `submit_result` with a report naming each issue, " +
      "its pull request URL and what happened to it (merged, closed without being merged, or never started and " +
      "why).",
  );
  return lines.join("\n");
}

/** The opening that tells the orchestrator its issue workers started in the background. */
export function issuesStartedMessage(epic: Epic, issues: readonly number[], ids: readonly string[]): string {
  const lines = [
    `## Issue workers started in the background: ${issues.map((number) => `#${number}`).join(", ")}`,
    "",
    ...issues.map((number, index) => {
      const issue = epic.issues.find((entry) => entry.number === number);
      return `- ${ids[index] ?? "?"}: issue #${number}${issue === undefined ? "" : ` — ${issue.title}`}, bound to its issue`;
    }),
    "",
    "Each one is a Subagent of its own: it implements the issue on its branch, its own reviewer accepts the work, " +
      "then it opens its pull request, binds itself to it and waits for the human to merge it.",
    "",
    "Their outcomes reach you when their pull requests are settled: call the `wait` control tool with " +
      '`{ "for": ["child_finished", "human_message"] }` to sleep until one finishes (you use no tokens and no ' +
      "Provider slot while you wait; `human_message` wakes you too, when the Operator sends you something), or " +
      "keep working and an outcome is delivered at your next turn boundary. Then start the issues that the " +
      "finished one unblocks, and when every issue is over call the multi-task Workflow's result control tool.",
  ];
  return lines.join("\n");
}
