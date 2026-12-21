/**
 * The mail seam (ticket 15): how a notification email leaves the Factory.
 *
 * `MailTransport` is one method — send one plain-text message. Two
 * implementations exist:
 *
 * - `SmtpMailTransport` talks to the SMTP server the Operator configured in
 *   the notification settings, with the password from the `SMTP_PASSWORD`
 *   Secret. `nodemailer` is imported **lazily**, inside `send`, so a Factory
 *   that never sends an email never loads it, and a test that selects the
 *   fake never touches an SMTP socket at all. No test in this repository ever
 *   reaches a real SMTP server.
 * - `JsonlMailTransport` is the **test-only** fake: it appends one JSON line
 *   per email — `{at, from, to, subject, text}` — to a file, and opens no
 *   socket. It is selected explicitly with the `PAT_A_MAT_MAIL_TRANSPORT`
 *   environment variable set to `jsonl:<absolute path>`. Nothing else in the
 *   configuration, the API or the settings can select it, so a production
 *   Factory can never write mail to a file by accident. `none` in the same
 *   variable means "no transport at all", which is how a test proves that a
 *   delivery is recorded as `skipped` instead of attempted.
 *
 * A test can also hand the Factory an in-process `MailTransport`
 * (`FactoryOptions.mailTransport`), which is what the unit tests use.
 *
 * How an Operator checks real SMTP (never in this repository's tests): store
 * the app password as the Secret `SMTP_PASSWORD` (`POST /api/secrets`), set
 * the SMTP settings (`PUT /api/settings` — the Dashboard's Gmail preset fills
 * them in), leave `PAT_A_MAT_MAIL_TRANSPORT` unset, and watch
 * `GET /api/notifications`: each notification's `delivery` says `sent`,
 * `failed` (with the transport's error) or `skipped` (with the reason).
 */
import fs from "node:fs";
import path from "node:path";

import { errorMessage } from "../errors.ts";
import type { SmtpSettings } from "../schema.ts";

/**
 * The environment variable that selects a **test-only** mail transport:
 * `jsonl:<path>` writes one JSON line per email to `<path>`, `none` means no
 * transport at all. Absent in production.
 */
export const MAIL_TRANSPORT_ENV = "PAT_A_MAT_MAIL_TRANSPORT";

/** One email the Factory wants to send: plain text, no attachments, no HTML. */
export interface OutgoingMail {
  /** The From address (a plain address from the SMTP settings). */
  from: string;
  /** The recipients — plain addresses, already validated. */
  to: string[];
  /** One line, already sanitised. */
  subject: string;
  /** The plain-text body: summary and result inline, already redacted. */
  text: string;
}

/** Where notification email leaves the Factory. */
export interface MailTransport {
  /** `smtp`, `jsonl` or `test`: what the Factory logs and records with the outcome. */
  readonly name: string;
  /** Send one message. Resolves when the transport took it; throws (or rejects) when it did not. */
  send(mail: OutgoingMail): Promise<void>;
  /** Release anything held open; safe to call when nothing is. */
  close?(): void;
}

/** One line of the fake transport's file: the email, as JSON. */
export interface JsonlMailLine {
  at: string;
  from: string;
  to: string[];
  subject: string;
  text: string;
}

/**
 * The **test-only** fake: one JSON line per email in a file. It opens no
 * socket and never fails (a file it cannot write is an error, which the
 * Factory records as a `failed` delivery like any other).
 */
export class JsonlMailTransport implements MailTransport {
  readonly name = "jsonl";
  readonly file: string;

  constructor(file: string) {
    this.file = path.resolve(file);
  }

  send(mail: OutgoingMail): Promise<void> {
    const line: JsonlMailLine = {
      at: new Date().toISOString(),
      from: mail.from,
      to: [...mail.to],
      subject: mail.subject,
      text: mail.text,
    };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.appendFileSync(this.file, `${JSON.stringify(line)}\n`, "utf8");
    return Promise.resolve();
  }
}

/** An in-process fake for unit tests: it records every email it was given. */
export class RecordingMailTransport implements MailTransport {
  readonly name = "test";
  readonly sent: OutgoingMail[] = [];
  /** When set, `send` rejects with this message instead of recording the email. */
  failWith: string | null = null;

  send(mail: OutgoingMail): Promise<void> {
    if (this.failWith !== null) return Promise.reject(new Error(this.failWith));
    this.sent.push({ ...mail, to: [...mail.to] });
    return Promise.resolve();
  }
}

/** How long the SMTP client waits for a connection, a greeting and a socket (milliseconds). */
export const SMTP_CONNECTION_TIMEOUT_MS = 10_000;
export const SMTP_GREETING_TIMEOUT_MS = 10_000;
export const SMTP_SOCKET_TIMEOUT_MS = 30_000;

/**
 * The real transport: SMTP through `nodemailer`, imported lazily. `secure:
 * true` is implicit TLS on connect (port 465); `secure: false` starts in the
 * clear and requires STARTTLS (port 587), so the password never crosses the
 * wire unencrypted.
 */
export class SmtpMailTransport implements MailTransport {
  readonly name = "smtp";
  readonly #smtp: SmtpSettings;
  readonly #password: string;

  constructor(smtp: SmtpSettings, password: string) {
    this.#smtp = smtp;
    this.#password = password;
  }

  async send(mail: OutgoingMail): Promise<void> {
    const nodemailer = await import("nodemailer");
    const transport = nodemailer.createTransport({
      host: this.#smtp.host,
      port: this.#smtp.port,
      secure: this.#smtp.secure,
      ...(this.#smtp.username === "" ? {} : { auth: { user: this.#smtp.username, pass: this.#password } }),
      requireTLS: !this.#smtp.secure,
      connectionTimeout: SMTP_CONNECTION_TIMEOUT_MS,
      greetingTimeout: SMTP_GREETING_TIMEOUT_MS,
      socketTimeout: SMTP_SOCKET_TIMEOUT_MS,
      tls: { minVersion: "TLSv1.2" },
    });
    try {
      await transport.sendMail({
        from: mail.from,
        to: mail.to.join(", "),
        subject: mail.subject,
        text: mail.text,
      });
    } finally {
      transport.close();
    }
  }
}

/** What the Factory resolved for sending: a transport, or why there is none. */
export interface ResolvedMailTransport {
  transport: MailTransport | null;
  /** Why no email can be sent; null when `transport` is there. */
  reason: string | null;
}

/** Options for resolving the transport in force. */
export interface ResolveMailTransportOptions {
  env: NodeJS.ProcessEnv;
  /** The SMTP settings in force right now. */
  smtp: SmtpSettings;
  /** The value of the `SMTP_PASSWORD` Secret, or null when there is none. */
  password: string | null;
  log?: (line: string) => void;
}

/** True when the SMTP settings are complete enough to connect with. */
export function smtpConfigProblem(smtp: SmtpSettings, password: string | null): string | null {
  if (!smtp.enabled) return "email is turned off in the notification settings";
  if (smtp.host.trim() === "") return "the SMTP host is not configured";
  if (smtp.from.trim() === "") return "the SMTP From address is not configured";
  if (password === null || password === "") {
    return "no SMTP password is stored: store an app password as the Secret SMTP_PASSWORD";
  }
  return null;
}

/**
 * Pick the transport in force: the test-only `PAT_A_MAT_MAIL_TRANSPORT` fake
 * when the variable is set, otherwise SMTP from the settings (which needs a
 * password, or it resolves to "no transport" with the reason). An unrecognised
 * value of the variable is logged and treated as no transport at all, so a
 * typo can never fall back to a real connection.
 */
export function resolveMailTransport(options: ResolveMailTransportOptions): ResolvedMailTransport {
  const raw = options.env[MAIL_TRANSPORT_ENV]?.trim() ?? "";
  if (raw !== "") {
    if (raw === "none") return { transport: null, reason: "no mail transport is configured (PAT_A_MAT_MAIL_TRANSPORT=none)" };
    if (raw.startsWith("jsonl:")) {
      const file = raw.slice("jsonl:".length).trim();
      if (file === "") {
        options.log?.(`notifications: ${MAIL_TRANSPORT_ENV}=jsonl: needs a file path; no email will be sent`);
        return { transport: null, reason: `${MAIL_TRANSPORT_ENV}=jsonl: needs a file path` };
      }
      return { transport: new JsonlMailTransport(file), reason: null };
    }
    options.log?.(`notifications: ${MAIL_TRANSPORT_ENV}=${JSON.stringify(raw)} is not a known transport; no email will be sent`);
    return { transport: null, reason: `${MAIL_TRANSPORT_ENV}=${JSON.stringify(raw)} is not a known transport` };
  }
  const problem = smtpConfigProblem(options.smtp, options.password);
  if (problem !== null) return { transport: null, reason: problem };
  return { transport: new SmtpMailTransport(options.smtp, options.password as string), reason: null };
}

/** True when a delivery error looks like a credential the transport refused (never log the value). */
export function describeMailError(error: unknown): string {
  const message = errorMessage(error);
  // The SMTP client's own errors name a host, a port or a code; nothing here
  // may carry the password, and this keeps the text to one line for the log.
  return message.replace(/\s+/g, " ").slice(0, 500);
}
