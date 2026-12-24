/**
 * What a notification says (ticket 15): its one-line title, its inbox text,
 * the email's subject and the email's plain-text body.
 *
 * Two rules hold for every string built here:
 *
 * 1. **No header injection.** A Session's title comes from its prompt, which
 *    the Operator wrote and an Agent may have added to: a subject is one line
 *    with every control character (CR, LF, NUL, …) removed and its whitespace
 *    squashed, and an email address must be a plain address — nothing with a
 *    comma, an angle bracket or a newline in it ever reaches a `To:` header.
 * 2. **The summary and the result travel inline.** Recipients may not be able
 *    to reach the Dashboard (SPEC, Notifications), so an email carries the
 *    Session's summary (its title, status, outcome, usage) and the worker's
 *    accepted result — its summary line, its report and its artifacts — inside
 *    a documented size bound.
 *
 * Every string is also passed through the Secret redactor by the caller
 * (`Factory` redacts with `SecretsService.redactAll`), so no Secret value can
 * reach a subject, a body or a stored notification.
 */
import {
  OWNER_ONLY_NOTIFICATION_KINDS,
  type InboxItem,
  type NotificationKind,
  type OwnerNotice,
  type Question,
  type Session,
  type TranscriptEntry,
} from "../schema.ts";
import { scanTranscript } from "../transcripts/transcript.ts";
import { pauseAdvice, pauseWhy } from "./pause-text.ts";

/** The prefix every notification email's subject starts with. */
export const SUBJECT_PREFIX = "[pat-a-mat]";

/** Longest subject line, in characters, after sanitising. */
export const MAX_SUBJECT_LENGTH = 200;
/** Longest notification title, in characters. */
export const MAX_TITLE_LENGTH = 200;
/** Longest accepted-result summary line kept, in characters. */
export const MAX_RESULT_SUMMARY_LENGTH = 400;
/**
 * How many characters of the worker's accepted report travel inline in the
 * email. Longer reports are cut here and the cut is marked, so an email stays
 * a notification and not a copy of the transcript.
 */
export const MAX_RESULT_REPORT_LENGTH = 4000;
/** How many artifact paths are listed inline. */
export const MAX_ARTIFACTS = 20;
/** How many pull request links an email lists inline (ticket 31). */
export const MAX_PR_LINKS = 20;
/** Longest pull request link kept, in characters. */
export const MAX_PR_LINK_LENGTH = 300;
/** Longest artifact path kept, in characters. */
export const MAX_ARTIFACT_LENGTH = 200;

/**
 * A plain email address: `local@domain.tld`, ASCII only. The local part allows
 * the characters RFC 5322 leaves unquoted; the domain is dot-separated labels.
 * It cannot hold a comma, a semicolon, an angle bracket, whitespace or a
 * control character, so an address that passes can go into a `To:` header as
 * it is.
 */
export const EMAIL_PATTERN =
  /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,24}$/;

/** Longest email address accepted, in characters. */
export const MAX_EMAIL_LENGTH = 320;
/** Most recipients one Session may name. */
export const MAX_RECIPIENTS = 20;

/** Why a string cannot be an email recipient, or null when it can. */
export function emailAddressProblem(value: unknown, field = "recipient"): string | null {
  if (typeof value !== "string") return `${field} must be a string`;
  if (value.length === 0) return `${field} must not be empty`;
  if (value.length > MAX_EMAIL_LENGTH) return `${field} must be at most ${MAX_EMAIL_LENGTH} characters`;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return `${field} must not contain control characters`;
  if (!EMAIL_PATTERN.test(value)) {
    return (
      `${field} ${JSON.stringify(value)} is not a plain email address: it must look like name@example.com ` +
      "(no display name, no commas, no angle brackets)"
    );
  }
  return null;
}

/**
 * One sanitised line: every control character (including CR and LF) is dropped,
 * runs of whitespace collapse to one space, and the result is at most `max`
 * characters. A subject or a title built from a Session's prompt goes through
 * this, so nothing an Agent wrote can start a new header.
 */
export function oneLine(text: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, Math.max(0, max - 1))}…`;
}

/** Cut `text` to `max` characters, marking the cut. Newlines are kept. */
export function clipText(text: string, max: number): string {
  const trimmed = text.replace(/\r\n/g, "\n").trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, Math.max(0, max - 1))}…`;
}

/** The worker's accepted result: what `submit_result` handed to the reviewer. */
export interface AcceptedResult {
  summary: string;
  report: string;
  artifacts: string[];
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

/**
 * The accepted result a `submit_result` control call's arguments hold. The
 * control tool declares `summary`, `report` and `artifacts`; anything else in
 * the turn is ignored, so a malformed call cannot smuggle a transcript in.
 */
export function resultFromHandoff(params: Record<string, unknown>): AcceptedResult {
  const artifacts = Array.isArray(params.artifacts)
    ? params.artifacts
        .filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
        .slice(0, MAX_ARTIFACTS)
        .map((entry) => clipText(entry, MAX_ARTIFACT_LENGTH))
    : [];
  return {
    summary: clipText(stringOr(params.summary, "(no summary given)"), MAX_RESULT_SUMMARY_LENGTH),
    report: clipText(stringOr(params.report, "(no report given)"), MAX_RESULT_REPORT_LENGTH),
    artifacts,
  };
}

/**
 * The control tools that carry a Session's accepted result: `submit_result`
 * for the one-shot, `complete_task` for the planned one-shot (ticket 19),
 * whose accepted result is the last task the reviewer approved, and
 * `finish_issue` for the epic-issue Workflow (ticket 33), whose result is the
 * worker's hand-back once its pull request was merged or closed.
 */
const ACCEPTED_RESULT_TOOLS: readonly string[] = ["submit_result", "complete_task", "finish_issue"];

/**
 * The worker's accepted result, read back from its transcript. This is the
 * fallback for a transition the Factory did not watch happen in this process
 * (a Final approval given to a Session whose run is gone, a Session recovered
 * straight into `awaiting_final_approval`): the last `submit_result` or
 * `complete_task` tool call of the `worker` Slot's transcript. Returns null
 * when there is none, when the transcript cannot be read, or when the call
 * carried no usable text.
 */
export function acceptedResultFromTranscript(file: string): AcceptedResult | null {
  let entries: TranscriptEntry[];
  try {
    entries = scanTranscript(file).entries;
  } catch {
    return null;
  }
  // A control tool call the Workflow refused got a `Correction:` result: it is
  // not a submission, and the worker's next call is the one that counts.
  const refused = new Set<string>();
  for (const entry of entries) {
    if (entry.role !== "toolResult") continue;
    const message = entry.message as { toolCallId?: unknown; isError?: unknown };
    if (message.isError === true && typeof message.toolCallId === "string") refused.add(message.toolCallId);
  }
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index] as TranscriptEntry;
    const message = entry.message as { content?: unknown };
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content as Array<{ type?: string; name?: string; id?: unknown; arguments?: unknown }>) {
      if (block.type !== "toolCall" || block.name === undefined) continue;
      if (!ACCEPTED_RESULT_TOOLS.includes(block.name)) continue;
      if (typeof block.id === "string" && refused.has(block.id)) continue;
      const args = block.arguments;
      if (typeof args !== "object" || args === null) continue;
      return resultFromHandoff(args as Record<string, unknown>);
    }
  }
  return null;
}

/** What a notification is about, as the text builders need it. */
export interface NotificationSubject {
  kind: NotificationKind;
  /** The Session's title (the first line of its prompt, squashed), when there is one. */
  title?: string;
  sessionId?: string | null;
  /** The Session's status when the notification was raised. */
  status?: string;
  model?: string | null;
  environment?: string | null;
  /** The worker's accepted result, when there is one. */
  result?: AcceptedResult | null;
  /** Why the Session failed or was blocked. */
  reason?: string | null;
  /**
   * A caller's own wording of a block (ticket 22), e.g. the tokens used and the
   * budget they reached: the email's "Why it is blocked" section shows it
   * instead of the bare pause reason.
   */
  detail?: string | null;
  /** The Session's usage totals, when there is one. */
  usage?: Session["usage"] | null;
  /** When the Session was launched (ISO). */
  createdAt?: string | null;
  /** The disk guard's numbers (owner-only notices). */
  freeBytes?: number | null;
  thresholdBytes?: number | null;
  /**
   * The pull request URLs the Session's Agents were bound to (ticket 31): the
   * SPEC's "PR links" in a notification email, so a recipient who cannot reach
   * the Dashboard can open the pull request the email is about.
   */
  prLinks?: readonly string[];
}

/** "12.3 GB", "512 MB", "0 B" — a byte count for a notification's text. */
export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "kB", "MB", "GB", "TB", "PB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return unit === 0 ? `${value} B` : `${value.toFixed(1)} ${units[unit] as string}`;
}

/** The Session's status as a person reads it: `awaiting_final_approval` → `awaiting final approval`. */
export function statusText(status: string): string {
  return status.replace(/_/g, " ");
}

/** The words a notification's title and subject use for its kind. */
export function kindLabel(kind: NotificationKind): string {
  switch (kind) {
    case "final_approval_needed":
      return "Final approval needed";
    case "session_blocked":
      return "Session blocked";
    case "session_finished":
      return "Session finished";
    case "session_failed":
      return "Session failed";
    case "disk_guard":
      return "Free disk space is below the threshold";
    case "crash":
      return "The Factory stopped unexpectedly";
    case "github_access":
      return "GitHub refuses a Git identity";
    case "question_asked":
      return "An Agent needs an answer";
    case "pr_ready":
      return "Pull request ready for review";
    default:
      return "Notification";
  }
}

/** One line naming the Session a notification is about. */
export function sessionLabel(subject: NotificationSubject): string {
  const title = oneLine(subject.title ?? "", 120);
  return title === "" ? "(no title)" : title;
}

/**
 * A notification's **title**: one line, at most 200 characters, naming what
 * happened and (for a Session) which Session. This is what the Dashboard's
 * inbox, the stored record and a browser notification show.
 */
export function notificationTitle(subject: NotificationSubject): string {
  if (OWNER_ONLY_NOTIFICATION_KINDS.includes(subject.kind)) return kindLabel(subject.kind);
  return oneLine(`${kindLabel(subject.kind)}: ${sessionLabel(subject)}`, MAX_TITLE_LENGTH);
}

/**
 * A notification's **message**: the one paragraph the Dashboard shows under
 * the title and the stored record keeps.
 */
export function notificationMessage(subject: NotificationSubject): string {
  const title = sessionLabel(subject);
  switch (subject.kind) {
    case "final_approval_needed":
      return (
        `The Session "${title}" is waiting for your Final approval. Its work is done and accepted by the reviewer; ` +
        "open the Session to give Final approval or to send the worker a message."
      );
    case "session_blocked":
      return `The Session "${title}" is blocked: ${pauseWhy(subject.reason)}. ${pauseAdvice(subject.reason)}`;
    case "question_asked":
      return (
        `The Session "${title}" is blocked and waits for an answer. ${subject.detail ?? ""}\n\n` +
        "Answer with a message to the Agent in the Dashboard, or in a comment on the Session's GitHub issue."
      );
    case "session_finished":
      return `The Session "${title}" completed. ${usageLine(subject.usage)}`;
    case "session_failed": {
      const reason = oneLine(subject.reason ?? "", 400);
      return `The Session "${title}" failed${reason === "" ? "" : `: ${reason}`}.`;
    }
    case "disk_guard": {
      const free = formatByteSize(subject.freeBytes ?? 0);
      const threshold = formatByteSize(subject.thresholdBytes ?? 0);
      return (
        `The Factory's data filesystem has ${free} free, below the threshold of ${threshold}. Every Session that ` +
        "was not finished was paused and new launches are refused until free space recovers. Nothing resumes on " +
        "its own: free some space, then resume the Sessions you want to continue."
      );
    }
    case "crash":
      return (
        "The previous run of the Factory daemon did not shut down cleanly. Every Session that was still going " +
        "was recovered from its transcripts at startup; check the daemon log for what happened."
      );
    case "pr_ready": {
      const links = (subject.prLinks ?? []).filter((link) => link !== "");
      return (
        `A pull request for the Session "${title}" is ready for review.` +
        (links.length === 0 ? "" : ` ${links.join(" ")}`)
      );
    }
    case "github_access":
      return subject.detail ?? kindLabel(subject.kind);
    default:
      return kindLabel(subject.kind);
  }
}

/** "1,234 tokens, $0.05" / "no model requests yet" — one line of usage for a message or body. */
export function usageLine(usage: Session["usage"] | null | undefined): string {
  if (usage === null || usage === undefined || usage.requests === 0) return "No model requests were recorded.";
  const tokens = usage.tokens.total.toLocaleString("en-US");
  const cost =
    usage.unpricedRequests > 0
      ? `$${(usage.costMicros / 1_000_000).toFixed(2)} (${usage.unpricedRequests} request${usage.unpricedRequests === 1 ? "" : "s"} unpriced)`
      : `$${(usage.costMicros / 1_000_000).toFixed(2)}`;
  return `${usage.requests} request${usage.requests === 1 ? "" : "s"}, ${tokens} tokens, ${cost}.`;
}

/**
 * The **subject** of a notification email: distinct per kind and per Session,
 * one line, never longer than 200 characters. A Session's title comes from its
 * prompt, so it passes `oneLine` first and cannot inject a header.
 */
export function emailSubject(subject: NotificationSubject): string {
  const suffix = subject.sessionId === null || subject.sessionId === undefined ? "" : ` (${subject.sessionId})`;
  const line =
    OWNER_ONLY_NOTIFICATION_KINDS.includes(subject.kind)
      ? `${SUBJECT_PREFIX} ${kindLabel(subject.kind)}`
      : `${SUBJECT_PREFIX} ${kindLabel(subject.kind)}: ${sessionLabel(subject)}${suffix}`;
  return oneLine(line, MAX_SUBJECT_LENGTH);
}

/**
 * The **body** of a notification email: plain text, with the summary and the
 * result inline, inside the documented bounds (`MAX_RESULT_REPORT_LENGTH`,
 * `MAX_ARTIFACTS`, `MAX_RESULT_SUMMARY_LENGTH`). Never the whole transcript,
 * never a Secret value (the caller redacts the finished text).
 */
export function emailText(subject: NotificationSubject): string {
  const lines: string[] = [];
  const owner = OWNER_ONLY_NOTIFICATION_KINDS.includes(subject.kind);
  lines.push(`pat-a-mat: ${kindLabel(subject.kind)}`);
  lines.push("");

  if (!owner) {
    lines.push(`Summary`);
    lines.push(`  Session:  ${subject.sessionId ?? "(unknown)"}`);
    lines.push(`  Title:    ${sessionLabel(subject)}`);
    if (subject.status !== undefined) lines.push(`  Status:   ${statusText(subject.status)}`);
    if (subject.model !== undefined && subject.model !== null) lines.push(`  Model:    ${subject.model}`);
    if (subject.environment !== undefined && subject.environment !== null) {
      lines.push(`  Environment: ${subject.environment}`);
    }
    if (subject.createdAt !== undefined && subject.createdAt !== null) lines.push(`  Launched: ${subject.createdAt}`);
    lines.push(`  Usage:    ${usageLine(subject.usage)}`);
    lines.push("");
  }

  lines.push(notificationMessage(subject));
  lines.push("");

  if (subject.kind === "session_failed" || subject.kind === "session_blocked") {
    const reason = (subject.reason ?? "").trim();
    const detail = subject.kind === "session_blocked" ? (subject.detail ?? "").trim() : "";
    const shown = detail === "" ? reason : detail;
    if (shown !== "") {
      lines.push(subject.kind === "session_failed" ? "Error" : "Why it is blocked");
      lines.push("-----");
      lines.push(clipText(shown, MAX_RESULT_REPORT_LENGTH));
      lines.push(detail === "" || reason === "" ? "" : `(${reason})`);
      if (detail !== "" && reason !== "") lines.push("");
    }
  }

  const prLinks = (subject.prLinks ?? []).filter((link) => link !== "").slice(0, MAX_PR_LINKS);
  if (!owner && prLinks.length > 0) {
    lines.push("Pull requests");
    lines.push("------------");
    for (const link of prLinks) lines.push(`  - ${clipText(link, MAX_PR_LINK_LENGTH)}`);
    lines.push("");
  }

  const result = subject.result ?? null;
  if (!owner) {
    lines.push("Result");
    lines.push("------");
    if (result === null) {
      lines.push("No result was submitted for this Session.");
    } else {
      // The bound is applied here, not only where the result is read: whatever
      // a caller hands over, the email stays a notification and not a copy of
      // the transcript.
      lines.push(`Summary: ${clipText(result.summary, MAX_RESULT_SUMMARY_LENGTH)}`);
      lines.push("");
      lines.push(clipText(result.report, MAX_RESULT_REPORT_LENGTH));
      const artifacts = result.artifacts.slice(0, MAX_ARTIFACTS);
      if (artifacts.length > 0) {
        lines.push("");
        lines.push("Artifacts:");
        for (const artifact of artifacts) lines.push(`  - ${clipText(artifact, MAX_ARTIFACT_LENGTH)}`);
      }
    }
    lines.push("");
  }

  lines.push(
    "This is an automated notification from pat-a-mat. Reply to nobody: the sender address is not read. " +
      "Open the Dashboard to see the Session, its Agent transcripts and its Sandbox.",
  );
  return `${lines.join("\n")}\n`;
}

/** The needs-you inbox item id of a Session's Final approval. */
export function approvalItemId(sessionId: string): string {
  return `approval:${sessionId}`;
}

/** The needs-you inbox item id of a blocked Session. */
export function blockedItemId(sessionId: string): string {
  return `blocked:${sessionId}`;
}

/** The needs-you inbox item id of an owner notice. */
export function noticeItemId(noticeId: string): string {
  return `notice:${noticeId}`;
}

/**
 * The inbox's Final approval item for a Session that is `awaiting_final_approval`.
 * It is **derived**: it exists exactly while the Session is in that status, so
 * approving, aborting, deleting or purging the Session clears it with no extra
 * bookkeeping.
 */
export function approvalItem(session: Pick<Session, "id" | "prompt" | "updatedAt">): InboxItem {
  const title = oneLine(sessionTitle(session), 120);
  return {
    id: approvalItemId(session.id),
    kind: "final_approval_needed",
    sessionId: session.id,
    title: `${title} — Final approval needed`,
    text:
      "The Session is waiting for your Final approval. Give Final approval to finish it, or open it to read the " +
      "result and send the worker a message.",
    createdAt: session.updatedAt,
    dismissible: false,
  };
}

/**
 * The inbox's blocked item for a Session the Factory paused. Derived the same
 * way: resuming the Session clears it.
 */
export function blockedItem(session: {
  id: string;
  prompt: string;
  updatedAt: string;
  pauseReason: string | null;
  pauseDetail?: string | null;
}): InboxItem {
  const detail = session.pauseDetail ? oneLine(session.pauseDetail, 300) : null;
  const title = oneLine(sessionTitle(session), 120);
  return {
    id: blockedItemId(session.id),
    kind: "session_blocked",
    sessionId: session.id,
    title: `${title} — blocked`,
    text: `Blocked: ${pauseWhy(session.pauseReason, detail)}. ${pauseAdvice(session.pauseReason)}`,
    createdAt: session.updatedAt,
    dismissible: false,
  };
}

/** The inbox's item for a question an Agent asked. It lasts until somebody answers. */
export function questionItem(session: Pick<Session, "id" | "prompt">, question: Question): InboxItem {
  return {
    id: `question:${question.id}`,
    kind: "question_asked",
    sessionId: session.id,
    title: `${oneLine(sessionTitle(session), 120)} — waits for your answer`,
    text: `The ${question.slot} asks: ${oneLine(question.question, 600)} (What is in the way: ${oneLine(question.problem, 600)})`,
    createdAt: question.askedAt,
    dismissible: false,
  };
}

/** The needs-you inbox item id of a failed Session. */
export function failedItemId(sessionId: string): string {
  return `failed:${sessionId}`;
}

/** The inbox's item for a failed Session, shown until the Operator dismisses it. */
export function failedItem(session: { id: string; prompt: string; updatedAt: string; error: string | null }): InboxItem {
  const reason = oneLine(session.error ?? "", 300);
  return {
    id: failedItemId(session.id),
    kind: "session_failed",
    sessionId: session.id,
    title: `${oneLine(sessionTitle(session), 120)} — failed`,
    text: reason === "" ? "The Session failed. Open it to see where it stopped." : `The Session failed: ${reason}`,
    createdAt: session.updatedAt,
    dismissible: true,
  };
}

/** The inbox's item for an unread owner notice (the disk guard's, a crash's). */
export function noticeItem(notice: {
  id: string;
  kind: OwnerNotice["kind"];
  title: string;
  message: string;
  createdAt: string;
}): InboxItem {
  return {
    id: noticeItemId(notice.id),
    kind: notice.kind,
    sessionId: null,
    title: oneLine(notice.title, MAX_TITLE_LENGTH),
    text: notice.message,
    createdAt: notice.createdAt,
    dismissible: true,
  };
}

/**
 * A Session's **title** (ticket 14): the first non-blank line of its prompt,
 * its runs of whitespace squashed to one space, at most 120 characters. There
 * is no title field on a Session, so this is what a Tombstone, a notification
 * email and the inbox call it.
 */
export function sessionTitleOf(prompt: string): string {
  const line = prompt.split(/\r?\n/).find((candidate) => candidate.trim() !== "") ?? "";
  const squashed = line.replace(/\s+/g, " ").trim();
  if (squashed === "") return "(no prompt)";
  return squashed.length <= 120 ? squashed : `${squashed.slice(0, 119)}…`;
}

/** A Session's title, the way the inbox and the emails use it. */
export function sessionTitle(session: Pick<Session, "prompt">): string {
  return sessionTitleOf(session.prompt);
}
