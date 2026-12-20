import { useCallback, useEffect, useRef, useState, type JSX } from "react";

import { fetchSession, fetchTranscript, type Session, type TranscriptEntry } from "../api.ts";
import { readMessage, statusLabel } from "../format.ts";

const POLL_MS = 1500;
const PAGE_SIZE = 200;

interface Props {
  token: string;
  sessionId: string;
  slot: string;
  onBack: () => void;
}

const ROLE_TITLES: Record<string, string> = {
  system: "system prompt",
  user: "Factory",
  assistant: "Agent",
  toolResult: "tool",
};

/** One Agent's transcript: every message sent to or received from its AgentRuntime, in order. */
export function TranscriptView({ token, sessionId, slot, onBack }: Props): JSX.Element {
  const [session, setSession] = useState<Session | null>(null);
  const [entries, setEntries] = useState<TranscriptEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const cursor = useRef(0);

  /** Pull everything after the cursor, page by page. */
  const pump = useCallback(
    async (signal: AbortSignal): Promise<void> => {
      for (;;) {
        const page = await fetchTranscript(token, sessionId, slot, cursor.current, PAGE_SIZE, signal);
        if (page.entries.length > 0) {
          cursor.current = page.entries[page.entries.length - 1]?.seq ?? cursor.current;
          setEntries((current) => [...current, ...page.entries]);
        }
        if (page.nextCursor === null) return;
      }
    },
    [sessionId, slot, token],
  );

  useEffect(() => {
    const controller = new AbortController();
    cursor.current = 0;
    setEntries([]);
    const tick = (): void => {
      pump(controller.signal)
        .then(() => {
          if (!controller.signal.aborted) setError(null);
        })
        .catch((cause: unknown) => {
          if (controller.signal.aborted) return;
          setError(cause instanceof Error ? cause.message : String(cause));
        });
      fetchSession(token, sessionId, controller.signal)
        .then((result) => {
          if (!controller.signal.aborted) setSession(result);
        })
        .catch(() => {
          // The Session error is shown by the transcript error above when it matters.
        });
    };
    tick();
    const timer = window.setInterval(tick, POLL_MS);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [pump, sessionId, token]);

  return (
    <div className="stack">
      <section className="panel">
        <button type="button" className="link" onClick={onBack}>
          ← Session
        </button>
        <h2>
          {slot} transcript{" "}
          {session === null ? null : (
            <span className={`badge status-${session.status}`} data-testid="session-status">
              {statusLabel(session.status)}
            </span>
          )}
        </h2>
        {error !== null ? (
          <p className="error" role="alert">
            {error}
          </p>
        ) : null}
        {entries.length === 0 ? <p className="status">No messages yet.</p> : null}
        <ol className="transcript" data-testid="transcript">
          {entries.map((entry) => {
            const view = readMessage(entry);
            return (
              <li key={entry.id} data-testid="transcript-entry" data-role={entry.role} className={`entry role-${entry.role}`}>
                <div className="entry-head">
                  <span className="role">{ROLE_TITLES[entry.role] ?? entry.role}</span>
                  {view.tool === undefined ? null : (
                    <span className={view.tool.isError ? "tool-name is-error" : "tool-name"}>
                      {view.tool.name}
                      {view.tool.isError ? " (error)" : ""}
                    </span>
                  )}
                  {entry.purpose === undefined ? null : <span className="muted">· {entry.purpose}</span>}
                  <span className="muted">· #{entry.seq}</span>
                </div>
                {entry.role === "system" ? (
                  <details>
                    <summary>{view.text.length} characters of system prompt</summary>
                    <pre className="text">{view.text}</pre>
                  </details>
                ) : (
                  <>
                    {view.thinking === "" ? null : <pre className="text thinking">{view.thinking}</pre>}
                    {view.text === "" ? null : <pre className="text">{view.text}</pre>}
                    {view.images > 0 ? <p className="muted">[{view.images} image block]</p> : null}
                    {view.toolCalls.map((call, index) => (
                      <div className="tool-call" key={index}>
                        <span className="tool-name">{call.name}</span>
                        <pre className="text">{call.arguments}</pre>
                      </div>
                    ))}
                  </>
                )}
              </li>
            );
          })}
        </ol>
      </section>
    </div>
  );
}
