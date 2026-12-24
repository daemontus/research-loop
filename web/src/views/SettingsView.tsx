import { useCallback, useEffect, useRef, useState, type FormEvent, type JSX } from "react";

import {
  createSecret,
  errorText,
  fetchSettings,
  saveSettings,
  setSecretValue,
  type Settings,
  type SmtpSettings,
} from "../api.ts";
import { MailCheck } from "./MailCheck.tsx";

interface Props {
  token: string;
  /** Open the first-run setup flow again (ticket 17); absent when the page has nowhere to go. */
  onOpenSetup?: () => void;
}

/**
 * The Factory's settings:
 *
 * - the list of **Import roots**: the host directories a Session's Sandbox may
 *   be seeded from (`source: host-path`). One absolute path per line; every
 *   root must be an existing directory, and a change applies to the next launch
 *   without restarting the daemon;
 * - the **Container idle grace period** (ticket 12): how long an Agent must be
 *   idle before its Container is stopped (default 600 s, ten minutes). A
 *   shorter period applies at once, also to Agents that are already idle;
 * - the **disk guard's free-space threshold** (ticket 14): when the data
 *   filesystem has less free space than this, every Session that is not
 *   finished is paused and new launches are refused. Entered in gigabytes
 *   (1 GB = 1024³ bytes, the unit `df -h` prints); default 10 GB;
 * - the **notification email** settings (ticket 15): the SMTP server, the From
 *   address and the Operator's own address (the default Session recipient and
 *   the owner-notice recipient). The **Gmail preset** button fills in
 *   `smtp.gmail.com`, port 465 and implicit TLS with the Gmail address as the
 *   username. The **app password is not a setting**: it is the named Secret
 *   `SMTP_PASSWORD`, typed into a write-only field here and stored through the
 *   Secrets API — never in the settings, never shown again, never in a
 *   response.
 */
/** 1 GB here is 1 GiB: 1024³ bytes, the unit `df -h` prints (the stored setting is bytes). */
const BYTES_PER_GB = 1024 ** 3;

/** The Gmail preset: Gmail's SMTP server with implicit TLS on port 465 (STARTTLS on 587 also works). */
export const GMAIL_PRESET = { host: "smtp.gmail.com", port: 465, secure: true } as const;

/** The Secret that holds the SMTP password (ticket 15). */
const SMTP_PASSWORD_SECRET = "SMTP_PASSWORD";

export function SettingsView({ token, onOpenSetup }: Props): JSX.Element {
  const [draft, setDraft] = useState<string>("");
  const [grace, setGrace] = useState<string>("");
  const [guardGb, setGuardGb] = useState<string>("");
  // The notification email settings (ticket 15).
  const [mailEnabled, setMailEnabled] = useState(false);
  const [smtpHost, setSmtpHost] = useState("");
  const [smtpPort, setSmtpPort] = useState("587");
  const [smtpSecure, setSmtpSecure] = useState(false);
  const [smtpUsername, setSmtpUsername] = useState("");
  const [smtpFrom, setSmtpFrom] = useState("");
  const [operatorEmail, setOperatorEmail] = useState("");
  /** The SMTP password: write-only, cleared on save, never loaded back. */
  const [smtpPassword, setSmtpPassword] = useState("");
  const [stored, setStored] = useState<Settings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  /** True once the Operator has typed: a slow load must not overwrite their edit. */
  const edited = useRef(false);

  /** Fill the SMTP fields from what the daemon reported (never the password). */
  const applySmtp = useCallback((smtp: SmtpSettings) => {
    setMailEnabled(smtp.enabled);
    setSmtpHost(smtp.host);
    setSmtpPort(String(smtp.port));
    setSmtpSecure(smtp.secure);
    setSmtpUsername(smtp.username);
    setSmtpFrom(smtp.from);
    setOperatorEmail(smtp.operatorEmail);
  }, []);

  const load = useCallback(
    (signal: AbortSignal) => {
      fetchSettings(token, signal)
        .then((settings) => {
          if (signal.aborted) return;
          setStored(settings);
          if (!edited.current) {
            setDraft(settings.importRoots.join("\n"));
            setGrace(String(settings.idleGraceSeconds));
            setGuardGb(String(Math.round((settings.diskGuardFreeBytes / BYTES_PER_GB) * 1000) / 1000));
            applySmtp(settings.smtp);
          }
          setError(null);
        })
        .catch((cause: unknown) => {
          if (signal.aborted) return;
          setError(errorText(cause));
        });
    },
    [applySmtp, token],
  );

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal);
    return () => controller.abort();
  }, [load]);

  /** The Gmail preset: the server, the port and implicit TLS; the username is the address. */
  const applyGmailPreset = useCallback(() => {
    edited.current = true;
    setSmtpHost(GMAIL_PRESET.host);
    setSmtpPort(String(GMAIL_PRESET.port));
    setSmtpSecure(GMAIL_PRESET.secure);
    if (smtpUsername.trim() === "" && operatorEmail.trim() !== "") setSmtpUsername(operatorEmail.trim());
    if (smtpFrom.trim() === "" && operatorEmail.trim() !== "") setSmtpFrom(operatorEmail.trim());
    setMailEnabled(true);
    setSaved(false);
  }, [operatorEmail, smtpFrom, smtpUsername]);

  const save = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const importRoots = draft
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "");
      const idleGraceSeconds = Number(grace.trim());
      const gigabytes = Number(guardGb.trim());
      setBusy(true);
      setSaved(false);
      const port = Number(smtpPort.trim());
      const password = smtpPassword;
      void (async () => {
        const settings = await saveSettings(token, {
          importRoots,
          ...(grace.trim() === "" || !Number.isFinite(idleGraceSeconds) ? {} : { idleGraceSeconds }),
          ...(guardGb.trim() === "" || !Number.isFinite(gigabytes) || gigabytes < 0
            ? {}
            : { diskGuardFreeBytes: Math.round(gigabytes * BYTES_PER_GB) }),
          smtp: {
            enabled: mailEnabled,
            host: smtpHost.trim(),
            ...(Number.isInteger(port) && port >= 1 && port <= 65535 ? { port } : {}),
            secure: smtpSecure,
            username: smtpUsername.trim(),
            from: smtpFrom.trim(),
            operatorEmail: operatorEmail.trim(),
          },
        });
        // The app password goes to the Secrets API, never into the settings:
        // it is the named Secret `SMTP_PASSWORD`, write-only and never read back.
        if (password !== "") {
          try {
            await setSecretValue(token, SMTP_PASSWORD_SECRET, password);
          } catch {
            await createSecret(token, SMTP_PASSWORD_SECRET, password);
          }
          const refreshed = await fetchSettings(token);
          return refreshed;
        }
        return settings;
      })()
        .then((settings) => {
          edited.current = false;
          setStored(settings);
          setDraft(settings.importRoots.join("\n"));
          setGrace(String(settings.idleGraceSeconds));
          setGuardGb(String(Math.round((settings.diskGuardFreeBytes / BYTES_PER_GB) * 1000) / 1000));
          applySmtp(settings.smtp);
          setSmtpPassword("");
          setError(null);
          setSaved(true);
        })
        .catch((cause: unknown) => {
          setSaved(false);
          setError(errorText(cause));
        })
        .finally(() => setBusy(false));
    },
    [
      applySmtp,
      draft,
      grace,
      guardGb,
      mailEnabled,
      operatorEmail,
      smtpFrom,
      smtpHost,
      smtpPassword,
      smtpPort,
      smtpSecure,
      smtpUsername,
      token,
    ],
  );

  return (
    <div className="stack">
      <section className="panel">
        <h2>Settings</h2>
        <form className="launch-form" onSubmit={save}>
          <label htmlFor="import-roots">Import roots</label>
          <p className="muted">
            Host directories a new Sandbox may be seeded from. One absolute path per line; a host path outside them
            is refused.
          </p>
          <textarea
            id="import-roots"
            data-testid="import-roots"
            name="importRoots"
            rows={4}
            spellCheck={false}
            placeholder="/home/me/projects"
            value={draft}
            onChange={(event) => {
              edited.current = true;
              setDraft(event.target.value);
              setSaved(false);
            }}
          />
          <label htmlFor="idle-grace-seconds">Container idle grace period (seconds)</label>
          <p className="muted">
            How long an Agent must be idle before its Container is stopped: waiting for Final approval, parked at a
            pause, or between its turns. The Container&apos;s files survive; its processes do not. Default 600 s
            (10 minutes); at least 0.1 s.
          </p>
          <input
            id="idle-grace-seconds"
            data-testid="idle-grace-seconds"
            name="idleGraceSeconds"
            type="number"
            min="0.1"
            max="86400"
            step="any"
            value={grace}
            onChange={(event) => {
              edited.current = true;
              setGrace(event.target.value);
              setSaved(false);
            }}
          />
          <label htmlFor="disk-guard-gb">Disk guard threshold (GB of free space)</label>
          <p className="muted">
            When the data filesystem has less free space than this, the disk guard pauses every Session that is not
            finished, notifies you and refuses new launches. Free space above it clears the guard; nothing resumes
            by itself. 1 GB = 1024³ bytes; default 10 GB; 0 turns the guard off.
          </p>
          <input
            id="disk-guard-gb"
            data-testid="disk-guard-gb"
            name="diskGuardGb"
            type="number"
            min="0"
            step="any"
            value={guardGb}
            onChange={(event) => {
              edited.current = true;
              setGuardGb(event.target.value);
              setSaved(false);
            }}
          />
          <h3>Notification email</h3>
          <p className="muted">
            Emails about Final approvals, blocked Sessions and finished or failed Sessions go to each Session&apos;s
            recipients (its launch list, or the address below); the disk guard and crash notices go to the address
            below only. The password is the named Secret <code>SMTP_PASSWORD</code>: it is write-only here and no
            response ever carries it.
          </p>
          <label htmlFor="smtp-operator-email">Your email address (the Operator&apos;s)</label>
          <p className="muted">
            The default recipient of every Session launched without its own list, and the only recipient of the disk
            guard&apos;s and a crash&apos;s notices.
          </p>
          <input
            id="smtp-operator-email"
            data-testid="smtp-operator-email"
            name="operatorEmail"
            type="email"
            placeholder="you@example.com"
            value={operatorEmail}
            onChange={(event) => {
              edited.current = true;
              setOperatorEmail(event.target.value);
              setSaved(false);
            }}
          />
          <button type="button" data-testid="gmail-preset" onClick={applyGmailPreset}>
            Use the Gmail preset (smtp.gmail.com, port 465, TLS)
          </button>
          <label htmlFor="smtp-host">SMTP server</label>
          <input
            id="smtp-host"
            data-testid="smtp-host"
            name="smtpHost"
            placeholder="smtp.gmail.com"
            value={smtpHost}
            onChange={(event) => {
              edited.current = true;
              setSmtpHost(event.target.value);
              setSaved(false);
            }}
          />
          <label htmlFor="smtp-port">SMTP port</label>
          <input
            id="smtp-port"
            data-testid="smtp-port"
            name="smtpPort"
            type="number"
            min="1"
            max="65535"
            value={smtpPort}
            onChange={(event) => {
              edited.current = true;
              setSmtpPort(event.target.value);
              setSaved(false);
            }}
          />
          <label htmlFor="smtp-secure" className="checkbox">
            <input
              id="smtp-secure"
              data-testid="smtp-secure"
              name="smtpSecure"
              type="checkbox"
              checked={smtpSecure}
              onChange={(event) => {
                edited.current = true;
                setSmtpSecure(event.target.checked);
                setSaved(false);
              }}
            />{" "}
            Implicit TLS (port 465). Leave it off for STARTTLS on a plain connection (port 587).
          </label>
          <label htmlFor="smtp-username">SMTP username</label>
          <input
            id="smtp-username"
            data-testid="smtp-username"
            name="smtpUsername"
            placeholder="you@gmail.com"
            value={smtpUsername}
            onChange={(event) => {
              edited.current = true;
              setSmtpUsername(event.target.value);
              setSaved(false);
            }}
          />
          <label htmlFor="smtp-from">From address</label>
          <input
            id="smtp-from"
            data-testid="smtp-from"
            name="smtpFrom"
            type="email"
            placeholder="you@gmail.com"
            value={smtpFrom}
            onChange={(event) => {
              edited.current = true;
              setSmtpFrom(event.target.value);
              setSaved(false);
            }}
          />
          <label htmlFor="smtp-password">SMTP app password (write-only)</label>
          <p className="muted">
            {stored?.smtp.hasPassword === true
              ? "A password is stored as the Secret SMTP_PASSWORD. Type a new one to replace it; it is never shown."
              : "No password is stored yet. For Gmail, create an app password in your Google account; a normal " +
                "account password will not work."}
          </p>
          <input
            id="smtp-password"
            data-testid="smtp-password"
            data-has-password={stored?.smtp.hasPassword === true ? "true" : "false"}
            name="smtpPassword"
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder={stored?.smtp.hasPassword === true ? "stored — type to replace" : "app password"}
            value={smtpPassword}
            onChange={(event) => {
              edited.current = true;
              setSmtpPassword(event.target.value);
              setSaved(false);
            }}
          />
          <label htmlFor="smtp-enabled" className="checkbox">
            <input
              id="smtp-enabled"
              data-testid="smtp-enabled"
              name="smtpEnabled"
              type="checkbox"
              checked={mailEnabled}
              onChange={(event) => {
                edited.current = true;
                setMailEnabled(event.target.checked);
                setSaved(false);
              }}
            />{" "}
            Send notification email
          </label>
          <button type="submit" data-testid="save-settings" disabled={busy}>
            {busy ? "Saving…" : "Save"}
          </button>
        </form>
        {saved ? (
          <p className="status" data-testid="settings-saved">
            Saved. The next launch uses these Import roots; the idle grace period applies at once.
          </p>
        ) : null}
        {error !== null ? (
          <p className="error" role="alert" data-testid="settings-error">
            {error}
          </p>
        ) : null}
        {stored !== null ? (
          <p className="muted" data-testid="import-roots-count">
            {stored.importRoots.length === 0
              ? "No Import root is configured: a host-path source is refused."
              : `${stored.importRoots.length} Import root${stored.importRoots.length === 1 ? "" : "s"} configured.`}
          </p>
        ) : null}
      </section>
      <MailCheck token={token} unsaved={edited.current} />
      {onOpenSetup === undefined ? null : (
        <section className="panel">
          <h2>First-run setup</h2>
          <p className="muted">
            The setup flow checks Podman, adds the first Provider, builds the first Environment and records the
            optional Git identity step. It is shown by itself on a fresh data directory; open it again here.
          </p>
          <button type="button" data-testid="open-setup-wizard" onClick={onOpenSetup}>
            Open the setup flow
          </button>
        </section>
      )}
    </div>
  );
}
