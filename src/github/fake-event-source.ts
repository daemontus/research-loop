/**
 * The **fake** `EventSource` (ticket 31): the implementation tests drive with
 * no network, no polling and no clock.
 *
 * Two shapes of the same fake, because there are two ways a test runs a real
 * daemon:
 *
 * - `FakeEventSource` — in-process: the test starts a `Factory`/`startDaemon`
 *   with `eventSource` and calls `emit(event)`, which hands the event straight
 *   to the daemon's listener;
 * - `FileEventSource` — out of process, for a spawned `pat-a-mat serve`: the
 *   test appends one JSON event per line to a file and the daemon reads it
 *   (the **test-only** `PAT_A_MAT_EVENT_SOURCE=fake:<path>` variable, the same
 *   shape as `PAT_A_MAT_MAIL_TRANSPORT=jsonl:<path>`). Nothing here opens a
 *   socket either.
 *
 * Every event `FakeEventSource` delivered is kept in `delivered`, so a test can
 * assert what reached the Factory as well as what the Factory did with it.
 */
import fs from "node:fs";

import type {
  BindingGitHubEvent,
  EventSource,
  GitHubEvent,
  GitHubEventListener,
  MentionGitHubEvent,
} from "./event-source.ts";

/**
 * The **test-only** environment variable that selects a fake `EventSource` for
 * a daemon started as a process: `fake:<path>` reads events from the JSONL file
 * at `<path>`. It is never set in production, never a setting and never an API
 * field; `test/helpers/daemon.ts` deletes it from a test daemon's environment
 * so a runner's value cannot leak in.
 */
export const EVENT_SOURCE_ENV = "PAT_A_MAT_EVENT_SOURCE";

/** The prefix of the `fake:<path>` value of `EVENT_SOURCE_ENV`. */
export const EVENT_SOURCE_FAKE_PREFIX = "fake:";

/** How often `FileEventSource` looks at its file. */
export const FILE_EVENT_SOURCE_INTERVAL_MS = 50;

/** A test's stand-in for the poller: events are pushed by the test itself. */
export class FakeEventSource implements EventSource {
  readonly name = "fake";
  /** Every event delivered, in order. */
  readonly delivered: GitHubEvent[] = [];
  #listener: GitHubEventListener | null = null;
  #starts = 0;
  #stops = 0;

  /** Start delivering: the daemon's listener is kept until `stop()`. */
  start(listener: GitHubEventListener): void {
    this.#listener = listener;
    this.#starts += 1;
  }

  /** Stop delivering: a later `emit` reaches nobody (and says so). */
  stop(): void {
    this.#listener = null;
    this.#stops += 1;
  }

  /** True while the daemon is listening. */
  get started(): boolean {
    return this.#listener !== null;
  }

  /** How many times the daemon started and stopped the source. */
  get starts(): number {
    return this.#starts;
  }

  get stops(): number {
    return this.#stops;
  }

  /**
   * Deliver one event to the daemon now. Throws when nothing is listening: a
   * test that forgot to start the daemon (or already stopped it) hears about
   * it instead of watching a Session wait for an event nobody sent.
   */
  emit(event: GitHubEvent): GitHubEvent {
    if (this.#listener === null) throw new Error("the fake EventSource is not started: nothing is listening");
    this.delivered.push(event);
    this.#listener(event);
    return event;
  }
}

/** The fields a test names of a Binding `GitHubEvent`; everything else has a neutral default. */
export type BindingEventFields = Pick<
  BindingGitHubEvent,
  "kind" | "id" | "bindingId" | "sessionId" | "agent" | "url"
> &
  Partial<BindingGitHubEvent>;

/** The fields a test names of a `mention` event (ticket 34); everything else has a neutral default. */
export interface MentionEventFields {
  /** The GitHub comment's id: the event's identity (`mention:<id>`) and the reply's dedupe key. */
  commentId: number;
  owner: string;
  repo: string;
  number: number;
  actor?: string | null;
  body?: string;
  at?: string | null;
  resourceKind?: "issue" | "pr";
  /** `issue` (the issue's or pull request's conversation) by default, or `review` (an inline review comment). */
  commentKind?: "issue" | "review";
  id?: string;
  url?: string;
}

/**
 * Build one **mention** event as the poller would have built it (ticket 34),
 * so a test says only what matters to it: `mentionEvent({ commentId: 77, owner:
 * "example", repo: "project", number: 12, actor: "octocat", body: "@pat-a-mat
 * one-shot \"…\"" })`.
 */
export function mentionEvent(fields: MentionEventFields): MentionGitHubEvent {
  const resourceKind = fields.resourceKind ?? "issue";
  const url =
    fields.url ??
    (resourceKind === "pr"
      ? `https://github.com/${fields.owner}/${fields.repo}/pull/${String(fields.number)}`
      : `https://github.com/${fields.owner}/${fields.repo}/issues/${String(fields.number)}`);
  return {
    kind: "mention",
    id: fields.id ?? `mention:${String(fields.commentId)}`,
    owner: fields.owner,
    repo: fields.repo,
    number: fields.number,
    url,
    actor: fields.actor ?? null,
    body: fields.body ?? "",
    at: fields.at === undefined ? new Date().toISOString() : fields.at,
    commentId: fields.commentId,
    resourceKind,
    commentKind: fields.commentKind ?? "issue",
  };
}

/**
 * Build one event as the poller would have built it, so a test can say only
 * what matters to it: `githubEvent({ kind: "comment", id: "comment:7", …,
 * actor: "alice", body: "please fix" })`, or `githubEvent(mentionEvent({ … }))`.
 */
export function githubEvent(fields: MentionGitHubEvent): MentionGitHubEvent;
export function githubEvent(fields: BindingEventFields): BindingGitHubEvent;
export function githubEvent(fields: BindingEventFields | MentionGitHubEvent): GitHubEvent {
  if (fields.kind === "mention") return fields;
  const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/(?:pull|issues)\/(\d+)/.exec(fields.url);
  return {
    owner: fields.owner ?? match?.[1] ?? "",
    repo: fields.repo ?? match?.[2] ?? "",
    number: fields.number ?? Number.parseInt(match?.[3] ?? "0", 10),
    actor: null,
    body: null,
    reviewState: null,
    ciStatus: null,
    ciConclusion: null,
    at: new Date().toISOString(),
    ...fields,
  };
}

/**
 * The fake `EventSource` a **spawned** daemon reads events from: one JSON
 * `GitHubEvent` per line in a file the test appends to (the test-only
 * `PAT_A_MAT_EVENT_SOURCE=fake:<path>`). A line that is not a complete event is
 * skipped and logged; a file that does not exist yet is simply empty, so the
 * test can write its first event whenever it is ready.
 */
export class FileEventSource implements EventSource {
  readonly name = "fake";
  #file: string;
  #intervalMs: number;
  #log: (line: string) => void;
  #listener: GitHubEventListener | null = null;
  #timer: NodeJS.Timeout | null = null;
  #offset = 0;
  /** Every event delivered, in order. */
  readonly delivered: GitHubEvent[] = [];

  constructor(options: { file: string; intervalMs?: number; log?: (line: string) => void }) {
    this.#file = options.file;
    this.#intervalMs = options.intervalMs ?? FILE_EVENT_SOURCE_INTERVAL_MS;
    this.#log = options.log ?? (() => {});
  }

  start(listener: GitHubEventListener): void {
    this.#listener = listener;
    if (this.#timer !== null) return;
    this.#timer = setInterval(() => this.#drain(), this.#intervalMs);
    // A fake source never keeps the daemon alive on its own.
    this.#timer.unref?.();
  }

  stop(): void {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
    this.#listener = null;
  }

  /** Read whatever was appended to the file since the last look. */
  #drain(): void {
    const listener = this.#listener;
    if (listener === null) return;
    const text = this.#read();
    if (text === null) return;
    const end = text.lastIndexOf("\n");
    if (end < this.#offset) return;
    const chunk = text.slice(this.#offset, end + 1);
    this.#offset = end + 1;
    for (const line of chunk.split("\n")) {
      if (line.trim() === "") continue;
      let event: GitHubEvent;
      try {
        event = JSON.parse(line) as GitHubEvent;
      } catch (error) {
        this.#log(`github events: ignoring an unreadable line of ${this.#file}: ${String(error)}`);
        continue;
      }
      this.delivered.push(event);
      try {
        listener(event);
      } catch (error) {
        this.#log(
          `github events: the listener for ${event.kind} ${event.id} failed: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  #read(): string | null {
    try {
      return fs.readFileSync(this.#file, "utf8");
    } catch {
      return null;
    }
  }
}

/**
 * The fake `EventSource` the environment asks for (`PAT_A_MAT_EVENT_SOURCE`),
 * or null: `fake:<path>` is a `FileEventSource`, and anything else is logged
 * and ignored — the Factory then polls GitHub as it does in production.
 */
export function eventSourceFromEnv(
  env: NodeJS.ProcessEnv,
  log: (line: string) => void = () => {},
): EventSource | null {
  const raw = (env[EVENT_SOURCE_ENV] ?? "").trim();
  if (raw === "") return null;
  if (raw.startsWith(EVENT_SOURCE_FAKE_PREFIX)) {
    const file = raw.slice(EVENT_SOURCE_FAKE_PREFIX.length);
    if (file !== "") {
      log(`github events: ${EVENT_SOURCE_ENV} selects the fake EventSource reading ${file}`);
      return new FileEventSource({ file, log });
    }
  }
  log(`github events: ignoring ${EVENT_SOURCE_ENV}=${JSON.stringify(raw)} (only ${EVENT_SOURCE_FAKE_PREFIX}<path> is supported)`);
  return null;
}
