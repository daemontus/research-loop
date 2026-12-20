/**
 * Shared typebox schemas.
 *
 * These are the single source of truth for shapes that cross a seam: the REST
 * API (and the CLI that talks to it), the SQLite store and the Dashboard.
 * Later tickets add the Session, Agent, Environment, Secret and Project records
 * here.
 */
import { Type, type Static } from "typebox";

/** `GET /api/health`: the daemon's liveness and identity. */
export const HealthResponse = Type.Object(
  {
    status: Type.Literal("ok"),
    name: Type.String({ description: "package name, always `pat-a-mat`" }),
    version: Type.String({ description: "daemon version, read from package.json" }),
    startedAt: Type.String({ format: "date-time" }),
    uptimeSeconds: Type.Number({ minimum: 0 }),
  },
  { $id: "HealthResponse", additionalProperties: false },
);
export type HealthResponse = Static<typeof HealthResponse>;

/** Error body of every failed API request. */
export const ApiError = Type.Object(
  {
    error: Type.Object(
      {
        code: Type.String({ description: "machine-readable error code, e.g. `unauthorized`" }),
        message: Type.String(),
      },
      { additionalProperties: false },
    ),
  },
  { $id: "ApiError", additionalProperties: false },
);
export type ApiError = Static<typeof ApiError>;

/**
 * One configuration record: a named setting the Operator changes in the
 * Dashboard or the CLI. `value` is JSON text, so a record holds any shape.
 */
export const ConfigRecord = Type.Object(
  {
    key: Type.String({ minLength: 1, description: "dotted setting name, e.g. `factory.diskGuardGb`" }),
    value: Type.String({ description: "the setting, JSON-encoded" }),
    updatedAt: Type.String({ format: "date-time" }),
  },
  { $id: "ConfigRecord", additionalProperties: false },
);
export type ConfigRecord = Static<typeof ConfigRecord>;

/** The configuration records the Factory itself owns. */
export const FactoryConfig = Type.Object(
  {
    version: Type.String({ description: "version of the pat-a-mat Factory that wrote the record" }),
  },
  { $id: "FactoryConfig", additionalProperties: false },
);
export type FactoryConfig = Static<typeof FactoryConfig>;

// ---------------------------------------------------------------------------
// Sessions and Agents
// ---------------------------------------------------------------------------

/** The Workflows this build can run. Ticket 18 adds more. */
export const WorkflowName = Type.Union([Type.Literal("one-shot")], { $id: "WorkflowName" });
export type WorkflowName = Static<typeof WorkflowName>;

/**
 * A Session's status. For a one-shot Session it is also the Workflow's state:
 * the worker is working, the reviewer is reviewing, the Session waits for the
 * Operator's Final approval, or it has ended — completed, failed or `aborted`
 * (the Operator stopped it).
 *
 * `completed`, `failed` and `aborted` are terminal: a Session in one of them
 * never runs again. Pausing is not a status but the `paused` flag of a
 * Session, so a paused Session still says which phase it is paused in.
 */
export const SessionStatus = Type.Union(
  [
    Type.Literal("worker_working"),
    Type.Literal("reviewer_reviewing"),
    Type.Literal("awaiting_final_approval"),
    Type.Literal("completed"),
    Type.Literal("failed"),
    Type.Literal("aborted"),
  ],
  { $id: "SessionStatus" },
);
export type SessionStatus = Static<typeof SessionStatus>;

/** The statuses a Session never leaves: it is over. */
export const TERMINAL_SESSION_STATUSES: readonly SessionStatus[] = ["completed", "failed", "aborted"];

/** A Slot's Role: the kind of part an Agent plays. */
export const AgentRole = Type.Union([Type.Literal("worker"), Type.Literal("reviewer")], { $id: "AgentRole" });
export type AgentRole = Static<typeof AgentRole>;

/** Whether an Agent is running a turn, idle between turns, done or failed. */
export const AgentStatus = Type.Union(
  [
    Type.Literal("idle"),
    Type.Literal("working"),
    Type.Literal("done"),
    Type.Literal("failed"),
  ],
  { $id: "AgentStatus" },
);
export type AgentStatus = Static<typeof AgentStatus>;

/** One Agent of a Session, as the API reports it. */
export const AgentSummary = Type.Object(
  {
    id: Type.String(),
    sessionId: Type.String(),
    /** The Slot the Agent fills in its Workflow, e.g. `worker`. */
    slot: Type.String(),
    role: AgentRole,
    model: Type.String({ description: "the model string the Agent runs on, e.g. `faux/m1`" }),
    status: AgentStatus,
    createdAt: Type.String({ format: "date-time" }),
    updatedAt: Type.String({ format: "date-time" }),
  },
  { $id: "AgentSummary", additionalProperties: false },
);
export type AgentSummary = Static<typeof AgentSummary>;

/** A Session: one unit of requested work. */
export const Session = Type.Object(
  {
    id: Type.String(),
    workflow: WorkflowName,
    prompt: Type.String({ description: "the task the Operator launched the Session with" }),
    model: Type.String({ description: "the model string every Agent of the Session runs on" }),
    autoApproveFinal: Type.Boolean({ description: "true when the launch flag skips waiting for Final approval" }),
    status: SessionStatus,
    paused: Type.Boolean({
      description: "true while the Session is paused: no Agent of it makes a new model request until it is resumed",
    }),
    error: Type.Union([Type.String(), Type.Null()], { description: "why the Session failed, when it did" }),
    createdAt: Type.String({ format: "date-time" }),
    updatedAt: Type.String({ format: "date-time" }),
    agents: Type.Array(AgentSummary, { description: "every Agent of the Session, in Slot order" }),
  },
  { $id: "Session", additionalProperties: false },
);
export type Session = Static<typeof Session>;

/** `POST /api/sessions`: launch a Session. */
export const LaunchSessionRequest = Type.Object(
  {
    prompt: Type.String({ minLength: 1, description: "the task to carry out" }),
    model: Type.String({ minLength: 1, description: "model string, `<provider>/<model>`" }),
    workflow: Type.Optional(WorkflowName),
    autoApproveFinal: Type.Optional(
      Type.Boolean({ description: "skip waiting for Final approval (default false)" }),
    ),
  },
  { $id: "LaunchSessionRequest", additionalProperties: false },
);
export type LaunchSessionRequest = Static<typeof LaunchSessionRequest>;

/** `GET /api/sessions`: every Session, newest first. */
export const SessionListResponse = Type.Object(
  { sessions: Type.Array(Session) },
  { $id: "SessionListResponse", additionalProperties: false },
);
export type SessionListResponse = Static<typeof SessionListResponse>;

/** `POST /api/sessions/{id}/final-approval`: the Operator signs off. */
export const FinalApprovalRequest = Type.Object(
  { note: Type.Optional(Type.String({ description: "a free-form remark; recorded in the daemon log" })) },
  { $id: "FinalApprovalRequest", additionalProperties: false },
);
export type FinalApprovalRequest = Static<typeof FinalApprovalRequest>;

/**
 * `POST /api/sessions/{id}/pause`, `/resume` and `/abort`: pause a Session,
 * resume it, or abort it. They take no fields; an empty body is fine.
 */
export const SessionControlRequest = Type.Object(
  {},
  { $id: "SessionControlRequest", additionalProperties: false },
);
export type SessionControlRequest = Static<typeof SessionControlRequest>;

// ---------------------------------------------------------------------------
// Transcripts
// ---------------------------------------------------------------------------

/** Who produced a transcript entry: the system prompt, the Factory, the Agent or a tool. */
export const TranscriptSource = Type.Union(
  [
    Type.Literal("system-prompt"),
    Type.Literal("factory"),
    Type.Literal("agent"),
    Type.Literal("tool"),
  ],
  { $id: "TranscriptSource" },
);
export type TranscriptSource = Static<typeof TranscriptSource>;

/** Why the Factory sent a message into a conversation. */
export const TranscriptPurpose = Type.Union(
  [
    Type.Literal("task"),
    Type.Literal("review"),
    Type.Literal("changes-requested"),
    Type.Literal("nudge"),
  ],
  { $id: "TranscriptPurpose" },
);
export type TranscriptPurpose = Static<typeof TranscriptPurpose>;

/** The role of the message the entry holds (the pi-ai message's own `role`). */
export const TranscriptRole = Type.Union(
  [Type.Literal("system"), Type.Literal("user"), Type.Literal("assistant"), Type.Literal("toolResult")],
  { $id: "TranscriptRole" },
);
export type TranscriptRole = Static<typeof TranscriptRole>;

/**
 * One line of an Agent's transcript: a message that was sent to or received
 * from the `AgentRuntime`, verbatim, with a gapless per-Agent sequence number,
 * a stable id and the time it was appended.
 */
export const TranscriptEntry = Type.Object(
  {
    seq: Type.Integer({ minimum: 1, description: "gapless order within the Agent's transcript" }),
    id: Type.String({ description: "stable identifier of this entry" }),
    at: Type.String({ format: "date-time", description: "when the daemon appended the entry" }),
    sessionId: Type.String(),
    agentId: Type.String(),
    slot: Type.String(),
    role: TranscriptRole,
    source: TranscriptSource,
    purpose: Type.Optional(TranscriptPurpose),
    message: Type.Unknown({ description: "the pi-ai message object, verbatim" }),
  },
  { $id: "TranscriptEntry", additionalProperties: false },
);
export type TranscriptEntry = Static<typeof TranscriptEntry>;

/** `GET /api/sessions/{id}/agents/{slot}/transcript`: one page of an Agent's transcript. */
export const TranscriptPage = Type.Object(
  {
    agentId: Type.String(),
    slot: Type.String(),
    entries: Type.Array(TranscriptEntry),
    /** Pass this to `after` for the next page; null when `entries` reaches the end of the transcript. */
    nextCursor: Type.Union([Type.String(), Type.Null()]),
    total: Type.Integer({ minimum: 0, description: "entries in the Agent's transcript so far" }),
  },
  { $id: "TranscriptPage", additionalProperties: false },
);
export type TranscriptPage = Static<typeof TranscriptPage>;
