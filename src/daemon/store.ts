/**
 * The Factory's SQLite store.
 *
 * It lives in the data directory (`factory.db`) and holds the Factory's
 * records: configuration records, Sessions and Agents (tickets 03 and 04),
 * Providers with their limits and model metadata (ticket 05), Environments
 * (ticket 08), Secrets metadata (ticket 09), the Skill library (ticket 10),
 * human messages (ticket 12) and usage records (ticket 13); later tickets add
 * tombstones.
 *
 * Node's built-in `node:sqlite` is used, so the daemon has no native module to
 * build and no dependency to install for its store.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Value } from "typebox/value";

import {
  ConfigRecord,
  Plan as PlanSchema,
  REASONING_LEVELS,
  TERMINAL_SESSION_STATUSES,
  UsageReport as UsageReportSchema,
  type Approach,
  type BindingKind,
  type BindingState,
  type HumanMessageOrigin,
  type MentionAction,
  type JobStatus,
  type ModelPricing,
  type UsageAgentTotal,
  type UsageDayTotal,
  type UsageProviderTotal,
  type UsageReport,
  type UsageSessionTotal,
  type UsageTotals,
  Subagent as SubagentSchema,
  Tier as TierSchema,
  IssueSet as IssueSetSchema,
  Epic as EpicSchema,
  type Epic,
  SessionIssue as SessionIssueSchema,
  type SessionIssue,
  type IssueSet,
  type Plan,
  type Question,
  type ResolvedSlotBinding,
  type SessionLimits,
  type SessionLimitsRequest,
  type SlotBinding,
  type Subagent,
  type Tier,
} from "../schema.ts";
import type { BindingCursor, RepositoryCursor } from "../github/diff.ts";
import type { MentionGitHubEvent, MentionPlace } from "../github/event-source.ts";
import type { CompactionRecord } from "../compaction/types.ts";
import { normalizeSessionLimits } from "../sessions/limits.ts";
import { utcDayOf } from "../usage/cost.ts";

/** Schema version written by this build. */
export const SCHEMA_VERSION = 34;

export const MIGRATIONS: readonly string[] = [
  // 1: the configuration records and the Factory's own metadata.
  `
  CREATE TABLE meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  `,
  // 2: Sessions and the Agents that take part in them.
  `
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    workflow TEXT NOT NULL,
    prompt TEXT NOT NULL,
    model TEXT NOT NULL,
    auto_approve_final INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE agents (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    slot TEXT NOT NULL,
    role TEXT NOT NULL,
    model TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (session_id, slot)
  );
  CREATE INDEX agents_session ON agents(session_id);
  `,
  // 3: pausing a Session is durable, so a Session paused before a restart
  // stays paused after it.
  `
  ALTER TABLE sessions ADD COLUMN paused INTEGER NOT NULL DEFAULT 0;
  `,
  // 4: Providers, their limits and their models' metadata. A model keeps what
  // discovery found apart from what the Operator pinned, so clearing an
  // override hands the field back to the discovered value.
  `
  CREATE TABLE providers (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    base_url TEXT,
    api TEXT,
    limits TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE provider_models (
    provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
    model_id TEXT NOT NULL,
    name TEXT,
    discovered TEXT NOT NULL,
    overrides TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (provider_id, model_id)
  );
  CREATE INDEX provider_models_provider ON provider_models(provider_id);
  `,
  // 5: Environments (ticket 08) and the Environment each Session runs in. An
  // Environment's Dockerfile is a plain file under the data directory; the
  // record holds the rest: the agent-facing description, the Cache paths, the
  // nested-Podman flag and the build state.
  `
  CREATE TABLE environments (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    cache_paths TEXT NOT NULL,
    nested_podman INTEGER NOT NULL DEFAULT 0,
    built_in INTEGER NOT NULL DEFAULT 0,
    image TEXT,
    image_id TEXT,
    built_hash TEXT,
    built_at TEXT,
    build_log TEXT NOT NULL DEFAULT '',
    build_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  ALTER TABLE sessions ADD COLUMN environment TEXT NOT NULL DEFAULT 'default';
  ALTER TABLE sessions ADD COLUMN image TEXT;
  `,
  // 6: Secret grants (ticket 09). A Session records the **names** of the
  // Secrets it was granted — never a value: values live only in the owner-only
  // secrets file. `secret_meta` keeps each named Secret's timestamps, again
  // with no value.
  `
  ALTER TABLE sessions ADD COLUMN secrets TEXT NOT NULL DEFAULT '[]';
  CREATE TABLE secret_meta (
    name TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  `,
  // 7: the Skill library and the skills installed into each Session (ticket
  // 10). A skill's files live under `<data dir>/skills/<name>`; its row holds
  // the metadata and the content hash of that copy. A Session records the
  // skills it was given, by name and content hash, so recovery rebuilds the
  // same `/skills` view and a runtime install survives a restart.
  `
  CREATE TABLE skills (
    name TEXT PRIMARY KEY,
    description TEXT NOT NULL,
    source_kind TEXT NOT NULL,
    source_ref TEXT NOT NULL,
    source_skill TEXT,
    version TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0,
    installed_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  ALTER TABLE sessions ADD COLUMN skills TEXT NOT NULL DEFAULT '[]';
  `,
  // 8: human messages (ticket 12). A message the Operator sends to one Agent of
  // a Session is stored here first, `delivered_at` NULL, so it survives a
  // daemon restart; it is marked delivered when its entry reaches the Agent's
  // transcript. The transcript records the message's id, so a crash between
  // the two never delivers it twice.
  `
  CREATE TABLE human_messages (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    slot TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at TEXT NOT NULL,
    delivered_at TEXT
  );
  CREATE INDEX human_messages_session ON human_messages(session_id);
  `,
  // 9: usage records (ticket 13). One row per finalized model request whose
  // response reported tokens: the token counts, the unit prices applied at
  // that moment and the estimated cost in micro-USD. `request_key` is the row's
  // idempotence key — for a request whose assistant message is in a transcript,
  // `transcript:<entry id>` — so replaying a transcript after a crash can never
  // count the same request twice. The rows carry no foreign key to `sessions`:
  // usage history outlives the Session record (ticket 14's tombstones and
  // deletion keep it), and a Session id here may name a Session that is gone.
  `
  CREATE TABLE usage_records (
    request_key TEXT PRIMARY KEY,
    at TEXT NOT NULL,
    day TEXT NOT NULL,
    session_id TEXT,
    agent_id TEXT,
    slot TEXT,
    provider_id TEXT NOT NULL,
    model_id TEXT NOT NULL,
    tokens_input INTEGER NOT NULL,
    tokens_output INTEGER NOT NULL,
    tokens_cache_read INTEGER NOT NULL,
    tokens_cache_write INTEGER NOT NULL,
    price TEXT,
    cost_micros INTEGER
  );
  CREATE INDEX usage_records_session ON usage_records(session_id);
  CREATE INDEX usage_records_agent ON usage_records(agent_id);
  CREATE INDEX usage_records_provider ON usage_records(provider_id);
  CREATE INDEX usage_records_day ON usage_records(day);
  `,
  // 10: retention (ticket 14). A Session can be archived (`archived`, plus when)
  // and records when it first reached a terminal status (`finished_at`); a
  // deleted Session leaves a **Tombstone** row here instead of its Session row.
  // Tombstones carry no foreign key to `sessions`: the Session row is deleted
  // and the Tombstone stays, and the `prompt` is not copied — only the title
  // derived from its first line.
  `
  ALTER TABLE sessions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE sessions ADD COLUMN archived_at TEXT;
  ALTER TABLE sessions ADD COLUMN finished_at TEXT;
  CREATE TABLE tombstones (
    session_id TEXT PRIMARY KEY,
    workflow TEXT NOT NULL,
    model TEXT NOT NULL,
    title TEXT NOT NULL,
    project TEXT,
    created_at TEXT NOT NULL,
    finished_at TEXT,
    archived_at TEXT,
    deleted_at TEXT NOT NULL,
    outcome_status TEXT NOT NULL,
    outcome_error TEXT,
    usage TEXT NOT NULL,
    pr_links TEXT NOT NULL DEFAULT '[]'
  );
  CREATE INDEX tombstones_deleted ON tombstones(deleted_at);
  `,
  // 11: owner notices (ticket 14). A durable message for the Operator's eyes
  // only: the disk guard raises one when it pauses the factory. Ticket 15
  // extends these into the needs-you inbox, browser notifications and email;
  // `session_id` is null for a notice that is not about one Session.
  `
  CREATE TABLE owner_notices (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    session_id TEXT,
    created_at TEXT NOT NULL,
    read_at TEXT
  );
  CREATE INDEX owner_notices_created ON owner_notices(created_at);
  `,
  // 12: notifications (ticket 15). Ticket 14's `owner_notices` table becomes
  // the one `notifications` table: an owner notice is a notification whose
  // kind is owner-only (`disk_guard`, `crash`) and whose `session_id` is null.
  // A notification is one row per transition, keyed by `dedupe_key` (a
  // restart that replays the same transition stores nothing and sends no
  // second email), and it records how the email went — `email_status` is
  // `pending`, `sent`, `failed` or `skipped`, with the error when there was
  // one. Neither the email's body nor any Secret's value is ever stored.
  // `sessions.pause_reason` says why a Session is paused (a pause the Factory
  // imposed is what makes it **blocked**), and `sessions.recipients` holds the
  // email addresses the Session's notifications go to.
  `
  ALTER TABLE owner_notices RENAME TO notifications;
  DROP INDEX owner_notices_created;
  ALTER TABLE notifications ADD COLUMN dedupe_key TEXT;
  ALTER TABLE notifications ADD COLUMN recipients TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE notifications ADD COLUMN email_status TEXT NOT NULL DEFAULT 'pending';
  ALTER TABLE notifications ADD COLUMN email_error TEXT;
  ALTER TABLE notifications ADD COLUMN email_at TEXT;
  CREATE UNIQUE INDEX notifications_dedupe ON notifications(dedupe_key)
    WHERE dedupe_key IS NOT NULL;
  CREATE INDEX notifications_created ON notifications(created_at);
  CREATE INDEX notifications_session ON notifications(session_id);
  CREATE INDEX notifications_kind ON notifications(kind);
  ALTER TABLE sessions ADD COLUMN pause_reason TEXT;
  ALTER TABLE sessions ADD COLUMN recipients TEXT NOT NULL DEFAULT '[]';
  `,
  // 13: the resolved per-Slot bindings of a Session (ticket 18): which Agent
  // definition fills each Slot and with which model, Environment and skills,
  // so recovery rebuilds the Session's Agents exactly.
  `
  ALTER TABLE sessions ADD COLUMN bindings TEXT NOT NULL DEFAULT '[]';
  `,
  // 14: a Session's Plan (ticket 19) — the ordered list of tasks a planned
  // one-shot Session's worker proposes and its reviewer approves, with a
  // status per task, as JSON (`Plan`). NULL for a Workflow that has no Plan
  // (the one-shot) and until the worker's first `begin_plan`.
  `
  ALTER TABLE sessions ADD COLUMN plan TEXT;
  `,
  // 15: multi-task (ticket 20). A Session records the Tiers defined at launch
  // and its Subagents (child Workflow runs the orchestrator proposed); an
  // Agent row that belongs to a Subagent names it in `subagent_id`, while a
  // Session's own Slots keep `subagent_id` NULL.
  `
  ALTER TABLE sessions ADD COLUMN tiers TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE sessions ADD COLUMN subagents TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE agents ADD COLUMN subagent_id TEXT;
  `,
  // 16: Workflow options (ticket 21): the effective options of the Session's
  // Workflow, by name (`{"orchestratorWrites": true}`), as JSON. `{}` for a
  // Workflow that declares none. Persisted so a resumed Session runs with the
  // options it was launched with.
  `
  ALTER TABLE sessions ADD COLUMN options TEXT NOT NULL DEFAULT '{}';
  `,
  // 17: tree limits and the token budget (ticket 22). `limits` is the
  // effective SessionLimits as JSON (`{}` on a Session recorded before this
  // migration, which reads back as the defaults); `token_budget` is the
  // token budget in tokens, NULL for none. Both are read on every resume, so
  // a recovered Session enforces exactly the limits it was launched with.
  `
  ALTER TABLE sessions ADD COLUMN limits TEXT NOT NULL DEFAULT '{}';
  ALTER TABLE sessions ADD COLUMN token_budget INTEGER;
  `,
  // 18: background Jobs (ticket 24). One row per Job: a background `bash`
  // command of one Agent (its `agent_slot` is the Agent's key — a Slot id, or
  // `<subagentId>.<slot>` for a Subagent's Agent), which Agent it belongs to,
  // the command and its working directory, its status (`running` until its
  // exit file appears, then `exited`, `failed`, `killed` or `interrupted`), its
  // exit code when it has one, and when `notice_at` is set: the time the
  // completion message reached the Agent's transcript. `notice_at` NULL with a
  // finished status is a completion message that is still pending — it
  // survives a restart and is delivered exactly once, at the Agent's next turn
  // boundary. `mount_paths` and `slot_overlay` are what the daemon needs to
  // keep a running Job's Container alive across a restart: the host paths of
  // its bind mounts and whether its view is the Slot's persistent Overlay.
  `
  CREATE TABLE jobs (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    agent_slot TEXT NOT NULL,
    job_id TEXT NOT NULL,
    command TEXT NOT NULL,
    cwd TEXT NOT NULL,
    status TEXT NOT NULL,
    exit_code INTEGER,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    notice_at TEXT,
    mount_paths TEXT NOT NULL DEFAULT '[]',
    slot_overlay TEXT NOT NULL DEFAULT 'persistent',
    PRIMARY KEY (session_id, agent_slot, job_id)
  );
  CREATE INDEX jobs_session ON jobs(session_id);
  CREATE INDEX jobs_status ON jobs(status);
  `,
  // 19: waits and their wakes (ticket 25). `agent_waits` is one row per waiting
  // Agent — the Agent's key, the event kinds it waits for, the timeout and the
  // **absolute** deadline (`deadline_at`, so a restart recomputes the timer
  // from the deadline and never from the time that is left) — and the row is
  // deleted when the wait ends. `wait_wakes` is the wake that is owed to an
  // Agent: the kind of event, the durable record it is about (`ref`), the wait
  // it answered and the message text, rendered when the event matched;
  // `delivered_at` is set when the message reaches the Agent's transcript, so
  // a wake survives a crash and is delivered exactly once. Both tables go with
  // their Session (ON DELETE CASCADE).
  `
  CREATE TABLE agent_waits (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    agent_slot TEXT NOT NULL,
    wait_id TEXT NOT NULL,
    kinds TEXT NOT NULL,
    timeout_ms INTEGER,
    deadline_at TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (session_id, agent_slot)
  );
  CREATE TABLE wait_wakes (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    agent_slot TEXT NOT NULL,
    kind TEXT NOT NULL,
    ref TEXT,
    wait_id TEXT,
    text TEXT NOT NULL,
    created_at TEXT NOT NULL,
    delivered_at TEXT
  );
  CREATE INDEX wait_wakes_agent ON wait_wakes(session_id, agent_slot, delivered_at);
  CREATE UNIQUE INDEX wait_wakes_record ON wait_wakes(session_id, agent_slot, kind, ref);
  `,
  // 20: context compaction (ticket 26). One row per compaction of one Agent's
  // conversation: the strategy, the token estimate before and after, the
  // budget that was exceeded, whether the result was still over it, the
  // compaction model (when the Slot named one) with the cost of its calls, and
  // the base of the usage keys those calls were recorded under. `seq` numbers
  // an Agent's compactions from 1, so the row's id and the usage keys are
  // deterministic and a retried compaction never logs or bills twice. The rows
  // go with their Session (ON DELETE CASCADE); an archive keeps them.
  `
  CREATE TABLE compactions (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    agent_id TEXT,
    agent_slot TEXT NOT NULL,
    seq INTEGER NOT NULL,
    at TEXT NOT NULL,
    request INTEGER NOT NULL,
    strategy TEXT NOT NULL,
    tokens_before INTEGER NOT NULL,
    tokens_after INTEGER NOT NULL,
    budget INTEGER NOT NULL,
    over_budget INTEGER NOT NULL DEFAULT 0,
    compaction_model TEXT,
    cost_micros INTEGER,
    usage_key TEXT,
    notes TEXT
  );
  CREATE INDEX compactions_agent ON compactions(session_id, agent_slot, seq);
  `,
  // 21: the per-Slot Compaction strategy options (ticket 27) live inside each
  // binding's `compaction` object in `sessions.bindings`, beside `strategy`
  // and `model` (`options`: the effective options of the Slot's strategy, e.g.
  // `{"thresholdPercent": 80, "oldestPercent": 50}`, `{}` for a strategy that
  // declares none). The column is already JSON and `parseBindings` reads a
  // binding without `options` as `{}` — the strategy's own defaults — so there
  // is no row to rewrite; the version is bumped so a database written by this
  // build is recognisably newer than one whose bindings predate
  // `threshold-summary`.
  `
  SELECT 1;
  `,
  // 22: Git identities and Projects (ticket 30). A Git identity is a GitHub
  // bot user: its login, the git author name and email, the host its
  // credential helper answers for, and the NAME of the Secret that holds its
  // fine-grained token. The token's value is never in this database — it lives
  // in the owner-only secrets file with the Provider keys and named Secrets.
  // A Project is a repository plus the defaults a launch in it starts from;
  // its lists (skills, Secrets, recipients, Allowlist) and its bindings are
  // JSON. A Session records the Project and the identity it was launched with,
  // and the Tombstone a delete keeps reports the Project (ticket 14's gap).
  `
  CREATE TABLE git_identities (
    id TEXT PRIMARY KEY,
    login TEXT NOT NULL,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    host TEXT NOT NULL,
    token_secret TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    repo_url TEXT NOT NULL,
    repo_branch TEXT,
    environment TEXT,
    workflow TEXT,
    model TEXT,
    bindings TEXT NOT NULL,
    skills TEXT NOT NULL,
    secrets TEXT NOT NULL,
    identity TEXT,
    recipients TEXT NOT NULL,
    allowlist TEXT NOT NULL,
    options TEXT NOT NULL,
    limits TEXT NOT NULL,
    token_budget INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  ALTER TABLE sessions ADD COLUMN project TEXT;
  ALTER TABLE sessions ADD COLUMN identity TEXT;
  `,
  // 23: Bindings (ticket 31). One row per Agent-to-resource link: the Agent
  // (`agent` is its key — a Slot id, or `<subagentId>.<slot>`), the GitHub
  // resource it is responsible for (host, owner, repo, kind `pr` or `issue`,
  // number, url, title), and where it stands (`state`: `open`, `merged` or
  // `closed`, with `finished_at` when it stopped being open). Two unique keys
  // are the ticket's rules in the database itself: `bindings_resource` makes
  // **at most one Agent per pull request** (and per issue) true across every
  // Session, and `bindings_agent` gives each Agent the single resource it is
  // responsible for. The rows go with their Session (ON DELETE CASCADE), so a
  // deleted Session frees its pull request again; an archive keeps them.
  `
  CREATE TABLE bindings (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    agent TEXT NOT NULL,
    host TEXT NOT NULL,
    owner TEXT NOT NULL,
    repo TEXT NOT NULL,
    kind TEXT NOT NULL,
    number INTEGER NOT NULL,
    url TEXT NOT NULL,
    title TEXT,
    state TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE UNIQUE INDEX bindings_resource ON bindings(host, owner, repo, kind, number);
  CREATE UNIQUE INDEX bindings_agent ON bindings(session_id, agent);
  CREATE INDEX bindings_session ON bindings(session_id);
  `,
  // 24: a Session's issue set (ticket 32) — the GitHub issues a planner
  // Session's goal becomes: the epic, every issue with its acceptance
  // criteria, labels and dependency edges, the set's status and version, and
  // the issue number each became once the reviewer approved the set and the
  // planner created them, as JSON (`IssueSet`). NULL for a Workflow that has
  // no issue set and until the planner's first `begin_issue_set`.
  `
  ALTER TABLE sessions ADD COLUMN issue_set TEXT;
  `,
  // 25: an epic run's issue graph (ticket 33) — the open issues of the
  // launch's `epic/<slug>` label with their native `blocked_by` edges, as JSON
  // (`Epic`), read from the GitHub API at launch. NULL for every Session that
  // was not launched on an epic. The same migration widens the Binding key
  // `bindings_agent` from one Binding per Agent to **one Binding per kind per
  // Agent** (ticket 33): an epic's issue worker is bound to its issue from the
  // start and to its own pull request once it opens one, and the pull
  // request's `merged` event has to reach the very Agent that opened it.
  // `bindings_resource` is unchanged: at most one Agent per pull request or
  // issue, across every Session.
  `
  ALTER TABLE sessions ADD COLUMN epic TEXT;
  DROP INDEX bindings_agent;
  CREATE UNIQUE INDEX bindings_agent ON bindings(session_id, agent, kind);
  `,
  // 26: `@mention` commands (ticket 34). Three things:
  //
  // - a Project's `reply_to_mentions` (default 0): whether a mention that is not
  //   a command gets one polite comment back. Off by default, so a Factory posts
  //   nothing on GitHub unless the Operator asks it to.
  // - `mention_commands`: **one row per GitHub comment that named the bot**,
  //   keyed by the comment's own id. That key is the rule: a comment is handled
  //   once — a second delivery of the same mention (a re-poll, a restart that
  //   replays the event file, two readers of the same comment) neither starts a
  //   second Session nor posts a second reply. `action` says what the mention
  //   came to (`started`, `routed`, `replied`, `refused`, `ignored`), `session_id`
  //   the Session it started or was routed to, and `reply_comment_id` the reply
  //   the Factory posted, if any. Rows are not tied to a Session (an ignored
  //   mention has none) and are kept: the record is what makes a reply happen at
  //   most once.
  // - `human_messages.origin` says where a human message came from: the Operator
  //   (`operator`, the default) or a GitHub `@mention` routed to a bound Agent
  //   (`github`), so the Agent is told which.
  `
  ALTER TABLE projects ADD COLUMN reply_to_mentions INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE human_messages ADD COLUMN origin TEXT NOT NULL DEFAULT 'operator';
  CREATE TABLE mention_commands (
    comment_id INTEGER PRIMARY KEY,
    mention_id TEXT NOT NULL,
    owner TEXT NOT NULL,
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    resource_kind TEXT NOT NULL,
    actor TEXT,
    action TEXT NOT NULL,
    session_id TEXT,
    detail TEXT,
    reply_comment_id INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX mention_commands_session ON mention_commands(session_id);
  `,
  // 27: what exactly made the Factory pause a Session, and the longer default
  // throttle policy for Providers that still have the first one.
  `
  ALTER TABLE sessions ADD COLUMN pause_detail TEXT;
  UPDATE providers
     SET limits = json_set(limits, '$.throttle.maxMs', 300000, '$.throttle.maxRetries', 80)
   WHERE json_extract(limits, '$.throttle.baseMs') = 1000
     AND json_extract(limits, '$.throttle.maxMs') = 30000
     AND json_extract(limits, '$.throttle.maxRetries') = 4;
  `,
  // 28: the GitHub issue a Session was started from and delivers as one pull
  // request, as JSON (`SessionIssue`). NULL for every other Session.
  `
  ALTER TABLE sessions ADD COLUMN issue TEXT;
  `,
  // 29: the memory, CPU and process limits of an Environment's Containers.
  `
  ALTER TABLE environments ADD COLUMN limits TEXT NOT NULL DEFAULT '{}';
  `,
  // 30: what the GitHub poller has read, so that a restart goes on where the
  // last run stopped: one cursor per Binding (gone with it) and one per
  // repository and bot login (`mentionCursorKey`), as JSON (`src/github/diff.ts`).
  `
  CREATE TABLE binding_cursors (
    binding_id TEXT PRIMARY KEY REFERENCES bindings(id) ON DELETE CASCADE,
    cursor TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE repository_cursors (
    key TEXT PRIMARY KEY,
    cursor TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  `,
  // 31: mentions keyed by what they are. GitHub numbers conversation comments
  // and inline review comments separately, so `mention_commands`' comment id
  // could name two; `key` is `mentionKeyOf`. A row holds the whole event (JSON),
  // so one that is still `received` can be worked on again after a restart, with
  // the number of tries and the time of the next. A row the old table left
  // `received` has no text to work on: it is closed as failed.
  `
  CREATE TABLE mentions (
    key TEXT PRIMARY KEY,
    place TEXT NOT NULL,
    owner TEXT NOT NULL,
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    resource_kind TEXT NOT NULL,
    actor TEXT,
    event TEXT,
    action TEXT NOT NULL,
    session_id TEXT,
    detail TEXT,
    reply_comment_id INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX mentions_session ON mentions(session_id);
  CREATE INDEX mentions_action ON mentions(action);
  INSERT INTO mentions (key, place, owner, repo, number, resource_kind, actor, action, session_id, detail,
      reply_comment_id, created_at, updated_at)
    SELECT 'comment:' || comment_id, 'issue', owner, repo, number, resource_kind, actor,
      CASE action WHEN 'received' THEN 'failed' ELSE action END, session_id,
      CASE action WHEN 'received' THEN 'the Factory stopped while it worked on this mention' ELSE detail END,
      reply_comment_id, created_at, updated_at
    FROM mention_commands;
  DROP TABLE mention_commands;
  `,
  // 32: a Binding is released when its Session ends (`released_at`): the row
  // stays, for the pull request links a Tombstone and an email name, and its
  // resource is free. So `bindings_resource` is about the unreleased ones only,
  // and it ignores case, as GitHub's owner and repository names do. Two rows
  // the old key let in for one resource are settled in favour of the older one.
  `
  ALTER TABLE bindings ADD COLUMN released_at TEXT;
  UPDATE bindings SET released_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE session_id IN (SELECT id FROM sessions WHERE archived = 1 OR status IN ('completed', 'failed', 'aborted'));
  UPDATE bindings SET released_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE released_at IS NULL AND EXISTS (
      SELECT 1 FROM bindings AS older
      WHERE older.released_at IS NULL AND older.rowid < bindings.rowid
        AND older.host = bindings.host COLLATE NOCASE AND older.owner = bindings.owner COLLATE NOCASE
        AND older.repo = bindings.repo COLLATE NOCASE AND older.kind = bindings.kind AND older.number = bindings.number
    );
  DROP INDEX bindings_resource;
  CREATE UNIQUE INDEX bindings_resource
    ON bindings(host COLLATE NOCASE, owner COLLATE NOCASE, repo COLLATE NOCASE, kind, number)
    WHERE released_at IS NULL;
  `,
  // 33: the human message a mention was passed on as, so that one its Agent
  // never read is taken up again when the Session is over.
  `
  ALTER TABLE mentions ADD COLUMN message_id TEXT;
  `,
  // 34: what the Agents tell the people behind a task. `questions` holds what an
  // Agent asked (`ask`), open until `closed_at`, with the comment it was posted
  // as; an Agent has one open question at most. `session_reports` holds what the
  // status comment on a Session's issue is made of, and what was last written there.
  `
  CREATE TABLE questions (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    slot TEXT NOT NULL,
    content TEXT NOT NULL,
    asked_at TEXT NOT NULL,
    closed_at TEXT,
    comment_id INTEGER
  );
  CREATE UNIQUE INDEX questions_open ON questions(session_id, slot) WHERE closed_at IS NULL;
  CREATE TABLE session_reports (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    approach TEXT,
    changes_requested INTEGER NOT NULL DEFAULT 0,
    comment_id INTEGER,
    comment_text TEXT
  );
  `,
];

/** One Slot's resolved binding as stored on a Session (ticket 18). */
export type ResolvedSlotBindingRow = ResolvedSlotBinding;

/** One Slot's requested binding as a Project stores it (ticket 30). */
export type SlotBindingRow = SlotBinding;

/** A Session as stored. */
export interface SessionRow {
  id: string;
  workflow: string;
  prompt: string;
  model: string;
  /** The Project the Session was launched in (ticket 30); null when it was launched outside any. */
  project: string | null;
  /** The Git identity the Session acts as (ticket 30), by id; null when it has none. */
  identity: string | null;
  autoApproveFinal: boolean;
  status: string;
  paused: boolean;
  /** Why it is paused (ticket 15): `operator`, `disk_guard`, `token_budget`; null while it is not. */
  pauseReason: string | null;
  /** What exactly made the Factory pause the Session; null when nothing more is known. */
  pauseDetail: string | null;
  /** The email addresses the Session's notifications go to (ticket 15); empty when it has none. */
  recipients: string[];
  /** The Environment the Session was launched in (its id). */
  environment: string;
  /** The Environment image reference the Session ran in, when it has one. */
  image: string | null;
  /** The names of the Secrets granted to the Session; never their values. */
  secrets: string[];
  /** The skills installed into the Session's /skills view, with their content hashes. */
  skills: SessionSkillRow[];
  /** The resolved per-Slot bindings (ticket 18), in Slot order. */
  bindings: ResolvedSlotBindingRow[];
  /** The Session's Plan (ticket 19), or null for a Workflow that has no Plan. */
  plan: Plan | null;
  /** The Session's issue set (ticket 32), or null for a Workflow that has none (and until the plan exists). */
  issueSet: IssueSet | null;
  /** The issue graph of an epic run (ticket 33), read from GitHub at launch; null for every other Session. */
  epic: Epic | null;
  /** The GitHub issue the Session delivers as one pull request; null for every other Session. */
  issue: SessionIssue | null;
  /** The Tiers defined at launch (ticket 20), by name. */
  tiers: Tier[];
  /** The Session's Subagents (ticket 20), in proposal order; their Agents are read from the agents table. */
  subagents: Subagent[];
  /** The effective Workflow options of the Session (ticket 21), by name; `{}` when its Workflow declares none. */
  options: Record<string, boolean>;
  /** The Session's effective tree limits (ticket 22): `null` is unlimited. */
  limits: SessionLimits;
  /** The Session's token budget in tokens (ticket 22); null when it has none. */
  tokenBudget: number | null;
  error: string | null;
  /** True once the Session was archived (ticket 14): its Layers, caches and scratch are gone. */
  archived: boolean;
  /** When it was archived; null while it has not been. */
  archivedAt: string | null;
  /** When it first reached a terminal status (completed, failed or aborted); null while it runs. */
  finishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** A Git identity as stored (ticket 30): the token's Secret NAME, never the token. */
export interface GitIdentityRow {
  id: string;
  login: string;
  name: string;
  email: string;
  host: string;
  tokenSecret: string;
  createdAt: string;
  updatedAt: string;
}

interface RawGitIdentity {
  id: string;
  login: string;
  name: string;
  email: string;
  host: string;
  token_secret: string;
  created_at: string;
  updated_at: string;
}

function toGitIdentityRow(row: RawGitIdentity): GitIdentityRow {
  return {
    id: row.id,
    login: row.login,
    name: row.name,
    email: row.email,
    host: row.host,
    tokenSecret: row.token_secret,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** A Project as stored (ticket 30). */
export interface ProjectRow {
  id: string;
  name: string;
  repo: { url: string; branch: string | null };
  environment: string | null;
  workflow: string | null;
  model: string | null;
  bindings: Record<string, SlotBindingRow>;
  skills: string[];
  secrets: string[];
  identity: string | null;
  recipients: string[];
  allowlist: string[];
  /** Whether a mention that is not a command gets one polite comment back (ticket 34). */
  replyToMentions: boolean;
  options: Record<string, boolean>;
  limits: SessionLimitsRequest;
  tokenBudget: number | null;
  createdAt: string;
  updatedAt: string;
}

interface RawProject {
  id: string;
  name: string;
  repo_url: string;
  repo_branch: string | null;
  environment: string | null;
  workflow: string | null;
  model: string | null;
  bindings: string;
  skills: string;
  secrets: string;
  identity: string | null;
  recipients: string;
  allowlist: string;
  reply_to_mentions: number | null;
  options: string;
  limits: string;
  token_budget: number | null;
  created_at: string;
  updated_at: string;
}

function toProjectRow(row: RawProject): ProjectRow {
  return {
    id: row.id,
    name: row.name,
    repo: { url: row.repo_url, branch: row.repo_branch ?? null },
    environment: row.environment ?? null,
    workflow: row.workflow ?? null,
    model: row.model ?? null,
    bindings: parseSlotBindings(row.bindings),
    skills: parseSecretNames(row.skills),
    secrets: parseSecretNames(row.secrets),
    identity: row.identity ?? null,
    recipients: parseRecipients(row.recipients ?? "[]"),
    allowlist: parseSecretNames(row.allowlist),
    replyToMentions: Number(row.reply_to_mentions ?? 0) === 1,
    options: parseOptions(row.options),
    limits: parsePartialLimits(row.limits),
    tokenBudget: row.token_budget === null || row.token_budget === undefined ? null : row.token_budget,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** A Binding as stored (ticket 31): the Agent, the GitHub resource and where it stands. */
export interface BindingRow {
  id: string;
  sessionId: string;
  /** The bound Agent's key: a Slot id, or `<subagentId>.<slot>`. */
  agent: string;
  host: string;
  owner: string;
  repo: string;
  kind: BindingKind;
  number: number;
  url: string;
  title: string | null;
  state: BindingState;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
  /** When its Session ended and the resource became free; null while the Binding holds it. */
  releasedAt: string | null;
}

/** What is needed to record a Binding (its id, times and state are filled in). */
export interface NewBinding {
  id: string;
  sessionId: string;
  agent: string;
  host: string;
  owner: string;
  repo: string;
  kind: BindingKind;
  number: number;
  url: string;
  title: string | null;
}

/** One Binding as SQLite returns it. */
interface RawBinding {
  id: string;
  session_id: string;
  agent: string;
  host: string;
  owner: string;
  repo: string;
  kind: string;
  number: number;
  url: string;
  title: string | null;
  state: string;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
  released_at: string | null;
}

const BINDING_COLUMNS =
  "SELECT id, session_id, agent, host, owner, repo, kind, number, url, title, state, created_at, updated_at, finished_at, released_at";

function toBindingRow(row: RawBinding): BindingRow {
  return {
    id: row.id,
    sessionId: row.session_id,
    agent: row.agent,
    host: row.host,
    owner: row.owner,
    repo: row.repo,
    kind: row.kind === "issue" ? "issue" : "pr",
    number: Number(row.number),
    url: row.url,
    title: row.title ?? null,
    state: row.state === "merged" ? "merged" : row.state === "closed" ? "closed" : "open",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at ?? null,
    releasedAt: row.released_at ?? null,
  };
}

/** One mention of the bot, as stored. */
export interface MentionRow {
  /** What makes it unique (`mentionKeyOf`). */
  key: string;
  place: MentionPlace;
  owner: string;
  repo: string;
  number: number;
  resourceKind: "issue" | "pr";
  actor: string | null;
  /** The whole event; null for a row from before events were stored. */
  event: MentionGitHubEvent | null;
  action: MentionAction;
  /** The Session the mention started or was passed to, when there is one. */
  sessionId: string | null;
  /** The human message it was passed on as, when it was. */
  messageId: string | null;
  /** What happened, in a sentence for the log and the record. */
  detail: string | null;
  /** The comment the Factory posted in reply, when it posted one. */
  replyCommentId: number | null;
  /** How often working on it failed and was put off. */
  attempts: number;
  nextAttemptAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** One mention row as SQLite returns it. */
interface RawMention {
  key: string;
  place: string;
  owner: string;
  repo: string;
  number: number;
  resource_kind: string;
  actor: string | null;
  event: string | null;
  action: string;
  session_id: string | null;
  message_id: string | null;
  detail: string | null;
  reply_comment_id: number | null;
  attempts: number;
  next_attempt_at: string | null;
  created_at: string;
  updated_at: string;
}

function toMentionRow(row: RawMention): MentionRow {
  return {
    key: row.key,
    place: row.place as MentionPlace,
    owner: row.owner,
    repo: row.repo,
    number: Number(row.number),
    resourceKind: row.resource_kind === "pr" ? "pr" : "issue",
    actor: row.actor ?? null,
    event: row.event === null ? null : (JSON.parse(row.event) as MentionGitHubEvent),
    action: row.action as MentionAction,
    sessionId: row.session_id ?? null,
    messageId: row.message_id ?? null,
    detail: row.detail ?? null,
    replyCommentId: row.reply_comment_id === null ? null : Number(row.reply_comment_id),
    attempts: Number(row.attempts),
    nextAttemptAt: row.next_attempt_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** A **Tombstone** as stored (ticket 14): what a deleted Session leaves behind. */
export interface TombstoneRow {
  sessionId: string;
  workflow: string;
  model: string;
  /** The first line of the Session's prompt, at most 120 characters. */
  title: string;
  /** The Project the Session belonged to; null until tickets 30 and 31. */
  project: string | null;
  createdAt: string;
  finishedAt: string | null;
  archivedAt: string | null;
  deletedAt: string;
  /** The Session's final status: completed, failed or aborted. */
  outcomeStatus: string;
  outcomeError: string | null;
  /** The usage totals the Session had when it was deleted, as JSON (UsageTotals). */
  usage: string;
  /** The Session's pull request links, as JSON; empty until tickets 30 and 31. */
  prLinks: string;
}

/** A Tombstone to store: everything but the database's own encoding. */
export interface NewTombstone {
  sessionId: string;
  workflow: string;
  model: string;
  title: string;
  project: string | null;
  createdAt: string;
  finishedAt: string | null;
  archivedAt: string | null;
  deletedAt: string;
  outcomeStatus: string;
  outcomeError: string | null;
  usage: UsageTotals;
  prLinks: readonly string[];
}

/**
 * A **notification** as stored (ticket 15; ticket 14's `owner_notices` table
 * renamed and widened): one row per transition the Operator or a Session's
 * recipients were told about. `email_status` is `pending`, `sent`, `failed` or
 * `skipped`; the email's body is never stored.
 */
export interface NotificationRow {
  id: string;
  kind: string;
  title: string;
  message: string;
  sessionId: string | null;
  /** The transition this notification is for, e.g. `final_approval_needed:ses_ab12`; null when there is none. */
  dedupeKey: string | null;
  /** The addresses the email was (or was to be) sent to; empty when there were none. */
  recipients: string[];
  emailStatus: string;
  emailError: string | null;
  emailAt: string | null;
  createdAt: string;
  readAt: string | null;
}

/** A notification to store. */
export interface NewNotification {
  kind: string;
  title: string;
  message: string;
  sessionId?: string | null;
  /** The transition's key: a second notification with the same key is not stored. */
  dedupeKey?: string | null;
  /** The addresses the email goes to; empty for a notification with no email. */
  recipients?: readonly string[];
  /** `skipped` when no email is attempted at all (recorded at creation). */
  emailStatus?: string;
  emailError?: string | null;
}

/** What a notification's email delivery came to. */
export interface NotificationDeliveryRow {
  emailStatus: string;
  emailError: string | null;
  emailAt: string | null;
}

/** One skill installed into a Session's `/skills` view, as stored. */
export interface SessionSkillRow {
  name: string;
  contentHash: string;
}

/** A Skill library entry as stored. Its files are a folder under `<data dir>/skills/<name>`. */
export interface SkillRow {
  name: string;
  description: string;
  sourceKind: string;
  sourceRef: string;
  sourceSkill: string | null;
  version: string;
  contentHash: string;
  pinned: boolean;
  installedAt: string;
  updatedAt: string;
}

/** What is needed to record a Skill library entry. */
export interface NewSkill {
  name: string;
  description: string;
  sourceKind: string;
  sourceRef: string;
  sourceSkill?: string | null;
  version: string;
  contentHash: string;
  pinned: boolean;
  installedAt?: string;
  updatedAt?: string;
}

/** One Secret's metadata: its name and when it was stored and last changed. No value. */
export interface SecretMetaRow {
  name: string;
  createdAt: string;
  updatedAt: string;
}

/** An Environment as stored. Its Dockerfile is a plain file under the data directory. */
export interface EnvironmentRow {
  id: string;
  name: string;
  description: string;
  /** JSON array of the Environment's Cache paths. */
  cachePaths: string;
  nestedPodman: boolean;
  /** JSON object of the limits that are set; an absent one is the host's default. */
  limits: string;
  builtIn: boolean;
  /** The image reference of the last successful build. */
  image: string | null;
  imageId: string | null;
  /** The Dockerfile content hash the image was built from. */
  builtHash: string | null;
  builtAt: string | null;
  buildLog: string;
  buildError: string | null;
  createdAt: string;
  updatedAt: string;
}

/** What is needed to record a new Environment. */
export interface NewEnvironment {
  id: string;
  name: string;
  description: string;
  cachePaths: string;
  nestedPodman: boolean;
  limits?: string;
  builtIn?: boolean;
}

/** What may change about an Environment. Absent fields keep their value. */
export interface EnvironmentPatch {
  name?: string;
  description?: string;
  cachePaths?: string;
  nestedPodman?: boolean;
  limits?: string;
}

/** An Agent as stored. */
export interface AgentRow {
  id: string;
  sessionId: string;
  slot: string;
  role: string;
  model: string;
  status: string;
  /** The Subagent this Agent belongs to (ticket 20); null for a Slot of the Session's own Workflow. */
  subagentId: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * A human message the Operator sent to one Agent of a Session (ticket 12).
 * `deliveredAt` is null while the message is still pending.
 */
export interface HumanMessageRow {
  id: string;
  sessionId: string;
  slot: string;
  text: string;
  /** Where the message came from: the Operator, or a GitHub `@mention` (ticket 34). */
  origin: HumanMessageOrigin;
  createdAt: string;
  deliveredAt: string | null;
}

/** What is needed to record a human message. */
export interface NewHumanMessage {
  sessionId: string;
  slot: string;
  text: string;
  /** Default `operator`; `github` for a message routed from an `@mention` (ticket 34). */
  origin?: HumanMessageOrigin;
}

/**
 * One background **Job** as stored (ticket 24). `id` is the Job's id within its
 * Agent (`job-1`, `job-2`, …); `slot` is the Agent's key (a Slot id, or
 * `<subagentId>.<slot>` for a Subagent's Agent). `noticeAt` is when the
 * completion message reached the Agent's transcript — null while the Job runs,
 * and null on a finished Job whose completion message is still pending.
 */
export interface JobRow {
  sessionId: string;
  slot: string;
  id: string;
  command: string;
  cwd: string;
  status: JobStatus;
  exitCode: number | null;
  startedAt: string;
  finishedAt: string | null;
  noticeAt: string | null;
  /** Host paths of the Container's bind mounts when the Job started (for keeping it alive across a restart). */
  mountPaths: string[];
  /** The Slot's overlay kind: `persistent` is the only kind whose Container can be kept across a restart. */
  slotOverlay: string;
}

/** What is needed to record a new Job. */
export interface NewJob {
  sessionId: string;
  slot: string;
  id: string;
  command: string;
  cwd: string;
  startedAt: string;
  mountPaths: readonly string[];
  slotOverlay: string;
}

/** What ended a Job. */
export interface JobFinish {
  status: JobStatus;
  exitCode: number | null;
  finishedAt: string;
}

/**
 * One waiting Agent as stored (ticket 25): the event kinds it waits for, the
 * timeout it asked for and the absolute deadline that timeout comes to.
 * `deadlineAt` is null for a wait with no timeout.
 */
export interface AgentWaitRow {
  sessionId: string;
  slot: string;
  waitId: string;
  kinds: string[];
  timeoutMs: number | null;
  deadlineAt: string | null;
  createdAt: string;
}

/** A question an Agent asked (`src/sessions/ask.ts`) that nobody has answered. */
export interface QuestionRow extends Question {
  sessionId: string;
  /** The comment it was posted as on the Session's issue; null while it is not. */
  commentId: number | null;
}

/** What the status comment on a Session's issue is made of, and what was last written there. */
export interface SessionReportRow {
  approach: Approach | null;
  /** The reviewer sent the work back, and nothing was accepted since. */
  changesRequested: boolean;
  commentId: number | null;
  commentText: string | null;
}

/** What is needed to record a wait. */
export interface NewAgentWait {
  sessionId: string;
  slot: string;
  waitId: string;
  kinds: readonly string[];
  timeoutMs: number | null;
  deadlineAt: string | null;
}

/**
 * A wake that is owed to an Agent (ticket 25): the event that matched, the
 * durable record it is about, and the message the Agent will be given.
 * `deliveredAt` is null until that message is in the Agent's transcript.
 */
export interface WaitWakeRow {
  id: string;
  sessionId: string;
  slot: string;
  kind: string;
  ref: string | null;
  waitId: string | null;
  text: string;
  createdAt: string;
  deliveredAt: string | null;
}

/** What is needed to record a wake. */
export interface NewWaitWake {
  id: string;
  sessionId: string;
  slot: string;
  kind: string;
  ref: string | null;
  waitId: string | null;
  text: string;
  createdAt: string;
}

/** A Provider as stored. `limits` is the JSON text of its Provider limits. */
export interface ProviderRow {
  id: string;
  kind: string;
  name: string;
  baseUrl: string | null;
  api: string | null;
  limits: string;
  createdAt: string;
  updatedAt: string;
}

/** One model of a Provider as stored: what discovery found and what the Operator pinned. */
export interface ProviderModelRow {
  providerId: string;
  modelId: string;
  name: string | null;
  /** JSON of the discovered metadata fields (without the id). */
  discovered: string;
  /** JSON of the Operator's pinned fields. */
  overrides: string;
  createdAt: string;
  updatedAt: string;
}

/** What is needed to record a new Provider. */
export interface NewProvider {
  id: string;
  kind: string;
  name: string;
  baseUrl?: string | null;
  api?: string | null;
  /** JSON text of the Provider limits. */
  limits: string;
}

/** What is needed to record one model of a Provider. */
export interface NewProviderModel {
  providerId: string;
  modelId: string;
  name?: string | null;
  /** JSON of the discovered metadata fields. */
  discovered: string;
  /** JSON of the Operator's pinned fields. */
  overrides: string;
}

/** What is needed to record a new Session. */
export interface NewSession {
  id: string;
  workflow: string;
  prompt: string;
  model: string;
  /** The Project the Session is launched in (ticket 30); none when it is launched outside any. */
  project?: string | null;
  /** The Git identity the Session acts as (ticket 30); none when it has no identity. */
  identity?: string | null;
  autoApproveFinal: boolean;
  status: string;
  /** A Session starts unpaused unless it says otherwise. */
  paused?: boolean;
  /** The Environment the Session runs in (its id); the built-in default when absent. */
  environment?: string;
  /** The Environment image reference the Session runs in. */
  image?: string | null;
  /** The names of the Secrets granted to the Session (never their values). */
  secrets?: readonly string[];
  /** The skills installed into the Session's /skills view. */
  skills?: readonly SessionSkillRow[];
  /** The resolved per-Slot bindings (ticket 18), in Slot order. */
  bindings?: readonly ResolvedSlotBindingRow[];
  /** The Tiers defined at launch (ticket 20). */
  tiers?: readonly Tier[];
  /** The effective Workflow options of the Session (ticket 21). */
  options?: Readonly<Record<string, boolean>>;
  /** The email addresses the Session's notifications go to (ticket 15). */
  recipients?: readonly string[];
  /** The Session's tree limits (ticket 22); the daemon's defaults when absent. */
  limits?: SessionLimits;
  /** The Session's token budget in tokens (ticket 22); none when absent. */
  tokenBudget?: number | null;
  /** The issue graph of an epic run (ticket 33), read from GitHub before the Session is recorded. */
  epic?: Epic | null;
  /** The GitHub issue the Session delivers as one pull request. */
  issue?: SessionIssue | null;
  /** The mention this Session is started for (`mentions.key`): linked to it in the same write. */
  mentionKey?: string;
}

/** What is needed to record a new Agent. */
export interface NewAgent {
  id: string;
  sessionId: string;
  slot: string;
  role: string;
  model: string;
  status: string;
  /** The Subagent the Agent belongs to (ticket 20); absent or null for a Slot of the Session's own Workflow. */
  subagentId?: string | null;
}

/** A configuration record as stored. */
export interface SettingRow {
  key: string;
  value: string;
  updatedAt: string;
}

interface RawSession {
  id: string;
  workflow: string;
  prompt: string;
  model: string;
  project: string | null;
  identity: string | null;
  auto_approve_final: number;
  status: string;
  paused: number;
  pause_reason: string | null;
  pause_detail: string | null;
  recipients: string;
  environment: string;
  image: string | null;
  secrets: string;
  skills: string;
  bindings: string;
  plan: string | null;
  issue_set: string | null;
  epic: string | null;
  issue: string | null;
  tiers: string;
  subagents: string;
  options: string;
  limits: string;
  token_budget: number | null;
  error: string | null;
  archived: number;
  archived_at: string | null;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
}

interface RawTombstone {
  session_id: string;
  workflow: string;
  model: string;
  title: string;
  project: string | null;
  created_at: string;
  finished_at: string | null;
  archived_at: string | null;
  deleted_at: string;
  outcome_status: string;
  outcome_error: string | null;
  usage: string;
  pr_links: string;
}

interface RawNotification {
  id: string;
  kind: string;
  title: string;
  message: string;
  session_id: string | null;
  dedupe_key: string | null;
  recipients: string;
  email_status: string;
  email_error: string | null;
  email_at: string | null;
  created_at: string;
  read_at: string | null;
}

interface RawSkill {
  name: string;
  description: string;
  source_kind: string;
  source_ref: string;
  source_skill: string | null;
  version: string;
  content_hash: string;
  pinned: number;
  installed_at: string;
  updated_at: string;
}

interface RawEnvironment {
  id: string;
  name: string;
  description: string;
  cache_paths: string;
  nested_podman: number;
  limits: string;
  built_in: number;
  image: string | null;
  image_id: string | null;
  built_hash: string | null;
  built_at: string | null;
  build_log: string;
  build_error: string | null;
  created_at: string;
  updated_at: string;
}

interface RawAgent {
  id: string;
  session_id: string;
  slot: string;
  role: string;
  model: string;
  status: string;
  subagent_id: string | null;
  created_at: string;
  updated_at: string;
}

interface RawHumanMessage {
  id: string;
  session_id: string;
  slot: string;
  text: string;
  origin: string | null;
  created_at: string;
  delivered_at: string | null;
}

/**
 * One usage record (ticket 13) as stored: one finalized model request's token
 * counts, the unit prices applied at that moment and the estimated cost in
 * micro-USD. `price` and `costMicros` are null when the model had no price.
 */
export interface UsageRow {
  /** The record's idempotence key: `transcript:<entry id>` for a transcript-ed request. */
  requestKey: string;
  at: string;
  /** The UTC day of `at`, `YYYY-MM-DD`. */
  day: string;
  sessionId: string | null;
  agentId: string | null;
  slot: string | null;
  providerId: string;
  modelId: string;
  tokensInput: number;
  tokensOutput: number;
  tokensCacheRead: number;
  tokensCacheWrite: number;
  /** The rates applied (USD per million tokens), or null when the model was unpriced. */
  price: ModelPricing | null;
  /** The estimated cost in micro-USD, or null when the model was unpriced. */
  costMicros: number | null;
}

/** What is needed to record one model request's usage. */
export interface NewUsageRecord {
  requestKey: string;
  /** When the response was finalized (ISO timestamp); now by default. */
  at?: string;
  sessionId?: string | null;
  agentId?: string | null;
  slot?: string | null;
  providerId: string;
  modelId: string;
  tokensInput: number;
  tokensOutput: number;
  tokensCacheRead: number;
  tokensCacheWrite: number;
  /** The rates applied, or null when the model was unpriced. */
  price?: ModelPricing | null;
  costMicros?: number | null;
}

interface RawUsageRecord {
  request_key: string;
  at: string;
  day: string;
  session_id: string | null;
  agent_id: string | null;
  slot: string | null;
  provider_id: string;
  model_id: string;
  tokens_input: number;
  tokens_output: number;
  tokens_cache_read: number;
  tokens_cache_write: number;
  price: string | null;
  cost_micros: number | null;
}

interface RawUsageGroup {
  requests: number;
  unpriced: number;
  tokens_input: number;
  tokens_output: number;
  tokens_cache_read: number;
  tokens_cache_write: number;
  cost_micros: number;
}

interface RawUsageDayGroup extends RawUsageGroup {
  day: string;
}

interface RawUsageProviderGroup extends RawUsageGroup {
  provider_id: string;
}

interface RawUsageSessionGroup extends RawUsageGroup {
  session_id: string | null;
}

interface RawUsageAgentGroup extends RawUsageGroup {
  session_id: string | null;
  agent_id: string | null;
  slot: string | null;
}

/** The SELECT list every usage rollup shares. */
const USAGE_GROUP_SELECT = `COUNT(*) AS requests,
  COALESCE(SUM(CASE WHEN cost_micros IS NULL THEN 1 ELSE 0 END), 0) AS unpriced,
  COALESCE(SUM(tokens_input), 0) AS tokens_input,
  COALESCE(SUM(tokens_output), 0) AS tokens_output,
  COALESCE(SUM(tokens_cache_read), 0) AS tokens_cache_read,
  COALESCE(SUM(tokens_cache_write), 0) AS tokens_cache_write,
  COALESCE(SUM(cost_micros), 0) AS cost_micros`;

function toUsageTotals(row: RawUsageGroup): UsageTotals {
  return {
    requests: row.requests,
    unpricedRequests: row.unpriced,
    tokens: {
      input: row.tokens_input,
      output: row.tokens_output,
      cacheRead: row.tokens_cache_read,
      cacheWrite: row.tokens_cache_write,
      total: row.tokens_input + row.tokens_output + row.tokens_cache_read + row.tokens_cache_write,
    },
    costMicros: row.cost_micros,
  };
}

function parsePrice(raw: string | null): ModelPricing | null {
  if (raw === null || raw === undefined || raw.trim() === "") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed as { input?: unknown; output?: unknown; cacheRead?: unknown; cacheWrite?: unknown };
    if (
      typeof record.input !== "number" ||
      typeof record.output !== "number" ||
      typeof record.cacheRead !== "number" ||
      typeof record.cacheWrite !== "number"
    ) {
      return null;
    }
    return {
      input: record.input,
      output: record.output,
      cacheRead: record.cacheRead,
      cacheWrite: record.cacheWrite,
    };
  } catch {
    return null;
  }
}

function toUsageRow(row: RawUsageRecord): UsageRow {
  return {
    requestKey: row.request_key,
    at: row.at,
    day: row.day,
    sessionId: row.session_id,
    agentId: row.agent_id,
    slot: row.slot,
    providerId: row.provider_id,
    modelId: row.model_id,
    tokensInput: row.tokens_input,
    tokensOutput: row.tokens_output,
    tokensCacheRead: row.tokens_cache_read,
    tokensCacheWrite: row.tokens_cache_write,
    price: parsePrice(row.price),
    costMicros: row.cost_micros,
  };
}

interface RawProvider {
  id: string;
  kind: string;
  name: string;
  base_url: string | null;
  api: string | null;
  limits: string;
  created_at: string;
  updated_at: string;
}

interface RawProviderModel {
  provider_id: string;
  model_id: string;
  name: string | null;
  discovered: string;
  overrides: string;
  created_at: string;
  updated_at: string;
}

function toProviderRow(row: RawProvider): ProviderRow {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    baseUrl: row.base_url,
    api: row.api,
    limits: row.limits,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toProviderModelRow(row: RawProviderModel): ProviderModelRow {
  return {
    providerId: row.provider_id,
    modelId: row.model_id,
    name: row.name,
    discovered: row.discovered,
    overrides: row.overrides,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const SESSION_COLUMNS =
  "SELECT id, workflow, prompt, model, project, identity, auto_approve_final, status, paused, pause_reason, pause_detail, recipients, environment, image, secrets, skills, bindings, plan, issue_set, epic, issue, tiers, subagents, options, limits, token_budget, error, archived, archived_at, finished_at, created_at, updated_at";
const GIT_IDENTITY_COLUMNS = "SELECT id, login, name, email, host, token_secret, created_at, updated_at";
const PROJECT_COLUMNS =
  "SELECT id, name, repo_url, repo_branch, environment, workflow, model, bindings, skills, secrets, identity, recipients, allowlist, reply_to_mentions, options, limits, token_budget, created_at, updated_at";
const TOMBSTONE_COLUMNS =
  "SELECT session_id, workflow, model, title, project, created_at, finished_at, archived_at, deleted_at, outcome_status, outcome_error, usage, pr_links";
const NOTIFICATION_COLUMNS =
  "SELECT id, kind, title, message, session_id, dedupe_key, recipients, email_status, email_error, email_at, created_at, read_at";
const SKILL_COLUMNS =
  "SELECT name, description, source_kind, source_ref, source_skill, version, content_hash, pinned, installed_at, updated_at";
const ENVIRONMENT_COLUMNS =
  "SELECT id, name, description, cache_paths, nested_podman, limits, built_in, image, image_id, built_hash, built_at, build_log, build_error, created_at, updated_at";
const AGENT_COLUMNS = "SELECT id, session_id, slot, role, model, status, subagent_id, created_at, updated_at";

function parseSecretNames(raw: string | null | undefined): string[] {
  if (raw === null || raw === undefined || raw.trim() === "") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is string => typeof entry === "string");
  } catch {
    return [];
  }
}

function parseSessionSkills(raw: string | null | undefined): SessionSkillRow[] {
  if (raw === null || raw === undefined || raw.trim() === "") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: SessionSkillRow[] = [];
    for (const entry of parsed) {
      if (typeof entry !== "object" || entry === null) continue;
      const record = entry as { name?: unknown; contentHash?: unknown };
      if (typeof record.name === "string" && typeof record.contentHash === "string") {
        out.push({ name: record.name, contentHash: record.contentHash });
      }
    }
    return out;
  } catch {
    return [];
  }
}

/** A plain record of finite numbers (a persisted compaction options record); anything else is dropped. */
function plainNumberRecord(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
  }
  return out;
}

/** Parse the per-Slot bindings a Project stores; anything unreadable is dropped rather than crashing the daemon. */
function parseSlotBindings(raw: string | null | undefined): Record<string, SlotBindingRow> {
  if (raw === null || raw === undefined || raw.trim() === "") return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const out: Record<string, SlotBindingRow> = {};
    for (const [slot, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
      const record = value as Record<string, unknown>;
      if (typeof record.definition !== "string" || record.definition === "") continue;
      out[slot] = record as unknown as SlotBindingRow;
    }
    return out;
  } catch {
    return {};
  }
}

/** Parse the stored per-Slot bindings; anything unreadable is dropped rather than crashing the daemon. */
function parseBindings(raw: string | null | undefined): ResolvedSlotBindingRow[] {
  if (raw === null || raw === undefined || raw.trim() === "") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: ResolvedSlotBindingRow[] = [];
    for (const entry of parsed) {
      if (typeof entry !== "object" || entry === null) continue;
      const record = entry as Record<string, unknown>;
      if (
        typeof record.slot !== "string" ||
        typeof record.role !== "string" ||
        typeof record.definition !== "string" ||
        typeof record.model !== "string" ||
        typeof record.environment !== "string"
      ) {
        continue;
      }
      // A binding recorded before ticket 26 has no compaction: it was
      // `truncation` with no compaction model, which is what the defaults say.
      // A binding recorded before ticket 27 has no compaction `options`: `{}`,
      // which every strategy reads as its own defaults.
      const compaction = record.compaction as
        | { strategy?: unknown; model?: unknown; options?: unknown }
        | undefined;
      out.push({
        slot: record.slot,
        role: record.role as ResolvedSlotBinding["role"],
        definition: record.definition,
        model: record.model,
        environment: record.environment,
        image: typeof record.image === "string" ? record.image : null,
        skills: Array.isArray(record.skills) ? record.skills.filter((item): item is string => typeof item === "string") : [],
        allowedTools: Array.isArray(record.allowedTools)
          ? record.allowedTools.filter((item): item is string => typeof item === "string")
          : [],
        compaction: {
          strategy: typeof compaction?.strategy === "string" ? compaction.strategy : "truncation",
          model: typeof compaction?.model === "string" ? compaction.model : null,
          options: plainNumberRecord(compaction?.options),
        },
        // A binding recorded before reasoning could be set ran without it.
        reasoning: (REASONING_LEVELS as readonly unknown[]).includes(record.reasoning)
          ? (record.reasoning as ResolvedSlotBinding["reasoning"])
          : "off",
      });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Parse a stored Plan (ticket 19); anything unreadable is dropped rather than
 * crashing the daemon. The Plan is written by the planned one-shot Workflow,
 * so a malformed one means the store was edited by hand.
 */
function parsePlan(raw: string | null | undefined): Plan | null {
  if (raw === null || raw === undefined || raw.trim() === "") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Value.Check(PlanSchema, parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Parse a stored issue set (ticket 32); anything unreadable is dropped rather
 * than crashing the daemon. The issue set is written by the planner Workflow,
 * so a malformed one means the store was edited by hand.
 */
function parseIssueSet(raw: string | null | undefined): IssueSet | null {
  if (raw === null || raw === undefined || raw.trim() === "") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Value.Check(IssueSetSchema, parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Parse a stored epic graph (ticket 33); anything unreadable is dropped rather
 * than crashing the daemon. It is written once, at launch, from what the GitHub
 * API answered.
 */
function parseEpic(raw: string | null | undefined): Epic | null {
  if (raw === null || raw === undefined || raw.trim() === "") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Value.Check(EpicSchema, parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Parse the issue a Session delivers; anything unreadable is dropped rather than crashing the daemon. */
function parseSessionIssue(raw: string | null | undefined): SessionIssue | null {
  if (raw === null || raw === undefined || raw.trim() === "") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Value.Check(SessionIssueSchema, parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Parse stored Tiers (ticket 20); anything unreadable is dropped rather than crashing the daemon. */
function parseTiers(raw: string | null | undefined): Tier[] {
  if (raw === null || raw === undefined || raw.trim() === "") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is Tier => Value.Check(TierSchema, entry));
  } catch {
    return [];
  }
}

/** Parse stored Subagent records (ticket 20); anything unreadable is dropped rather than crashing the daemon. */
function parseSubagents(raw: string | null | undefined): Subagent[] {
  if (raw === null || raw === undefined || raw.trim() === "") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is Subagent => Value.Check(SubagentSchema, entry));
  } catch {
    return [];
  }
}

/** Parse stored Workflow options (ticket 21); anything unreadable is dropped rather than crashing the daemon. */
function parseOptions(raw: string | null | undefined): Record<string, boolean> {
  if (raw === null || raw === undefined || raw.trim() === "") return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "boolean") out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

/** Stored tree limits (ticket 22): a missing or unusable field reads back as the daemon's default. */
/** Parse the limits a Project stores: only the fields it names, validated as a launch's are. */
function parsePartialLimits(raw: string | null | undefined): SessionLimitsRequest {
  if (raw === null || raw === undefined || raw.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  const out: Record<string, number | null> = {};
  for (const key of ["maxDepth", "maxConcurrentActiveAgents", "maxTotalSpawned", "maxReviewRejections"]) {
    const value = (parsed as Record<string, unknown>)[key];
    if (value === null || (typeof value === "number" && Number.isInteger(value))) out[key] = value as number | null;
  }
  return out as SessionLimitsRequest;
}

function parseSessionLimits(raw: string | null | undefined): SessionLimits {
  if (raw === null || raw === undefined || raw.trim() === "") return normalizeSessionLimits({});
  try {
    return normalizeSessionLimits(JSON.parse(raw));
  } catch {
    return normalizeSessionLimits({});
  }
}

function toSkillRow(row: RawSkill): SkillRow {
  return {
    name: row.name,
    description: row.description,
    sourceKind: row.source_kind,
    sourceRef: row.source_ref,
    sourceSkill: row.source_skill,
    version: row.version,
    contentHash: row.content_hash,
    pinned: row.pinned === 1,
    installedAt: row.installed_at,
    updatedAt: row.updated_at,
  };
}

function toSessionRow(row: RawSession): SessionRow {
  return {
    id: row.id,
    workflow: row.workflow,
    prompt: row.prompt,
    model: row.model,
    project: row.project ?? null,
    identity: row.identity ?? null,
    autoApproveFinal: row.auto_approve_final === 1,
    status: row.status,
    paused: row.paused === 1,
    pauseReason: row.pause_reason ?? null,
    pauseDetail: row.pause_detail ?? null,
    recipients: parseRecipients(row.recipients ?? "[]"),
    environment: row.environment ?? "default",
    image: row.image ?? null,
    secrets: parseSecretNames(row.secrets),
    skills: parseSessionSkills(row.skills),
    bindings: parseBindings(row.bindings),
    plan: parsePlan(row.plan),
    issueSet: parseIssueSet(row.issue_set),
    epic: parseEpic(row.epic),
    issue: parseSessionIssue(row.issue),
    tiers: parseTiers(row.tiers),
    subagents: parseSubagents(row.subagents),
    options: parseOptions(row.options),
    limits: parseSessionLimits(row.limits),
    tokenBudget: row.token_budget === null || row.token_budget === undefined ? null : row.token_budget,
    error: row.error,
    archived: row.archived === 1,
    archivedAt: row.archived_at ?? null,
    finishedAt: row.finished_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toTombstoneRow(row: RawTombstone): TombstoneRow {
  return {
    sessionId: row.session_id,
    workflow: row.workflow,
    model: row.model,
    title: row.title,
    project: row.project,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
    archivedAt: row.archived_at,
    deletedAt: row.deleted_at,
    outcomeStatus: row.outcome_status,
    outcomeError: row.outcome_error,
    usage: row.usage,
    prLinks: row.pr_links,
  };
}

/** The email addresses a notification row holds; unreadable JSON is no addresses. */
function parseRecipients(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.filter((entry): entry is string => typeof entry === "string");
  } catch (error) {
    void error;
  }
  return [];
}

function toNotificationRow(row: RawNotification): NotificationRow {
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    message: row.message,
    sessionId: row.session_id,
    dedupeKey: row.dedupe_key,
    recipients: parseRecipients(row.recipients),
    emailStatus: row.email_status,
    emailError: row.email_error,
    emailAt: row.email_at,
    createdAt: row.created_at,
    readAt: row.read_at,
  };
}


function toEnvironmentRow(row: RawEnvironment): EnvironmentRow {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    cachePaths: row.cache_paths,
    nestedPodman: row.nested_podman === 1,
    limits: row.limits,
    builtIn: row.built_in === 1,
    image: row.image,
    imageId: row.image_id,
    builtHash: row.built_hash,
    builtAt: row.built_at,
    buildLog: row.build_log,
    buildError: row.build_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toAgentRow(row: RawAgent): AgentRow {
  return {
    id: row.id,
    sessionId: row.session_id,
    slot: row.slot,
    role: row.role,
    model: row.model,
    status: row.status,
    subagentId: row.subagent_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toHumanMessageRow(row: RawHumanMessage): HumanMessageRow {
  return {
    id: row.id,
    sessionId: row.session_id,
    slot: row.slot,
    text: row.text,
    origin: row.origin === "github" ? "github" : "operator",
    createdAt: row.created_at,
    deliveredAt: row.delivered_at,
  };
}

/** One Job row as SQLite returns it (ticket 24). */
interface RawJob {
  session_id: string;
  agent_slot: string;
  job_id: string;
  command: string;
  cwd: string;
  status: string;
  exit_code: number | null;
  started_at: string;
  finished_at: string | null;
  notice_at: string | null;
  mount_paths: string;
  slot_overlay: string;
}

function parseStringList(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.filter((entry): entry is string => typeof entry === "string");
  } catch (error) {
    void error;
  }
  return [];
}

function toJobRow(row: RawJob): JobRow {
  return {
    sessionId: row.session_id,
    slot: row.agent_slot,
    id: row.job_id,
    command: row.command,
    cwd: row.cwd,
    status: row.status as JobStatus,
    exitCode: row.exit_code === null ? null : Number(row.exit_code),
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    noticeAt: row.notice_at,
    mountPaths: parseStringList(row.mount_paths),
    slotOverlay: row.slot_overlay,
  };
}

/** The columns every Job query selects, in one place. */
const JOB_COLUMNS =
  "session_id, agent_slot, job_id, command, cwd, status, exit_code, started_at, finished_at, notice_at, mount_paths, slot_overlay";

/** One waiting Agent as SQLite returns it (ticket 25). */
interface RawAgentWait {
  session_id: string;
  agent_slot: string;
  wait_id: string;
  kinds: string;
  timeout_ms: number | null;
  deadline_at: string | null;
  created_at: string;
}

function toAgentWaitRow(row: RawAgentWait): AgentWaitRow {
  return {
    sessionId: row.session_id,
    slot: row.agent_slot,
    waitId: row.wait_id,
    kinds: parseStringList(row.kinds),
    timeoutMs: row.timeout_ms === null ? null : Number(row.timeout_ms),
    deadlineAt: row.deadline_at,
    createdAt: row.created_at,
  };
}

/** One wake as SQLite returns it (ticket 25). */
interface RawWaitWake {
  id: string;
  session_id: string;
  agent_slot: string;
  kind: string;
  ref: string | null;
  wait_id: string | null;
  text: string;
  created_at: string;
  delivered_at: string | null;
}

function toWaitWakeRow(row: RawWaitWake): WaitWakeRow {
  return {
    id: row.id,
    sessionId: row.session_id,
    slot: row.agent_slot,
    kind: row.kind,
    ref: row.ref,
    waitId: row.wait_id,
    text: row.text,
    createdAt: row.created_at,
    deliveredAt: row.delivered_at,
  };
}

/** The columns every wake query selects, in one place. */
const WAKE_COLUMNS = "id, session_id, agent_slot, kind, ref, wait_id, text, created_at, delivered_at";

/** One compaction as SQLite returns it (ticket 26). */
interface RawCompaction {
  id: string;
  session_id: string;
  agent_id: string | null;
  agent_slot: string;
  seq: number;
  at: string;
  request: number;
  strategy: string;
  tokens_before: number;
  tokens_after: number;
  budget: number;
  over_budget: number;
  compaction_model: string | null;
  cost_micros: number | null;
  usage_key: string | null;
  notes: string | null;
}

/** One compaction as the Factory and the API see it (ticket 26). */
export type CompactionRow = CompactionRecord;

function toCompactionRow(row: RawCompaction): CompactionRow {
  return {
    id: row.id,
    sessionId: row.session_id,
    agentId: row.agent_id,
    slot: row.agent_slot,
    seq: Number(row.seq),
    at: row.at,
    request: Number(row.request),
    strategy: row.strategy,
    tokensBefore: Number(row.tokens_before),
    tokensAfter: Number(row.tokens_after),
    budget: Number(row.budget),
    overBudget: Number(row.over_budget) === 1,
    compactionModel: row.compaction_model,
    costMicros: row.cost_micros === null ? null : Number(row.cost_micros),
    usageKey: row.usage_key,
    notes: row.notes,
  };
}

/** The columns every compaction query selects, in one place. */
const COMPACTION_COLUMNS =
  "id, session_id, agent_id, agent_slot, seq, at, request, strategy, tokens_before, tokens_after, budget, " +
  "over_budget, compaction_model, cost_micros, usage_key, notes";

/** The Factory's SQLite store. Close it when the daemon stops. */
export class FactoryStore {
  readonly file: string;
  #db: DatabaseSync;
  /**
   * Called with a Session id after every write that changes a Session or one of
   * its Agents (ticket 11: the daemon turns these into live events for the
   * Dashboard's WebSocket subscribers).
   */
  #changeListener: ((sessionId: string) => void) | null = null;
  #inTransaction = false;

  constructor(file: string) {
    this.file = path.resolve(file);
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    this.#db = new DatabaseSync(this.file);
    this.#db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.#migrate();
  }

  #migrate(): void {
    const current = this.schemaVersion();
    for (let version = current; version < MIGRATIONS.length; version += 1) {
      const sql = MIGRATIONS[version];
      if (sql === undefined) throw new Error(`missing migration ${version + 1}`);
      this.#db.exec("BEGIN");
      try {
        this.#db.exec(sql);
        this.#setMeta("schemaVersion", String(version + 1));
        this.#db.exec("COMMIT");
      } catch (error) {
        this.#db.exec("ROLLBACK");
        throw error;
      }
    }
    if (this.getMeta("createdAt") === null) {
      this.#setMeta("createdAt", new Date().toISOString());
    }
  }

  /** Set (or clear) the listener told about Session and Agent writes. */
  setChangeListener(listener: ((sessionId: string) => void) | null): void {
    this.#changeListener = listener;
  }

  #changed(sessionId: string): void {
    this.#changeListener?.(sessionId);
  }

  /** Run `work` (no `await` in it) so that all of its writes are stored, or none. Nested calls join the outer one. */
  transaction<T>(work: () => T): T {
    if (this.#inTransaction) return work();
    this.#db.exec("BEGIN IMMEDIATE");
    this.#inTransaction = true;
    try {
      const result = work();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    } finally {
      this.#inTransaction = false;
    }
  }

  /** The schema version of the database on disk (0 for an empty database). */
  schemaVersion(): number {
    const table = this.#db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
      .get();
    if (table === undefined) return 0;
    const raw = this.getMeta("schemaVersion");
    return raw === null ? 0 : Number.parseInt(raw, 10);
  }

  getMeta(key: string): string | null {
    const row = this.#db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  #setMeta(key: string, value: string): void {
    this.#db
      .prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, value);
  }

  /** Read one configuration record, or null when it is not set. */
  getSetting(key: string): SettingRow | null {
    const row = this.#db.prepare("SELECT key, value, updated_at FROM settings WHERE key = ?").get(key) as
      | { key: string; value: string; updated_at: string }
      | undefined;
    if (row === undefined) return null;
    const record: SettingRow = { key: row.key, value: row.value, updatedAt: row.updated_at };
    return record;
  }

  /** Write one configuration record. `value` is JSON text. */
  setSetting(key: string, value: string): SettingRow {
    const record: SettingRow = { key, value, updatedAt: new Date().toISOString() };
    // Every record that leaves the store is well formed.
    if (!Value.Check(ConfigRecord, record)) {
      throw new Error(`invalid configuration record for key ${JSON.stringify(key)}`);
    }
    this.#db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(record.key, record.value, record.updatedAt);
    return record;
  }

  /** Every configuration record, ordered by key. */
  listSettings(): SettingRow[] {
    const rows = this.#db.prepare("SELECT key, value, updated_at FROM settings ORDER BY key").all() as Array<{
      key: string;
      value: string;
      updated_at: string;
    }>;
    return rows.map((row) => ({ key: row.key, value: row.value, updatedAt: row.updated_at }));
  }

  // -- Secret metadata (ticket 09) ----------------------------------------

  /**
   * Record that a named Secret's value was set: the name and the times only.
   * A Secret's value is never written to SQLite; it lives in the secrets file.
   */
  touchSecretMeta(name: string): SecretMetaRow {
    const existing = this.secretMeta(name);
    const now = new Date().toISOString();
    const row: SecretMetaRow = { name, createdAt: existing?.createdAt ?? now, updatedAt: now };
    this.#db
      .prepare(
        `INSERT INTO secret_meta (name, created_at, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET updated_at = excluded.updated_at`,
      )
      .run(row.name, row.createdAt, row.updatedAt);
    return row;
  }

  /** One named Secret's timestamps, or null when the Factory did not record them. */
  secretMeta(name: string): SecretMetaRow | null {
    const row = this.#db.prepare("SELECT name, created_at, updated_at FROM secret_meta WHERE name = ?").get(name) as
      | { name: string; created_at: string; updated_at: string }
      | undefined;
    return row === undefined ? null : { name: row.name, createdAt: row.created_at, updatedAt: row.updated_at };
  }

  /** Every named Secret's timestamps, ordered by name. */
  listSecretMeta(): SecretMetaRow[] {
    const rows = this.#db.prepare("SELECT name, created_at, updated_at FROM secret_meta ORDER BY name").all() as Array<{
      name: string;
      created_at: string;
      updated_at: string;
    }>;
    return rows.map((row) => ({ name: row.name, createdAt: row.created_at, updatedAt: row.updated_at }));
  }

  /** Forget a deleted Secret's timestamps. */
  deleteSecretMeta(name: string): void {
    this.#db.prepare("DELETE FROM secret_meta WHERE name = ?").run(name);
  }

  // -- Git identities and Projects (ticket 30) ----------------------------

  /**
   * Insert or replace one Git identity. The row holds the NAME of the Secret
   * its token lives in and never the token.
   */
  putGitIdentity(
    record: Omit<GitIdentityRow, "createdAt" | "updatedAt">,
    options: { create?: boolean } = {},
  ): GitIdentityRow {
    const now = new Date().toISOString();
    const existing = this.getGitIdentity(record.id);
    if (options.create === true && existing !== null) {
      throw new Error(`the Git identity ${record.id} is already stored`);
    }
    const row: GitIdentityRow = {
      id: record.id,
      login: record.login,
      name: record.name,
      email: record.email,
      host: record.host,
      tokenSecret: record.tokenSecret,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.#db
      .prepare(
        `INSERT INTO git_identities (id, login, name, email, host, token_secret, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET login = excluded.login, name = excluded.name, email = excluded.email,
           host = excluded.host, token_secret = excluded.token_secret, updated_at = excluded.updated_at`,
      )
      .run(row.id, row.login, row.name, row.email, row.host, row.tokenSecret, row.createdAt, row.updatedAt);
    const stored = this.getGitIdentity(row.id);
    if (stored === null) throw new Error(`the Git identity ${row.id} was not stored`);
    return stored;
  }

  /** One Git identity, or null. */
  getGitIdentity(id: string): GitIdentityRow | null {
    const row = this.#db.prepare(`${GIT_IDENTITY_COLUMNS} FROM git_identities WHERE id = ?`).get(id) as unknown as
      | RawGitIdentity
      | undefined;
    return row === undefined ? null : toGitIdentityRow(row);
  }

  /** Every Git identity, oldest first. */
  listGitIdentities(): GitIdentityRow[] {
    const rows = this.#db
      .prepare(`${GIT_IDENTITY_COLUMNS} FROM git_identities ORDER BY rowid`)
      .all() as unknown as RawGitIdentity[];
    return rows.map(toGitIdentityRow);
  }

  /** Delete a Git identity. The Secret its token lived in is the service's business. */
  deleteGitIdentity(id: string): void {
    this.#db.prepare("DELETE FROM git_identities WHERE id = ?").run(id);
  }

  /** Insert or replace one Project. */
  putProject(record: Omit<ProjectRow, "createdAt" | "updatedAt">, options: { create?: boolean } = {}): ProjectRow {
    const now = new Date().toISOString();
    const existing = this.getProject(record.id);
    if (options.create === true && existing !== null) {
      throw new Error(`the Project ${record.id} is already stored`);
    }
    const row: ProjectRow = { ...record, createdAt: existing?.createdAt ?? now, updatedAt: now };
    this.#db
      .prepare(
        `INSERT INTO projects (id, name, repo_url, repo_branch, environment, workflow, model, bindings, skills, secrets,
            identity, recipients, allowlist, reply_to_mentions, options, limits, token_budget, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, repo_url = excluded.repo_url,
           repo_branch = excluded.repo_branch, environment = excluded.environment, workflow = excluded.workflow,
           model = excluded.model, bindings = excluded.bindings, skills = excluded.skills, secrets = excluded.secrets,
           identity = excluded.identity, recipients = excluded.recipients, allowlist = excluded.allowlist,
           reply_to_mentions = excluded.reply_to_mentions,
           options = excluded.options, limits = excluded.limits, token_budget = excluded.token_budget,
           updated_at = excluded.updated_at`,
      )
      .run(
        row.id,
        row.name,
        row.repo.url,
        row.repo.branch,
        row.environment,
        row.workflow,
        row.model,
        JSON.stringify(row.bindings),
        JSON.stringify(row.skills),
        JSON.stringify(row.secrets),
        row.identity,
        JSON.stringify(row.recipients),
        JSON.stringify(row.allowlist),
        row.replyToMentions ? 1 : 0,
        JSON.stringify(row.options),
        JSON.stringify(row.limits),
        row.tokenBudget,
        row.createdAt,
        row.updatedAt,
      );
    const stored = this.getProject(row.id);
    if (stored === null) throw new Error(`the Project ${row.id} was not stored`);
    return stored;
  }

  /** One Project, or null. */
  getProject(id: string): ProjectRow | null {
    const row = this.#db.prepare(`${PROJECT_COLUMNS} FROM projects WHERE id = ?`).get(id) as unknown as
      | RawProject
      | undefined;
    return row === undefined ? null : toProjectRow(row);
  }

  /** Every Project, oldest first. */
  listProjects(): ProjectRow[] {
    const rows = this.#db.prepare(`${PROJECT_COLUMNS} FROM projects ORDER BY rowid`).all() as unknown as RawProject[];
    return rows.map(toProjectRow);
  }

  /** Delete a Project. */
  deleteProject(id: string): void {
    this.#db.prepare("DELETE FROM projects WHERE id = ?").run(id);
  }

  // -- Bindings (ticket 31) -----------------------------------------------

  /**
   * Record a Binding. The store's own two unique keys are the rules: one
   * unreleased Binding per `(host, owner, repo, kind, number)` — **at most one
   * Agent per pull request** (and per issue) — and **one Binding per kind per Agent**
   * (`(session_id, agent, kind)`, ticket 33: an epic's issue worker is bound to
   * its issue and to its own pull request). An insert that would break either
   * throws (the Factory checks first and turns the same conflict into `409
   * already_bound` or `409 agent_already_bound`); a Binding is never rewritten
   * by this call.
   */
  createBinding(binding: NewBinding): BindingRow {
    const now = new Date().toISOString();
    this.#db
      .prepare(
        `INSERT INTO bindings (id, session_id, agent, host, owner, repo, kind, number, url, title, state,
           created_at, updated_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, NULL)`,
      )
      .run(
        binding.id,
        binding.sessionId,
        binding.agent,
        binding.host,
        binding.owner,
        binding.repo,
        binding.kind,
        binding.number,
        binding.url,
        binding.title,
        now,
        now,
      );
    const row = this.getBinding(binding.id);
    if (row === null) throw new Error(`the Binding ${binding.id} was not stored`);
    this.#changed(binding.sessionId);
    return row;
  }

  /** One Binding by its id, or null. */
  getBinding(id: string): BindingRow | null {
    const row = this.#db.prepare(`${BINDING_COLUMNS} FROM bindings WHERE id = ?`).get(id) as unknown as
      | RawBinding
      | undefined;
    return row === undefined ? null : toBindingRow(row);
  }

  /**
   * The Binding that holds this resource now, whichever Session or Agent
   * made it — what a second Binding to the same pull request or issue
   * collides with. GitHub's owner and repository names are case-insensitive.
   */
  getBindingByResource(host: string, owner: string, repo: string, kind: BindingKind, number: number): BindingRow | null {
    const row = this.#db
      .prepare(`${BINDING_COLUMNS} FROM bindings WHERE host = ? AND owner = ? COLLATE NOCASE
           AND repo = ? COLLATE NOCASE AND kind = ? AND number = ? AND released_at IS NULL`)
      .get(host, owner, repo, kind, number) as unknown as RawBinding | undefined;
    return row === undefined ? null : toBindingRow(row);
  }

  /**
   * The Binding one Agent of one Session holds of one kind, or null (ticket
   * 33: an Agent holds at most one pull request Binding and at most one issue
   * Binding).
   */
  getBindingForAgent(sessionId: string, agent: string, kind: BindingKind): BindingRow | null {
    const row = this.#db
      .prepare(`${BINDING_COLUMNS} FROM bindings WHERE session_id = ? AND agent = ? AND kind = ?`)
      .get(sessionId, agent, kind) as unknown as RawBinding | undefined;
    return row === undefined ? null : toBindingRow(row);
  }

  /** Every Binding, oldest first; `sessionId` narrows it to one Session's. */
  listBindings(options: { sessionId?: string } = {}): BindingRow[] {
    if (options.sessionId !== undefined) {
      const rows = this.#db
        .prepare(`${BINDING_COLUMNS} FROM bindings WHERE session_id = ? ORDER BY created_at, rowid`)
        .all(options.sessionId) as unknown as RawBinding[];
      return rows.map(toBindingRow);
    }
    const rows = this.#db.prepare(`${BINDING_COLUMNS} FROM bindings ORDER BY created_at, rowid`).all() as unknown as
      | RawBinding[]
      | undefined;
    return (rows ?? []).map(toBindingRow);
  }

  /** The unreleased Bindings the poller looks at: open ones, and closed issues, which may be opened again. */
  listWatchedBindings(): BindingRow[] {
    const rows = this.#db
      .prepare(`${BINDING_COLUMNS} FROM bindings
         WHERE released_at IS NULL AND (state = 'open' OR (state = 'closed' AND kind = 'issue'))
         ORDER BY created_at, rowid`)
      .all() as unknown as RawBinding[];
    return rows.map(toBindingRow);
  }

  /**
   * Move a Binding on: its state (`open`, `merged`, `closed`), the title or URL
   * a later read learned, and when it finished. Returns the row as it is now,
   * or null when there is no such Binding.
   */
  updateBinding(
    id: string,
    changes: { state?: BindingState; title?: string | null; url?: string },
  ): BindingRow | null {
    const existing = this.getBinding(id);
    if (existing === null) return null;
    const now = new Date().toISOString();
    const state = changes.state ?? existing.state;
    const title = changes.title === undefined ? existing.title : changes.title;
    const url = changes.url ?? existing.url;
    const finishedAt = state === "open" ? null : (existing.finishedAt ?? now);
    this.#db
      .prepare(
        "UPDATE bindings SET state = ?, title = ?, url = ?, finished_at = ?, updated_at = ? WHERE id = ?",
      )
      .run(state, title, url, finishedAt, now, id);
    this.#changed(existing.sessionId);
    return this.getBinding(id);
  }

  /**
   * Give a Binding to another Agent of its Session, with the messages from GitHub
   * the first one was not told yet. A message of the Operator's stays with the
   * Agent it was sent to.
   */
  handOverBinding(id: string, agent: string): void {
    this.transaction(() => {
      const binding = this.getBinding(id);
      if (binding === null || binding.agent === agent) return;
      this.#db
        .prepare("UPDATE bindings SET agent = ?, updated_at = ? WHERE id = ?")
        .run(agent, new Date().toISOString(), id);
      this.#db
        .prepare(
          `UPDATE OR IGNORE wait_wakes SET agent_slot = ?
           WHERE session_id = ? AND agent_slot = ? AND delivered_at IS NULL AND kind LIKE 'github\\_%' ESCAPE '\\'`,
        )
        .run(agent, binding.sessionId, binding.agent);
      this.#db
        .prepare(
          `UPDATE human_messages SET slot = ?
           WHERE session_id = ? AND slot = ? AND delivered_at IS NULL AND origin = 'github'`,
        )
        .run(agent, binding.sessionId, binding.agent);
    });
  }

  // -- What the GitHub poller has read ---------------------------------------

  #cursor<T>(sql: string, key: string): T | null {
    const row = this.#db.prepare(sql).get(key) as unknown as { cursor: string } | undefined;
    if (row === undefined) return null;
    try {
      return JSON.parse(row.cursor) as T;
    } catch {
      return null;
    }
  }

  /** What was reported about one Binding's resource, or null before the first look. */
  bindingCursor(bindingId: string): BindingCursor | null {
    return this.#cursor("SELECT cursor FROM binding_cursors WHERE binding_id = ?", bindingId);
  }

  /** Move one Binding's cursor. A Binding that was deleted in the meantime has none to move. */
  setBindingCursor(bindingId: string, cursor: BindingCursor): void {
    this.#db
      .prepare(
        `INSERT INTO binding_cursors (binding_id, cursor, updated_at)
         SELECT id, ?, ? FROM bindings WHERE id = ?
         ON CONFLICT(binding_id) DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at`,
      )
      .run(JSON.stringify(cursor), new Date().toISOString(), bindingId);
  }

  /** What was read of one repository for mentions, or null before the first look. */
  repositoryCursor(key: string): RepositoryCursor | null {
    return this.#cursor("SELECT cursor FROM repository_cursors WHERE key = ?", key);
  }

  setRepositoryCursor(key: string, cursor: RepositoryCursor): void {
    this.#db
      .prepare(
        `INSERT INTO repository_cursors (key, cursor, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(cursor), new Date().toISOString());
  }

  // -- Mentions of the bot ----------------------------------------------------

  /**
   * Record one mention, unsettled. Exactly one caller ever gets the row for a
   * key; every other one gets null. That is the durable rule that a mention is
   * handled once.
   */
  claimMention(key: string, event: MentionGitHubEvent): MentionRow | null {
    const now = new Date().toISOString();
    const result = this.#db
      .prepare(
        `INSERT OR IGNORE INTO mentions (key, place, owner, repo, number, resource_kind, actor, event, action,
            created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)`,
      )
      .run(
        key,
        event.commentKind,
        event.owner,
        event.repo,
        event.number,
        event.resourceKind,
        event.actor,
        JSON.stringify(event),
        now,
        now,
      );
    return Number(result.changes) > 0 ? this.getMention(key) : null;
  }

  /** Record where a mention stands. Absent fields keep their value. */
  updateMention(
    key: string,
    changes: Partial<
      Pick<MentionRow, "action" | "sessionId" | "messageId" | "detail" | "replyCommentId" | "attempts" | "nextAttemptAt">
    >,
  ): void {
    const existing = this.getMention(key);
    if (existing === null) return;
    const next = { ...existing, ...changes };
    this.#db
      .prepare(
        `UPDATE mentions SET action = ?, session_id = ?, message_id = ?, detail = ?, reply_comment_id = ?, attempts = ?,
           next_attempt_at = ?, updated_at = ? WHERE key = ?`,
      )
      .run(
        next.action,
        next.sessionId,
        next.messageId,
        next.detail,
        next.replyCommentId,
        next.attempts,
        next.nextAttemptAt,
        new Date().toISOString(),
        key,
      );
  }

  /** One mention by its key, or null. */
  getMention(key: string): MentionRow | null {
    const row = this.#db.prepare("SELECT * FROM mentions WHERE key = ?").get(key) as unknown as RawMention | undefined;
    return row === undefined ? null : toMentionRow(row);
  }

  /** The mentions, newest first. */
  listMentions(options: { sessionId?: string; limit?: number } = {}): MentionRow[] {
    const limit = options.limit ?? 100;
    const rows = (
      options.sessionId === undefined
        ? this.#db.prepare("SELECT * FROM mentions ORDER BY created_at DESC, rowid DESC LIMIT ?").all(limit)
        : this.#db
            .prepare("SELECT * FROM mentions WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?")
            .all(options.sessionId, limit)
    ) as unknown as RawMention[];
    return rows.map(toMentionRow);
  }

  /** The mentions nothing has come of yet, oldest first. */
  listUnsettledMentions(): MentionRow[] {
    const rows = this.#db
      .prepare("SELECT * FROM mentions WHERE action = 'received' ORDER BY created_at, rowid")
      .all() as unknown as RawMention[];
    return rows.map(toMentionRow);
  }

  // -- Sessions -----------------------------------------------------------

  /**
   * Record a new Session. A Session created straight into a terminal status
   * (a seeded fixture; production always launches into `worker_working`) is
   * finished at once, so its `finished_at` is its creation time.
   */
  createSession(session: NewSession): SessionRow {
    const now = new Date().toISOString();
    const finished = (TERMINAL_SESSION_STATUSES as readonly string[]).includes(session.status) ? now : null;
    this.transaction(() => {
      this.#db
        .prepare(
          `INSERT INTO sessions
             (id, workflow, prompt, model, project, identity, auto_approve_final, status, paused, pause_reason,
              recipients, environment, image, secrets, skills, bindings, tiers, subagents, options, limits,
              token_budget, epic, issue, error, archived, archived_at, finished_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?, NULL, 0, NULL, ?, ?, ?)`,
        )
        .run(
          session.id,
          session.workflow,
          session.prompt,
          session.model,
          session.project ?? null,
          session.identity ?? null,
          session.autoApproveFinal ? 1 : 0,
          session.status,
          session.paused === true ? 1 : 0,
          JSON.stringify([...(session.recipients ?? [])]),
          session.environment ?? "default",
          session.image ?? null,
          JSON.stringify([...(session.secrets ?? [])]),
          JSON.stringify([...(session.skills ?? [])]),
          JSON.stringify([...(session.bindings ?? [])]),
          JSON.stringify([...(session.tiers ?? [])]),
          JSON.stringify({ ...(session.options ?? {}) }),
          JSON.stringify(normalizeSessionLimits(session.limits)),
          session.tokenBudget ?? null,
          session.epic === undefined || session.epic === null ? null : JSON.stringify(session.epic),
          session.issue === undefined || session.issue === null ? null : JSON.stringify(session.issue),
          finished,
          now,
          now,
        );
      if (session.mentionKey !== undefined) this.updateMention(session.mentionKey, { sessionId: session.id });
    });
    const row = this.getSession(session.id);
    if (row === null) throw new Error(`the Session ${session.id} was not stored`);
    this.#changed(session.id);
    return row;
  }

  /** Read one Session, or null when there is none with that id. */
  getSession(id: string): SessionRow | null {
    const row = this.#db.prepare(`${SESSION_COLUMNS} FROM sessions WHERE id = ?`).get(id) as unknown as
      | RawSession
      | undefined;
    return row === undefined ? null : toSessionRow(row);
  }

  /** Every Session, newest first. */
  listSessions(): SessionRow[] {
    const rows = this.#db.prepare(`${SESSION_COLUMNS} FROM sessions ORDER BY rowid DESC`).all() as unknown as RawSession[];
    return rows.map(toSessionRow);
  }

  /**
   * Set a Session's status (and its error text, null when there is none).
   *
   * The first time a Session reaches a terminal status its `finished_at` is
   * recorded (ticket 14): a finished Session never changes status again, so
   * that is when it was over, and the Tombstone a delete keeps reports it. What
   * it held for GitHub is let go in the same write (`#releaseGitHub`).
   */
  setSessionStatus(id: string, status: string, error: string | null = null): void {
    const now = new Date().toISOString();
    this.transaction(() => {
      this.#db
        .prepare("UPDATE sessions SET status = ?, error = ?, updated_at = ? WHERE id = ?")
        .run(status, error, now, id);
      if ((TERMINAL_SESSION_STATUSES as readonly string[]).includes(status)) {
        this.#db
          .prepare("UPDATE sessions SET finished_at = COALESCE(finished_at, ?) WHERE id = ?")
          .run(now, id);
        this.#releaseGitHub(id, now);
      }
    });
    this.#changed(id);
  }

  /**
   * A Session that is over holds no pull request or issue any more, and a
   * mention its Agent was sent and never read is unsettled again. Not after an
   * abort: the Operator stopped the work, so what was meant for it starts none.
   */
  #releaseGitHub(sessionId: string, now: string): void {
    this.#db
      .prepare("UPDATE bindings SET released_at = ?, updated_at = ? WHERE session_id = ? AND released_at IS NULL")
      .run(now, now, sessionId);
    const aborted = this.getSession(sessionId)?.status === "aborted";
    this.#db
      .prepare(
        `UPDATE mentions SET action = ?, session_id = ?, message_id = NULL, attempts = 0, next_attempt_at = NULL,
           detail = ?, updated_at = ?
         WHERE action = 'routed' AND session_id = ? AND message_id IN
           (SELECT id FROM human_messages WHERE session_id = ? AND delivered_at IS NULL)`,
      )
      .run(
        aborted ? "refused" : "received",
        aborted ? sessionId : null,
        `the Session ${sessionId} was ${aborted ? "aborted" : "over"} before its Agent read this`,
        now,
        sessionId,
        sessionId,
      );
  }

  /**
   * Mark a Session archived (ticket 14): `archived_at` is set once and kept, so
   * archiving an already archived Session changes nothing.
   */
  setSessionArchived(id: string, archived: boolean): void {
    const now = new Date().toISOString();
    if (archived) {
      this.#db
        .prepare(
          "UPDATE sessions SET archived = 1, archived_at = COALESCE(archived_at, ?), updated_at = ? WHERE id = ?",
        )
        .run(now, now, id);
      this.#releaseGitHub(id, now);
    } else {
      this.#db
        .prepare("UPDATE sessions SET archived = 0, archived_at = NULL, updated_at = ? WHERE id = ?")
        .run(now, id);
    }
    this.#changed(id);
  }

  /**
   * Delete a Session's record: its Agents and human messages go with it
   * (`ON DELETE CASCADE`). Usage records are kept — they carry no foreign key —
   * and so is any Tombstone. Returns true when a row was there to delete.
   */
  deleteSession(id: string): boolean {
    const result = this.#db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
    return Number(result.changes) > 0;
  }

  // -- Tombstones (ticket 14) ---------------------------------------------

  /** Store a Tombstone; the same Session id twice keeps the first one (idempotent). */
  putTombstone(tombstone: NewTombstone): TombstoneRow {
    this.#db
      .prepare(
        `INSERT INTO tombstones (
           session_id, workflow, model, title, project, created_at, finished_at, archived_at,
           deleted_at, outcome_status, outcome_error, usage, pr_links
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO NOTHING`,
      )
      .run(
        tombstone.sessionId,
        tombstone.workflow,
        tombstone.model,
        tombstone.title,
        tombstone.project,
        tombstone.createdAt,
        tombstone.finishedAt,
        tombstone.archivedAt,
        tombstone.deletedAt,
        tombstone.outcomeStatus,
        tombstone.outcomeError,
        JSON.stringify(tombstone.usage),
        JSON.stringify([...tombstone.prLinks]),
      );
    const row = this.getTombstone(tombstone.sessionId);
    if (row === null) throw new Error(`the Tombstone of ${tombstone.sessionId} was not stored`);
    return row;
  }

  /** One Tombstone by the Session id it keeps, or null. */
  getTombstone(sessionId: string): TombstoneRow | null {
    const row = this.#db.prepare(`${TOMBSTONE_COLUMNS} FROM tombstones WHERE session_id = ?`).get(sessionId) as unknown as
      | RawTombstone
      | undefined;
    return row === undefined ? null : toTombstoneRow(row);
  }

  /** Every Tombstone, most recently deleted first. */
  listTombstones(): TombstoneRow[] {
    const rows = this.#db
      .prepare(`${TOMBSTONE_COLUMNS} FROM tombstones ORDER BY deleted_at DESC, session_id DESC`)
      .all() as unknown as RawTombstone[];
    return rows.map(toTombstoneRow);
  }

  /** Delete a Tombstone (a purge of an already deleted Session). Returns true when there was one. */
  deleteTombstone(sessionId: string): boolean {
    const result = this.#db.prepare("DELETE FROM tombstones WHERE session_id = ?").run(sessionId);
    return Number(result.changes) > 0;
  }

  // -- Notifications and owner notices (tickets 14 and 15) ----------------

  /**
   * Store a notification. `dedupeKey` makes it idempotent: a notification with
   * a key that is already stored is **not** stored again and the existing row
   * comes back with `created: false`, which is what keeps a restart from
   * raising (and emailing) the same transition twice.
   */
  createNotification(notification: NewNotification): { row: NotificationRow; created: boolean } {
    const dedupeKey = notification.dedupeKey ?? null;
    if (dedupeKey !== null) {
      const existing = this.getNotificationByDedupeKey(dedupeKey);
      if (existing !== null) return { row: existing, created: false };
    }
    const id = `ntc_${crypto.randomBytes(6).toString("hex")}`;
    const createdAt = new Date().toISOString();
    this.#db
      .prepare(
        `INSERT INTO notifications
           (id, kind, title, message, session_id, dedupe_key, recipients, email_status, email_error, email_at,
            created_at, read_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL)`,
      )
      .run(
        id,
        notification.kind,
        notification.title,
        notification.message,
        notification.sessionId ?? null,
        dedupeKey,
        JSON.stringify([...(notification.recipients ?? [])]),
        notification.emailStatus ?? "pending",
        notification.emailError ?? null,
        createdAt,
      );
    const row = this.getNotification(id);
    if (row === null) throw new Error(`the notification ${id} was not stored`);
    return { row, created: true };
  }

  /** One notification, or null. */
  getNotification(id: string): NotificationRow | null {
    const row = this.#db.prepare(`${NOTIFICATION_COLUMNS} FROM notifications WHERE id = ?`).get(id) as unknown as
      | RawNotification
      | undefined;
    return row === undefined ? null : toNotificationRow(row);
  }

  /** The notification stored for one transition, or null. */
  getNotificationByDedupeKey(dedupeKey: string): NotificationRow | null {
    const row = this.#db
      .prepare(`${NOTIFICATION_COLUMNS} FROM notifications WHERE dedupe_key = ?`)
      .get(dedupeKey) as unknown as RawNotification | undefined;
    return row === undefined ? null : toNotificationRow(row);
  }

  /**
   * Notifications, newest first. `ownerOnly` leaves out everything that is
   * about one Session (that is `GET /api/notices`); `unreadOnly` leaves out
   * the dismissed ones; `sessionId` narrows to one Session's.
   */
  listNotifications(options: { unreadOnly?: boolean; ownerOnly?: boolean; sessionId?: string } = {}): NotificationRow[] {
    const where: string[] = [];
    const params: string[] = [];
    if (options.ownerOnly === true) where.push("session_id IS NULL");
    if (options.unreadOnly === true) where.push("read_at IS NULL");
    if (options.sessionId !== undefined) {
      where.push("session_id = ?");
      params.push(options.sessionId);
    }
    const clause = where.length === 0 ? "" : ` WHERE ${where.join(" AND ")}`;
    const statement = this.#db.prepare(
      `${NOTIFICATION_COLUMNS} FROM notifications${clause} ORDER BY created_at DESC, id DESC`,
    );
    const rows = (params.length === 0 ? statement.all() : statement.all(...params)) as unknown as RawNotification[];
    return rows.map(toNotificationRow);
  }

  /** Record how a notification's email went. Never stores the email's body or a Secret's value. */
  setNotificationDelivery(id: string, delivery: NotificationDeliveryRow): NotificationRow | null {
    this.#db
      .prepare("UPDATE notifications SET email_status = ?, email_error = ?, email_at = ? WHERE id = ?")
      .run(delivery.emailStatus, delivery.emailError, delivery.emailAt, id);
    return this.getNotification(id);
  }

  /** Mark a notification read (dismissed); reading it twice keeps the first time. Returns the row or null. */
  markNotificationRead(id: string): NotificationRow | null {
    this.#db
      .prepare("UPDATE notifications SET read_at = COALESCE(read_at, ?) WHERE id = ?")
      .run(new Date().toISOString(), id);
    return this.getNotification(id);
  }

  /**
   * Remove every notification about one Session (ticket 14's retention, with
   * ticket 15's rows): a **delete** or a **purge** takes the Session's
   * notifications with it. An owner notice has no Session and is never
   * removed. Returns how many rows went.
   */
  deleteNotificationsForSession(sessionId: string): number {
    const result = this.#db.prepare("DELETE FROM notifications WHERE session_id = ?").run(sessionId);
    return Number(result.changes);
  }

  /** Pause or resume a Session. The flag and its reason are durable: they survive a restart. */
  setSessionPaused(id: string, paused: boolean, reason: string | null = null, detail: string | null = null): void {
    this.#db
      .prepare("UPDATE sessions SET paused = ?, pause_reason = ?, pause_detail = ?, updated_at = ? WHERE id = ?")
      .run(paused ? 1 : 0, paused ? reason : null, paused ? detail : null, new Date().toISOString(), id);
    this.#changed(id);
  }

  /**
   * Set (or clear) a Session's token budget (ticket 22). `null` removes the
   * budget; the value is durable, so a resumed Session keeps it.
   */
  setSessionTokenBudget(id: string, tokenBudget: number | null): void {
    this.#db
      .prepare("UPDATE sessions SET token_budget = ?, updated_at = ? WHERE id = ?")
      .run(tokenBudget, new Date().toISOString(), id);
    this.#changed(id);
  }

  /** Record the skills installed into a Session's /skills view. */
  setSessionSkills(id: string, skills: readonly SessionSkillRow[]): void {
    this.#db
      .prepare("UPDATE sessions SET skills = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify([...skills]), new Date().toISOString(), id);
    this.#changed(id);
  }

  /**
   * Save a Session's Plan (ticket 19). Writing the same Plan twice changes
   * nothing, and every write publishes the Session (the change listener), so
   * the Dashboard's Session page shows the Plan move with the Session.
   */
  setSessionPlan(id: string, plan: Plan | null): void {
    this.#db
      .prepare("UPDATE sessions SET plan = ?, updated_at = ? WHERE id = ?")
      .run(plan === null ? null : JSON.stringify(plan), new Date().toISOString(), id);
    this.#changed(id);
  }

  /**
   * Save a Session's issue set (ticket 32). Writing the same issue set twice
   * changes nothing, and every write publishes the Session (the change
   * listener), so the Dashboard's Session page shows the issue set move with
   * the Session.
   */
  setSessionIssueSet(id: string, issueSet: IssueSet | null): void {
    this.#db
      .prepare("UPDATE sessions SET issue_set = ?, updated_at = ? WHERE id = ?")
      .run(issueSet === null ? null : JSON.stringify(issueSet), new Date().toISOString(), id);
    this.#changed(id);
  }

  /**
   * Save a Session's Subagent records (ticket 20). Writing them publishes the
   * Session (the change listener), so the Dashboard's Session page shows the
   * Subagent tree move with the Session.
   */
  setSessionSubagents(id: string, subagents: readonly Subagent[]): void {
    this.#db
      .prepare("UPDATE sessions SET subagents = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify([...subagents]), new Date().toISOString(), id);
    this.#changed(id);
  }

  // -- Agents -------------------------------------------------------------

  /** Record a new Agent. */
  createAgent(agent: NewAgent): AgentRow {
    const now = new Date().toISOString();
    this.#db
      .prepare(
        `INSERT INTO agents (id, session_id, slot, role, model, status, subagent_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        agent.id,
        agent.sessionId,
        agent.slot,
        agent.role,
        agent.model,
        agent.status,
        agent.subagentId ?? null,
        now,
        now,
      );
    const row = this.getAgent(agent.sessionId, agent.slot);
    if (row === null) throw new Error(`the Agent ${agent.slot} of ${agent.sessionId} was not stored`);
    this.#changed(agent.sessionId);
    return row;
  }

  /** One Agent by its Slot in a Session, or null. */
  getAgent(sessionId: string, slot: string): AgentRow | null {
    const row = this.#db
      .prepare(`${AGENT_COLUMNS} FROM agents WHERE session_id = ? AND slot = ?`)
      .get(sessionId, slot) as unknown as RawAgent | undefined;
    return row === undefined ? null : toAgentRow(row);
  }

  /** Every Agent of a Session, in the order they were created (Slot order). */
  listAgents(sessionId: string): AgentRow[] {
    const rows = this.#db
      .prepare(`${AGENT_COLUMNS} FROM agents WHERE session_id = ? ORDER BY rowid`)
      .all(sessionId) as unknown as RawAgent[];
    return rows.map(toAgentRow);
  }

  /** Set an Agent's status. */
  setAgentStatus(sessionId: string, slot: string, status: string): void {
    this.#db
      .prepare("UPDATE agents SET status = ?, updated_at = ? WHERE session_id = ? AND slot = ?")
      .run(status, new Date().toISOString(), sessionId, slot);
    this.#changed(sessionId);
  }

  // -- Human messages (ticket 12) ------------------------------------------

  /**
   * Record a message the Operator sent to one Agent of a Session. It starts
   * **pending** (`deliveredAt` null): the daemon delivers it when the Agent
   * can take it, and a restart delivers what is still pending.
   */
  createHumanMessage(message: NewHumanMessage): HumanMessageRow {
    const id = `hmsg_${crypto.randomBytes(6).toString("hex")}`;
    const createdAt = new Date().toISOString();
    this.#db
      .prepare(
        `INSERT INTO human_messages (id, session_id, slot, text, origin, created_at, delivered_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(id, message.sessionId, message.slot, message.text, message.origin ?? "operator", createdAt);
    const row = this.getHumanMessage(id);
    if (row === null) throw new Error(`the human message ${id} was not stored`);
    return row;
  }

  /** One human message by id, or null. */
  getHumanMessage(id: string): HumanMessageRow | null {
    const row = this.#db
      .prepare(
        "SELECT id, session_id, slot, text, origin, created_at, delivered_at FROM human_messages WHERE id = ?",
      )
      .get(id) as unknown as RawHumanMessage | undefined;
    return row === undefined ? null : toHumanMessageRow(row);
  }

  /** Every human message of a Session, oldest first (pending and delivered). */
  listHumanMessages(sessionId: string): HumanMessageRow[] {
    const rows = this.#db
      .prepare(
        `SELECT id, session_id, slot, text, origin, created_at, delivered_at FROM human_messages
         WHERE session_id = ? ORDER BY rowid`,
      )
      .all(sessionId) as unknown as RawHumanMessage[];
    return rows.map(toHumanMessageRow);
  }

  /** The human messages of a Session that were not delivered yet, oldest first. */
  pendingHumanMessages(sessionId: string): HumanMessageRow[] {
    const rows = this.#db
      .prepare(
        `SELECT id, session_id, slot, text, origin, created_at, delivered_at FROM human_messages
         WHERE session_id = ? AND delivered_at IS NULL ORDER BY rowid`,
      )
      .all(sessionId) as unknown as RawHumanMessage[];
    return rows.map(toHumanMessageRow);
  }

  /** Mark a human message delivered: its entry is in the Agent's transcript. */
  markHumanMessageDelivered(id: string): void {
    this.#db
      .prepare("UPDATE human_messages SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL")
      .run(new Date().toISOString(), id);
  }

  // -- Background Jobs (ticket 24) -----------------------------------------

  /**
   * The next Job id of one Agent: `job-1`, `job-2`, … — the highest number
   * among the Agent's Jobs so far, plus one, so a Job id is never reused (the
   * Agent's log files are named after it).
   */
  nextJobId(sessionId: string, slot: string): string {
    const rows = this.#db
      .prepare("SELECT job_id FROM jobs WHERE session_id = ? AND agent_slot = ?")
      .all(sessionId, slot) as unknown as Array<{ job_id: string }>;
    let highest = 0;
    for (const row of rows) {
      const match = /^job-(\d+)$/.exec(row.job_id);
      if (match === null) continue;
      highest = Math.max(highest, Number.parseInt(match[1] as string, 10));
    }
    return `job-${highest + 1}`;
  }

  /** Record a new Job, running. Its id comes from `nextJobId`. */
  createJob(job: NewJob): JobRow {
    this.#db
      .prepare(
        `INSERT INTO jobs (session_id, agent_slot, job_id, command, cwd, status, exit_code, started_at,
                           finished_at, notice_at, mount_paths, slot_overlay)
         VALUES (?, ?, ?, ?, ?, 'running', NULL, ?, NULL, NULL, ?, ?)`,
      )
      .run(
        job.sessionId,
        job.slot,
        job.id,
        job.command,
        job.cwd,
        job.startedAt,
        JSON.stringify([...job.mountPaths]),
        job.slotOverlay,
      );
    const row = this.getJob(job.sessionId, job.slot, job.id);
    if (row === null) throw new Error(`the Job ${job.id} was not stored`);
    this.#changed(job.sessionId);
    return row;
  }

  /** Remove a Job row (a Job whose detached exec never started). */
  deleteJob(sessionId: string, slot: string, id: string): void {
    this.#db.prepare("DELETE FROM jobs WHERE session_id = ? AND agent_slot = ? AND job_id = ?").run(sessionId, slot, id);
    this.#changed(sessionId);
  }

  /** One Job of one Agent, or null. */
  getJob(sessionId: string, slot: string, id: string): JobRow | null {
    const row = this.#db
      .prepare(`SELECT ${JOB_COLUMNS} FROM jobs WHERE session_id = ? AND agent_slot = ? AND job_id = ?`)
      .get(sessionId, slot, id) as unknown as RawJob | undefined;
    return row === undefined ? null : toJobRow(row);
  }

  /** Every Job of a Session (or of one of its Agents), oldest first. */
  listJobs(sessionId: string, slot?: string): JobRow[] {
    const rows = (
      slot === undefined
        ? this.#db
            .prepare(`SELECT ${JOB_COLUMNS} FROM jobs WHERE session_id = ? ORDER BY rowid`)
            .all(sessionId)
        : this.#db
            .prepare(`SELECT ${JOB_COLUMNS} FROM jobs WHERE session_id = ? AND agent_slot = ? ORDER BY rowid`)
            .all(sessionId, slot)
    ) as unknown as RawJob[];
    return rows.map(toJobRow);
  }

  /** Every Job that is still running — of one Session when `sessionId` is given. */
  listRunningJobs(sessionId?: string): JobRow[] {
    const rows = (
      sessionId === undefined
        ? this.#db.prepare(`SELECT ${JOB_COLUMNS} FROM jobs WHERE status = 'running' ORDER BY rowid`).all()
        : this.#db
            .prepare(`SELECT ${JOB_COLUMNS} FROM jobs WHERE session_id = ? AND status = 'running' ORDER BY rowid`)
            .all(sessionId)
    ) as unknown as RawJob[];
    return rows.map(toJobRow);
  }

  /**
   * Record that a Job ended: its status, its exit code and when. Only a
   * running Job is finished (a second call changes nothing), so a race between
   * the exit file and a liveness check cannot rewrite the outcome. Returns the
   * Job as it is now, or null when it does not exist.
   */
  finishJob(sessionId: string, slot: string, id: string, finish: JobFinish): JobRow | null {
    this.#db
      .prepare(
        `UPDATE jobs SET status = ?, exit_code = ?, finished_at = ?
         WHERE session_id = ? AND agent_slot = ? AND job_id = ? AND status = 'running'`,
      )
      .run(finish.status, finish.exitCode, finish.finishedAt, sessionId, slot, id);
    const row = this.getJob(sessionId, slot, id);
    if (row !== null) this.#changed(sessionId);
    return row;
  }

  /**
   * Mark a Job's completion message delivered: its entry is in the Agent's
   * transcript. Idempotent.
   */
  markJobNoticeDelivered(sessionId: string, slot: string, id: string, at = new Date().toISOString()): void {
    this.#db
      .prepare(
        `UPDATE jobs SET notice_at = ? WHERE session_id = ? AND agent_slot = ? AND job_id = ? AND notice_at IS NULL`,
      )
      .run(at, sessionId, slot, id);
  }

  /**
   * The Agent's Jobs whose completion message is still pending, oldest first:
   * the Job is over (`exited`, `failed` or `interrupted`) and the Agent has not
   * been told yet. A Job the Agent killed itself is not one of them: `job_kill`
   * reports back in its own tool result.
   */
  pendingJobNotices(sessionId: string, slot: string): JobRow[] {
    const rows = this.#db
      .prepare(
        `SELECT ${JOB_COLUMNS} FROM jobs
         WHERE session_id = ? AND agent_slot = ? AND notice_at IS NULL AND status IN ('exited', 'failed', 'interrupted')
           AND NOT EXISTS (
             SELECT 1 FROM wait_wakes w
             WHERE w.session_id = jobs.session_id AND w.agent_slot = jobs.agent_slot
               AND w.kind = 'job_completed' AND w.ref = jobs.job_id
           )
         ORDER BY finished_at, rowid`,
      )
      .all(sessionId, slot) as unknown as RawJob[];
    return rows.map(toJobRow);
  }

  // -- Waits and their wakes (ticket 25) -----------------------------------

  /**
   * Record what one Agent waits for, replacing any wait it had: one wait per
   * Agent at a time. The row is the durable half of a wait — its kinds, its
   * timeout and the **absolute** deadline that timeout comes to, so a restarted
   * Factory re-arms the timer from the deadline and never from the time left.
   */
  saveAgentWait(wait: NewAgentWait, at = new Date().toISOString()): AgentWaitRow {
    this.#db
      .prepare(
        `INSERT INTO agent_waits (session_id, agent_slot, wait_id, kinds, timeout_ms, deadline_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (session_id, agent_slot) DO UPDATE SET
           wait_id = excluded.wait_id,
           kinds = excluded.kinds,
           timeout_ms = excluded.timeout_ms,
           deadline_at = excluded.deadline_at,
           created_at = excluded.created_at`,
      )
      .run(
        wait.sessionId,
        wait.slot,
        wait.waitId,
        JSON.stringify(wait.kinds),
        wait.timeoutMs,
        wait.deadlineAt,
        at,
      );
    const row = this.getAgentWait(wait.sessionId, wait.slot);
    if (row === null) throw new Error(`the wait ${wait.waitId} was not stored`);
    return row;
  }

  /** One Agent's wait, or null when it is not waiting. */
  getAgentWait(sessionId: string, slot: string): AgentWaitRow | null {
    const row = this.#db
      .prepare(
        `SELECT session_id, agent_slot, wait_id, kinds, timeout_ms, deadline_at, created_at
         FROM agent_waits WHERE session_id = ? AND agent_slot = ?`,
      )
      .get(sessionId, slot) as unknown as RawAgentWait | undefined;
    return row === undefined ? null : toAgentWaitRow(row);
  }

  /** Every wait of a Session (or of every Session), oldest first. */
  listAgentWaits(sessionId?: string): AgentWaitRow[] {
    const rows = (
      sessionId === undefined
        ? this.#db
            .prepare(
              `SELECT session_id, agent_slot, wait_id, kinds, timeout_ms, deadline_at, created_at
               FROM agent_waits ORDER BY rowid`,
            )
            .all()
        : this.#db
            .prepare(
              `SELECT session_id, agent_slot, wait_id, kinds, timeout_ms, deadline_at, created_at
               FROM agent_waits WHERE session_id = ? ORDER BY rowid`,
            )
            .all(sessionId)
    ) as unknown as RawAgentWait[];
    return rows.map(toAgentWaitRow);
  }

  /** End an Agent's wait: it woke, or the wait was cancelled. */
  deleteAgentWait(sessionId: string, slot: string): void {
    this.#db.prepare("DELETE FROM agent_waits WHERE session_id = ? AND agent_slot = ?").run(sessionId, slot);
  }

  /**
   * Record a wake that is owed to an Agent. It starts **pending** (`deliveredAt`
   * null).
   *
   * One wake per Agent, kind and record: recording the same wake again — a
   * recovery replays the transition that hands a Subagent's outcome over —
   * changes nothing and returns the wake that is already there, so the message
   * is delivered exactly once.
   */
  createWaitWake(wake: NewWaitWake): WaitWakeRow {
    this.#db
      .prepare(
        `INSERT OR IGNORE INTO wait_wakes (id, session_id, agent_slot, kind, ref, wait_id, text, created_at, delivered_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(wake.id, wake.sessionId, wake.slot, wake.kind, wake.ref, wake.waitId, wake.text, wake.createdAt);
    const row = this.#db
      .prepare(
        `SELECT ${WAKE_COLUMNS} FROM wait_wakes
         WHERE session_id = ? AND agent_slot = ? AND kind = ? AND ref IS ?`,
      )
      .get(wake.sessionId, wake.slot, wake.kind, wake.ref) as unknown as RawWaitWake | undefined;
    if (row === undefined) throw new Error(`the wake ${wake.id} was not stored`);
    return toWaitWakeRow(row);
  }

  /** One wake by id, or null. */
  getWaitWake(id: string): WaitWakeRow | null {
    const row = this.#db
      .prepare(`SELECT ${WAKE_COLUMNS} FROM wait_wakes WHERE id = ?`)
      .get(id) as unknown as RawWaitWake | undefined;
    return row === undefined ? null : toWaitWakeRow(row);
  }

  /** The wakes owed to one Agent that were not delivered yet, oldest first. */
  pendingWaitWakes(sessionId: string, slot: string): WaitWakeRow[] {
    const rows = this.#db
      .prepare(
        `SELECT ${WAKE_COLUMNS} FROM wait_wakes
         WHERE session_id = ? AND agent_slot = ? AND delivered_at IS NULL ORDER BY rowid`,
      )
      .all(sessionId, slot) as unknown as RawWaitWake[];
    return rows.map(toWaitWakeRow);
  }

  /** Every wake of a Session, oldest first (delivered and pending). */
  listWaitWakes(sessionId: string): WaitWakeRow[] {
    const rows = this.#db
      .prepare(`SELECT ${WAKE_COLUMNS} FROM wait_wakes WHERE session_id = ? ORDER BY rowid`)
      .all(sessionId) as unknown as RawWaitWake[];
    return rows.map(toWaitWakeRow);
  }

  /**
   * Mark a wake delivered: its message is in the Agent's transcript. Idempotent.
   */
  markWaitWakeDelivered(id: string, at = new Date().toISOString()): void {
    this.#db.prepare("UPDATE wait_wakes SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL").run(at, id);
  }

  /**
   * Drop every wait and every wake of a Session: the Session ended, was
   * archived, or is being dropped. Nothing of it is waited for any more.
   */
  clearSessionWaits(sessionId: string): void {
    this.#db.prepare("DELETE FROM agent_waits WHERE session_id = ?").run(sessionId);
    this.#db.prepare("DELETE FROM wait_wakes WHERE session_id = ?").run(sessionId);
  }

  /** The wake one event was recorded as, for whichever Agent of the Session; null when it was not. */
  findWaitWake(sessionId: string, kind: string, ref: string): { slot: string } | null {
    const row = this.#db
      .prepare("SELECT agent_slot AS slot FROM wait_wakes WHERE session_id = ? AND kind = ? AND ref = ?")
      .get(sessionId, kind, ref) as unknown as { slot: string } | undefined;
    return row ?? null;
  }

  // -- Questions and the report on a Session's issue -------------------------

  /**
   * Record what an Agent asks. A question it already has open takes the new text,
   * and its comment is written again.
   */
  askQuestion(
    sessionId: string,
    slot: string,
    content: Pick<Question, "problem" | "tried" | "options" | "question">,
  ): QuestionRow {
    this.#db
      .prepare(
        `INSERT INTO questions (id, session_id, slot, content, asked_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (session_id, slot) WHERE closed_at IS NULL
         DO UPDATE SET content = excluded.content, asked_at = excluded.asked_at, comment_id = NULL`,
      )
      .run(`qst_${crypto.randomBytes(6).toString("hex")}`, sessionId, slot, JSON.stringify(content), new Date().toISOString());
    this.#changed(sessionId);
    return this.openQuestions(sessionId).find((question) => question.slot === slot) as QuestionRow;
  }

  /** The questions of a Session nobody has answered, oldest first. */
  openQuestions(sessionId: string): QuestionRow[] {
    const rows = this.#db
      .prepare(
        `SELECT id, session_id, slot, content, asked_at, comment_id FROM questions
         WHERE session_id = ? AND closed_at IS NULL ORDER BY asked_at, rowid`,
      )
      .all(sessionId) as unknown as Array<{
      id: string;
      session_id: string;
      slot: string;
      content: string;
      asked_at: string;
      comment_id: number | null;
    }>;
    return rows.map((row) => ({
      ...(JSON.parse(row.content) as Pick<Question, "problem" | "tried" | "options" | "question">),
      id: row.id,
      sessionId: row.session_id,
      slot: row.slot,
      askedAt: row.asked_at,
      commentId: row.comment_id,
    }));
  }

  setQuestionComment(id: string, commentId: number): void {
    this.#db.prepare("UPDATE questions SET comment_id = ? WHERE id = ?").run(commentId, id);
  }

  /** An Agent's question asked up to `askedBy` is over: it was answered, or the Agent handed its work over. */
  closeQuestion(sessionId: string, slot: string, askedBy = new Date().toISOString()): void {
    const { changes } = this.#db
      .prepare(
        "UPDATE questions SET closed_at = ? WHERE session_id = ? AND slot = ? AND closed_at IS NULL AND asked_at <= ?",
      )
      .run(new Date().toISOString(), sessionId, slot, askedBy);
    if (Number(changes) > 0) this.#changed(sessionId);
  }

  sessionReport(sessionId: string): SessionReportRow {
    const row = this.#db
      .prepare(
        "SELECT approach, changes_requested, comment_id, comment_text FROM session_reports WHERE session_id = ?",
      )
      .get(sessionId) as unknown as
      | { approach: string | null; changes_requested: number; comment_id: number | null; comment_text: string | null }
      | undefined;
    return {
      approach: row === undefined || row.approach === null ? null : (JSON.parse(row.approach) as Approach),
      changesRequested: row !== undefined && row.changes_requested !== 0,
      commentId: row?.comment_id ?? null,
      commentText: row?.comment_text ?? null,
    };
  }

  setSessionApproach(sessionId: string, approach: Approach): void {
    this.#db
      .prepare(
        `INSERT INTO session_reports (session_id, approach) VALUES (?, ?)
         ON CONFLICT (session_id) DO UPDATE SET approach = excluded.approach`,
      )
      .run(sessionId, JSON.stringify(approach));
    this.#changed(sessionId);
  }

  setChangesRequested(sessionId: string, requested: boolean): void {
    if (this.sessionReport(sessionId).changesRequested === requested) return;
    this.#db
      .prepare(
        `INSERT INTO session_reports (session_id, changes_requested) VALUES (?, ?)
         ON CONFLICT (session_id) DO UPDATE SET changes_requested = excluded.changes_requested`,
      )
      .run(sessionId, requested ? 1 : 0);
    this.#changed(sessionId);
  }

  setSessionReportComment(sessionId: string, commentId: number, text: string): void {
    this.#db
      .prepare(
        `INSERT INTO session_reports (session_id, comment_id, comment_text) VALUES (?, ?, ?)
         ON CONFLICT (session_id) DO UPDATE SET comment_id = excluded.comment_id, comment_text = excluded.comment_text`,
      )
      .run(sessionId, commentId, text);
  }

  // -- Compactions (ticket 26) --------------------------------------------

  /**
   * Record one compaction of one Agent's context. The row's id is
   * deterministic (`cmp_<session>_<slot>_<seq>`), so recording the same
   * compaction again — a retried request after a crash — changes nothing and
   * returns the row that is there.
   */
  insertCompaction(record: CompactionRecord): CompactionRow {
    this.#db
      .prepare(
        `INSERT INTO compactions (
           id, session_id, agent_id, agent_slot, seq, at, request, strategy,
           tokens_before, tokens_after, budget, over_budget, compaction_model, cost_micros, usage_key, notes
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO NOTHING`,
      )
      .run(
        record.id,
        record.sessionId,
        record.agentId,
        record.slot,
        record.seq,
        record.at,
        record.request,
        record.strategy,
        record.tokensBefore,
        record.tokensAfter,
        record.budget,
        record.overBudget ? 1 : 0,
        record.compactionModel,
        record.costMicros,
        record.usageKey,
        record.notes,
      );
    const stored = this.getCompaction(record.id);
    if (stored === null) throw new Error(`the compaction ${record.id} was not stored`);
    return stored;
  }

  /** One compaction record by id, or null. */
  getCompaction(id: string): CompactionRow | null {
    const row = this.#db.prepare(`SELECT ${COMPACTION_COLUMNS} FROM compactions WHERE id = ?`).get(id) as unknown as
      | RawCompaction
      | undefined;
    return row === undefined ? null : toCompactionRow(row);
  }

  /** Every compaction of one Agent, oldest first (by its ordinal `seq`). */
  listCompactions(sessionId: string, slot: string): CompactionRow[] {
    const rows = this.#db
      .prepare(`SELECT ${COMPACTION_COLUMNS} FROM compactions WHERE session_id = ? AND agent_slot = ? ORDER BY seq`)
      .all(sessionId, slot) as unknown as RawCompaction[];
    return rows.map(toCompactionRow);
  }

  /** How many compactions one Agent has had: the next one's ordinal is this plus one. */
  countCompactions(sessionId: string, slot: string): number {
    const row = this.#db
      .prepare("SELECT COUNT(*) AS n FROM compactions WHERE session_id = ? AND agent_slot = ?")
      .get(sessionId, slot) as { n: number } | undefined;
    return Number(row?.n ?? 0);
  }

  /** Every compaction of a Session, oldest first (the compaction log of a Session). */
  listCompactionsForSession(sessionId: string): CompactionRow[] {
    const rows = this.#db
      .prepare(`SELECT ${COMPACTION_COLUMNS} FROM compactions WHERE session_id = ? ORDER BY agent_slot, seq`)
      .all(sessionId) as unknown as RawCompaction[];
    return rows.map(toCompactionRow);
  }

  // -- Providers ----------------------------------------------------------

  /** Record a new Provider. */
  createProvider(provider: NewProvider): ProviderRow {
    const now = new Date().toISOString();
    this.#db
      .prepare(
        `INSERT INTO providers (id, kind, name, base_url, api, limits, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        provider.id,
        provider.kind,
        provider.name,
        provider.baseUrl ?? null,
        provider.api ?? null,
        provider.limits,
        now,
        now,
      );
    const row = this.getProvider(provider.id);
    if (row === null) throw new Error(`the Provider ${provider.id} was not stored`);
    return row;
  }

  /** One Provider, or null when there is none with that id. */
  getProvider(id: string): ProviderRow | null {
    const row = this.#db
      .prepare("SELECT id, kind, name, base_url, api, limits, created_at, updated_at FROM providers WHERE id = ?")
      .get(id) as unknown as RawProvider | undefined;
    return row === undefined ? null : toProviderRow(row);
  }

  /** Every Provider, ordered by id. */
  listProviders(): ProviderRow[] {
    const rows = this.#db
      .prepare("SELECT id, kind, name, base_url, api, limits, created_at, updated_at FROM providers ORDER BY id")
      .all() as unknown as RawProvider[];
    return rows.map(toProviderRow);
  }

  /** Change a Provider's name, base URL, API or limits. Absent fields keep their value. */
  updateProvider(
    id: string,
    patch: { name?: string; baseUrl?: string | null; api?: string | null; limits?: string },
  ): ProviderRow | null {
    const current = this.getProvider(id);
    if (current === null) return null;
    this.#db
      .prepare("UPDATE providers SET name = ?, base_url = ?, api = ?, limits = ?, updated_at = ? WHERE id = ?")
      .run(
        patch.name ?? current.name,
        patch.baseUrl === undefined ? current.baseUrl : patch.baseUrl,
        patch.api === undefined ? current.api : patch.api,
        patch.limits ?? current.limits,
        new Date().toISOString(),
        id,
      );
    return this.getProvider(id);
  }

  /** Delete a Provider and its models. */
  deleteProvider(id: string): boolean {
    this.#db.prepare("DELETE FROM provider_models WHERE provider_id = ?").run(id);
    const result = this.#db.prepare("DELETE FROM providers WHERE id = ?").run(id);
    return Number(result.changes) > 0;
  }

  /** Every model of one Provider, by model id. */
  listProviderModels(providerId: string): ProviderModelRow[] {
    const rows = this.#db
      .prepare(
        `SELECT provider_id, model_id, name, discovered, overrides, created_at, updated_at
           FROM provider_models WHERE provider_id = ? ORDER BY model_id`,
      )
      .all(providerId) as unknown as RawProviderModel[];
    return rows.map(toProviderModelRow);
  }

  /** One model of a Provider, or null. */
  getProviderModel(providerId: string, modelId: string): ProviderModelRow | null {
    const row = this.#db
      .prepare(
        `SELECT provider_id, model_id, name, discovered, overrides, created_at, updated_at
           FROM provider_models WHERE provider_id = ? AND model_id = ?`,
      )
      .get(providerId, modelId) as unknown as RawProviderModel | undefined;
    return row === undefined ? null : toProviderModelRow(row);
  }

  /** Record one model of a Provider, replacing what was there. */
  upsertProviderModel(model: NewProviderModel): ProviderModelRow {
    const now = new Date().toISOString();
    this.#db
      .prepare(
        `INSERT INTO provider_models (provider_id, model_id, name, discovered, overrides, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(provider_id, model_id) DO UPDATE SET
           name = excluded.name,
           discovered = excluded.discovered,
           overrides = excluded.overrides,
           updated_at = excluded.updated_at`,
      )
      .run(model.providerId, model.modelId, model.name ?? null, model.discovered, model.overrides, now, now);
    const row = this.getProviderModel(model.providerId, model.modelId);
    if (row === null) throw new Error(`the model ${model.modelId} of ${model.providerId} was not stored`);
    return row;
  }

  /** Drop one model of a Provider. */
  deleteProviderModel(providerId: string, modelId: string): boolean {
    const result = this.#db
      .prepare("DELETE FROM provider_models WHERE provider_id = ? AND model_id = ?")
      .run(providerId, modelId);
    return Number(result.changes) > 0;
  }

  // -- Skill library (ticket 10) ------------------------------------------

  /** Record (or replace) one Skill library entry. The files are the caller's business. */
  putSkill(skill: NewSkill): SkillRow {
    const now = new Date().toISOString();
    const existing = this.getSkill(skill.name);
    const row = {
      name: skill.name,
      description: skill.description,
      sourceKind: skill.sourceKind,
      sourceRef: skill.sourceRef,
      sourceSkill: skill.sourceSkill ?? null,
      version: skill.version,
      contentHash: skill.contentHash,
      pinned: skill.pinned,
      installedAt: skill.installedAt ?? existing?.installedAt ?? now,
      updatedAt: skill.updatedAt ?? now,
    };
    this.#db
      .prepare(
        `INSERT INTO skills
           (name, description, source_kind, source_ref, source_skill, version, content_hash, pinned, installed_at,
            updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
           description = excluded.description,
           source_kind = excluded.source_kind,
           source_ref = excluded.source_ref,
           source_skill = excluded.source_skill,
           version = excluded.version,
           content_hash = excluded.content_hash,
           pinned = excluded.pinned,
           installed_at = excluded.installed_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        row.name,
        row.description,
        row.sourceKind,
        row.sourceRef,
        row.sourceSkill,
        row.version,
        row.contentHash,
        row.pinned ? 1 : 0,
        row.installedAt,
        row.updatedAt,
      );
    const stored = this.getSkill(skill.name);
    if (stored === null) throw new Error(`the skill ${skill.name} was not stored`);
    return stored;
  }

  /** One Skill library entry, or null. */
  getSkill(name: string): SkillRow | null {
    const row = this.#db.prepare(`${SKILL_COLUMNS} FROM skills WHERE name = ?`).get(name) as unknown as
      | RawSkill
      | undefined;
    return row === undefined ? null : toSkillRow(row);
  }

  /** Every Skill library entry, by name. */
  listSkills(): SkillRow[] {
    const rows = this.#db.prepare(`${SKILL_COLUMNS} FROM skills ORDER BY name`).all() as unknown as RawSkill[];
    return rows.map(toSkillRow);
  }

  /** Pin or unpin a skill. */
  setSkillPinned(name: string, pinned: boolean): SkillRow | null {
    if (this.getSkill(name) === null) return null;
    this.#db
      .prepare("UPDATE skills SET pinned = ?, updated_at = ? WHERE name = ?")
      .run(pinned ? 1 : 0, new Date().toISOString(), name);
    return this.getSkill(name);
  }

  /** Delete a Skill library entry. */
  deleteSkill(name: string): boolean {
    const result = this.#db.prepare("DELETE FROM skills WHERE name = ?").run(name);
    return Number(result.changes) > 0;
  }

  // -- Environments -------------------------------------------------------

  /** Record a new Environment. */
  createEnvironment(environment: NewEnvironment): EnvironmentRow {
    const now = new Date().toISOString();
    this.#db
      .prepare(
        `INSERT INTO environments
           (id, name, description, cache_paths, nested_podman, limits, built_in, image, image_id, built_hash,
            built_at, build_log, build_error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, '', NULL, ?, ?)`,
      )
      .run(
        environment.id,
        environment.name,
        environment.description,
        environment.cachePaths,
        environment.nestedPodman ? 1 : 0,
        environment.limits ?? "{}",
        environment.builtIn === true ? 1 : 0,
        now,
        now,
      );
    const row = this.getEnvironment(environment.id);
    if (row === null) throw new Error(`the Environment ${environment.id} was not stored`);
    return row;
  }

  /** One Environment, or null when there is none with that id. */
  getEnvironment(id: string): EnvironmentRow | null {
    const row = this.#db.prepare(`${ENVIRONMENT_COLUMNS} FROM environments WHERE id = ?`).get(id) as unknown as
      | RawEnvironment
      | undefined;
    return row === undefined ? null : toEnvironmentRow(row);
  }

  /** Every Environment, ordered by id. */
  listEnvironments(): EnvironmentRow[] {
    const rows = this.#db.prepare(`${ENVIRONMENT_COLUMNS} FROM environments ORDER BY id`).all() as unknown as RawEnvironment[];
    return rows.map(toEnvironmentRow);
  }

  /** Change an Environment's description, Cache paths or nested-Podman flag. */
  updateEnvironment(id: string, patch: EnvironmentPatch): EnvironmentRow | null {
    const current = this.getEnvironment(id);
    if (current === null) return null;
    this.#db
      .prepare(
        `UPDATE environments
            SET name = ?, description = ?, cache_paths = ?, nested_podman = ?, limits = ?, updated_at = ?
          WHERE id = ?`,
      )
      .run(
        patch.name ?? current.name,
        patch.description ?? current.description,
        patch.cachePaths ?? current.cachePaths,
        (patch.nestedPodman ?? current.nestedPodman) ? 1 : 0,
        patch.limits ?? current.limits,
        new Date().toISOString(),
        id,
      );
    return this.getEnvironment(id);
  }

  /**
   * Record the outcome of a build: the image reference and id, the Dockerfile
   * hash it was built from, when it finished, its log and its error (null when
   * it worked).
   */
  setEnvironmentBuild(
    id: string,
    build: {
      image: string | null;
      imageId: string | null;
      builtHash: string | null;
      builtAt: string | null;
      buildLog: string;
      buildError: string | null;
    },
  ): EnvironmentRow | null {
    if (this.getEnvironment(id) === null) return null;
    this.#db
      .prepare(
        `UPDATE environments
            SET image = ?, image_id = ?, built_hash = ?, built_at = ?, build_log = ?, build_error = ?,
                updated_at = ?
          WHERE id = ?`,
      )
      .run(
        build.image,
        build.imageId,
        build.builtHash,
        build.builtAt,
        build.buildLog,
        build.buildError,
        new Date().toISOString(),
        id,
      );
    return this.getEnvironment(id);
  }

  /** Delete an Environment record. */
  deleteEnvironment(id: string): boolean {
    const result = this.#db.prepare("DELETE FROM environments WHERE id = ?").run(id);
    return Number(result.changes) > 0;
  }

  // -- usage records (ticket 13) ------------------------------------------

  /**
   * Record one finalized model request's usage. The record is keyed by
   * `requestKey`, so recording the same request again — a transcript replayed
   * after a restart — changes nothing and reports `recorded: false`.
   */
  recordUsage(record: NewUsageRecord): { recorded: boolean; row: UsageRow } {
    const at = record.at ?? new Date().toISOString();
    const price = record.price ?? null;
    const costMicros = price === null ? null : (record.costMicros ?? null);
    const result = this.#db
      .prepare(
        `INSERT INTO usage_records (
           request_key, at, day, session_id, agent_id, slot, provider_id, model_id,
           tokens_input, tokens_output, tokens_cache_read, tokens_cache_write, price, cost_micros
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(request_key) DO NOTHING`,
      )
      .run(
        record.requestKey,
        at,
        utcDayOf(at),
        record.sessionId ?? null,
        record.agentId ?? null,
        record.slot ?? null,
        record.providerId,
        record.modelId,
        record.tokensInput,
        record.tokensOutput,
        record.tokensCacheRead,
        record.tokensCacheWrite,
        price === null ? null : JSON.stringify(price),
        costMicros,
      );
    const recorded = Number(result.changes) > 0;
    const row = this.getUsageRecord(record.requestKey);
    if (row === null) throw new Error(`the usage record ${record.requestKey} was not stored`);
    return { recorded, row };
  }

  /** One usage record by its idempotence key, or null. */
  getUsageRecord(requestKey: string): UsageRow | null {
    const row = this.#db.prepare("SELECT * FROM usage_records WHERE request_key = ?").get(requestKey) as unknown as
      | RawUsageRecord
      | undefined;
    return row === undefined ? null : toUsageRow(row);
  }

  /**
   * Delete every usage record of one Session — what a **purge** does (ticket
   * 14): the Session's usage leaves `GET /api/usage` for good. Returns how many
   * rows went.
   */
  deleteUsageForSession(sessionId: string): number {
    const result = this.#db.prepare("DELETE FROM usage_records WHERE session_id = ?").run(sessionId);
    return Number(result.changes);
  }

  /** How many usage records one Session has. */
  countUsageForSession(sessionId: string): number {
    const row = this.#db
      .prepare("SELECT COUNT(*) AS n FROM usage_records WHERE session_id = ?")
      .get(sessionId) as { n: number } | undefined;
    return Number(row?.n ?? 0);
  }

  /** Every usage record, oldest first (tests and the CLI read them). */
  listUsageRecords(): UsageRow[] {
    const rows = this.#db
      .prepare("SELECT * FROM usage_records ORDER BY at, request_key")
      .all() as unknown as RawUsageRecord[];
    return rows.map(toUsageRow);
  }

  /** What every recorded request used, overall. */
  usageTotals(): UsageTotals {
    const row = this.#db.prepare(`SELECT ${USAGE_GROUP_SELECT} FROM usage_records`).get() as unknown as RawUsageGroup;
    return toUsageTotals(row);
  }

  /** What one Session's requests used; all zeros when it never made one. */
  usageTotalsForSession(sessionId: string): UsageTotals {
    const row = this.#db
      .prepare(`SELECT ${USAGE_GROUP_SELECT} FROM usage_records WHERE session_id = ?`)
      .get(sessionId) as unknown as RawUsageGroup;
    return toUsageTotals(row);
  }

  /** What each Agent of one Session used, keyed by Agent id. */
  usageTotalsByAgentInSession(sessionId: string): Map<string, UsageTotals> {
    const rows = this.#db
      .prepare(
        `SELECT agent_id, ${USAGE_GROUP_SELECT} FROM usage_records
          WHERE session_id = ? GROUP BY agent_id ORDER BY agent_id`,
      )
      .all(sessionId) as unknown as Array<RawUsageGroup & { agent_id: string | null }>;
    const out = new Map<string, UsageTotals>();
    for (const row of rows) {
      if (row.agent_id === null) continue;
      out.set(row.agent_id, toUsageTotals(row));
    }
    return out;
  }

  /** Usage per UTC day, newest day first. */
  usageTotalsByDay(): UsageDayTotal[] {
    const rows = this.#db
      .prepare(`SELECT day, ${USAGE_GROUP_SELECT} FROM usage_records GROUP BY day ORDER BY day DESC`)
      .all() as unknown as RawUsageDayGroup[];
    return rows.map((row) => ({ day: row.day, ...toUsageTotals(row) }));
  }

  /** Usage per Provider id, by id. */
  usageTotalsByProvider(): UsageProviderTotal[] {
    const rows = this.#db
      .prepare(`SELECT provider_id, ${USAGE_GROUP_SELECT} FROM usage_records GROUP BY provider_id ORDER BY provider_id`)
      .all() as unknown as RawUsageProviderGroup[];
    return rows.map((row) => ({ providerId: row.provider_id, ...toUsageTotals(row) }));
  }

  /** Usage per Session id, by id. Includes Sessions whose record is gone (ticket 14). */
  usageTotalsBySession(): UsageSessionTotal[] {
    const rows = this.#db
      .prepare(
        `SELECT session_id, ${USAGE_GROUP_SELECT} FROM usage_records
          WHERE session_id IS NOT NULL GROUP BY session_id ORDER BY session_id`,
      )
      .all() as unknown as RawUsageSessionGroup[];
    return rows.map((row) => ({ sessionId: row.session_id ?? "", ...toUsageTotals(row) }));
  }

  /** Usage per Agent, by Session id and Slot. */
  usageTotalsByAgent(): UsageAgentTotal[] {
    const rows = this.#db
      .prepare(
        `SELECT session_id, agent_id, slot, ${USAGE_GROUP_SELECT} FROM usage_records
          WHERE agent_id IS NOT NULL GROUP BY session_id, agent_id, slot ORDER BY session_id, slot, agent_id`,
      )
      .all() as unknown as RawUsageAgentGroup[];
    return rows.map((row) => ({
      sessionId: row.session_id ?? "",
      agentId: row.agent_id ?? "",
      slot: row.slot ?? "",
      ...toUsageTotals(row),
    }));
  }

  /** The whole usage report `GET /api/usage` serves. */
  usageReport(): UsageReport {
    const report: UsageReport = {
      totals: this.usageTotals(),
      byDay: this.usageTotalsByDay(),
      byProvider: this.usageTotalsByProvider(),
      bySession: this.usageTotalsBySession(),
      byAgent: this.usageTotalsByAgent(),
    };
    if (!Value.Check(UsageReportSchema, report)) throw new Error("the usage report does not match its schema");
    return report;
  }

  /** Close the database. Safe to call twice. */
  close(): void {
    this.#db.close();
  }
}
