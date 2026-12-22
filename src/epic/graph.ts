/**
 * Running an epic (ticket 33): the issue graph an epic run works from.
 *
 * The planner Workflow (ticket 32) puts an epic's issues on GitHub, labelled
 * `epic` and `epic/<slug>`, with GitHub's **native** `blocked_by` dependencies
 * between them. An epic run (the multi-task Workflow launched with an `epic`
 * label) reads exactly those two things through the GitHub API client at
 * launch and turns them into an **`Epic`** — the durable issue graph on the
 * Session (`Session.epic`) that the orchestrator works through and that a
 * restart replays without asking GitHub again.
 *
 * This module is the pure part of that: no HTTP, no store, no Factory. What a
 * blocker that is already **closed** means, what a blocker **outside** the
 * epic means and what a **cycle** means are decided here, once, and written on
 * the graph — so the orchestrator's opening, the `start_issues` check and the
 * Dashboard all read the same answer.
 */
import type { Epic, EpicIssue } from "../schema.ts";
import type { GitHubIssue } from "../github/api.ts";

/** The label every epic's issues carry (ticket 32), beside `epic/<slug>`. */
const EPIC_LABEL = "epic";

/** The prefix of an epic's own label. */
const EPIC_LABEL_PREFIX = `${EPIC_LABEL}/`;

/** The shape of an epic's slug: the same shape an issue set's epic has (`IssueSetEpicSlug`). */
const EPIC_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** What a launch's `epic` string came to: the epic's slug and label, or why it is not one. */
export type EpicLabelParse = { ok: true; slug: string; label: string } | { ok: false; reason: string };

/**
 * Read the `epic` of a launch: the epic's **slug** (`m3-github`) or its whole
 * GitHub label (`epic/m3-github`). Anything else — an empty string, a label
 * with a path separator or capitals — is a reason for the caller's `400`.
 */
export function parseEpicLabel(input: string): EpicLabelParse {
  const text = input.trim();
  if (text === "") {
    return { ok: false, reason: "`epic` is empty: give the epic's slug (e.g. `m3-github`) or its label `epic/<slug>`." };
  }
  if (text.length > 64) return { ok: false, reason: "`epic` is longer than 64 characters: it is a slug or `epic/<slug>`." };
  const slug = text.startsWith(EPIC_LABEL_PREFIX) ? text.slice(EPIC_LABEL_PREFIX.length) : text;
  if (!EPIC_SLUG_PATTERN.test(slug)) {
    return {
      ok: false,
      reason:
        `\`epic\` is not an epic's name: give its slug or its label \`epic/<slug>\`, where the slug is lowercase ` +
        "letters, digits and dashes (`m3-github`). It was " + JSON.stringify(input) + ".",
    };
  }
  return { ok: true, slug, label: `${EPIC_LABEL_PREFIX}${slug}` };
}

/** The label an epic's issues carry, from its slug. */
export function epicLabelOf(slug: string): string {
  return `${EPIC_LABEL_PREFIX}${slug}`;
}

/**
 * What one GitHub issue's `blocked_by` list means for an epic run:
 *
 * - a blocker that is **closed** is satisfied (the main the epic branches from
 *   holds its work): it is dropped;
 * - a blocker that is open and one of the epic's own issues is a dependency of
 *   the run: its pull request has to be merged before the issue may start;
 * - a blocker that is open and **not** part of the epic cannot be satisfied by
 *   this run at all: it is listed in `externalBlockers`.
 */
function blockersOf(
  number: number,
  blockers: readonly GitHubIssue[],
  epicNumbers: ReadonlySet<number>,
): { blockedBy: number[]; externalBlockers: number[] } {
  const blockedBy = new Set<number>();
  const externalBlockers = new Set<number>();
  for (const blocker of blockers) {
    if (blocker.number === number) {
      // An issue that blocks itself: it is part of the epic (or not), and it is
      // a cycle of one. Kept as a dependency so the cycle detection sees it.
      if (epicNumbers.has(blocker.number)) blockedBy.add(blocker.number);
      else externalBlockers.add(blocker.number);
      continue;
    }
    if (blocker.state === "closed") continue;
    if (epicNumbers.has(blocker.number)) blockedBy.add(blocker.number);
    else externalBlockers.add(blocker.number);
  }
  return { blockedBy: [...blockedBy].sort((a, b) => a - b), externalBlockers: [...externalBlockers].sort((a, b) => a - b) };
}

/**
 * Build the epic graph from what the GitHub API answered: the epic's open
 * issues (all labelled `epic/<slug>`, state open) and, for each of them, the
 * issues that block it.
 *
 * `inCycle` is true for an issue that can never start because of a dependency
 * cycle: it sits in one, or it waits (directly or through other issues) on one.
 * A cycle is a data problem on the tracker (the planner refuses to create one);
 * an epic run does not fail because of it — it reports the issues it can never
 * start.
 */
export function buildEpic(
  slug: string,
  repository: { owner: string; repo: string },
  issues: readonly GitHubIssue[],
  blockers: ReadonlyMap<number, readonly GitHubIssue[]>,
): Epic {
  const epicNumbers = new Set(issues.map((issue) => issue.number));
  const base = issues.map((issue) => {
    const { blockedBy, externalBlockers } = blockersOf(issue.number, blockers.get(issue.number) ?? [], epicNumbers);
    return {
      number: issue.number,
      title: issue.title,
      url: issue.url,
      author: issue.author,
      labels: [...issue.labels],
      body: issue.body,
      blockedBy,
      externalBlockers,
    };
  });
  const edges = new Map(base.map((issue) => [issue.number, issue.blockedBy]));
  const stuck = new Set<number>();
  for (const issue of base) {
    if (reachesCycle(issue.number, edges)) stuck.add(issue.number);
  }
  const out: EpicIssue[] = base.map((issue) => ({ ...issue, inCycle: stuck.has(issue.number) }));
  return { slug, label: epicLabelOf(slug), owner: repository.owner, repo: repository.repo, issues: out };
}

/**
 * Does this issue wait on a cycle? True when it sits in one (it can reach
 * itself along `blockedBy` edges) or when every chain of blockers from it ends
 * in one — in both cases no Subagent of this epic can ever start it.
 */
function reachesCycle(start: number, edges: ReadonlyMap<number, readonly number[]>): boolean {
  // Walk the blockers of `start`; an issue that can still be started is one
  // with an empty blocker list (or one whose blockers are all startable).
  // A depth-first walk finds a cycle by revisiting an issue on the current path.
  const onPath = new Set<number>();
  const done = new Map<number, boolean>();
  const visit = (number: number): boolean => {
    const known = done.get(number);
    if (known !== undefined) return known;
    if (onPath.has(number)) return true;
    onPath.add(number);
    const next = edges.get(number) ?? [];
    let stuck = false;
    if (next.length > 0) {
      // An issue can start only when *every* blocker can: one blocker that can
      // never start makes the issue unstartable too.
      for (const blocker of next) {
        if (visit(blocker)) {
          stuck = true;
          break;
        }
      }
    }
    onPath.delete(number);
    done.set(number, stuck);
    return stuck;
  };
  return visit(start);
}

/** One issue of an epic, by number, or null when the epic has no such issue. */
export function epicIssueOf(epic: Epic, number: number): EpicIssue | null {
  return epic.issues.find((issue) => issue.number === number) ?? null;
}

/**
 * The epic's issues in **waves**: the first wave is every issue that can start
 * now (no blockers of this epic), each later wave is the issues whose blockers
 * are all in earlier waves. Issues that can never start (a cycle, or an
 * external blocker) are in no wave. The order inside a wave is GitHub's.
 */
export function epicWaves(epic: Epic): EpicIssue[][] {
  const unstartable = new Set(epic.issues.filter(canNeverStart).map((issue) => issue.number));
  const placed = new Set<number>(unstartable);
  const waves: EpicIssue[][] = [];
  for (;;) {
    const wave = epic.issues.filter(
      (issue) => !placed.has(issue.number) && issue.blockedBy.every((blocker) => placed.has(blocker)),
    );
    if (wave.length === 0) break;
    for (const issue of wave) placed.add(issue.number);
    waves.push(wave);
  }
  return waves;
}

/** True when nothing this epic run does can ever start the issue. */
export function canNeverStart(issue: EpicIssue): boolean {
  return issue.inCycle || issue.externalBlockers.length > 0;
}
