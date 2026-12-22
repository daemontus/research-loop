/**
 * The issue-set model of the planner Workflow (ticket 32).
 *
 * An **issue set** is the planner's plan: the GitHub issues a goal becomes,
 * grouped under an epic label, with native blocked-by dependency edges between
 * them. It is the Session's issue set (`Session.issueSet`) and the Workflow's
 * data, rebuilt by replaying the transitions, exactly as the planned one-shot
 * Workflow's Plan is (`src/workflows/plan.ts`).
 *
 * This module is the pure half: the rules an issue and a set must obey
 * (`checkNewIssues`, `dependencyOrder`), the epic label scheme
 * (`epicLabelsFor`) and the renderers — the Markdown the reviewer reads
 * (`renderIssueSet`), the body an issue gets on GitHub (`renderIssueBody`) and
 * the exact `gh` commands the planner runs to create the approved set
 * (`renderCreationRecipe`).
 *
 * **The label scheme.** Every issue of a set carries two labels: `epic` (it is
 * part of an epic) and `epic/<epic>` (which epic). An issue may name labels of
 * its own beside them. No label of an issue is created before the reviewer
 * approved the set.
 *
 * **The dependency edges** are GitHub's native issue dependencies: a dependent
 * issue is linked to its blocker with
 *
 * ```sh
 * gh api "repos/$repo/issues/<dependent number>/dependencies/blocked_by" -X POST -F issue_id=<blocker id>
 * ```
 *
 * where the blocker's `issue_id` is the **global issue id** of an issue that
 * already exists — `gh api "repos/$repo/issues/<blocker number>" --jq .id` —
 * and not its number. That is why the issues are created in dependency order:
 * a blocker is created first, its number is the last segment of the URL
 * `gh issue create` prints, and its id can then be read for the edge.
 */
import type { IssueSet, IssueSetIssue } from "../schema.ts";

/** How many issues one set may hold. */
export const MAX_ISSUES = 20;

/** The label every issue of every set carries. */
export const EPIC_LABEL = "epic";

/** An issue id inside its set: letters, digits, dashes and underscores, at most 32 characters. */
export const ISSUE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

/** The epic's short name: a lowercase slug the epic's own label is built from. */
export const EPIC_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** A label of an issue: what GitHub accepts, one line, at most 50 characters. */
export const ISSUE_LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,49}$/;

/** The bounds of the strings an issue carries. */
export const MAX_ISSUE_TITLE = 200;
export const MAX_ISSUE_DESCRIPTION = 4000;
export const MAX_ISSUE_CRITERION = 300;
export const MAX_ISSUE_CRITERIA = 20;
export const MAX_ISSUE_LABELS = 10;
export const MAX_EPIC_TITLE = 200;
export const MAX_EPIC_SUMMARY = 2000;

/** The labels every issue of a set with this epic carries: `epic` and `epic/<epic>`. */
export function epicLabelsFor(epic: string): string[] {
  return [EPIC_LABEL, `${EPIC_LABEL}/${epic}`];
}

/** The labels one issue of a set gets on GitHub: the epic's first, then its own, deduplicated. */
export function labelsOf(set: IssueSet, issue: IssueSetIssue): string[] {
  const out: string[] = [];
  for (const label of [...epicLabelsFor(set.epic), ...issue.labels]) {
    if (!out.includes(label)) out.push(label);
  }
  return out;
}

/** A fresh issue set (empty) for `begin_issue_set`. */
export function newIssueSet(epic: string, title: string, summary: string, version: number): IssueSet {
  return { version, status: "draft", epic, title, summary, issues: [] };
}

/** A trimmed string of a handoff's arguments. */
function textOf(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** One issue of a set, as the planner submitted it: what `add_issues` takes and `checkNewIssues` reads. */
export interface NewIssue {
  id: string;
  title: string;
  description: string;
  acceptanceCriteria: string[];
  labels: string[];
  dependsOn: string[];
}

/** What checking a chunk of issues came to. */
export type NewIssuesResult = { ok: true; issues: NewIssue[] } | { ok: false; reason: string };

/**
 * Check the issues one `add_issues` call adds to a set: every id is new and
 * unique, every title, description and acceptance criterion is there, the
 * labels look like GitHub labels, every `dependsOn` names an issue of the set
 * (an existing one or one of this chunk), nothing depends on itself, the whole
 * set stays within `MAX_ISSUES` and — the rule that makes creation possible —
 * the issues can still be ordered so that every blocker comes before the
 * issues it blocks.
 *
 * Every refusal is a `Correction:` and changes nothing.
 */
export function checkNewIssues(set: IssueSet, raw: unknown, tool: string): NewIssuesResult {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, reason: `${tool} needs at least one issue in \`issues\`.` };
  }
  const known = new Set(set.issues.map((issue) => issue.id));
  const chunk = new Set<string>();
  const added: NewIssue[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const entry: unknown = raw[index];
    const where = `${tool}'s issue ${index + 1}`;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      return { ok: false, reason: `${where} is not an object with an id, a title, a description and acceptance criteria.` };
    }
    const record = entry as Record<string, unknown>;
    const id = textOf(record.id);
    if (id === "") {
      return { ok: false, reason: `${where} has no id: every issue needs a short id like \`i1\`.` };
    }
    if (!ISSUE_ID_PATTERN.test(id)) {
      return {
        ok: false,
        reason:
          `${where} has the id ${JSON.stringify(id)}: an issue id is letters, digits, dashes and underscores, ` +
          "at most 32 characters, starting with a letter or a digit (e.g. `i1`).",
      };
    }
    if (known.has(id)) {
      return {
        ok: false,
        reason: `the issue set already has an issue with the id "${id}": issue ids must be unique in a set.`,
      };
    }
    if (chunk.has(id)) {
      return { ok: false, reason: `${tool} names the issue id "${id}" twice: issue ids must be unique in a set.` };
    }
    chunk.add(id);
    const title = textOf(record.title);
    if (title === "") return { ok: false, reason: `issue "${id}" has no title: one line saying what the issue is.` };
    if (title.length > MAX_ISSUE_TITLE) {
      return { ok: false, reason: `issue "${id}" has a title longer than ${MAX_ISSUE_TITLE} characters.` };
    }
    const description = textOf(record.description);
    if (description === "") {
      return { ok: false, reason: `issue "${id}" has no description: say what the issue asks for.` };
    }
    if (description.length > MAX_ISSUE_DESCRIPTION) {
      return {
        ok: false,
        reason: `issue "${id}" has a description longer than ${MAX_ISSUE_DESCRIPTION} characters.`,
      };
    }
    const criteria = checkCriteria(id, record.acceptanceCriteria, MAX_ISSUE_CRITERIA);
    if (!criteria.ok) return { ok: false, reason: criteria.reason };
    const labels = checkLabels(id, record.labels);
    if (!labels.ok) return { ok: false, reason: labels.reason };
    const dependsOn = checkDependsOn(id, record.dependsOn);
    if (!dependsOn.ok) return { ok: false, reason: dependsOn.reason };
    added.push({ id, title, description, acceptanceCriteria: criteria.criteria, labels: labels.labels, dependsOn: dependsOn.dependsOn });
  }
  const total = set.issues.length + added.length;
  if (total > MAX_ISSUES) {
    return {
      ok: false,
      reason:
        `an issue set holds at most ${MAX_ISSUES} issues, and this would make it ${total}: split the goal, or ` +
        "leave issues out of this set.",
    };
  }
  const ids = new Set([...known, ...chunk]);
  for (const issue of added) {
    for (const dep of issue.dependsOn) {
      if (dep === issue.id) {
        return { ok: false, reason: `issue "${issue.id}" depends on itself: an issue cannot be blocked by itself.` };
      }
      if (!ids.has(dep)) {
        return {
          ok: false,
          reason:
            `issue "${issue.id}" is blocked by "${dep}", which is not an issue of the set: dependsOn names only ` +
            `issues of this set (${[...ids].join(", ")}).`,
        };
      }
    }
  }
  const order = dependencyOrder([...set.issues, ...added.map(asIssueSetIssue)]);
  if (!order.ok) {
    return {
      ok: false,
      reason: `this would make the issue set impossible to create in dependency order: ${order.reason}`,
    };
  }
  return { ok: true, issues: added };
}

/** A new issue as the set holds it, before it has a number. */
function asIssueSetIssue(issue: NewIssue): IssueSetIssue {
  return { ...issue, created: null };
}

/** Check an issue's acceptance criteria: at least one, none blank, within the bounds. */
function checkCriteria(
  id: string,
  raw: unknown,
  max: number,
): { ok: true; criteria: string[] } | { ok: false; reason: string } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return {
      ok: false,
      reason: `issue "${id}" has no acceptance criteria: give at least one line saying what must be true when it is done.`,
    };
  }
  const criteria: string[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const entry: unknown = raw[index];
    const criterion = textOf(entry);
    if (criterion === "") {
      return { ok: false, reason: `acceptance criterion ${index + 1} of issue "${id}" is empty.` };
    }
    if (criterion.length > MAX_ISSUE_CRITERION) {
      return {
        ok: false,
        reason: `acceptance criterion ${index + 1} of issue "${id}" is longer than ${MAX_ISSUE_CRITERION} characters.`,
      };
    }
    criteria.push(criterion);
  }
  if (criteria.length > max) {
    return { ok: false, reason: `issue "${id}" has more than ${max} acceptance criteria.` };
  }
  return { ok: true, criteria };
}

/** Check an issue's own labels (the epic's are added to every issue). */
function checkLabels(id: string, raw: unknown): { ok: true; labels: string[] } | { ok: false; reason: string } {
  if (raw === undefined) return { ok: true, labels: [] };
  if (!Array.isArray(raw)) return { ok: false, reason: `issue "${id}" has labels that are not a list of strings.` };
  const labels: string[] = [];
  for (const entry of raw as unknown[]) {
    const label = textOf(entry);
    if (label === "") return { ok: false, reason: `issue "${id}" has an empty label.` };
    if (!ISSUE_LABEL_PATTERN.test(label)) {
      return {
        ok: false,
        reason:
          `issue "${id}" has the label ${JSON.stringify(label)}: a label is one line of letters, digits, spaces and ` +
          "`._/-`, at most 50 characters, starting with a letter or a digit.",
      };
    }
    if (!labels.includes(label)) labels.push(label);
  }
  if (labels.length > MAX_ISSUE_LABELS) {
    return { ok: false, reason: `issue "${id}" has more than ${MAX_ISSUE_LABELS} labels of its own.` };
  }
  return { ok: true, labels };
}

/** Check the ids an issue says block it. */
function checkDependsOn(id: string, raw: unknown): { ok: true; dependsOn: string[] } | { ok: false; reason: string } {
  if (raw === undefined) return { ok: true, dependsOn: [] };
  if (!Array.isArray(raw)) {
    return { ok: false, reason: `issue "${id}" has a dependsOn that is not a list of issue ids.` };
  }
  const dependsOn: string[] = [];
  for (const entry of raw as unknown[]) {
    const dep = textOf(entry);
    if (dep === "") return { ok: false, reason: `issue "${id}" has an empty id in its dependsOn.` };
    if (!dependsOn.includes(dep)) dependsOn.push(dep);
  }
  return { ok: true, dependsOn };
}

/** The order the issues of a set are created in, or why there is none. */
export type DependencyOrder = { ok: true; order: IssueSetIssue[] } | { ok: false; reason: string };

/**
 * The issues of a set in **dependency order**: every blocker comes before the
 * issues it blocks. Issues that do not depend on each other keep the order the
 * planner added them in (the first issue that is ready is taken next), so the
 * order is the same on every replay. A set with a cycle has no such order, and
 * the reason names the cycle.
 */
export function dependencyOrder(issues: readonly IssueSetIssue[]): DependencyOrder {
  const byId = new Map(issues.map((issue) => [issue.id, issue]));
  const placed = new Set<string>();
  const pending = [...issues];
  const order: IssueSetIssue[] = [];
  while (pending.length > 0) {
    const index = pending.findIndex((issue) => issue.dependsOn.every((dep) => placed.has(dep)));
    if (index < 0) {
      const cycle = cycleOf(pending, byId);
      return {
        ok: false,
        reason:
          `issues ${pending.map((issue) => `"${issue.id}"`).join(", ")} are blocked by each other ` +
          `(${cycle.join(" is blocked by ")}): a dependency cycle has no order to create the issues in.`,
      };
    }
    const issue = pending.splice(index, 1)[0] as IssueSetIssue;
    placed.add(issue.id);
    order.push(issue);
  }
  return { ok: true, order };
}

/** One cycle among the issues that could not be ordered, as the ids walked. */
function cycleOf(pending: readonly IssueSetIssue[], byId: Map<string, IssueSetIssue>): string[] {
  const waiting = new Set(pending.map((issue) => issue.id));
  const path: string[] = [];
  let current = pending[0] as IssueSetIssue;
  for (;;) {
    path.push(current.id);
    const next = current.dependsOn.find((dep) => waiting.has(dep));
    if (next === undefined) return path;
    const seen = path.indexOf(next);
    if (seen >= 0) return [...path.slice(seen), next];
    const issue = byId.get(next);
    if (issue === undefined) return path;
    current = issue;
  }
}

/** A one-line status word for the issue set, for the reviewer's message and the log. */
export function issueSetStatusLabel(status: IssueSet["status"]): string {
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

/** The ids of the issues that block this one, in the order the planner named them. */
export function blockersOf(issue: IssueSetIssue): string[] {
  return [...issue.dependsOn];
}

/**
 * The issue set as Markdown, for the planner's messages and the reviewer's
 * review. The issues are shown in **dependency order** (every blocker first);
 * a set that cannot be ordered is shown in the order the planner added them.
 */
export function renderIssueSet(set: IssueSet): string {
  const ordered = dependencyOrder(set.issues);
  const listed = ordered.ok ? ordered.order : [...set.issues];
  const lines: string[] = [
    `### Issue set: ${set.title === "" ? "(untitled)" : set.title} — version ${set.version}, ` +
      `${issueSetStatusLabel(set.status)}`,
    `Epic labels: \`${epicLabelsFor(set.epic).join("`, `")}\``,
    "",
    set.summary === "" ? "(no summary yet)" : set.summary,
  ];
  if (listed.length === 0) {
    lines.push("", "No issues yet: the planner is still collecting the set.");
    return lines.join("\n");
  }
  lines.push("", `Issues, in the order they are created (${listed.length}):`);
  for (const issue of listed) {
    lines.push(
      "",
      `#### ${issue.id} — ${issue.title}`,
      `Labels: ${labelsOf(set, issue).join(", ")}`,
      issue.description === "" ? "(no description)" : issue.description,
      "",
      "Acceptance criteria:",
      ...issue.acceptanceCriteria.map((criterion) => `- ${criterion}`),
    );
    const blockers = blockersOf(issue);
    lines.push("", `Blocked by: ${blockers.length === 0 ? "(nothing)" : blockers.join(", ")}`);
    if (issue.created !== null) lines.push(`Created: #${issue.created.number}`);
  }
  return lines.join("\n");
}

/**
 * The Markdown body one issue gets on GitHub: what it asks for, its acceptance
 * criteria as a Markdown checklist, and the epic it belongs to. A dependency is not
 * repeated as a link here — it is the native blocked-by edge the creation
 * recipe adds — but the blockers are named by title so the body reads on its
 * own.
 */
export function renderIssueBody(set: IssueSet, issue: IssueSetIssue): string {
  const lines: string[] = [
    issue.description,
    "",
    "## Acceptance criteria",
    "",
    ...issue.acceptanceCriteria.map((criterion) => `- [ ] ${criterion}`),
  ];
  const blockers = issue.dependsOn
    .map((id) => set.issues.find((candidate) => candidate.id === id))
    .filter((candidate): candidate is IssueSetIssue => candidate !== undefined);
  if (blockers.length > 0) {
    lines.push("", "## Blocked by", "", ...blockers.map((blocker) => `- ${blocker.title}`));
  }
  lines.push("", "---", "", `Epic: \`${epicLabelsFor(set.epic)[1]}\` — ${set.title}`);
  return lines.join("\n");
}

/** A string as a POSIX shell single-quoted word, safe for any content. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** The delimiter of the here-documents the recipe writes an issue's body with. */
export const ISSUE_BODY_DELIMITER = "PAT_A_MAT_ISSUE_BODY";

/** One issue's place in the creation recipe: its position, and the issues it is blocked by. */
export interface RecipeStep {
  /** 1-based position in the creation order. */
  position: number;
  issue: IssueSetIssue;
  /** The labels the issue is created with, the epic's first. */
  labels: string[];
  /** The blockers, each with the position its create call comes at. */
  blockers: Array<{ issue: IssueSetIssue; position: number }>;
}

/** The issues of a set in the order the creation recipe walks them. */
export function recipeSteps(set: IssueSet): RecipeStep[] {
  const ordered = dependencyOrder(set.issues);
  const order = ordered.ok ? ordered.order : [...set.issues];
  const positionOf = new Map(order.map((issue, index) => [issue.id, index + 1]));
  return order.map((issue, index) => ({
    position: index + 1,
    issue,
    labels: labelsOf(set, issue),
    blockers: issue.dependsOn
      .map((id) => set.issues.find((candidate) => candidate.id === id))
      .filter((candidate): candidate is IssueSetIssue => candidate !== undefined)
      .map((blocker) => ({ issue: blocker, position: positionOf.get(blocker.id) as number })),
  }));
}

/**
 * The exact commands that create one issue of an approved set: `gh issue
 * create` prints the new issue's URL, whose last path segment is its number.
 */
export function createIssueCommand(set: IssueSet, step: RecipeStep): string {
  const labels = step.labels.map((label) => `--label ${shellQuote(label)}`).join(" ");
  const body = renderIssueBody(set, step.issue);
  return [
    `gh issue create --repo "$repo" \\`,
    `  --title ${shellQuote(step.issue.title)} ${labels} \\`,
    `  --body-file - <<'${ISSUE_BODY_DELIMITER}'`,
    body,
    ISSUE_BODY_DELIMITER,
  ].join("\n");
}

/**
 * The commands that link one dependent issue to its blockers: the blocker's
 * **issue id** (what GitHub's dependencies API takes, not its number) is read
 * from the issue its create call made.
 */
export function linkBlockersCommands(step: RecipeStep): string {
  const lines: string[] = [];
  for (const blocker of step.blockers) {
    lines.push(
      `blocker=$(gh api "repos/$repo/issues/<number of #${blocker.position} ${blocker.issue.id}>" --jq .id)`,
      `gh api "repos/$repo/issues/<number of #${step.position} ${step.issue.id}>/dependencies/blocked_by" \\`,
      "  -X POST -F issue_id=\"$blocker\"",
    );
  }
  return lines.join("\n");
}
