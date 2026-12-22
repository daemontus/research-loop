/**
 * The planner Workflow (ticket 32): a planner and a reviewer turn the
 * Session's goal into a set of **GitHub issues** — an epic label on every
 * issue, native blocked-by dependency edges between them, and the
 * tracer-bullet slices of the `to-tickets` style: one issue per deliverable,
 * each with concrete acceptance criteria.
 *
 * 1. **The issue set** (`planner_planning`). The planner submits the set in
 *    chunks: `begin_issue_set` (the epic's name, its title and summary), then
 *    `add_issues` any number of times, then `submit_issue_set`. Every chunk is
 *    one visit to the state: a legal control tool call ends the turn, and the
 *    transition names the same state again until `submit_issue_set` hands the
 *    set over. The planner reads the Sandbox (the Project's repository) in a
 *    **read-only** view: it implements nothing.
 * 2. **Issue review** (`reviewer_issue_review`). The reviewer approves the set
 *    (`approve_issue_set`, naming the version it approves) or sends it back
 *    with the changes it must make (`request_issue_changes`). A set that went
 *    back is a **new version**: nothing is created until a reviewer approves
 *    the version that stands.
 * 3. **Creation** (`planner_creating`). Only now does anything reach GitHub.
 *    The planner's opening carries the approved set in **dependency order**
 *    and the exact `gh` commands: create each issue (its epic labels and its
 *    own, and the body the Factory rendered), reading the new issue's number
 *    from the URL `gh issue create` prints, and link every dependent to its
 *    blockers with GitHub's native dependencies API — `POST
 *    /repos/<owner>/<repo>/issues/<number>/dependencies/blocked_by` with the
 *    blocker's **issue id**. `issues_created` reports the number each issue
 *    got.
 * 4. **Completion.** The issue set's status becomes `created`, with the
 *    number of every issue on it, and the Session waits for the Operator's
 *    Final approval — or completes at once when the launch auto-approved it.
 *
 * **Nothing is created before the reviewer approves the issue set.** The
 * planner has no state in which it is asked to touch GitHub until the
 * reviewer's approval has moved the Session into `planner_creating`, and the
 * set's own status (`approved`) is what the creation phase's checks read.
 *
 * The issue set lives in the Workflow's `data` (rebuilt by replaying the
 * transitions) and is saved to the Session with `host.saveIssueSet` whenever it
 * changes, so the API and the Dashboard show it live and it survives a restart.
 */
import { Type } from "typebox";

import type { IssueSet, IssueSetIssue } from "../schema.ts";
import type { ControlToolSpec, Handoff } from "../sessions/control-tools.ts";
import {
  checkNewIssues,
  createIssueCommand,
  EPIC_SLUG_PATTERN,
  epicLabelsFor,
  linkBlockersCommands,
  MAX_EPIC_SUMMARY,
  MAX_EPIC_TITLE,
  newIssueSet,
  recipeSteps,
  renderIssueSet,
} from "./issue-set.ts";
import type { OpeningMessage, WorkflowDefinition } from "./index.ts";

/** The planner Workflow's name. */
export const PLANNER_WORKFLOW = "planner";
/** How many times the reviewer may send an issue set back before the Session fails. */
export const MAX_ISSUE_ROUNDS = 25;

/** Control tool names of the planner Workflow. */
export const BEGIN_ISSUE_SET = "begin_issue_set";
export const ADD_ISSUES = "add_issues";
export const SUBMIT_ISSUE_SET = "submit_issue_set";
export const APPROVE_ISSUE_SET = "approve_issue_set";
export const REQUEST_ISSUE_CHANGES = "request_issue_changes";
export const ISSUES_CREATED = "issues_created";

/** One issue as `add_issues` takes it. */
const NewIssueSchema = Type.Object({
  id: Type.String({
    description: "the issue's id inside the set: letters, digits, dashes and underscores, at most 32 characters (e.g. `i1`)",
  }),
  title: Type.String({ description: "one line: the issue's title on GitHub" }),
  description: Type.String({ description: "what the issue asks for: one tracer-bullet slice of the goal" }),
  acceptanceCriteria: Type.Array(Type.String(), {
    description: "what must be true when the issue is done, one line each (at least one)",
  }),
  labels: Type.Optional(
    Type.Array(Type.String(), {
      description: "the issue's own labels (optional); the epic's labels are added to every issue of the set",
    }),
  ),
  dependsOn: Type.Optional(
    Type.Array(Type.String(), {
      description: "the ids of the issues of this set that block it (optional); they are created before it",
    }),
  ),
});

/** The control tools a planner Session offers, validated by the Workflow. */
export const PLANNER_CONTROL_TOOLS: readonly ControlToolSpec[] = [
  {
    name: BEGIN_ISSUE_SET,
    label: "Begin Issue Set",
    description:
      "Start the issue set for this Session: the epic's short name (a lowercase slug like `m3-github`, which the " +
      `epic's GitHub label is built from), its title and a short summary. It ends your turn: next add the issues ` +
      `with ${ADD_ISSUES} (one or more calls), then finish with ${SUBMIT_ISSUE_SET}. Calling it again while the set ` +
      "is not approved starts the set over at a new version and discards its issues.",
    roles: ["planner"],
    parameters: Type.Object({
      epic: Type.String({
        description: "the epic's short name: lowercase letters, digits and dashes, at most 32 characters (e.g. `m3-github`)",
      }),
      title: Type.String({ description: "one line: what the epic is" }),
      summary: Type.String({ description: "a few lines: what the issue set delivers, in order" }),
    }),
    accepted: `The issue set is started. Add its issues with ${ADD_ISSUES}, then finish with ${SUBMIT_ISSUE_SET}.`,
  },
  {
    name: ADD_ISSUES,
    label: "Add Issues",
    description:
      "Append one or more issues to the set. Call it as many times as you like while the set is being collected, " +
      `then finish with ${SUBMIT_ISSUE_SET}. Every issue is a tracer-bullet slice with concrete acceptance ` +
      "criteria; ids must be unique in the set and a set holds at most 20 issues. Name the issues of this set that " +
      "block an issue with dependsOn — they are created before it and linked as native blocked-by edges. Nothing " +
      "is created on GitHub until the reviewer approves the set.",
    roles: ["planner"],
    parameters: Type.Object({
      issues: Type.Array(NewIssueSchema, { description: "the issues to append, in the order you want them created" }),
    }),
    accepted: `The issues were added to the set. Add more with ${ADD_ISSUES}, or finish with ${SUBMIT_ISSUE_SET}.`,
  },
  {
    name: SUBMIT_ISSUE_SET,
    label: "Submit Issue Set",
    description:
      "Hand the issue set to the reviewer. A set needs at least one issue. The reviewer approves it or asks for " +
      `changes; until it is approved the set stays editable. Nothing is created on GitHub before the approval.`,
    roles: ["planner"],
    parameters: Type.Object({
      note: Type.Optional(Type.String({ description: "anything the reviewer should know about the set (optional)" })),
    }),
    accepted: "The issue set was handed to the reviewer. End your turn and wait for its verdict.",
  },
  {
    name: APPROVE_ISSUE_SET,
    label: "Approve Issue Set",
    description:
      "Approve the issue set: the planner then creates the issues on GitHub, in dependency order, with the epic " +
      "labels and the native blocked-by links. Name the version you approve, so an approval cannot land on a set " +
      "that changed after you read it. It ends your turn.",
    roles: ["reviewer"],
    parameters: Type.Object({
      version: Type.Integer({ description: "the version of the issue set you are approving" }),
      feedback: Type.String({ description: "why the issue set is approved" }),
    }),
    accepted: "Issue set approved. The planner creates the issues on GitHub in dependency order.",
  },
  {
    name: REQUEST_ISSUE_CHANGES,
    label: "Request Issue Changes",
    description:
      "Send the issue set back to the planner with the changes it must make. Use it when the slices, the acceptance " +
      "criteria or the dependency edges are not right yet. Nothing is created on GitHub; the planner revises the " +
      "set as a new version and submits it again.",
    roles: ["reviewer"],
    parameters: Type.Object({
      feedback: Type.String({ description: "what is wrong with the issue set, and why" }),
      required: Type.Array(Type.String(), { description: "the concrete changes the planner must make" }),
    }),
    accepted: "Issue set changes requested. The planner revises the set and submits it again.",
    // A review rejection (ticket 22): the engine counts these for the Session's
    // `maxReviewRejections` limit.
    reviewRejection: true,
  },
  {
    name: ISSUES_CREATED,
    label: "Issues Created",
    description:
      "Report the issues you created on GitHub: one entry per issue of the approved set, with the number GitHub " +
      "gave it (the last segment of the URL `gh issue create` printed). It ends your turn.",
    roles: ["planner"],
    parameters: Type.Object({
      issues: Type.Array(
        Type.Object({
          id: Type.String({ description: "the issue's id inside the set (e.g. `i1`)" }),
          number: Type.Integer({ description: "the issue's number in the repository: `#<number>`" }),
        }),
        { description: "every issue of the approved set, with its new number" },
      ),
      note: Type.Optional(Type.String({ description: "anything the Operator should know (optional)" })),
    }),
    accepted: "The created issues are recorded. End your turn and wait for Final approval.",
  },
];

/** A trimmed string of a handoff's arguments. */
function textOf(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** The `required` list of a review handoff, as a Markdown list; `""` when empty. */
function requiredList(value: unknown): string {
  if (!Array.isArray(value)) return "";
  return value
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter((item) => item !== "")
    .map((item) => `- ${item}`)
    .join("\n");
}

/** How the planner's next visit to `planner_planning` opens. */
type PlanningOpening = "new" | "collecting" | "changes-requested";

/** What a transition carries from one state to the next: rebuilt by replaying the transitions. */
export interface PlannerData {
  /** The issue set as it stands; null until the planner's first `begin_issue_set`. */
  issueSet: IssueSet | null;
  planningOpening: PlanningOpening;
  /** The reviewer's `request_issue_changes` handoff. */
  reviewChanges: Handoff | null;
  /** How many times the reviewer has sent the set back. */
  reviewRounds: number;
  /** How many `begin_issue_set` handoffs were accepted: the set's version counts from it. */
  draftVersions: number;
  /** The version of the set the reviewer approved; null until it does. */
  approvedVersion: number | null;
  /** The `issues_created` handoff: the numbers the issues got on GitHub. */
  creation: Handoff | null;
}

/**
 * The message that starts the issue set: what the Session is for, and the
 * tracer-bullet doctrine every issue of the set follows.
 */
export function issueSetTaskMessage(prompt: string): string {
  return [
    "## Task",
    prompt,
    "",
    "Turn this goal into a set of GitHub issues — the plan the Operator will read on GitHub.",
    "",
    "Read enough of the Sandbox (the repository the goal is about) to ground the issues in what is really there. " +
      "You are read-only: you do not implement anything.",
    "",
    `- Call ${BEGIN_ISSUE_SET} with the epic's short name (a lowercase slug like \`m3-github\`), its title and a ` +
      "summary.",
    `- Add the issues with ${ADD_ISSUES}, one or more per call, as many calls as you need.`,
    `- Finish with ${SUBMIT_ISSUE_SET}. A set needs at least one issue.`,
    "",
    "**One issue is one tracer-bullet slice**: a vertical slice of the goal that can land on its own, in the " +
      "project's own terms, with concrete acceptance criteria a worker can verify. Name the issues of this set " +
      "that block an issue in `dependsOn`; independent issues have none.",
    "",
    "The reviewer approves the set or asks for changes. **Nothing is created on GitHub until the reviewer " +
      "approves it**; then you create the issues in dependency order with `gh`, following the recipe you are " +
      "given with the approval.",
  ].join("\n");
}

/** The message that asks for the next chunk of the issue set. */
export function issueSetCollectingMessage(set: IssueSet): string {
  return [
    "The issue set so far:",
    "",
    renderIssueSet(set),
    "",
    `Add more issues with ${ADD_ISSUES}, or finish with ${SUBMIT_ISSUE_SET}. (${BEGIN_ISSUE_SET} starts the set ` +
      "over at a new version and discards its issues.)",
  ].join("\n");
}

/** The message that sends the issue set back with the reviewer's required changes. */
export function issueSetChangesRequestedMessage(set: IssueSet | null, handoff: Handoff): string {
  const feedback = textOf(handoff.params.feedback);
  const required = requiredList(handoff.params.required);
  return [
    "The reviewer requested changes to your issue set. **Nothing was created on GitHub.**",
    "",
    "## Feedback",
    feedback === "" ? "(no feedback given)" : feedback,
    "",
    "## Required changes",
    required === "" ? "- (none listed)" : required,
    "",
    "## The issue set as it stands",
    set === null ? "(no issue set yet)" : renderIssueSet(set),
    "",
    `Revise it: ${BEGIN_ISSUE_SET} starts the set over at a new version, ${ADD_ISSUES} adds its issues, and ` +
      `${SUBMIT_ISSUE_SET} hands the revised set to the reviewer again.`,
  ].join("\n");
}

/** The message that gives the reviewer the issue set the planner submitted. */
export function reviewerIssueSetMessage(prompt: string, set: IssueSet, round: number): string {
  return [
    "## Task (what the Operator asked for)",
    prompt,
    "",
    `## The issue set (round ${round})`,
    "",
    renderIssueSet(set),
    "",
    "Check that every issue is a slice that can land on its own, that the acceptance criteria are concrete " +
      "enough for a worker who reads only that issue, that the dependency edges are real (and only real: an " +
      "independent issue needs none), and that nothing of the goal is left out.",
    "",
    "**Nothing has been created on GitHub yet.** Decide the set as a control tool, the only tool call in your turn:",
    `- ${APPROVE_ISSUE_SET} with the version you approve and your feedback: the planner creates the issues on ` +
      "GitHub, in dependency order, with the epic labels and the native blocked-by links.",
    `- ${REQUEST_ISSUE_CHANGES} with feedback and the required changes: the planner revises the set as a new ` +
      "version and submits it again.",
  ].join("\n");
}

/**
 * The message that opens the creation phase: the approved set in dependency
 * order, and the exact commands that create it on GitHub.
 *
 * The repository comes from the Sandbox's checkout (`gh repo view`), the
 * labels are made sure of once, and then every issue is created in order —
 * `gh issue create` prints its URL, whose last segment is its number — and
 * linked to the blockers that already exist, whose **issue id** (not number)
 * is what the dependencies API takes.
 */
export function issueCreationMessage(set: IssueSet): string {
  const steps = recipeSteps(set);
  const epicLabels = epicLabelsFor(set.epic);
  const lines: string[] = [
    `The reviewer approved issue set version ${set.version}: ${steps.length} issue(s) for the epic "${set.title}" ` +
      `(\`${epicLabels.join("`, `")}\`).`,
    "",
    "**Nothing has been created on GitHub yet.** Create the issues now, in the order below: every issue comes " +
      "after the issues that block it, so a blocker already exists — with its number — when a dependent is made.",
    "",
    "## The repository",
    "",
    "The Sandbox is the checkout of the repository the issues belong to. Resolve it once, in the same shell, and " +
      "keep it in `$repo`:",
    "",
    "```sh",
    "repo=$(gh repo view --json nameWithOwner --jq .nameWithOwner)   # <owner>/<repo>",
    "```",
    "",
    "## The labels",
    "",
    `Every issue carries the epic labels \`${epicLabels.join("`, `")}\`. Make sure they exist (once):`,
    "",
    "```sh",
    ...epicLabels.map((label) => `gh label create '${label}' --force --repo "$repo"`),
    "```",
    "",
    "## The issues, in creation order",
  ];
  for (const step of steps) {
    lines.push(
      "",
      `### ${step.position} of ${steps.length} — ${step.issue.id}: ${step.issue.title}`,
      "",
      `Labels: ${step.labels.join(", ")}`,
      step.blockers.length === 0
        ? "Blocked by: (nothing)"
        : `Blocked by: ${step.blockers.map((blocker) => `#${blocker.position} ${blocker.issue.id}`).join(", ")} ` +
            "(created above)",
      "",
      "Create it (it prints the new issue's URL — its last segment is the issue's number):",
      "",
      "```sh",
      createIssueCommand(set, step),
      "```",
    );
    if (step.blockers.length > 0) {
      lines.push(
        "",
        "Then link it to each blocker. The dependencies API takes the blocker's **issue id**, which you read from " +
          `the issue its create call made (the number is the last segment of the URL it printed):`,
        "",
        "```sh",
        linkBlockersCommands(step),
        "```",
      );
    }
  }
  lines.push(
    "",
    "## When every issue exists",
    "",
    `Call ${ISSUES_CREATED} with each issue's id and the number GitHub gave it, for example:`,
    "",
    "```json",
    JSON.stringify(
      { issues: steps.map((step) => ({ id: step.issue.id, number: step.position })), note: "(optional)" },
      null,
      2,
    ),
    "```",
    "",
    "The numbers above are only an example of the shape: report the numbers your `gh issue create` calls printed.",
  );
  return lines.join("\n");
}

/** The planner's opening for `planner_planning`. */
function planningMessage(data: PlannerData, prompt: string): OpeningMessage {
  switch (data.planningOpening) {
    case "collecting":
      return { purpose: "issues", text: issueSetCollectingMessage(data.issueSet as IssueSet) };
    case "changes-requested":
      return {
        purpose: "issues",
        text: issueSetChangesRequestedMessage(data.issueSet, data.reviewChanges as Handoff),
      };
    default:
      return { purpose: "issues", text: issueSetTaskMessage(prompt) };
  }
}

/** The state's own check of the issue-set phase's chunks: a reason to refuse, or null. */
function validatePlanning(tool: string, params: Record<string, unknown>, data: PlannerData): string | null {
  const set = data.issueSet;
  if (tool === BEGIN_ISSUE_SET) {
    if (set !== null && (set.status === "approved" || set.status === "created")) {
      return (
        "the issue set is approved: it cannot be started over. Nothing more is added to an approved set; the " +
        `planner creates its issues in the creation phase.`
      );
    }
    const epic = textOf(params.epic);
    if (epic === "") {
      return `${BEGIN_ISSUE_SET} needs the epic's short name: a lowercase slug like \`m3-github\`, which its GitHub label is built from.`;
    }
    if (!EPIC_SLUG_PATTERN.test(epic)) {
      return (
        `${BEGIN_ISSUE_SET} has the epic name ${JSON.stringify(epic)}: it is lowercase letters, digits and dashes, ` +
        "at most 32 characters, starting with a letter or a digit (e.g. `m3-github`)."
      );
    }
    const title = textOf(params.title);
    if (title === "") return `${BEGIN_ISSUE_SET} needs a title: one line saying what the epic is.`;
    if (title.length > MAX_EPIC_TITLE) {
      return `${BEGIN_ISSUE_SET} has a title longer than ${MAX_EPIC_TITLE} characters.`;
    }
    const summary = textOf(params.summary);
    if (summary === "") return `${BEGIN_ISSUE_SET} needs a summary: a few lines saying what the set delivers.`;
    if (summary.length > MAX_EPIC_SUMMARY) {
      return `${BEGIN_ISSUE_SET} has a summary longer than ${MAX_EPIC_SUMMARY} characters.`;
    }
    return null;
  }
  if (tool === ADD_ISSUES) {
    if (set === null) return `there is no issue set yet: call ${BEGIN_ISSUE_SET} before ${ADD_ISSUES}.`;
    if (set.status === "in_review") {
      return "the issue set was submitted and is with the reviewer: you cannot add issues to it until the reviewer answers.";
    }
    if (set.status === "approved" || set.status === "created") {
      return "the issue set is approved: its issues are created in the creation phase, not added here.";
    }
    const checked = checkNewIssues(set, params.issues, ADD_ISSUES);
    return checked.ok ? null : checked.reason;
  }
  // submit_issue_set
  if (set === null) return `there is no issue set yet: call ${BEGIN_ISSUE_SET} before ${SUBMIT_ISSUE_SET}.`;
  if (set.status === "in_review") return "the issue set was already submitted and is with the reviewer.";
  if (set.status === "approved" || set.status === "created") {
    return "the issue set is approved: the reviewer has decided it.";
  }
  if (set.issues.length === 0) {
    return `the issue set has no issues yet: add at least one with ${ADD_ISSUES} before ${SUBMIT_ISSUE_SET}.`;
  }
  return null;
}

/** The state's own check of the reviewer's verdicts on the issue set. */
function validateReview(tool: string, params: Record<string, unknown>, data: PlannerData): string | null {
  const set = data.issueSet;
  if (set === null) return "there is no issue set to review: the planner has not submitted one.";
  if (set.status !== "in_review") {
    return `the issue set is not waiting for your decision (it is ${set.status}).`;
  }
  if (textOf(params.feedback) === "") {
    return `${tool} needs feedback: say why the issue set is approved or what is wrong with it.`;
  }
  if (tool === APPROVE_ISSUE_SET) {
    const version = params.version;
    if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
      return `${APPROVE_ISSUE_SET} needs the version of the issue set you approve (it is version ${set.version}).`;
    }
    if (version !== set.version) {
      return (
        `the issue set is version ${set.version}, and you named version ${version}: approve the version you read, ` +
        `or ask for changes with ${REQUEST_ISSUE_CHANGES}.`
      );
    }
    return null;
  }
  if (requiredList(params.required) === "") {
    return `${REQUEST_ISSUE_CHANGES} needs at least one required change.`;
  }
  return null;
}

/** The state's own check of the creation phase's report. */
function validateCreation(tool: string, params: Record<string, unknown>, data: PlannerData): string | null {
  const set = data.issueSet;
  if (set === null) return "there is no issue set to create.";
  if (set.status !== "approved" || data.approvedVersion !== set.version) {
    return (
      "there is no approved issue set: nothing is created on GitHub until the reviewer approves the version that " +
      "stands."
    );
  }
  const raw = params.issues;
  if (!Array.isArray(raw) || raw.length === 0) {
    return `${tool} needs the number of every issue of the approved set, one entry per issue.`;
  }
  const reported = new Map<string, number>();
  for (let index = 0; index < raw.length; index += 1) {
    const entry: unknown = raw[index];
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      return `${tool}'s entry ${index + 1} is not an object with an id and a number.`;
    }
    const record = entry as Record<string, unknown>;
    const id = textOf(record.id);
    if (id === "") return `${tool}'s entry ${index + 1} has no id: name the issue of the set it is.`;
    if (!set.issues.some((issue) => issue.id === id)) {
      return `there is no issue "${id}" in the issue set: it has ${set.issues.map((issue) => issue.id).join(", ")}.`;
    }
    if (reported.has(id)) return `${tool} names the issue "${id}" twice.`;
    const number = record.number;
    if (typeof number !== "number" || !Number.isInteger(number) || number < 1) {
      return `issue "${id}" has no number: give the number GitHub gave it (the last segment of its URL).`;
    }
    reported.set(id, number);
  }
  for (const issue of set.issues) {
    if (!reported.has(issue.id)) {
      return (
        `${tool} does not name the issue "${issue.id}": report the number of every issue of the approved set ` +
        `(${set.issues.map((candidate) => candidate.id).join(", ")}).`
      );
    }
  }
  return null;
}

/** The numbers an `issues_created` handoff reports, by issue id. */
function createdNumbers(handoff: Handoff): Map<string, number> {
  const numbers = new Map<string, number>();
  const raw = Array.isArray(handoff.params.issues) ? (handoff.params.issues as unknown[]) : [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    const id = textOf(record.id);
    const number = record.number;
    if (id === "" || typeof number !== "number" || !Number.isInteger(number) || number < 1) continue;
    numbers.set(id, number);
  }
  return numbers;
}

/** The message the terminal state logs. */
function completedLog(autoApproveFinal: boolean): string {
  return `completed${autoApproveFinal ? " (Final approval auto-approved by the launch flag)" : ""}`;
}

/**
 * The planner Workflow: its Slots, control tools, states and transitions.
 */
export const PLANNER_DEFINITION: WorkflowDefinition<PlannerData> = {
  name: PLANNER_WORKFLOW,
  title:
    "Planner: the planner turns a goal into a set of GitHub issues (an epic label, native blocked-by edges, " +
    "tracer-bullet slices with acceptance criteria); the reviewer approves the set before anything is created.",
  slots: [
    // The planner reads the repository it plans for and creates the approved
    // issues with `gh`: a read-only view of the Sandbox, so nothing it does can
    // change the Sandbox whatever its Agent definition allows.
    { id: "planner", role: "planner", name: "Planner", overlay: "read-only" },
    { id: "reviewer", role: "reviewer", name: "Reviewer", overlay: "scratch" },
  ],
  controlTools: PLANNER_CONTROL_TOOLS,
  defaultBindings: { planner: { definition: "planner" }, reviewer: { definition: "reviewer" } },
  initialState: "planner_planning",
  initialData: (): PlannerData => ({
    issueSet: null,
    planningOpening: "new",
    reviewChanges: null,
    reviewRounds: 0,
    draftVersions: 0,
    approvedVersion: null,
    creation: null,
  }),
  // The accepted result a notification carries inline: the creation report.
  result: (data) => {
    if (data.creation === null || data.issueSet === null) return null;
    const numbers = createdNumbers(data.creation);
    const issues = data.issueSet.issues.map((issue) => `#${numbers.get(issue.id) ?? "?"} ${issue.title}`);
    const note = textOf(data.creation.params.note);
    return {
      summary: `created ${data.issueSet.issues.length} issue(s) for the epic "${data.issueSet.title}"`,
      report: [
        note === "" ? "" : `${note}\n`,
        ...issues.map((line) => `- ${line}`),
      ]
        .filter((line) => line !== "")
        .join("\n"),
      artifacts: [],
    };
  },
  states: {
    planner_planning: {
      kind: "agent",
      slot: "planner",
      legal: [BEGIN_ISSUE_SET, ADD_ISSUES, SUBMIT_ISSUE_SET],
      opening: ({ data, prompt }) => planningMessage(data, prompt),
      validate: (tool, params, context) => validatePlanning(tool, params, context.data),
      transition: async ({ data, handoff, host }) => {
        if (handoff.tool === BEGIN_ISSUE_SET) {
          data.draftVersions += 1;
          data.issueSet = newIssueSet(
            textOf(handoff.params.epic),
            textOf(handoff.params.title),
            textOf(handoff.params.summary),
            data.draftVersions,
          );
          data.planningOpening = "collecting";
          await host.saveIssueSet(data.issueSet);
          host.log(
            `the planner began issue set version ${data.issueSet.version} for the epic "${data.issueSet.title}" ` +
              `(labels ${epicLabelsFor(data.issueSet.epic).join(", ")})`,
          );
          return "planner_planning";
        }
        if (handoff.tool === ADD_ISSUES) {
          const set = data.issueSet as IssueSet;
          const checked = checkNewIssues(set, handoff.params.issues, ADD_ISSUES);
          if (checked.ok) {
            set.issues = [
              ...set.issues,
              ...checked.issues.map((issue): IssueSetIssue => ({ ...issue, created: null })),
            ];
          }
          data.planningOpening = "collecting";
          await host.saveIssueSet(set);
          host.log(
            `the planner added ${checked.ok ? checked.issues.length : 0} issue(s) to the set ` +
              `(now ${set.issues.length}: ${set.issues.map((issue) => issue.id).join(", ")})`,
          );
          return "planner_planning";
        }
        // submit_issue_set: the set is with the reviewer; nothing is created.
        const set = data.issueSet as IssueSet;
        set.status = "in_review";
        await host.saveIssueSet(set);
        host.log(`the planner submitted the issue set (version ${set.version}, ${set.issues.length} issues)`);
        return "reviewer_issue_review";
      },
    },
    reviewer_issue_review: {
      kind: "agent",
      slot: "reviewer",
      legal: [APPROVE_ISSUE_SET, REQUEST_ISSUE_CHANGES],
      // The issue set is text: the reviewer reads it in a throw-away view
      // discarded with the turn.
      view: () => ({ kind: "scratch", id: "issuereview", label: "issue set review" }),
      opening: ({ data, prompt, visit }) => ({
        purpose: "issue-review",
        text: reviewerIssueSetMessage(prompt, data.issueSet as IssueSet, visit),
      }),
      validate: (tool, params, context) => validateReview(tool, params, context.data),
      transition: async ({ data, handoff, host }) => {
        const set = data.issueSet as IssueSet;
        if (handoff.tool === APPROVE_ISSUE_SET) {
          set.status = "approved";
          data.approvedVersion = set.version;
          await host.saveIssueSet(set);
          host.log(
            `the reviewer approved issue set version ${set.version} ` +
              `(${set.issues.length} issues: ${set.issues.map((issue) => issue.id).join(", ")}); ` +
              "the planner creates them on GitHub, in dependency order",
          );
          return "planner_creating";
        }
        data.reviewRounds += 1;
        // The Workflow's own guard on one review loop, for a Session with no
        // review-rejection limit of its own (ticket 22): a Session that set
        // `maxReviewRejections` is capped by the engine instead.
        if (host.limits.maxReviewRejections === null && data.reviewRounds > MAX_ISSUE_ROUNDS) {
          throw new Error(`the reviewer asked for issue set changes ${MAX_ISSUE_ROUNDS} times; the Session is giving up`);
        }
        set.status = "changes_requested";
        await host.saveIssueSet(set);
        data.reviewChanges = handoff;
        data.planningOpening = "changes-requested";
        host.log(`the reviewer requested changes to the issue set (round ${data.reviewRounds}); nothing was created`);
        return "planner_planning";
      },
    },
    planner_creating: {
      kind: "agent",
      slot: "planner",
      legal: [ISSUES_CREATED],
      opening: ({ data }) => ({ purpose: "issue-creation", text: issueCreationMessage(data.issueSet as IssueSet) }),
      validate: (tool, params, context) => validateCreation(tool, params, context.data),
      transition: async ({ data, handoff, host, autoApproveFinal }) => {
        const set = data.issueSet as IssueSet;
        const numbers = createdNumbers(handoff);
        set.issues = set.issues.map((issue) => ({
          ...issue,
          created: numbers.has(issue.id) ? { number: numbers.get(issue.id) as number } : issue.created,
        }));
        set.status = "created";
        data.creation = handoff;
        await host.saveIssueSet(set);
        host.log(
          `the planner created ${set.issues.length} issue(s) for the epic "${set.title}": ` +
            set.issues.map((issue) => `#${issue.created?.number ?? "?"} ${issue.id}`).join(", "),
        );
        return autoApproveFinal ? "completed" : "awaiting_final_approval";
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
      log: ({ autoApproveFinal }) => completedLog(autoApproveFinal),
    },
    failed: { kind: "terminal", outcome: "failed" },
    aborted: { kind: "terminal", outcome: "aborted" },
  },
};
