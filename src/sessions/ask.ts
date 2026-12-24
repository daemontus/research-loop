/**
 * How a worker or a reviewer talks to the people behind a task.
 *
 * `ask` is a `wait` that also asks: the Agent says what is in the way, its
 * question is recorded, shown in the needs-you inbox and posted on the Session's
 * issue, and the Agent waits until somebody answers. It is the way out of a task
 * that cannot be done as it was asked: without one an Agent can only go on.
 *
 * `share_approach` says how the worker understood the task and how it will go
 * about it, before it changes anything. The Factory puts that into the Session's
 * status comment, where a wrong direction shows early. It does not end the turn.
 *
 * This module is the pure part: the tools, their arguments and the texts.
 */
import { Type } from "typebox";

import type { Approach } from "../schema.ts";
import type { ControlToolSpec } from "./control-tools.ts";
import type { WaitRequest } from "./wait.ts";

export const ASK_TOOL_NAME = "ask";
export const SHARE_APPROACH_TOOL_NAME = "share_approach";

/** The longest text of one field: these are read by people, on GitHub. */
export const MAX_FIELD_CHARS = 4_000;
const MAX_OPTIONS = 6;

/** What waits for the answer. Any message ends a wait, so this only says what is expected. */
export const ANSWER_WAIT: Readonly<WaitRequest> = { kinds: ["human_message", "github_comment"], timeoutMs: null };

/** What one `ask` call says. */
export interface QuestionText {
  problem: string;
  tried: string;
  options: string[];
  question: string;
}

type Parsed<T> = { ok: true; value: T } | { ok: false; reason: string };

function clip(text: string): string {
  return text.length <= MAX_FIELD_CHARS ? text : `${text.slice(0, MAX_FIELD_CHARS)} […]`;
}

/** The named fields as trimmed texts, or why one of them is missing. */
function fieldsOf<K extends string>(params: Record<string, unknown>, names: readonly K[]): Parsed<Record<K, string>> {
  const out = {} as Record<K, string>;
  for (const name of names) {
    const raw = params[name];
    if (typeof raw !== "string" || raw.trim() === "") return { ok: false, reason: `\`${name}\` must not be empty.` };
    out[name] = clip(raw.trim());
  }
  return { ok: true, value: out };
}

export function parseQuestion(params: Record<string, unknown>): Parsed<QuestionText> {
  const fields = fieldsOf(params, ["problem", "tried", "question"]);
  if (!fields.ok) return fields;
  const raw = Array.isArray(params.options) ? params.options : [];
  const options = raw
    .filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
    .slice(0, MAX_OPTIONS)
    .map((entry) => clip(entry.trim()));
  return { ok: true, value: { ...fields.value, options } };
}

export function parseApproach(params: Record<string, unknown>): Parsed<Approach> {
  return fieldsOf(params, ["understanding", "approach", "verification"]);
}

/** The tool result of an accepted `ask`. The turn ends with it. */
export function askedText(onIssue: boolean): string {
  return (
    `Your question was passed on: it is in the Dashboard${onIssue ? " and is posted on the issue for you" : ""}. Your ` +
    "turn ends here, and you use no tokens while you wait. The answer wakes you as a message."
  );
}

/** What is added to a message that woke an Agent and is not the answer it waits for. */
export const STILL_OPEN_NOTE =
  "The question you asked is still open. If this message does not answer it, deal with the message as far as you can, " +
  'then call `wait { "for": ["human_message", "github_comment"] }` again. Do not ask twice, and do not guess the answer.';

/** Asking is legal in every state, like `wait`. */
export function askControlTool(): ControlToolSpec {
  return {
    name: ASK_TOOL_NAME,
    label: "Ask",
    description:
      "Say that you are blocked, and wait for a person to answer. Use it when the task cannot be done as it was " +
      "asked, rests on something that is not true, or needs a decision, a fact or an access only a person can give. " +
      "The question is shown in the Dashboard and posted on the Session's GitHub issue when it has one, so do not " +
      "post it yourself. You keep all your work, and the answer wakes you. Do not use it for what you can find out " +
      "or sensibly decide yourself. It must be the only tool call in its turn.",
    roles: ["worker", "reviewer"],
    parameters: Type.Object({
      problem: Type.String({ minLength: 1, description: "What is in the way, with the evidence: what you saw, and where." }),
      tried: Type.String({ minLength: 1, description: "What you checked or tried, and what came of it." }),
      options: Type.Optional(
        Type.Array(Type.String(), {
          maxItems: MAX_OPTIONS,
          description: "The ways forward you see, one per entry, the one you recommend first.",
        }),
      ),
      question: Type.String({ minLength: 1, description: "The one thing you need to know, as a question a person can answer in a line." }),
    }),
    accepted: askedText(false),
    sleep: true,
    alwaysLegal: true,
  };
}

/** Offered only in a run that has a GitHub issue: that is where the approach is shown. */
export function shareApproachControlTool(): ControlToolSpec {
  return {
    name: SHARE_APPROACH_TOOL_NAME,
    label: "Share Approach",
    description:
      "Tell the people who follow the issue how you understand the task and what you are going to do. Call it once " +
      "you have checked that the task can be done and before your first change; call it again when your approach " +
      "changes in an important way. The Factory shows it in its status comment on the issue. Nobody has to approve " +
      "it: your turn goes on. It must be the only tool call in its turn.",
    roles: ["worker"],
    parameters: Type.Object({
      understanding: Type.String({ minLength: 1, description: "The task in your own words: what will be different when it is done." }),
      approach: Type.String({ minLength: 1, description: "What you are going to change, and where. A few lines." }),
      verification: Type.String({ minLength: 1, description: "How you will show that the result does what was asked." }),
    }),
    accepted: "Your approach is shown on the issue. Go on with the work.",
    subscribe: true,
    alwaysLegal: true,
    needs: "issue",
  };
}

/** The system-prompt section for an Agent that is offered `ask`. */
export function blockedSection(options: { reviewer: boolean; approach: boolean }): string {
  const lines = ["## When something is in the way", ""];
  if (options.reviewer) {
    lines.push(
      "Some tasks cannot be done as they were asked. When the work fails for that reason and not for the worker's, " +
        `sending it back again changes nothing: call \`${ASK_TOOL_NAME}\`. When the answer changes what is asked for, ` +
        "repeat it in your required changes: the worker has not seen it.",
    );
  } else {
    lines.push(
      "Before you change anything, check that the task makes sense and can be done: what it names exists, the " +
        "problem it describes is really there, and nothing in it contradicts itself or the repository.",
    );
    if (options.approach) {
      lines.push(
        `Then call \`${SHARE_APPROACH_TOOL_NAME}\` once, before your first change, so that the people who asked can see ` +
          "early when you are going the wrong way.",
      );
    }
    lines.push(
      `When the task turns out to be impossible, or rests on something that is not true, stop and call \`${ASK_TOOL_NAME}\` — ` +
        "at the start or at any later point. Do not solve a different problem instead, do not weaken a requirement in " +
        "silence, and never hand over work that only looks finished.",
    );
  }
  lines.push(
    "Ask only what a person has to answer: find out yourself what you can, and settle small choices yourself and " +
      "name them in your report. Ask one question at a time, with what you tried and the options you see.",
  );
  return lines.join("\n");
}
