import { useCallback, useEffect, useRef, useState, type JSX } from "react";

import {
  dismissInboxItem,
  errorText,
  fetchInbox,
  giveFinalApproval,
  type InboxItem,
  type InboxResponse,
} from "../api.ts";
import type { EventClient } from "../events.ts";
import { useEventView } from "../events.ts";
import {
  browserNotificationsWanted,
  disableBrowserNotifications,
  enableBrowserNotifications,
  notificationPermission,
  notificationsSupported,
} from "../browser-notifications.ts";

interface Props {
  token: string;
  events: EventClient | null;
  /** Open a Session (the overview's routing: a one-shot Session opens its transcript). */
  onOpenSession: (sessionId: string) => void;
  /** Called after something changed that the shell's badge should reflect. */
  onChanged?: () => void;
}

/** "3 items" / "1 item" / "nothing to do". */
function countText(count: number): string {
  if (count === 0) return "Nothing needs you";
  return count === 1 ? "1 item needs you" : `${count} items need you`;
}

/**
 * The **needs-you inbox** (ticket 15): the one page that answers "where am I
 * the bottleneck?".
 *
 * Every item here is **derived** from live state, so an item can never outlive
 * the thing it is about:
 *
 * - a Session in `awaiting_final_approval` — the Operator can give Final
 *   approval right here, or open the Session to read its result;
 * - a **blocked** Session — one the Factory paused (the disk guard today,
 *   the token budget in ticket 22); resuming it clears the item;
 * - an open **question** of an Agent that is blocked, until somebody answers it;
 * - a **failed** Session, until the Operator dismisses it;
 * - an open **owner notice** — the disk guard's or a crash's, which the
 *   Operator dismisses here.
 *
 * It updates live from the page's one WebSocket: a `notification` event, a
 * `session` event and a `notice` event each refetch the inbox (coalesced at
 * 200 ms), and a resync refetches it. There is no polling.
 *
 * Below the list sits the **Enable browser notifications** control: the
 * browser asks for permission only when the Operator clicks it, and the choice
 * is remembered in this browser. Real OS notifications are the browser's job.
 */
export function InboxView({ token, events, onOpenSession, onChanged }: Props): JSX.Element {
  const [inbox, setInbox] = useState<InboxResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [permission, setPermission] = useState(() => notificationPermission());
  const [wanted, setWanted] = useState(() => browserNotificationsWanted());
  const timer = useRef<number | null>(null);

  const refresh = useCallback(
    (signal?: AbortSignal) => {
      fetchInbox(token, signal)
        .then((result) => {
          setInbox(result);
          setError(null);
        })
        .catch((cause: unknown) => {
          if (signal?.aborted === true) return;
          setError(errorText(cause));
        });
    },
    [token],
  );

  const refreshSoon = useCallback(() => {
    if (timer.current !== null) return;
    timer.current = window.setTimeout(() => {
      timer.current = null;
      refresh();
      onChanged?.();
    }, 200);
  }, [onChanged, refresh]);

  useEffect(() => {
    const controller = new AbortController();
    refresh(controller.signal);
    return () => {
      controller.abort();
      if (timer.current !== null) {
        window.clearTimeout(timer.current);
        timer.current = null;
      }
    };
  }, [refresh]);

  useEventView(
    events,
    { kind: "inbox" },
    (event) => {
      // A notification, a Session's change (a Final approval given or a
      // Session resumed elsewhere) or a removed Session can all change the
      // inbox: refetch, coalesced. The `inbox` view carries all four.
      if (event.kind === "notification" || event.kind === "session" || event.kind === "session.removed" || event.kind === "notice") {
        refreshSoon();
      }
    },
    () => {
      refresh();
      onChanged?.();
    },
  );

  const approve = useCallback(
    (item: InboxItem) => {
      if (item.sessionId === null) return;
      setBusyId(item.id);
      giveFinalApproval(token, item.sessionId)
        .then(() => {
          setNotice("Final approval given.");
          refresh();
          onChanged?.();
        })
        .catch((cause: unknown) => setError(errorText(cause)))
        .finally(() => setBusyId(null));
    },
    [onChanged, refresh, token],
  );

  const dismiss = useCallback(
    (item: InboxItem) => {
      setBusyId(item.id);
      dismissInboxItem(token, item.id)
        .then(() => {
          setNotice("Dismissed.");
          refresh();
          onChanged?.();
        })
        .catch((cause: unknown) => setError(errorText(cause)))
        .finally(() => setBusyId(null));
    },
    [onChanged, refresh, token],
  );

  const enable = useCallback(() => {
    void enableBrowserNotifications().then((result) => {
      setPermission(result);
      setWanted(browserNotificationsWanted());
    });
  }, []);

  const disable = useCallback(() => {
    disableBrowserNotifications();
    setWanted(false);
  }, []);

  const items = inbox?.items ?? [];
  const notificationsOn = wanted && permission === "granted";

  return (
    <div className="stack">
      <section className="panel">
        <h2>Needs you</h2>
        <p className="muted" data-testid="inbox-count">
          {inbox === null ? "Loading…" : countText(inbox.count)}
        </p>
        {error !== null ? (
          <p className="error" role="alert" data-testid="inbox-error">
            {error}
          </p>
        ) : null}
        {notice !== null ? (
          <p className="status" data-testid="inbox-notice">
            {notice}
          </p>
        ) : null}
        {inbox !== null && items.length === 0 ? (
          <p className="muted" data-testid="inbox-empty">
            Nothing needs you: no Session is waiting for Final approval, none is blocked, no Agent asks
            anything, and no failure or notice is open.
          </p>
        ) : null}
        {items.length === 0 ? null : (
          <ul className="inbox" data-testid="inbox-list">
            {items.map((item) => (
              <li key={item.id} className="inbox-item" data-testid="inbox-item" data-kind={item.kind} data-item-id={item.id}>
                <div className="inbox-item-head">
                  <strong data-testid="inbox-item-title">{item.title}</strong>{" "}
                  <span className="badge" data-testid="inbox-item-kind" data-kind={item.kind}>
                    {item.kind.replace(/_/g, " ")}
                  </span>
                </div>
                <p className="muted" data-testid="inbox-item-text">
                  {item.text}
                </p>
                <div className="inbox-item-actions">
                  {item.sessionId === null ? null : (
                    <button
                      type="button"
                      className="link"
                      data-testid="inbox-open-session"
                      onClick={() => {
                        onOpenSession(item.sessionId as string);
                      }}
                    >
                      Open the Session
                    </button>
                  )}
                  {item.kind === "final_approval_needed" ? (
                    <button
                      type="button"
                      data-testid="inbox-give-final-approval"
                      disabled={busyId === item.id}
                      onClick={() => approve(item)}
                    >
                      Give Final approval
                    </button>
                  ) : null}
                  {item.dismissible ? (
                    <button
                      type="button"
                      className="link"
                      data-testid="inbox-dismiss"
                      disabled={busyId === item.id}
                      onClick={() => dismiss(item)}
                    >
                      Dismiss
                    </button>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="panel">
        <h2>Browser notifications</h2>
        <p className="muted">
          While this Dashboard is open, show a browser notification for Final approval needed, a blocked Session, an
          Agent that needs an answer, a finished or failed Session, and the owner-only disk guard and crash notices. The browser asks for permission
          when you click the button; the choice is kept in this browser. Real OS notifications are the browser&apos;s
          job, and a browser without the Notification API simply shows none.
        </p>
        <p data-testid="browser-notifications-status" data-state={notificationsOn ? "on" : permission === "unsupported" ? "unsupported" : permission === "denied" ? "denied" : wanted ? "wanted" : "off"}>
          {!notificationsSupported()
            ? "This browser has no Notification API: browser notifications are not available."
            : permission === "denied"
              ? "This browser refused notifications for the Dashboard. Allow them in the browser's site settings."
              : notificationsOn
                ? "Browser notifications are on."
                : "Browser notifications are off."}
        </p>
        {!notificationsSupported() || permission === "denied" ? null : notificationsOn ? (
          <button type="button" data-testid="disable-browser-notifications" onClick={disable}>
            Turn browser notifications off
          </button>
        ) : (
          <button type="button" data-testid="enable-browser-notifications" onClick={enable}>
            Enable browser notifications
          </button>
        )}
      </section>
    </div>
  );
}
