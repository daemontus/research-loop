/**
 * The Dashboard's client for the daemon API.
 *
 * The API token is entered once in the page and kept in `localStorage`. It is
 * never put in a URL: every request carries it as an `Authorization: Bearer`
 * header. (Ticket 11 turns this into the real Dashboard; the token handling
 * stays the same.)
 */

const TOKEN_KEY = "pat-a-mat.token";

export interface Health {
  status: "ok";
  name: string;
  version: string;
  startedAt: string;
  uptimeSeconds: number;
}

export interface ApiError {
  error: { code: string; message: string };
}

/** The token the Operator entered, or null. */
export function storedToken(): string | null {
  try {
    return window.localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function storeToken(token: string): void {
  try {
    window.localStorage.setItem(TOKEN_KEY, token);
  } catch {
    // A browser that refuses localStorage still works for this page view.
  }
}

export function forgetToken(): void {
  try {
    window.localStorage.removeItem(TOKEN_KEY);
  } catch {
    // ignore
  }
}

/** Call `GET /api/health` with the token. */
export async function fetchHealth(token: string, signal?: AbortSignal): Promise<Health> {
  const response = await fetch("/api/health", {
    headers: { Authorization: `Bearer ${token}` },
    signal,
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      body !== null && typeof body === "object" && "error" in body
        ? (body as ApiError).error.message
        : `HTTP ${response.status}`;
    throw new Error(message);
  }
  return body as Health;
}
