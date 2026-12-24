import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type JSX,
  type UIEvent,
} from "react";
import { useVirtualizer } from "@tanstack/react-virtual";

import {
  errorText,
  fetchCompactions,
  fetchJobs,
  fetchSession,
  fetchTranscript,
  sendHumanMessage,
  type Compaction,
  type Job,
  type Session,
  type TranscriptDeltaEvent,
  type TranscriptEntry,
} from "../api.ts";
import { formatCostMicros, formatTokens } from "../cost.ts";
import { useLiveRecord } from "../hooks.ts";
import { appendEntries } from "../transcript-entries.ts";
import { useEventView, type EventClient, type ResyncInfo } from "../events.ts";
import { entryRoleTitle, isTerminalStatus, readMessage, skipsSessionPage } from "../format.ts";
import { SessionControls } from "./SessionControls.tsx";
import { SessionOutcome } from "./SessionOutcome.tsx";

/** Entries one page asks for; the server caps a page at 500. */
const PAGE_SIZE = 200;
/** Entries one catch-up page asks for after a reconnect or a frame gap. */
const CATCH_UP_PAGE = 500;

interface Props {
  token: string;
  sessionId: string;
  slot: string;
  /** The page's one WebSocket client; this page subscribes to one Agent's transcript view. */
  events: EventClient | null;
  /** Open another Agent's transcript of the same Session. */
  onOpenTranscript: (sessionId: string, slot: string) => void;
  /** Back to the factory overview. */
  onBack: () => void;
  /** Open the Session page when its Workflow has one (a one-shot Session skips it). */
  onOpenSession: (sessionId: string) => void;
}

type Row =
  | { kind: "entry"; key: string; entry: TranscriptEntry }
  | { kind: "partial"; key: "partial" };

interface PartialMessage {
  text: string;
  thinking: string;
}

/** One transcript entry: who said it, which tool it was, and its content. */
function EntryRow({ entry }: { entry: TranscriptEntry }): JSX.Element {
  const view = readMessage(entry);
  return (
    <article data-testid="transcript-entry" data-seq={entry.seq} data-role={entry.role} className={`entry role-${entry.role}`}>
      <div className="entry-head">
        <span className="role">{entryRoleTitle(entry.role)}</span>
        {view.tool === undefined ? null : (
          <span className={view.tool.isError ? "tool-name is-error" : "tool-name"}>
            {view.tool.name}
            {view.tool.isError ? " (error)" : ""}
          </span>
        )}
        {entry.purpose === undefined ? null : (
          <span className="muted">· {entry.source === "operator" ? "Operator" : entry.purpose}</span>
        )}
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
    </article>
  );
}

/** One background Job of this Agent (ticket 24): its id, command, status and exit code. */
function JobRow({ job }: { job: Job }): JSX.Element {
  return (
    <li className="job" data-testid="job" data-job-id={job.id} data-status={job.status}>
      <span className="job-id" data-testid="job-id">
        {job.id}
      </span>
      <span className={`badge job-${job.status}`} data-testid="job-status" data-status={job.status}>
        {job.status}
      </span>
      <span className="job-exit" data-testid="job-exit" data-exit-code={job.exitCode === null ? "" : String(job.exitCode)}>
        {job.exitCode === null ? "no exit code" : `exit ${job.exitCode}`}
      </span>
      <code className="job-command" data-testid="job-command">
        {job.command}
      </code>
      <span className="muted job-time" data-testid="job-started">
        started {job.startedAt}
      </span>
      {job.finishedAt === null ? null : (
        <span className="muted job-time" data-testid="job-finished">
          finished {job.finishedAt}
        </span>
      )}
      {job.status === "running" ? null : (
        <span className="muted" data-testid="job-log">
          {job.logPath}
        </span>
      )}
    </li>
  );
}

/**
 * One compaction of this Agent's context (ticket 26): the strategy, the token
 * estimate before → after, the budget it exceeded and the cost of the
 * compaction model's calls (— when the strategy called no model, as
 * truncation does not).
 */
function CompactionRow({ compaction }: { compaction: Compaction }): JSX.Element {
  const cost =
    compaction.costMicros === null
      ? "no cost"
      : `${formatCostMicros(compaction.costMicros)} (${compaction.costMicros} micro-USD)`;
  return (
    <li
      className="compaction"
      data-testid="compaction"
      data-compaction-id={compaction.id}
      data-seq={compaction.seq}
      data-strategy={compaction.strategy}
      data-over-budget={compaction.overBudget ? "true" : "false"}
    >
      <span className="compaction-seq" data-testid="compaction-seq">
        #{compaction.seq}
      </span>
      <span className="badge compaction-strategy" data-testid="compaction-strategy">
        {compaction.strategy}
      </span>
      <span className="compaction-tokens" data-testid="compaction-tokens">
        {`${formatTokens(compaction.tokensBefore)} → ${formatTokens(compaction.tokensAfter)} tokens`}
      </span>
      <span className="muted" data-testid="compaction-budget">
        {compaction.overBudget
          ? `still over the budget of ${formatTokens(compaction.budget)}`
          : `budget ${formatTokens(compaction.budget)}`}
      </span>
      <span className="compaction-cost" data-testid="compaction-cost">
        {cost}
      </span>
      {compaction.compactionModel === null ? null : (
        <span className="muted" data-testid="compaction-model">
          {compaction.compactionModel}
        </span>
      )}
      {compaction.notes === null ? null : (
        <span className="muted" data-testid="compaction-notes">
          {compaction.notes}
        </span>
      )}
      <span className="muted compaction-time" data-testid="compaction-at">
        {compaction.at}
      </span>
    </li>
  );
}

/** The assistant message that is streaming right now: partial tokens, never a transcript entry. */
function PartialRow({ partial }: { partial: PartialMessage }): JSX.Element {
  return (
    <article data-testid="transcript-partial" data-role="assistant" className="entry role-assistant partial">
      <div className="entry-head">
        <span className="role">Agent</span>
        <span className="muted">· streaming…</span>
      </div>
      {partial.thinking === "" ? null : <pre className="text thinking">{partial.thinking}</pre>}
      {partial.text === "" ? null : <pre className="text">{partial.text}</pre>}
    </article>
  );
}

/**
 * One Agent's transcript (level 3 of the Dashboard hierarchy, ticket 11): a
 * **windowed list** (TanStack Virtual) over pages of the JSONL transcript read
 * by cursor, with live streaming.
 *
 * - Initial load asks for the **newest** page (a one-entry page from the start
 *   tells the newest `seq`, then `before=<seq+1>` returns the newest entries),
 *   so a 20 000-entry transcript opens at the end instead of the beginning.
 * - Scrolling near the top fetches the next older page with `before=<first
 *   seq>` and keeps the view where it was; only rendered rows are in the DOM.
 * - The `transcript` subscription of the page's one WebSocket adds new
 *   finalized entries (`transcript.entry`), replaces the partial text of the
 *   streaming message (`transcript.delta`) and updates the Session header.
 * - On reconnect, overflow or a frame gap the page catches up from the last
 *   `seq` it holds over REST, so nothing is duplicated or lost.
 */
export function TranscriptView({
  token,
  sessionId,
  slot,
  events,
  onOpenTranscript,
  onBack,
  onOpenSession,
}: Props): JSX.Element {
  const record = useLiveRecord<Session>();
  const { value: session, answer } = record;
  const [entries, setEntries] = useState<TranscriptEntry[]>([]);
  const [hasOlder, setHasOlder] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busyOlder, setBusyOlder] = useState(false);
  const [partial, setPartial] = useState<PartialMessage | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The human message the Operator is typing for this Agent (ticket 12). */
  const [humanText, setHumanText] = useState<string>("");
  const [sending, setSending] = useState(false);
  /** This Agent's background Jobs (ticket 24), oldest first. */
  const [jobs, setJobs] = useState<Job[]>([]);
  /** This Agent's compactions (ticket 26), oldest first. */
  const [compactions, setCompactions] = useState<Compaction[]>([]);

  const entriesRef = useRef<TranscriptEntry[]>([]);
  const hasOlderRef = useRef(false);
  const loadedRef = useRef(false);
  const loadingOlderRef = useRef(false);
  /** The catch-up that is running, if any. */
  const catchingUpRef = useRef<{ again: boolean } | null>(null);
  const partialRef = useRef<PartialMessage | null>(null);
  /** Bumped on every slot change or reload so a stale response is ignored. */
  const generationRef = useRef(0);
  /** When a page was prepended, scroll to this row so the reading position stays put. */
  const pendingPrependRef = useRef<number | null>(null);
  const stickToBottomRef = useRef(true);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const commitEntries = useCallback((next: TranscriptEntry[]): void => {
    entriesRef.current = next;
    setEntries(next);
  }, []);

  /** Read this Agent's Jobs over REST (the initial load, and after a reconnect). */
  const refreshJobs = useCallback(
    (signal?: AbortSignal): void => {
      fetchJobs(token, sessionId, slot, signal)
        .then((list) => {
          if (signal?.aborted === true) return;
          setJobs(list);
        })
        .catch(() => {
          // The transcript's own error covers a Session that cannot be read yet.
        });
    },
    [sessionId, slot, token],
  );

  /** Read this Agent's compactions over REST (the initial load, and after a reconnect). */
  const refreshCompactions = useCallback(
    (signal?: AbortSignal): void => {
      fetchCompactions(token, sessionId, slot, signal)
        .then((list) => {
          if (signal?.aborted === true) return;
          setCompactions(list);
        })
        .catch(() => {
          // The transcript's own error covers a Session that cannot be read yet.
        });
    },
    [sessionId, slot, token],
  );

  /** One compaction happened (a `compaction` event): replace it, or add it if it is new. */
  const applyCompaction = useCallback((compaction: Compaction): void => {
    setCompactions((current) => {
      const index = current.findIndex((entry) => entry.id === compaction.id);
      if (index === -1) return [...current, compaction];
      const next = current.slice();
      next[index] = compaction;
      return next;
    });
  }, []);

  /** One Job changed (a `job.updated` event): replace it, or add it if it is new. */
  const applyJob = useCallback((job: Job): void => {
    setJobs((current) => {
      const index = current.findIndex((entry) => entry.id === job.id);
      if (index === -1) return [...current, job];
      const next = current.slice();
      next[index] = job;
      return next;
    });
  }, []);

  const refreshSession = useCallback((): void => {
    answer(fetchSession(token, sessionId)).catch((cause: unknown) => setError(errorText(cause)));
  }, [answer, sessionId, token]);

  /** Read the newest page (and any entry appended while it loaded), then show it. */
  const loadInitial = useCallback(
    async (signal: AbortSignal): Promise<void> => {
      const generation = ++generationRef.current;
      loadedRef.current = false;
      setLoaded(false);
      setLoading(true);
      setError(null);
      // One tiny page from the start tells the newest `seq` without reading
      // the transcript; the page itself is then the newest `PAGE_SIZE` entries.
      const head = await fetchTranscript(token, sessionId, slot, { after: 0, limit: 1 }, signal);
      if (generationRef.current !== generation) return;
      const page =
        head.lastSeq === 0
          ? head
          : await fetchTranscript(token, sessionId, slot, { before: head.lastSeq + 1, limit: PAGE_SIZE }, signal);
      if (generationRef.current !== generation) return;
      commitEntries(page.entries);
      hasOlderRef.current = page.hasOlder;
      setHasOlder(page.hasOlder);
      partialRef.current = null;
      setPartial(null);
      stickToBottomRef.current = true;
      loadedRef.current = true;
      setLoading(false);
      setLoaded(true);
    },
    [commitEntries, sessionId, slot, token],
  );

  /**
   * Read what is newer than the last entry held: once the first page is shown,
   * and after a reconnect, a dropped burst or a gap. One read runs at a time; a
   * call made meanwhile makes it read once more.
   */
  const catchUp = useCallback(async (): Promise<void> => {
    if (!loadedRef.current) return;
    if (catchingUpRef.current !== null) {
      catchingUpRef.current.again = true;
      return;
    }
    const run = { again: true };
    catchingUpRef.current = run;
    const generation = generationRef.current;
    try {
      while (run.again) {
        run.again = false;
        for (;;) {
          const last = entriesRef.current.at(-1)?.seq ?? 0;
          const page = await fetchTranscript(token, sessionId, slot, { after: last, limit: CATCH_UP_PAGE });
          if (generationRef.current !== generation) return;
          if (page.lastSeq < last) {
            // The transcript shrank under us (a truncation): start again from its newest page.
            await loadInitial(new AbortController().signal);
            return;
          }
          commitEntries(appendEntries(entriesRef.current, page.entries));
          if (page.entries.length === 0 || !page.hasMore) break;
        }
      }
    } catch (cause) {
      if (generationRef.current === generation) setError(errorText(cause));
    } finally {
      if (catchingUpRef.current === run) catchingUpRef.current = null;
    }
  }, [commitEntries, loadInitial, sessionId, slot, token]);

  /** The page just older than the first entry held, prepended without moving the view. */
  const loadOlder = useCallback(async (): Promise<void> => {
    if (loadingOlderRef.current || !hasOlderRef.current) return;
    const firstSeq = entriesRef.current[0]?.seq;
    if (firstSeq === undefined) return;
    loadingOlderRef.current = true;
    setBusyOlder(true);
    const generation = generationRef.current;
    try {
      const page = await fetchTranscript(token, sessionId, slot, { before: firstSeq, limit: PAGE_SIZE });
      if (generationRef.current !== generation) return;
      const currentFirst = entriesRef.current[0]?.seq ?? firstSeq;
      const older = page.entries.filter((entry) => entry.seq < currentFirst);
      if (older.length > 0) {
        commitEntries([...older, ...entriesRef.current]);
        pendingPrependRef.current = older.length;
      }
      hasOlderRef.current = page.hasOlder;
      setHasOlder(page.hasOlder);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      loadingOlderRef.current = false;
      setBusyOlder(false);
    }
  }, [commitEntries, sessionId, slot, token]);

  /** Add one finalized entry that arrived over the WebSocket. */
  const applyLiveEntry = useCallback(
    (entry: TranscriptEntry): void => {
      if (!loadedRef.current) return;
      const current = entriesRef.current;
      const last = current.at(-1)?.seq ?? 0;
      if (entry.seq <= last) return;
      if (entry.seq !== last + 1) {
        // Something was missed (for example while the socket was down): read
        // the gap over REST rather than show a hole in the conversation.
        void catchUp();
        return;
      }
      commitEntries([...current, entry]);
    },
    [catchUp, commitEntries],
  );

  const applyDelta = useCallback((event: TranscriptDeltaEvent): void => {
    if (event.phase === "reset") {
      partialRef.current = null;
      setPartial(null);
      return;
    }
    if (event.phase === "start") {
      const next: PartialMessage = { text: "", thinking: "" };
      partialRef.current = next;
      setPartial(next);
      return;
    }
    const delta = event.text ?? "";
    if (delta === "") return;
    const current = partialRef.current ?? { text: "", thinking: "" };
    const next: PartialMessage =
      (event.field ?? "text") === "thinking"
        ? { ...current, thinking: current.thinking + delta }
        : { ...current, text: current.text + delta };
    partialRef.current = next;
    setPartial(next);
  }, []);

  // Open (or switch to) this Agent's transcript: fetch the newest page and the
  // Session record, then follow the transcript view of the page's WebSocket.
  useEffect(() => {
    const controller = new AbortController();
    entriesRef.current = [];
    setEntries([]);
    hasOlderRef.current = false;
    setHasOlder(false);
    partialRef.current = null;
    setPartial(null);
    loadedRef.current = false;
    setLoaded(false);
    setJobs([]);
    setCompactions([]);
    refreshSession();
    refreshJobs(controller.signal);
    refreshCompactions(controller.signal);
    loadInitial(controller.signal)
      // What was appended while the page loaded was not applied as an event.
      .then(() => catchUp())
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        setError(errorText(cause));
        setLoading(false);
      });
    return () => {
      controller.abort();
      generationRef.current += 1;
      catchingUpRef.current = null;
    };
  }, [catchUp, loadInitial, refreshJobs, refreshCompactions, refreshSession]);

  useEventView(
    events,
    { kind: "transcript", sessionId, slot },
    (event, view) => {
      if (view.kind !== "transcript") return;
      if (event.kind === "session") {
        if (event.session.id === sessionId) record.event(event.session);
        return;
      }
      // Owner notices, notifications and a Session's removal (tickets 14 and
      // 15) are not transcript events: the App's shell handles them, and a
      // removed Session simply stops producing entries.
      if (event.kind === "notice" || event.kind === "session.removed" || event.kind === "notification") return;
      // A background Job of this Agent changed (ticket 24): the Jobs panel
      // follows it without polling.
      if (event.kind === "job.updated") {
        if (event.sessionId === sessionId && event.slot === slot) applyJob(event.job);
        return;
      }
      // A compaction of this Agent's context (ticket 26): the Compaction
      // panel follows it without polling.
      if (event.kind === "compaction") {
        if (event.sessionId === sessionId && event.slot === slot) applyCompaction(event.compaction);
        return;
      }
      if (event.kind === "transcript.entry" || event.kind === "transcript.delta") {
        if (event.sessionId !== sessionId || event.slot !== slot) return;
      }
      if (event.kind === "transcript.entry") {
        // The finalized message replaces whatever partial text the stream showed.
        if (partialRef.current !== null) {
          partialRef.current = null;
          setPartial(null);
        }
        applyLiveEntry(event.entry);
        return;
      }
      applyDelta(event);
    },
    (_info: ResyncInfo) => {
      refreshSession();
      refreshJobs();
      refreshCompactions();
      void catchUp();
    },
  );

  const rows = useMemo<Row[]>(() => {
    const list: Row[] = entries.map((entry) => ({ kind: "entry", key: `e:${entry.seq}`, entry }));
    if (partial !== null && (partial.text !== "" || partial.thinking !== "")) {
      list.push({ kind: "partial", key: "partial" });
    }
    return list;
  }, [entries, partial]);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 88,
    overscan: 6,
    getItemKey: (index) => rows[index]?.key ?? index,
  });
  const virtualItems = virtualizer.getVirtualItems();

  // Keep the view anchored: after a prepend, the row that was on top stays on
  // top; while the Operator is following the end of the conversation, stay at
  // the bottom.
  useLayoutEffect(() => {
    const target = pendingPrependRef.current;
    if (target !== null) {
      pendingPrependRef.current = null;
      virtualizer.scrollToIndex(target, { align: "start" });
      return;
    }
    const scrollToBottom = (): void => {
      const element = scrollRef.current;
      if (element !== null) element.scrollTop = element.scrollHeight;
    };
    if (stickToBottomRef.current) {
      scrollToBottom();
      const frame = window.requestAnimationFrame(scrollToBottom);
      return () => window.cancelAnimationFrame(frame);
    }
    return undefined;
  }, [entries, partial, virtualizer]);

  const onScroll = useCallback(
    (event: UIEvent<HTMLDivElement>): void => {
      const element = event.currentTarget;
      const fromBottom = element.scrollHeight - element.scrollTop - element.clientHeight;
      stickToBottomRef.current = fromBottom < 80;
      if (element.scrollTop < 240) void loadOlder();
    },
    [loadOlder],
  );

  const showSessionLink = session !== null && !skipsSessionPage(session.workflow);

  /** Send a human message to this Agent (ticket 12): the Agent wakes with it and its Container restarts lazily. */
  const sendHuman = useCallback(
    (event: FormEvent<HTMLFormElement>): void => {
      event.preventDefault();
      const text = humanText.trim();
      if (text === "" || sending) return;
      setSending(true);
      sendHumanMessage(token, sessionId, slot, text)
        .then(() => {
          setHumanText("");
          setError(null);
        })
        .catch((cause: unknown) => {
          setError(errorText(cause));
        })
        .finally(() => {
          setSending(false);
        });
    },
    [humanText, sending, sessionId, slot, token],
  );

  return (
    <div className="stack">
      <section className="panel transcript-panel">
        <div className="crumbs">
          <button type="button" className="link" data-testid="back-to-overview" onClick={onBack}>
            ← Factory
          </button>
          {showSessionLink ? (
            <button type="button" className="link" data-testid="open-session-page" onClick={() => onOpenSession(sessionId)}>
              Session
            </button>
          ) : null}
        </div>
        <h2>
          {slot} transcript{" "}
          {session === null ? null : <span className="muted">· {session.prompt}</span>}
        </h2>
        {error !== null ? (
          <p className="error" role="alert">
            {error}
          </p>
        ) : null}
        {session === null ? null : (
          <>
            <SessionControls
              token={token}
              session={session}
              onAnswer={answer}
              onError={(message) => setError(message)}
            />
            <SessionOutcome token={token} session={session} onAnswer={answer} />
            <div className="agent-tabs" data-testid="agent-tabs">
              {session.agents.map((agent) => (
                <button
                  key={agent.id}
                  type="button"
                  className={agent.slot === slot ? "tab active" : "tab"}
                  data-testid={`agent-link-${agent.slot}`}
                  data-active={agent.slot === slot ? "true" : "false"}
                  onClick={() => onOpenTranscript(sessionId, agent.slot)}
                >
                  {agent.slot}
                  <span className={`badge status-${agent.status}`}>{agent.status}</span>
                  <span
                    className={`badge container-${agent.container}`}
                    data-testid={`agent-container-${agent.slot}`}
                    data-container={agent.container}
                  >
                    container {agent.container}
                  </span>
                </button>
              ))}
            </div>
            <section className="jobs" data-testid="jobs" data-count={jobs.length}>
              <h3>Background jobs</h3>
              {jobs.length === 0 ? (
                <p className="muted" data-testid="jobs-empty">
                  No background jobs yet. A Job starts with bash and background: true and reports back when it ends.
                </p>
              ) : (
                <ul className="job-list">
                  {jobs.map((job) => (
                    <JobRow key={job.id} job={job} />
                  ))}
                </ul>
              )}
            </section>
            <section className="compactions" data-testid="compactions" data-count={compactions.length}>
              <h3>Context compaction</h3>
              {compactions.length === 0 ? (
                <p className="muted" data-testid="compactions-empty">
                  No compaction yet. A compaction runs before a model request whose context is over the Agent&apos;s
                  budget, and changes only what is sent: the transcript keeps every entry.
                </p>
              ) : (
                <ul className="compaction-list">
                  {compactions.map((compaction) => (
                    <CompactionRow key={compaction.id} compaction={compaction} />
                  ))}
                </ul>
              )}
            </section>
            <form className="human-message" onSubmit={sendHuman}>
              <label htmlFor="human-message-text">Message this Agent</label>
              <p className="muted">
                A human message wakes the Agent when it is waiting and stops nothing: its Container starts again with
                the same mounts when its next tool call needs one. Files survive; processes do not.
              </p>
              <textarea
                id="human-message-text"
                data-testid="human-message-text"
                name="text"
                rows={2}
                placeholder="Tell the Agent what you want it to know or do."
                value={humanText}
                onChange={(event) => {
                  setHumanText(event.target.value);
                }}
              />
              <button
                type="submit"
                data-testid="send-human-message"
                disabled={sending || humanText.trim() === "" || isTerminalStatus(session.status)}
              >
                {sending ? "Sending…" : "Send"}
              </button>
            </form>
          </>
        )}
        <div className="transcript-meta">
          {loading ? <span className="status">Loading…</span> : null}
          {busyOlder ? (
            <span className="status" data-testid="loading-older">
              Loading older entries…
            </span>
          ) : null}
          {loaded && !loading && entries.length === 0 && partial === null ? (
            <p className="status">No messages yet.</p>
          ) : null}
          {entries.length > 0 ? (
            <span className="muted" data-testid="transcript-range">
              entries {entries[0]?.seq}–{entries[entries.length - 1]?.seq}
            </span>
          ) : null}
        </div>
        <div
          className="transcript-window"
          data-testid="transcript-window"
          data-loaded={loaded ? "true" : "false"}
          data-first-seq={entries[0]?.seq ?? ""}
          data-last-seq={entries[entries.length - 1]?.seq ?? ""}
          data-has-older={hasOlder ? "true" : "false"}
          ref={scrollRef}
          onScroll={onScroll}
        >
          <div className="transcript-inner" style={{ height: `${virtualizer.getTotalSize()}px` }}>
            {virtualItems.map((item) => {
              const row = rows[item.index];
              if (row === undefined) return null;
              return (
                <div
                  key={item.key}
                  className="transcript-row"
                  data-index={item.index}
                  ref={virtualizer.measureElement}
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    transform: `translateY(${item.start}px)`,
                  }}
                >
                  {row.kind === "entry" ? (
                    <EntryRow entry={row.entry} />
                  ) : (
                    <PartialRow partial={partial ?? { text: "", thinking: "" }} />
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </section>
    </div>
  );
}
