import { useState, type JSX } from "react";

import { fetchNotifications, sendTestEmail, type TestEmailResponse } from "../api.ts";
import { timeLabel } from "../format.ts";
import { Problems } from "../forms/fields.tsx";
import { useAction, useResource } from "../hooks.ts";

/** How many undelivered notifications the page lists. */
const SHOWN = 5;

/** Try the stored mail settings, and see which notifications were not delivered and why. */
export function MailCheck({ token, unsaved }: { token: string; unsaved: boolean }): JSX.Element {
  const notifications = useResource((signal) => fetchNotifications(token, signal), [token]);
  const [result, setResult] = useState<TestEmailResponse | null>(null);
  const test = useAction();
  const undelivered = (notifications.data ?? []).filter(
    (entry) => entry.delivery.status === "failed" || entry.delivery.status === "skipped",
  );

  return (
    <section className="panel" data-testid="mail-check">
      <h2>Email delivery</h2>
      <p className="muted">
        A test email goes to your own address with the <strong>saved</strong> settings.
        {unsaved ? " You have changes above that are not saved yet." : ""}
      </p>
      <button
        type="button"
        data-testid="send-test-email"
        disabled={test.busy}
        onClick={() => {
          setResult(null);
          void test.run(async () => setResult(await sendTestEmail(token)));
        }}
      >
        {test.busy ? "Sending…" : "Send a test email"}
      </button>
      {result === null ? null : (
        <p
          className={result.status === "sent" ? "status" : "error"}
          role={result.status === "sent" ? "status" : "alert"}
          data-testid="test-email-result"
          data-status={result.status}
        >
          {result.status === "sent"
            ? `Sent to ${result.recipients.join(", ")}. Check that it arrived.`
            : `Not sent: ${result.error ?? "no reason was given"}`}
        </p>
      )}
      <Problems
        of={[
          ["The test email's result", test.error],
          ["The notifications", notifications.error],
        ]}
      />
      {undelivered.length === 0 ? null : (
        <>
          <h3>Notifications that were not emailed</h3>
          <ul className="secret-list" data-testid="undelivered">
            {undelivered.slice(0, SHOWN).map((entry) => (
              <li key={entry.id} data-testid="undelivered-item" data-status={entry.delivery.status}>
                <strong>{entry.title}</strong> <span className="muted">{timeLabel(entry.createdAt)}</span>
                <p className={entry.delivery.status === "failed" ? "error" : "muted"}>
                  {entry.delivery.status}: {entry.delivery.error ?? "no reason was recorded"}
                </p>
              </li>
            ))}
          </ul>
          {undelivered.length > SHOWN ? <p className="muted">…and {undelivered.length - SHOWN} older.</p> : null}
        </>
      )}
    </section>
  );
}
