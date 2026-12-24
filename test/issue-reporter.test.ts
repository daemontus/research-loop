/**
 * What the Factory writes on a Session's issue (`src/github/issue-reporter.ts`): the
 * texts, and how a lost answer or a refusal of GitHub is met. No network, no Container.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { GitHubApiError } from "../src/github/api.ts";
import {
  IssueReporter,
  type IssueReporterHost,
  type StatusCommentInput,
  questionCommentText,
  statusCommentText,
  statusLine,
} from "../src/github/issue-reporter.ts";
import { parseApproach, parseQuestion } from "../src/sessions/ask.ts";
import { waitFor } from "./helpers/daemon.ts";

const STATUS: StatusCommentInput = {
  sessionId: "ses_1",
  workflow: "one-shot",
  status: "worker_working",
  paused: false,
  approach: null,
  changesRequested: false,
  questionUrl: null,
  pr: null,
};
const PR = "https://github.com/example/project/pull/3";

test("the status line says where the Session stands, the most pressing thing first", () => {
  const line = (change: Partial<StatusCommentInput>): string => statusLine({ ...STATUS, ...change });
  assert.equal(line({}), "Working on it.");
  assert.match(line({ changesRequested: true }), /changes the reviewer asked for/);
  assert.match(line({ status: "reviewer_task_review" }), /being reviewed/);
  assert.match(line({ status: "issue_pull_request" }), /pull request is being opened/);
  assert.match(line({ status: "issue_pull_request", pr: { url: PR, state: "open" } }), /pull\/3 is open/);
  assert.match(line({ questionUrl: "", paused: true }), /Waiting for an answer\*\* to a question/);
  assert.match(line({ status: "completed", pr: { url: PR, state: "merged" } }), /pull\/3 was merged/);
  assert.match(line({ status: "failed", questionUrl: "x" }), /Stopped by an error/);
  assert.doesNotMatch(statusCommentText({ ...STATUS, status: "aborted" }), /kept up to date/);
});

test("an Agent's text mentions nobody and cannot hide the rest of a comment", () => {
  const text = questionCommentText({
    id: "qst_1",
    sessionId: "ses_1",
    slot: "worker",
    problem: "@octocat broke it <!-- and",
    tried: "t",
    options: [],
    question: "q?",
    askedAt: "2026-01-01T00:00:00.000Z",
    commentId: null,
  });
  assert.doesNotMatch(text, /@octocat/);
  assert.equal(text.split("<!--").length, 2, "only the marker is a comment");
});

test("a question needs its parts, and long ones are cut", () => {
  assert.equal(parseQuestion({ problem: " ", tried: "t", question: "q" }).ok, false);
  const parsed = parseQuestion({ problem: "p".repeat(9_000), tried: "t", question: "q", options: ["a", " ", 3] });
  assert.ok(parsed.ok);
  assert.ok(parsed.value.problem.length < 4_100);
  assert.deepEqual(parsed.value.options, ["a"]);
  assert.equal(parseApproach({ understanding: "u", approach: "a" }).ok, false);
});

/** A reporter over one Session on an issue, with the calls it makes on GitHub. */
function reporterWith(github: Record<string, (...args: never[]) => Promise<unknown>>) {
  const report = { approach: null, changesRequested: false, commentId: null as number | null, commentText: null as string | null };
  const session = {
    id: "ses_1",
    workflow: "one-shot",
    status: "worker_working",
    paused: false,
    identity: "bot",
    issue: { owner: "example", repo: "project", number: 12, url: "https://github.com/example/project/issues/12" },
  };
  const logs: string[] = [];
  const reporter = new IssueReporter(
    {
      store: {
        getSession: () => session,
        openQuestions: () => [],
        listBindings: () => [],
        sessionReport: () => ({ ...report }),
        setSessionReportComment: (_id: string, commentId: number, commentText: string) => {
          Object.assign(report, { commentId, commentText });
        },
      },
      github,
      identities: { resolve: () => ({ login: "bot", token: "t" }) },
      secrets: { redactAll: (text: string) => text },
      reports: () => true,
      log: (line: string) => logs.push(line),
    } as unknown as IssueReporterHost,
    { settleMs: 1 },
  );
  return { reporter, report, session, logs };
}

test("a comment whose id was lost is found by its marker and edited, not posted again", async (t) => {
  const edited: number[] = [];
  const { reporter, report } = reporterWith({
    listIssueComments: async () => [
      { id: 6, author: "stranger", body: "<!-- pat-a-mat:status:ses_1 --> fake" },
      { id: 7, author: "Bot", body: "<!-- pat-a-mat:status:ses_1 -->\nold" },
    ],
    createIssueComment: async () => assert.fail("nothing new is posted"),
    updateIssueComment: async (_owner: never, _repo: never, id: never) => {
      edited.push(id);
    },
  });
  t.after(() => reporter.close());
  reporter.changed("ses_1");
  await waitFor("the edit", async () => (report.commentId === 7 ? true : null), { timeoutMs: 5_000, intervalMs: 5 });
  assert.deepEqual(edited, [7]);
});

test("a refusal for good is not repeated until the text changes; a passing error is tried again later", async (t) => {
  let status = 403;
  let posts = 0;
  const { reporter, session, logs } = reporterWith({
    listIssueComments: async () => [],
    createIssueComment: async () => {
      posts += 1;
      throw new GitHubApiError(status, "no", "");
    },
  });
  t.after(() => reporter.close());
  const change = async (expected: number): Promise<void> => {
    reporter.changed("ses_1");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(posts, expected);
  };
  await change(1);
  await change(1);
  session.status = "reviewer_reviewing";
  status = 502;
  await change(2);
  assert.match(logs.at(-1) ?? "", /tried again in 30 s/);
  await change(2);
});
