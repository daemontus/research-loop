/**
 * Browser notifications for the Dashboard (ticket 15).
 *
 * The Dashboard asks the browser for permission only when the Operator clicks
 * **Enable browser notifications** (a user gesture, as browsers require), and
 * remembers the choice in `localStorage`. While it is on, the page's one
 * WebSocket delivers a `notification` event for every notification the Factory
 * raises — Final approval needed, Session blocked, Session finished or failed,
 * and the Owner-only disk guard and crash notices — and the page shows a
 * browser `Notification` for it.
 *
 * What this is **not**: an OS-level notification service. A browser
 * notification is the browser's job: it appears only while the Dashboard is
 * open, only if the Operator allowed it, and only in browsers that have the
 * `Notification` API at all. Nothing here polls: the events come over the
 * WebSocket the Dashboard already has.
 *
 * Clicking a notification focuses the Dashboard window and opens the Session
 * it is about (`#/sessions/<id>`, the deep link that works for every
 * Workflow) — or the needs-you inbox for an owner-only notice.
 */
import type { Notification as FactoryNotification, NotificationKind } from "./api.ts";

/** Where the Operator's "notify me in the browser" choice is kept. */
export const BROWSER_NOTIFICATIONS_KEY = "pat-a-mat.browserNotifications";

/** The kinds a browser notification is shown for (ticket 15; `pr_ready` is ticket 31's). */
export const BROWSER_NOTIFIED_KINDS: readonly NotificationKind[] = [
  "final_approval_needed",
  "session_blocked",
  "session_finished",
  "session_failed",
  "question_asked",
  "disk_guard",
  "crash",
  "pr_ready",
  "github_access",
];

/** True when this browser has the Notification API at all. */
export function notificationsSupported(): boolean {
  return typeof window !== "undefined" && "Notification" in window;
}

/** The permission the browser reports: `granted`, `denied`, `default`, or `unsupported`. */
export function notificationPermission(): "granted" | "denied" | "default" | "unsupported" {
  if (!notificationsSupported()) return "unsupported";
  const permission = window.Notification.permission;
  return permission === "granted" || permission === "denied" ? permission : "default";
}

/** Whether the Operator asked for browser notifications in this browser. */
export function browserNotificationsWanted(): boolean {
  try {
    return window.localStorage.getItem(BROWSER_NOTIFICATIONS_KEY) === "on";
  } catch {
    return false;
  }
}

/** True when a browser notification would be shown right now. */
export function browserNotificationsEnabled(): boolean {
  return browserNotificationsWanted() && notificationPermission() === "granted";
}

/**
 * Ask the browser for permission (call this from a click) and remember the
 * choice. Resolves with the permission the browser ended up giving.
 */
export async function enableBrowserNotifications(): Promise<"granted" | "denied" | "default" | "unsupported"> {
  if (!notificationsSupported()) return "unsupported";
  let permission = notificationPermission();
  if (permission === "default") {
    try {
      permission = await window.Notification.requestPermission();
    } catch {
      permission = notificationPermission();
    }
  }
  try {
    window.localStorage.setItem(BROWSER_NOTIFICATIONS_KEY, permission === "granted" ? "on" : "off");
  } catch {
    // A browser that refuses localStorage still shows notifications this page view.
  }
  return permission;
}

/** Turn browser notifications off again. */
export function disableBrowserNotifications(): void {
  try {
    window.localStorage.setItem(BROWSER_NOTIFICATIONS_KEY, "off");
  } catch {
    // nothing to remember
  }
}

/**
 * Where clicking a notification takes the Operator: the Session's page (the
 * deep link that works for every Workflow), or the needs-you inbox for an
 * owner-only notice, which is about the Factory and not one Session.
 */
export function hrefForNotification(notification: FactoryNotification): string {
  if (notification.sessionId === null) return "#/inbox";
  return `#/sessions/${encodeURIComponent(notification.sessionId)}`;
}

/** What a browser notification says: its title and one paragraph of body. */
export function browserNotificationBody(notification: FactoryNotification): { title: string; body: string } {
  return { title: notification.title, body: notification.message };
}

/**
 * Show one browser notification, if the Operator enabled them and the browser
 * allowed it. Never throws: a browser that refuses (or has no Notification
 * API) must not break the page.
 */
export function showBrowserNotification(
  notification: FactoryNotification,
  onClick: (href: string) => void,
): boolean {
  if (!browserNotificationsEnabled()) return false;
  if (!BROWSER_NOTIFIED_KINDS.includes(notification.kind)) return false;
  const { title, body } = browserNotificationBody(notification);
  try {
    const shown = new window.Notification(title, { body, tag: notification.id });
    const href = hrefForNotification(notification);
    shown.onclick = (): void => {
      try {
        window.focus();
      } catch {
        // focusing is the browser's call
      }
      onClick(href);
      try {
        shown.close();
      } catch {
        // already closed
      }
    };
    return true;
  } catch {
    return false;
  }
}
