/**
 * Notifications (ticket 15): the durable record of every transition the
 * Operator or a Session's recipients are told about, the email each one sends,
 * the needs-you inbox, and the owner-only notices (the disk guard's and a
 * crash's).
 *
 * **One record per transition.** A notification is stored in SQLite under a
 * `dedupeKey` — `final_approval_needed:<sessionId>`,
 * `session_finished:<sessionId>`, `session_failed:<sessionId>`,
 * `session_blocked:<sessionId>:<reason>:<crossing>`, `disk_guard:<activatedAt>`,
 * `crash:<the previous run's start>`. A second notification with a key that is
 * already stored is **not** stored and sends **no** email, so a restart that
 * replays a transition, a recovered Session that lands in
 * `awaiting_final_approval` again, or a disk guard that fires again within one
 * crossing never re-spams anybody.
 *
 * **Who gets told.**
 *
 * - `final_approval_needed`, `session_finished`, `session_failed` and a
 *   Session-level `session_blocked` email **exactly the Session's
 *   recipients**: the addresses given at launch, or the Operator's address
 *   when the launch named none (`Session.recipients`). There is no owner copy
 *   and no other recipient.
 * - `disk_guard` and `crash` are about the Factory, not about one Session:
 *   they go to the **Owner only** (`smtp.operatorEmail`), and so does a
 *   `session_blocked` caused by the disk guard — a disk-guard pause is the
 *   Factory's own doing, and the SPEC says the disk guard notifies the Owner
 *   only.
 *
 * **Email** is sent through the `MailTransport` seam (`src/notifications/mail.ts`):
 * SMTP from the settings with the `SMTP_PASSWORD` Secret, or a test-only fake
 * selected with `PAT_A_MAT_MAIL_TRANSPORT`. Every email carries the Session's
 * summary and the worker's accepted result inline (`content.ts`), inside a
 * documented size bound, with every Secret value redacted. A delivery that
 * cannot happen is recorded as `skipped` with the reason; one that fails is
 * recorded as `failed` with the transport's error. Neither ever fails the
 * Session.
 *
 * **The needs-you inbox** (`inbox()`) is **derived**, not stored: a Final
 * approval item exists while its Session is `awaiting_final_approval`, a
 * blocked item while the Factory has paused it, and an owner-notice item or a
 * failed Session's item until the Operator dismisses it. That is what makes an item clear itself when the
 * Operator approves or resumes the Session, and what makes it impossible for a
 * stale item to come back after a restart.
 */
import type { FactoryStore, NotificationRow } from "../daemon/store.ts";
import type { FactoryEventSink } from "../daemon/events.ts";
import { FactoryError, errorMessage, notFound } from "../errors.ts";
import {
  BLOCKING_PAUSE_REASONS,
  OWNER_ONLY_NOTIFICATION_KINDS,
  TERMINAL_SESSION_STATUSES,
  type InboxDismissResponse,
  type InboxItem,
  type InboxResponse,
  type Notification,
  type NotificationDelivery,
  type NotificationKind,
  type OwnerNotice,
  type PauseReason,
  type SmtpSettings,
  type TestEmailResponse,
} from "../schema.ts";
import type { SettingsService } from "../settings.ts";
import type { SecretsService } from "../secrets/service.ts";
import { transcriptPath } from "../transcripts/transcript.ts";
import {
  acceptedResultFromTranscript,
  approvalItem,
  blockedItem,
  emailSubject,
  emailText,
  failedItem,
  noticeItem,
  notificationMessage,
  notificationTitle,
  questionItem,
  oneLine,
  sessionTitleOf,
  type AcceptedResult,
  type NotificationSubject,
} from "./content.ts";
import {
  describeMailError,
  resolveMailTransport,
  type MailTransport,
  type OutgoingMail,
} from "./mail.ts";

/** What a caller tells the notification service about a transition. */
export interface RaiseNotificationInput {
  kind: NotificationKind;
  /** The Session the notification is about; null (or absent) for an owner-only notice. */
  sessionId?: string | null;
  /** The transition's key: a second notification with the same key is not stored. */
  dedupeKey: string;
  /** Owner-only: the notification goes to the Operator's address, whatever the Session's recipients are. */
  ownerOnly?: boolean;
  /** The Session's status right now, for the summary. */
  status?: string;
  /** Why a Session failed or is blocked. */
  reason?: string | null;
  /** The caller's own wording of a block, for the email's "Why it is blocked" section (ticket 22). */
  detail?: string | null;
  /** The worker's accepted result, when the caller has it in hand. */
  result?: AcceptedResult | null;
  /** Look the accepted result up in the worker's transcript when `result` is not given. */
  lookUpResult?: boolean;
  /** The disk guard's numbers, for an owner-only disk_guard notice. */
  freeBytes?: number | null;
  thresholdBytes?: number | null;
  /** An explicit message, replacing the one built from the kind (the disk guard's own text). */
  message?: string;
}

/** Options for the notification service. */
export interface NotificationServiceOptions {
  store: FactoryStore;
  settings: SettingsService;
  secrets: SecretsService;
  /** The data directory: the worker's transcript is read from it when a result must be looked up. */
  home: string;
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
  /** Where the live events go; absent in a unit test that only reads the store. */
  events?: FactoryEventSink;
  /**
   * A mail transport chosen explicitly by a test (never by the daemon, never
   * by configuration). When set, the configured SMTP settings and the test-only
   * `PAT_A_MAT_MAIL_TRANSPORT` variable are both ignored.
   */
  transport?: MailTransport;
  /** How long `flush` waits for the last email to settle (default 10 s). */
  flushTimeoutMs?: number;
}

/** What came of raising a notification. */
export interface RaisedNotification {
  notification: Notification;
  /** False when the transition had already been notified (dedupe): nothing was stored and no email was sent. */
  created: boolean;
}

function toDelivery(row: NotificationRow): NotificationDelivery {
  return {
    status: row.emailStatus as NotificationDelivery["status"],
    recipients: row.recipients,
    error: row.emailError,
    at: row.emailAt,
  };
}

/** One notification as the API reports it. */
export function toNotification(row: NotificationRow): Notification {
  return {
    id: row.id,
    kind: row.kind as NotificationKind,
    sessionId: row.sessionId,
    title: row.title,
    message: row.message,
    createdAt: row.createdAt,
    readAt: row.readAt,
    delivery: toDelivery(row),
  };
}

/** One notification as an **owner notice** (`GET /api/notices`): the same record, the ticket 14 shape. */
export function toOwnerNotice(row: NotificationRow): OwnerNotice {
  return {
    id: row.id,
    kind: row.kind as OwnerNotice["kind"],
    title: row.title,
    message: row.message,
    sessionId: row.sessionId,
    createdAt: row.createdAt,
    readAt: row.readAt,
  };
}

/** Why a Session has no recipients at all. */
export const NO_RECIPIENTS_REASON =
  "the Session has no recipients: name them at launch, or configure the Operator's email address in the " +
  "notification settings";

export class NotificationService {
  #store: FactoryStore;
  #settings: SettingsService;
  #secrets: SecretsService;
  #home: string;
  #env: NodeJS.ProcessEnv;
  #log: (line: string) => void;
  #events: FactoryEventSink | undefined;
  #transport: MailTransport | undefined;
  #flushTimeoutMs: number;
  /** The emails waiting to be sent, one at a time; the chain never rejects. */
  #chain: Promise<void> = Promise.resolve();

  constructor(options: NotificationServiceOptions) {
    this.#store = options.store;
    this.#settings = options.settings;
    this.#secrets = options.secrets;
    this.#home = options.home;
    this.#env = options.env;
    this.#log = options.log;
    this.#events = options.events;
    this.#transport = options.transport;
    this.#flushTimeoutMs = options.flushTimeoutMs ?? 10_000;
  }

  // -- raising a notification ---------------------------------------------

  /**
   * Raise one notification for one transition: store it (unless its dedupe key
   * is already there), publish it on the WebSocket, and queue its email. Never
   * throws: a notification that cannot be stored or emailed is logged and the
   * Session carries on.
   */
  raise(input: RaiseNotificationInput): RaisedNotification {
    const kind = input.kind;
    const ownerKind = OWNER_ONLY_NOTIFICATION_KINDS.includes(kind);
    const sessionId = ownerKind ? null : (input.sessionId ?? null);
    const row = sessionId === null ? null : this.#store.getSession(sessionId);
    const result =
      input.result ??
      (input.lookUpResult === true && sessionId !== null
        ? acceptedResultFromTranscript(transcriptPath(this.#home, sessionId, "worker"))
        : null);
    const subject: NotificationSubject = {
      kind,
      title: row === null ? undefined : sessionTitleOf(row.prompt),
      sessionId,
      status: input.status ?? row?.status,
      model: row?.model ?? null,
      environment: row?.environment ?? null,
      usage: sessionId === null ? null : this.#store.usageTotalsForSession(sessionId),
      createdAt: row?.createdAt ?? null,
      result,
      reason: input.reason ?? null,
      detail: input.detail ?? null,
      freeBytes: input.freeBytes ?? null,
      thresholdBytes: input.thresholdBytes ?? null,
      // The pull request links the Session's Agents are bound to (ticket 31):
      // the SPEC's PR links travel inline in the email, and `pr_ready` names
      // the pull request in its message.
      prLinks:
        sessionId === null
          ? []
          : this.#store
              .listBindings({ sessionId })
              .filter((binding) => binding.kind === "pr")
              .map((binding) => binding.url),
    };
    const title = this.#redact(oneLine(notificationTitle(subject), 200));
    const message = this.#redact(input.message ?? notificationMessage(subject));

    // Who the email goes to, and whether it can go at all. Resolved before the
    // record is stored, so a delivery that is `skipped` records its reason at
    // once and nothing is queued.
    const recipients = this.#recipientsFor(kind, ownerKind, input.ownerOnly === true, row?.recipients ?? []);
    const transport = this.#resolveTransport();
    let emailStatus: NotificationDelivery["status"] = "pending";
    let emailError: string | null = null;
    if (recipients.length === 0) {
      emailStatus = "skipped";
      emailError = ownerKind || input.ownerOnly === true
        ? "the Operator's email address is not configured in the notification settings"
        : NO_RECIPIENTS_REASON;
    } else if (transport.transport === null) {
      emailStatus = "skipped";
      emailError = transport.reason;
    }

    const stored = this.#store.createNotification({
      kind,
      title,
      message,
      sessionId,
      dedupeKey: input.dedupeKey,
      recipients,
      emailStatus,
      emailError,
    });
    const notification = toNotification(stored.row);
    if (!stored.created) return { notification, created: false };

    this.#log(
      `notification ${notification.id}: ${notification.kind}` +
        `${sessionId === null ? "" : ` for session ${sessionId}`}` +
        ` (${notification.delivery.status}${notification.delivery.error === null ? "" : `: ${notification.delivery.error}`})`,
    );
    this.#publish(notification, ownerKind);

    if (emailStatus === "pending") {
      const mail: OutgoingMail = {
        from: this.#settings.smtp().from,
        to: recipients,
        subject: this.#redact(emailSubject(subject)),
        text: this.#redact(emailText(subject)),
      };
      this.#enqueue(notification.id, mail, transport.transport as MailTransport);
    }
    return { notification, created: true };
  }

  /** Every stored Secret's value out of a notification's text. */
  #redact(text: string): string {
    return this.#secrets.redactAll(text);
  }

  /**
   * Who a notification's email goes to: the Owner's address for an owner-only
   * notification, the Session's recipients for one about a Session.
   */
  #recipientsFor(
    kind: NotificationKind,
    ownerKind: boolean,
    ownerOnly: boolean,
    sessionRecipients: readonly string[],
  ): string[] {
    if (ownerKind || ownerOnly) {
      const operator = this.#settings.smtp().operatorEmail;
      return operator === "" ? [] : [operator];
    }
    void kind;
    return [...sessionRecipients];
  }

  /** The transport that would send an email right now: the test's, or the configured one. */
  #resolveTransport(): { transport: MailTransport | null; reason: string | null } {
    if (this.#transport !== undefined) return { transport: this.#transport, reason: null };
    const smtp: SmtpSettings = this.#settings.smtp();
    return resolveMailTransport({
      env: this.#env,
      smtp,
      password: this.#settings.smtpPassword(),
      log: this.#log,
    });
  }

  /** Publish a notification on the live socket: always `notification`, plus `notice` for an owner notice. */
  #publish(notification: Notification, ownerKind: boolean): void {
    const events = this.#events;
    if (events === undefined) return;
    try {
      events.notification(notification);
      if (ownerKind && notification.sessionId === null) {
        events.notice({
          id: notification.id,
          kind: notification.kind as OwnerNotice["kind"],
          title: notification.title,
          message: notification.message,
          sessionId: notification.sessionId,
          createdAt: notification.createdAt,
          readAt: notification.readAt,
        });
      }
    } catch (error) {
      this.#log(`notification ${notification.id}: the live event could not be published: ${errorMessage(error)}`);
    }
  }

  /** Queue one email behind the ones already queued. */
  #enqueue(notificationId: string, mail: OutgoingMail, transport: MailTransport): void {
    this.#chain = this.#chain.then(async () => {
      try {
        await transport.send(mail);
        this.#store.setNotificationDelivery(notificationId, {
          emailStatus: "sent",
          emailError: null,
          emailAt: new Date().toISOString(),
        });
        this.#log(`notification ${notificationId}: email sent to ${mail.to.length} recipient(s) through ${transport.name}`);
      } catch (error) {
        const reason = this.#redact(describeMailError(error));
        this.#store.setNotificationDelivery(notificationId, {
          emailStatus: "failed",
          emailError: reason,
          emailAt: new Date().toISOString(),
        });
        this.#log(`notification ${notificationId}: email failed: ${reason}`);
      }
    });
  }

  /**
   * Wait for every queued email to settle (at most `flushTimeoutMs`). The
   * daemon calls it while shutting down, and tests call it before reading the
   * notification records.
   */
  async flush(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.#flushTimeoutMs);
    });
    await Promise.race([this.#chain, timeout]);
    if (timer !== undefined) clearTimeout(timer);
  }

  /**
   * `POST /api/settings/test-email`: send one short email to the Operator's own
   * address with the stored settings, and say how it went. It waits for the
   * transport, and it is not a notification: nothing is recorded.
   */
  async sendTestEmail(): Promise<TestEmailResponse> {
    const smtp = this.#settings.smtp();
    if (smtp.operatorEmail === "") {
      return { status: "skipped", recipients: [], error: "the Operator's email address is not configured" };
    }
    const recipients = [smtp.operatorEmail];
    const { transport, reason } = this.#resolveTransport();
    if (transport === null) return { status: "skipped", recipients, error: reason };
    try {
      await transport.send({
        from: smtp.from,
        to: recipients,
        subject: "[pat-a-mat] Test email",
        text: "This is a test email from pat-a-mat. The notification email settings work.\n",
      });
      return { status: "sent", recipients, error: null };
    } catch (error) {
      return { status: "failed", recipients, error: this.#redact(describeMailError(error)) };
    }
  }

  // -- reading notifications ----------------------------------------------

  /** `GET /api/notifications`: every notification, newest first; `sessionId` narrows to one Session's. */
  list(options: { sessionId?: string } = {}): Notification[] {
    return this.#store
      .listNotifications(options.sessionId === undefined ? {} : { sessionId: options.sessionId })
      .map(toNotification);
  }

  /** `GET /api/notices`: the owner-only notifications (`disk_guard`, `crash`), newest first. */
  notices(options: { unreadOnly?: boolean } = {}): OwnerNotice[] {
    return this.#store
      .listNotifications({ ownerOnly: true, ...(options.unreadOnly === true ? { unreadOnly: true } : {}) })
      .map(toOwnerNotice);
  }

  /** One notification, or null. */
  get(id: string): Notification | null {
    const row = this.#store.getNotification(id);
    return row === null ? null : toNotification(row);
  }

  // -- the needs-you inbox ------------------------------------------------

  /**
   * `GET /api/inbox`: what the Operator has to do right now, **derived** from
   * live state — every Session in `awaiting_final_approval`, every Session the
   * Factory has paused (a blocked Session), and every failed Session and owner
   * notice the Operator has not dismissed. Newest first. Nothing is stored for an inbox item, so
   * approving, resuming, archiving, deleting or purging the Session clears its
   * item with no extra bookkeeping.
   */
  inbox(): InboxResponse {
    const items: InboxItem[] = [];
    // A failure is over the moment it happens, so its item lasts as long as the
    // `session_failed` notification is unread: dismissing the item reads it.
    const unreadFailures = new Set(
      this.#store
        .listNotifications({ unreadOnly: true })
        .filter((row) => row.kind === "session_failed")
        .map((row) => row.sessionId),
    );
    for (const row of this.#store.listSessions()) {
      if (row.status === "failed" && !row.archived && unreadFailures.has(row.id)) items.push(failedItem(row));
      // A finished Session is nothing to act on: its Final approval is given
      // and no block can hold it any more (a pause a terminal status leaves
      // behind is history, not a call to action). An archived Session is over
      // by definition.
      if (row.archived || (TERMINAL_SESSION_STATUSES as readonly string[]).includes(row.status)) continue;
      for (const question of this.#store.openQuestions(row.id)) items.push(questionItem(row, question));
      if (row.status === "awaiting_final_approval") {
        items.push(approvalItem(row));
        continue;
      }
      if (row.paused && isBlockingReason(row.pauseReason)) {
        items.push(blockedItem(row));
      }
    }
    for (const notice of this.#store.listNotifications({ ownerOnly: true, unreadOnly: true })) {
      items.push(
        noticeItem({
          id: notice.id,
          kind: notice.kind as OwnerNotice["kind"],
          title: notice.title,
          message: notice.message,
          createdAt: notice.createdAt,
        }),
      );
    }
    items.sort((a, b) => (a.createdAt === b.createdAt ? a.id.localeCompare(b.id) : a.createdAt < b.createdAt ? 1 : -1));
    return { items, count: items.length };
  }

  /**
   * `POST /api/inbox/{id}/dismiss`: dismiss an owner notice's or a failed
   * Session's item. A Final approval or a blocked Session cannot be dismissed —
   * it clears when the Session is approved or resumed — and is a `409
   * invalid_state`.
   */
  dismiss(itemId: string): InboxDismissResponse {
    if (itemId.startsWith("failed:")) {
      const sessionId = itemId.slice("failed:".length);
      const failure = this.#store
        .listNotifications({ sessionId })
        .find((entry) => entry.kind === "session_failed");
      const read = failure === undefined ? null : this.#store.markNotificationRead(failure.id);
      if (read === null) throw notFound(`no inbox item ${itemId}`);
      return { id: itemId, dismissed: true, dismissedAt: read.readAt ?? new Date().toISOString() };
    }
    const noticeId = noticeItemIdOf(itemId);
    if (noticeId === null) {
      throw new FactoryError(
        409,
        "invalid_state",
        `the inbox item ${itemId} is derived from a Session's state and cannot be dismissed: it clears when the ` +
          "Session is approved, resumed, archived, deleted or purged",
      );
    }
    const row = this.#store.getNotification(noticeId);
    if (row === null || row.sessionId !== null) throw notFound(`no inbox item ${itemId}`);
    const marked = this.#store.markNotificationRead(noticeId);
    if (marked === null) throw notFound(`no inbox item ${itemId}`);
    return { id: itemId, dismissed: true, dismissedAt: marked.readAt ?? new Date().toISOString() };
  }

  /** `POST /api/notices/{id}/read`: dismiss one owner notice by its own id (ticket 14). */
  markNoticeRead(noticeId: string): OwnerNotice {
    const row = this.#store.markNotificationRead(noticeId);
    if (row === null || row.sessionId !== null) throw notFound(`no owner notice ${noticeId}`);
    return toOwnerNotice(row);
  }
}

/** True when the pause reason is one the Factory imposed (a **blocked** Session). */
export function isBlockingReason(reason: string | null | undefined): boolean {
  if (reason === null || reason === undefined) return false;
  return (BLOCKING_PAUSE_REASONS as readonly string[]).includes(reason as PauseReason);
}

/** The owner notice id inside an inbox item id (`notice:<id>`), or null for a derived item. */
export function noticeItemIdOf(itemId: string): string | null {
  if (!itemId.startsWith("notice:")) return null;
  const id = itemId.slice("notice:".length);
  return id === "" ? null : id;
}

