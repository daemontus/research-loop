/**
 * The Dashboard's client for the daemon API.
 *
 * The API token is entered once in the page and kept in `localStorage`. It is
 * never put in a URL: every request carries it as an `Authorization: Bearer`
 * header. (Ticket 11 turns this into the real Dashboard, with a WebSocket
 * instead of polling; the token handling stays the same.)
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

export type SessionStatus =
  | "worker_working"
  | "reviewer_reviewing"
  | "awaiting_final_approval"
  | "completed"
  | "failed"
  | "aborted";

export interface AgentSummary {
  id: string;
  sessionId: string;
  slot: string;
  role: "worker" | "reviewer";
  model: string;
  status: "idle" | "working" | "done" | "failed";
  createdAt: string;
  updatedAt: string;
}

export interface Session {
  id: string;
  workflow: string;
  prompt: string;
  model: string;
  autoApproveFinal: boolean;
  status: SessionStatus;
  /** True while the Session is paused: no new model requests until it is resumed. */
  paused: boolean;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  agents: AgentSummary[];
}

export interface TranscriptEntry {
  seq: number;
  id: string;
  at: string;
  sessionId: string;
  agentId: string;
  slot: string;
  role: "system" | "user" | "assistant" | "toolResult";
  source: "system-prompt" | "factory" | "agent" | "tool";
  purpose?: "task" | "review" | "changes-requested" | "nudge";
  message: unknown;
}

export interface TranscriptPage {
  agentId: string;
  slot: string;
  entries: TranscriptEntry[];
  nextCursor: string | null;
  total: number;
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

async function request<T>(token: string, path: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(path, { ...init, headers: { ...headers, ...(init.headers ?? {}) } });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      body !== null && typeof body === "object" && "error" in body
        ? (body as ApiError).error.message
        : `HTTP ${response.status}`;
    throw new Error(message);
  }
  return body as T;
}

/** Call `GET /api/health` with the token. */
export async function fetchHealth(token: string, signal?: AbortSignal): Promise<Health> {
  return await request<Health>(token, "/api/health", signal === undefined ? {} : { signal });
}

/** `GET /api/sessions`: every Session, newest first. */
export async function fetchSessions(token: string, signal?: AbortSignal): Promise<Session[]> {
  const body = await request<{ sessions: Session[] }>(token, "/api/sessions", signal === undefined ? {} : { signal });
  return body.sessions;
}

/** `GET /api/sessions/{id}`. */
export async function fetchSession(token: string, id: string, signal?: AbortSignal): Promise<Session> {
  return await request<Session>(token, `/api/sessions/${encodeURIComponent(id)}`, signal === undefined ? {} : { signal });
}

/** `POST /api/sessions`: launch a Session with a prompt and a model. */
export async function launchSession(
  token: string,
  request_: { prompt: string; model: string },
  signal?: AbortSignal,
): Promise<Session> {
  return await request<Session>(token, "/api/sessions", {
    method: "POST",
    body: JSON.stringify(request_),
    ...(signal === undefined ? {} : { signal }),
  });
}

/** `POST /api/sessions/{id}/pause`: stop new model requests for the Session. */
export async function pauseSession(token: string, id: string, signal?: AbortSignal): Promise<Session> {
  return await sessionControl(token, id, "pause", signal);
}

/** `POST /api/sessions/{id}/resume`: let a paused Session carry on. */
export async function resumeSession(token: string, id: string, signal?: AbortSignal): Promise<Session> {
  return await sessionControl(token, id, "resume", signal);
}

/** `POST /api/sessions/{id}/abort`: end the Session in the terminal `aborted` status. */
export async function abortSession(token: string, id: string, signal?: AbortSignal): Promise<Session> {
  return await sessionControl(token, id, "abort", signal);
}

async function sessionControl(
  token: string,
  id: string,
  action: "pause" | "resume" | "abort",
  signal?: AbortSignal,
): Promise<Session> {
  return await request<Session>(token, `/api/sessions/${encodeURIComponent(id)}/${action}`, {
    method: "POST",
    body: JSON.stringify({}),
    ...(signal === undefined ? {} : { signal }),
  });
}

/** `POST /api/sessions/{id}/final-approval`: the Operator signs off. */
export async function giveFinalApproval(token: string, id: string, signal?: AbortSignal): Promise<Session> {
  return await request<Session>(token, `/api/sessions/${encodeURIComponent(id)}/final-approval`, {
    method: "POST",
    body: JSON.stringify({}),
    ...(signal === undefined ? {} : { signal }),
  });
}

/** `GET /api/sessions/{id}/agents/{slot}/transcript`: one page of an Agent's transcript. */
export async function fetchTranscript(
  token: string,
  id: string,
  slot: string,
  after: number,
  limit = 200,
  signal?: AbortSignal,
): Promise<TranscriptPage> {
  const query = `after=${after}&limit=${limit}`;
  return await request<TranscriptPage>(
    token,
    `/api/sessions/${encodeURIComponent(id)}/agents/${encodeURIComponent(slot)}/transcript?${query}`,
    signal === undefined ? {} : { signal },
  );
}
