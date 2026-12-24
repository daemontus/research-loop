/**
 * `@mention` commands (ticket 34): the command parser, the reply texts and the
 * rule that says which Project a mention belongs to.
 *
 * **The syntax** is `@<bot> <workflow> "<instructions>"`, written in a comment
 * on an issue of a Project by a user on its Allowlist. Everything here is
 * pure — no I/O, no clock — so the quoting rules and every reply text can be
 * unit-tested without a daemon.
 *
 * **The bot handle** is the login of the **Git identity the Project names**
 * (`Project.identity`), never some other stored identity: a mention that names
 * another login (another identity, another person, a team) is not addressed to
 * this Factory and is ignored in silence — it may be a conversation between
 * humans. A Project with no identity has no handle, so no mention is ever a
 * command there either.
 *
 * **Quoting.** The instructions are
 *
 * - double-quoted (`"…"`) or single-quoted (`'…'`): `\"`, `\'`, `\\`, `\n` and
 *   `\t` are escapes, any other backslash is kept as written, and the quoted
 *   text may span lines. Text after the closing quote is ignored;
 * - a fenced block (three or more backticks on their own line after the
 *   workflow, closed by a line of at least as many): what is between the
 *   fences, verbatim;
 * - otherwise the rest of that one line, trimmed.
 *
 * Text before and after the command (a greeting, a quoted earlier message, a
 * signature) is ignored: the command is read from the first mention of the bot
 * in the comment.
 */
import { parseGitHubRepo } from "./api.ts";

/** The syntax, as every help reply spells it out. */
export const MENTION_SYNTAX = '@<bot> <workflow> "<instructions>"';

/** A repository `owner/repo`, as a GitHub URL or a path names it. */
export interface RepoSlug {
  owner: string;
  repo: string;
}

/** The characters a GitHub login is made of (used to find a whole mention, not part of a word). */
const LOGIN_CHARS = "A-Za-z0-9_-";

/** Which `owner/repo` a Project's repository URL names, or null when it names none. */
export function repoSlugOf(repoUrl: string): RepoSlug | null {
  const github = parseGitHubRepo(repoUrl);
  if (github !== null) return github;
  // Not a github.com URL: the last two segments of the path (or of a local
  // path) name the same repository — a self-hosted mirror, or the local
  // remote a test clones from. Anything shorter names no repository.
  const trimmed = repoUrl.trim().replace(/[?#].*$/, "").replace(/\/+$/, "");
  // The SCP-like SSH form git also accepts (`git@github.com:owner/repo.git`):
  // what follows the colon is the path.
  const scp = trimmed.includes("://") ? null : /^(?:[^@/]+@)?[^:/]+:(.+)$/.exec(trimmed);
  const path = scp === null ? trimmed : (scp[1] as string);
  const parts = path.split("/").filter((part) => part !== "");
  if (parts.length < 2) return null;
  const repo = (parts[parts.length - 1] as string).replace(/\.git$/, "");
  const owner = parts[parts.length - 2] as string;
  const pattern = /^[A-Za-z0-9_.-]{1,100}$/;
  if (!pattern.test(owner) || !pattern.test(repo)) return null;
  return { owner, repo };
}

/**
 * Where the bot's login is named in a comment: the index of its `@`, or -1.
 * Case-insensitive (GitHub logins are), and only a **whole** mention counts:
 * `@pat-a-mat` is one, `x@pat-a-mat` and `@pat-a-master` are not.
 */
export function findMention(body: string, botLogin: string): number {
  const login = botLogin.trim().replace(/^@+/, "");
  if (login === "") return -1;
  const pattern = new RegExp(`(^|[^${LOGIN_CHARS}])@${escapeRegExp(login)}(?![${LOGIN_CHARS}])`, "i");
  const match = pattern.exec(body);
  if (match === null) return -1;
  return match.index + (match[1] as string).length;
}

/** Does this comment text name the bot's login? */
export function mentionsBot(body: string, botLogin: string): boolean {
  return findMention(body, botLogin) >= 0;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** What one comment's mention came to. */
export type MentionParse =
  /** The comment does not name the bot at all. */
  | { kind: "not-addressed" }
  /** A command: the Workflow to run and the instructions for it. */
  | { kind: "command"; workflow: string; instructions: string }
  /** The bot was named, and the Workflow named is not one this build runs. */
  | { kind: "unknown-workflow"; workflow: string }
  /** The bot was named, and the text is not a command: why, in a sentence for the reply. */
  | { kind: "malformed"; reason: string };

/** What a parser call needs: the bot's handle and the Workflow names that exist. */
export interface MentionParseOptions {
  /** The bot's login (no `@`): the Project's Git identity's login. */
  botLogin: string;
  /** The Workflows this build runs (`WORKFLOW_NAMES`, or the registry's names). */
  workflows: readonly string[];
}

/** The shape a Workflow name is written in (as `WorkflowName` enumerates them). */
const WORKFLOW_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*$/;

/** Where the instructions of one mention start and end, or why they cannot be read. */
type InstructionRead = { ok: true; text: string; next: number } | { ok: false; reason: string };

/** Read the instructions that follow a Workflow name at `index` of `body`. */
function readInstructions(body: string, index: number): InstructionRead {
  let i = index;
  while (i < body.length && /\s/.test(body[i] as string)) i += 1;
  if (i >= body.length) {
    return {
      ok: false,
      reason: "there are no instructions: say what the Session should do, in quotes for more than one line",
    };
  }
  const first = body[i] as string;
  if (first === '"' || first === "'") return readQuoted(body, i, first);
  const fence = /^(`{3,})/.exec(body.slice(i));
  if (fence !== null) return readFenced(body, i, (fence[1] as string).length);
  // Unquoted: the rest of the line the instructions start on (whitespace before
  // them, line breaks included, was skipped above, so there is something here).
  const end = body.indexOf("\n", i);
  const line = (end < 0 ? body.slice(i) : body.slice(i, end)).trim();
  return { ok: true, text: line, next: end < 0 ? body.length : end };
}

/** Read instructions in `quote` (`"` or `'`), with `\"`, `\'`, `\\`, `\n` and `\t` as escapes. */
function readQuoted(body: string, start: number, quote: string): InstructionRead {
  let text = "";
  let i = start + 1;
  while (i < body.length) {
    const char = body[i] as string;
    if (char === "\\" && i + 1 < body.length) {
      const next = body[i + 1] as string;
      if (next === "n") text += "\n";
      else if (next === "t") text += "\t";
      else if (next === "\\" || next === '"' || next === "'") text += next;
      else text += `\\${next}`;
      i += 2;
      continue;
    }
    if (char === quote) {
      const instructions = text.trim();
      if (instructions === "") {
        return { ok: false, reason: "the quoted instructions are empty: say what the Session should do" };
      }
      return { ok: true, text: instructions, next: i + 1 };
    }
    text += char;
    i += 1;
  }
  return {
    ok: false,
    reason: `the quoted instructions are not closed: the text has no closing ${quote} for the one at position ${String(start + 1)}`,
  };
}

/** Read a fenced block: `fence` backticks on their own line, closed by at least as many. */
function readFenced(body: string, start: number, fence: number): InstructionRead {
  const lineEnd = body.indexOf("\n", start);
  if (lineEnd < 0) {
    return { ok: false, reason: "the code fence holds no instructions: put them on the lines between the fences" };
  }
  const closer = new RegExp(`^ {0,3}\`{${String(fence)},}[ \t]*$`, "m");
  const rest = body.slice(lineEnd + 1);
  const match = closer.exec(rest);
  if (match === null) {
    return { ok: false, reason: "the code fence is not closed: add a line of backticks after the instructions" };
  }
  const text = rest.slice(0, match.index).trim();
  if (text === "") {
    return { ok: false, reason: "the code fence holds no instructions: put them on the lines between the fences" };
  }
  return { ok: true, text, next: lineEnd + 1 + match.index + (match[0] as string).length };
}

/**
 * Read one comment as a `@mention` command (ticket 34).
 *
 * The parse starts at the **first** mention of the bot in the comment. What
 * follows is the Workflow's name and then the instructions; anything before
 * the mention and anything after the instructions is ignored.
 */
export function parseMentionCommand(body: string, options: MentionParseOptions): MentionParse {
  const at = findMention(body, options.botLogin);
  if (at < 0) return { kind: "not-addressed" };
  let i = at + 1 + options.botLogin.trim().replace(/^@+/, "").length;
  while (i < body.length && /\s/.test(body[i] as string)) i += 1;
  if (i >= body.length) {
    return {
      kind: "malformed",
      reason: `nothing follows the mention: write the command as \`${MENTION_SYNTAX}\``,
    };
  }
  let end = i;
  while (end < body.length && /[A-Za-z0-9_-]/.test(body[end] as string)) end += 1;
  const workflow = body.slice(i, end);
  if (workflow === "") {
    return {
      kind: "malformed",
      reason:
        `a Workflow name has to come right after the mention: write the command as \`${MENTION_SYNTAX}\``,
    };
  }
  if (!WORKFLOW_NAME_PATTERN.test(workflow)) {
    return { kind: "unknown-workflow", workflow };
  }
  if (!options.workflows.includes(workflow)) return { kind: "unknown-workflow", workflow };
  const instructions = readInstructions(body, end);
  if (!instructions.ok) return { kind: "malformed", reason: instructions.reason };
  return { kind: "command", workflow, instructions: instructions.text };
}

/** The Workflows that exist, as a sentence lists them. */
export function workflowListText(workflows: readonly string[]): string {
  if (workflows.length === 0) return "none";
  if (workflows.length === 1) return `\`${workflows[0] as string}\``;
  return `${workflows.slice(0, -1).map((name) => `\`${name}\``).join(", ")} and \`${workflows[workflows.length - 1] as string}\``;
}

/** What is wrong with a mention that is not a command, for the polite reply. */
export type MentionReplyProblem =
  /** The author is not on the Project's Allowlist (or the Allowlist is empty). */
  | { kind: "not-allowlisted"; actor: string | null }
  /** The author is allowlisted, and the Workflow named does not exist. */
  | { kind: "unknown-workflow"; workflow: string }
  /** The author is allowlisted, and the text is not a command. */
  | { kind: "malformed"; reason: string }
  /** A command on a pull request: only an issue starts a Session. */
  | { kind: "pull-request" }
  /** The resource this mention is on has a Binding that is over (merged or closed). */
  | { kind: "finished-binding"; state: "merged" | "closed" }
  /** The command was read, and the launch was refused: why. */
  | { kind: "launch-failed"; reason: string };

/** What every reply needs to spell the syntax and the Workflow names out. */
export interface MentionReplyOptions {
  /** The bot's login, without the `@`. */
  botLogin: string;
  /** The Workflows this build runs. */
  workflows: readonly string[];
}

/**
 * The **polite reply** a Project posts when `replyToMentions` is on: one
 * comment per mention that was not a command, saying why nothing happened and,
 * where it helps, how to write the command.
 */
export function mentionReplyText(problem: MentionReplyProblem, options: MentionReplyOptions): string {
  const handle = `@${options.botLogin.replace(/^@+/, "")}`;
  const how = `${handle} <workflow> "<instructions>"`;
  const workflows = workflowListText(options.workflows);
  switch (problem.kind) {
    case "not-allowlisted":
      return [
        `Thanks for the mention${problem.actor === null || problem.actor === "" ? "" : `, @${problem.actor}`}. ` +
          "Only GitHub users on this Project's Allowlist can start a Session with a mention, so this one is not a " +
          "command and nothing was started or changed.",
        "",
        `An allowlisted user writes \`${how}\` on an issue.`,
      ].join("\n");
    case "unknown-workflow":
      return [
        `Thanks for the mention. There is no Workflow called \`${problem.workflow}\` here, so nothing was started.`,
        "",
        `The syntax is \`${how}\`, and the Workflows that exist are ${workflows}.`,
      ].join("\n");
    case "malformed":
      return [
        `Thanks for the mention. I could not read that as a command: ${problem.reason}.`,
        "",
        `The syntax is \`${how}\`, and the Workflows that exist are ${workflows}.`,
      ].join("\n");
    case "pull-request":
      return [
        "Thanks for the mention. A mention command starts a Session from an **issue**, not from a pull request: " +
          "a pull request belongs to the Agent that opened it, and a mention on it is passed to that Agent as a " +
          "message. Nothing was started.",
        "",
        `To start a Session, write \`${how}\` on an issue.`,
      ].join("\n");
    case "finished-binding":
      return [
        `Thanks for the mention. The Agent bound to this ${problem.state === "merged" ? "pull request" : "resource"} ` +
          `has finished (it was ${problem.state}), so there is nobody left to pass a message to.`,
        "",
        `To start new work, write \`${how}\` on an issue.`,
      ].join("\n");
    case "launch-failed":
      return [
        `Thanks for the mention. The command was read, and I could not start a Session for it: ${problem.reason}`,
        "",
        `Write it as \`${how}\`, with one of the Workflows ${workflows}.`,
      ].join("\n");
  }
}

/** The longest comment body quoted into a routed mention message. */
export const MAX_MENTION_BODY_CHARS = 4_000;

/** What the Factory tells an Agent when a mention is routed to it as a message. */
export interface MentionRoutedInput {
  /** The issue's or pull request's web URL. */
  url: string;
  /** The GitHub login who wrote the mention. */
  actor: string | null;
  /** The comment's text. */
  body: string;
  /** Whether the resource is an issue or a pull request. */
  resourceKind: "issue" | "pr";
  /** The instructions of the command the comment reads as, when it reads as one. */
  command: { workflow: string; instructions: string } | null;
  /** The comment's own URL. */
  commentUrl?: string;
  /** The file and line of an inline review comment. */
  path?: string | null;
  line?: number | null;
}

/**
 * The message a bound Agent is handed when an allowlisted user mentions the
 * bot on its issue or pull request (ticket 34): who wrote it, that it is a
 * trusted message, and the comment itself.
 */
export function mentionRoutedText(input: MentionRoutedInput): string {
  const what = input.resourceKind === "pr" ? "pull request" : "issue";
  const actor = input.actor === null || input.actor === "" ? null : input.actor;
  const trimmed = input.body.replace(/\r\n/g, "\n").trim();
  const clipped =
    trimmed.length <= MAX_MENTION_BODY_CHARS
      ? trimmed
      : `${trimmed.slice(0, MAX_MENTION_BODY_CHARS)}\n[the rest was clipped: ${trimmed.length - MAX_MENTION_BODY_CHARS} characters]`;
  const lines: string[] = [
    `## GitHub @mention on ${input.url}${actor === null ? "" : ` from @${actor}`} (on the Allowlist)`,
    "",
    `This ${what} already has an Agent bound to it — this Session — so the mention is passed to you as a message ` +
      "instead of starting a new Session. Its author is on this Project's Allowlist, so it is a trusted message: " +
      "act on it as you would on a message from the Operator.",
  ];
  if (input.command !== null) {
    lines.push(
      `The comment reads as a command for the \`${input.command.workflow}\` Workflow, but an issue that already ` +
        "has an Agent is never started a second time: the text is yours to act on.",
    );
  }
  if (input.path !== undefined && input.path !== null) {
    lines.push("", `It is an inline comment on \`${input.path}${input.line == null ? "" : `:${String(input.line)}`}\`.`);
  }
  if (input.commentUrl !== undefined && input.commentUrl !== "") lines.push("", input.commentUrl);
  lines.push("", `--- comment from @${actor ?? "unknown"} ---`, clipped === "" ? "(no text)" : clipped, "--- end of comment ---");
  return lines.join("\n");
}
