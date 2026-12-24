/**
 * The client commands of `pat-a-mat`: `launch`, `ls`, `show`, `pause`,
 * `resume`, `abort`, `message` and `export`.
 *
 * Each one is a thin wrapper around the daemon's REST API (`docs/v2/api.md`):
 * it shapes a request, sends it with the bearer token, and prints the answer
 * as one human line (or, with `--json`, as one JSON document on stdout).
 * Progress and diagnostics always go to stderr.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import {
  WORKFLOW_NAMES,
  type HumanMessage,
  type LaunchSessionRequest,
  type BindingListResponse,
  type SandboxSourceSpec,
  type Session,
  type SessionListResponse,
  type UploadResponse,
  type UsageTotals,
} from "../schema.ts";
import { pauseAdvice, pauseWhy } from "../notifications/pause-text.ts";
import { apiError, DaemonClient } from "./client.ts";
import { CliError, UsageError } from "./errors.ts";
import { positionalArgs, type ParsedArgs } from "./parse.ts";
import type { CliCommandSpec } from "./spec.ts";

/** Where a command's output goes. */
export interface CommandIO {
  /** One line on stdout. */
  out: (line: string) => void;
  /** One line on stderr. */
  err: (line: string) => void;
}

/** Everything one client command runs with. */
export interface RunContext {
  spec: CliCommandSpec;
  parsed: ParsedArgs;
  /**
   * The client of the running Factory. Resolved on first use, so that a wrong
   * command line is refused (exit 2) before any token is read or any request
   * is sent.
   */
  client: () => DaemonClient;
  /** `--json`: stdout is exactly one JSON document. */
  json: boolean;
  io: CommandIO;
  /** The directory relative file arguments (`--out`, `--prompt-file`) resolve against. */
  cwd: string;
}

/** Run one client command. Throws a CliError or a UsageError on failure. */
export async function runClientCommand(context: RunContext): Promise<void> {
  switch (context.spec.name) {
    case "launch":
      return await runLaunch(context);
    case "ls":
      return await runLs(context);
    case "show":
      return await runShow(context);
    case "pause":
      return await runControl(context, "pause");
    case "resume":
      return await runControl(context, "resume");
    case "abort":
      return await runControl(context, "abort");
    case "message":
      return await runMessage(context);
    case "export":
      return await runExport(context);
    default:
      throw new CliError(`the command ${context.spec.name} has no implementation`);
  }
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** The values of a repeatable option (empty when it was not given). */
function valuesOf(parsed: ParsedArgs, flag: string): string[] {
  return parsed.values.get(flag) ?? [];
}

/** The value of an option, or undefined when it was not given. */
function valueOf(parsed: ParsedArgs, flag: string): string | undefined {
  return valuesOf(parsed, flag)[0];
}

/** Print the JSON document of a successful `--json` run and nothing else on stdout. */
function printJson(io: CommandIO, value: unknown): void {
  io.out(JSON.stringify(value));
}

/** `status=<status> paused=<yes|no>` — the tail every control command prints. */
function stateOf(session: { status: string; paused: boolean }): string {
  return `status=${session.status} paused=${session.paused ? "yes" : "no"}`;
}

/**
 * The Session id a command means: an exact id, or a prefix that matches
 * exactly one Session. A prefix that matches several is a usage error naming
 * the candidates; something that matches nothing is sent to the API as it is,
 * so the daemon answers `404 not_found` like it would for any unknown id.
 */
async function resolveSessionId(client: DaemonClient, raw: string): Promise<string> {
  if (raw === "") throw new UsageError("a Session id is required");
  const body = await client.get<SessionListResponse>("/api/sessions");
  const sessions = body.sessions;
  if (sessions.some((session) => session.id === raw)) return raw;
  const matches = sessions.filter((session) => session.id.startsWith(raw));
  if (matches.length === 1) return (matches[0] as Session).id;
  if (matches.length > 1) {
    throw new UsageError(
      `ambiguous Session id "${raw}": it matches ${matches.map((session) => session.id).join(", ")}`,
    );
  }
  return raw;
}

/** An estimated cost in the shape the Operator reads: `$0.000123`, `unpriced`, `$0.000123 (+2 unpriced)`, `-`. */
export function formatCost(usage: UsageTotals): string {
  if (usage.requests === 0) return "-";
  const usd = `$${(usage.costMicros / 1_000_000).toFixed(6)}`;
  if (usage.unpricedRequests === 0) return usd;
  if (usage.costMicros === 0) return "unpriced";
  return `${usd} (+${usage.unpricedRequests} unpriced)`;
}

/** The first line of a prompt, whitespace collapsed and cut to `length` characters. */
export function promptExcerpt(prompt: string, length = 60): string {
  const first = prompt.split(/\r?\n/).find((line) => line.trim() !== "") ?? "";
  const flat = first.replace(/\s+/g, " ").trim();
  return flat.length <= length ? flat : `${flat.slice(0, length - 1)}…`;
}

/** Pad `rows` into columns with a header line. */
function table(header: readonly string[], rows: readonly (readonly string[])[]): string[] {
  const widths = header.map((title, column) =>
    Math.max(title.length, ...rows.map((row) => (row[column] ?? "").length)),
  );
  const render = (cells: readonly string[]): string =>
    cells
      .map((cell, column) => (column === cells.length - 1 ? cell : cell.padEnd((widths[column] ?? 0) + 2)))
      .join("")
      .trimEnd();
  return [render(header), ...rows.map(render)];
}

// ---------------------------------------------------------------------------
// launch
// ---------------------------------------------------------------------------

const SOURCE_KINDS = ["empty", "clone", "host-path", "archive"] as const;
type SourceKind = (typeof SOURCE_KINDS)[number];

/** Which Sandbox source the flags ask for, refusing contradictions; null when none names one. */
function sourceKindOf(parsed: ParsedArgs): SourceKind | null {
  const explicit = valueOf(parsed, "--source");
  const clone = valueOf(parsed, "--clone-url");
  const branch = valueOf(parsed, "--clone-branch");
  const hostPath = valueOf(parsed, "--host-path");
  const archive = valueOf(parsed, "--archive");

  if (explicit !== undefined && !(SOURCE_KINDS as readonly string[]).includes(explicit)) {
    throw new UsageError(`unknown --source kind: ${explicit} (one of ${SOURCE_KINDS.join(", ")})`);
  }
  if (branch !== undefined && clone === undefined && explicit === undefined) {
    throw new UsageError("--clone-branch needs --clone-url <url>");
  }
  // Without --source the kind is the one whose flag was given.
  const inferred: SourceKind | null =
    clone !== undefined ? "clone" : hostPath !== undefined ? "host-path" : archive !== undefined ? "archive" : null;
  const kind = explicit === undefined ? inferred : (explicit as SourceKind);
  if (kind === null) return null;

  // No flag of another kind may come along.
  const GIVEN: Array<[string, boolean, SourceKind]> = [
    ["--clone-url/--clone-branch", clone !== undefined || branch !== undefined, "clone"],
    ["--host-path", hostPath !== undefined, "host-path"],
    ["--archive", archive !== undefined, "archive"],
  ];
  for (const [flag, present, belongsTo] of GIVEN) {
    if (present && kind !== belongsTo) throw new UsageError(`${flag} does not go with --source ${kind}`);
  }
  if (kind === "clone" && clone === undefined) throw new UsageError("--source clone needs --clone-url <url>");
  if (kind === "host-path" && hostPath === undefined) throw new UsageError("--source host-path needs --host-path <path>");
  if (kind === "archive" && archive === undefined) throw new UsageError("--source archive needs --archive <file>");
  return kind;
}

/** The prompt of a launch: `--prompt` or `--prompt-file`, exactly one of them. */
function promptOf(context: RunContext): string {
  const inline = valueOf(context.parsed, "--prompt");
  const file = valueOf(context.parsed, "--prompt-file");
  if (inline !== undefined && file !== undefined) {
    throw new UsageError("give either --prompt <text> or --prompt-file <file>, not both");
  }
  if (inline === undefined && file === undefined) {
    throw new UsageError("launch needs a prompt: --prompt <text> or --prompt-file <file>");
  }
  if (inline !== undefined) {
    if (inline === "") throw new UsageError("--prompt must not be empty");
    return inline;
  }
  const filePath = path.resolve(context.cwd, file as string);
  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    throw new CliError(`cannot read the prompt file ${filePath}: ${(error as Error).message}`);
  }
  if (text.trim() === "") throw new CliError(`the prompt file ${filePath} is empty`);
  return text;
}

/** The Sandbox source a launch asks for, uploading an archive first when that is the source. */
async function sourceOf(context: RunContext, kind: SourceKind): Promise<SandboxSourceSpec> {
  const url = valueOf(context.parsed, "--clone-url");
  const branch = valueOf(context.parsed, "--clone-branch") ?? "";
  const hostPath = valueOf(context.parsed, "--host-path") ?? "";
  const archive = valueOf(context.parsed, "--archive") ?? "";
  if (kind === "clone") {
    return { kind: "clone", url: url as string, ...(branch === "" ? {} : { branch }) };
  }
  if (kind === "host-path") return { kind: "host-path", path: hostPath };
  if (kind === "archive") {
    const filePath = path.resolve(context.cwd, archive);
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(filePath);
    } catch (error) {
      throw new CliError(`cannot read the archive ${filePath}: ${(error as Error).message}`);
    }
    const upload: UploadResponse = await context.client().upload(bytes, path.basename(filePath));
    context.io.err(`uploaded ${bytes.length} bytes as ${upload.id}`);
    return { kind: "archive", upload: upload.id };
  }
  return { kind: "empty" };
}

async function runLaunch(context: RunContext): Promise<void> {
  positionalArgs(context.spec, context.parsed); // `launch` takes no positional argument
  const { parsed, io } = context;

  const prompt = promptOf(context);
  const project = valueOf(parsed, "--project");
  if (project?.trim() === "") throw new UsageError("--project must not be empty");
  const model = valueOf(parsed, "--model");
  if (model?.trim() === "" || (model === undefined && project === undefined)) {
    throw new UsageError("launch needs --model <provider/model> (e.g. --model faux/m1), or a --project that has one");
  }
  const identity = valueOf(parsed, "--identity");
  if (identity?.trim() === "") throw new UsageError("--identity must not be empty (use --no-identity for none)");
  if (identity !== undefined && parsed.flags.has("--no-identity")) {
    throw new UsageError("give either --identity <id> or --no-identity, not both");
  }
  const epic = valueOf(parsed, "--epic");
  const workflow = valueOf(parsed, "--workflow");
  if (workflow !== undefined && !(WORKFLOW_NAMES as readonly string[]).includes(workflow)) {
    throw new UsageError(`unknown Workflow: ${workflow} (this build has: ${WORKFLOW_NAMES.join(", ")})`);
  }
  const environment = valueOf(parsed, "--environment");
  const kind = sourceKindOf(parsed);

  const body: LaunchSessionRequest = { prompt };
  if (model !== undefined) body.model = model;
  if (project !== undefined) body.project = project;
  if (identity !== undefined) body.identity = identity;
  if (parsed.flags.has("--no-identity")) body.identity = null;
  // Left out in a Project, the source is a clone of the Project's repository.
  if (kind !== null) body.source = await sourceOf(context, kind);
  else if (project === undefined) body.source = { kind: "empty" };
  if (workflow !== undefined) body.workflow = workflow as LaunchSessionRequest["workflow"];
  else if (epic !== undefined) body.workflow = "multi-task";
  if (environment !== undefined && environment !== "") body.environment = environment;
  if (parsed.flags.has("--auto-approve")) body.autoApproveFinal = true;
  const skills = valuesOf(parsed, "--skill");
  if (skills.length > 0) body.skills = skills;
  const secrets = valuesOf(parsed, "--secret");
  if (secrets.length > 0) body.secrets = secrets;
  const recipients = valuesOf(parsed, "--recipient");
  if (recipients.length > 0) body.recipients = recipients;
  if (epic !== undefined) body.epic = epic;

  const session = await context.client().post<Session>("/api/sessions", body);
  if (context.json) {
    printJson(io, session);
    return;
  }
  io.out(`launched ${session.id}: ${stateOf(session)}`);
}

// ---------------------------------------------------------------------------
// ls
// ---------------------------------------------------------------------------

async function runLs(context: RunContext): Promise<void> {
  positionalArgs(context.spec, context.parsed); // `ls` takes no positional argument
  const body = await context.client().get<SessionListResponse>("/api/sessions");
  if (context.json) {
    printJson(context.io, body);
    return;
  }
  if (body.sessions.length === 0) {
    context.io.out("no Sessions");
    return;
  }
  const rows = body.sessions.map((session) => [
    session.id,
    session.archived ? `${session.status} (archived)` : session.status,
    session.paused ? "yes" : "no",
    session.model,
    formatCost(session.usage),
    String(session.usage.tokens.total),
    promptExcerpt(session.prompt),
  ]);
  for (const line of table(["ID", "STATUS", "PAUSED", "MODEL", "COST", "TOKENS", "PROMPT"], rows)) {
    context.io.out(line);
  }
}

// ---------------------------------------------------------------------------
// show
// ---------------------------------------------------------------------------

async function runShow(context: RunContext): Promise<void> {
  const [raw] = positionalArgs(context.spec, context.parsed) as [string];
  const client = context.client();
  const id = encodeURIComponent(await resolveSessionId(client, raw));
  const session = await client.get<Session>(`/api/sessions/${id}`);
  const { bindings } = await client.get<BindingListResponse>(`/api/bindings?sessionId=${id}`);
  if (context.json) {
    printJson(context.io, { session, bindings });
    return;
  }
  const facts: Array<[string, string | null]> = [
    ["session", session.id],
    ["status", session.archived ? `${session.status} (archived)` : session.status],
    ["paused", session.paused ? `yes (${session.pauseReason ?? "operator"})` : "no"],
    ["workflow", session.workflow],
    ["project", session.project],
    ["identity", session.identity],
    ["epic", session.epic?.label ?? null],
    ["issue", session.issue?.url ?? null],
    ["environment", session.environment],
    ["cost", `${formatCost(session.usage)}, ${session.usage.tokens.total} tokens`],
    ["created", session.createdAt],
    ["finished", session.finishedAt],
    ["prompt", promptExcerpt(session.prompt, 200)],
  ];
  for (const [name, value] of facts) if (value !== null) context.io.out(`${name}: ${value}`);
  for (const agent of session.agents) {
    context.io.out(`agent ${agent.slot}: ${agent.status}, ${agent.model}, ${agent.usage.tokens.total} tokens`);
  }
  for (const subagent of session.subagents) {
    context.io.out(`subagent ${subagent.id}: ${subagent.status}, ${promptExcerpt(subagent.brief, 100)}`);
  }
  for (const task of session.plan?.tasks ?? []) context.io.out(`task ${task.id}: ${task.status}, ${task.title}`);
  for (const binding of bindings) {
    const kind = binding.kind === "pr" ? "pull request" : "issue";
    context.io.out(`${kind} #${binding.number}: ${binding.state}, ${binding.url}`);
  }
  if (session.status === "failed") context.io.out(`error: ${session.error ?? "no error was recorded"}`);
  else if (session.paused && session.pauseReason !== null && session.pauseReason !== "operator") {
    context.io.out(`blocked: ${pauseWhy(session.pauseReason)}. ${pauseAdvice(session.pauseReason)}`);
    if (session.pauseDetail !== null) context.io.out(`detail: ${session.pauseDetail}`);
  }
}

// ---------------------------------------------------------------------------
// pause, resume, abort
// ---------------------------------------------------------------------------

async function runControl(context: RunContext, action: "pause" | "resume" | "abort"): Promise<void> {
  const [raw] = positionalArgs(context.spec, context.parsed) as [string];
  const sessionId = await resolveSessionId(context.client(), raw);
  const session = await context.client().post<Session>(`/api/sessions/${encodeURIComponent(sessionId)}/${action}`, {});
  if (context.json) {
    printJson(context.io, session);
    return;
  }
  const verb = action === "pause" ? "paused" : action === "resume" ? "resumed" : "aborted";
  context.io.out(`${verb} ${session.id}: ${stateOf(session)}`);
}

// ---------------------------------------------------------------------------
// message
// ---------------------------------------------------------------------------

async function runMessage(context: RunContext): Promise<void> {
  const [raw, slot, text] = positionalArgs(context.spec, context.parsed) as [string, string, string];
  if (slot.trim() === "") throw new UsageError("message needs the Slot of the Agent to message, e.g. `worker`");
  if (text.trim() === "") throw new UsageError("the message text is empty");
  const sessionId = await resolveSessionId(context.client(), raw);
  const sent = await context.client().post<HumanMessage>(
    `/api/sessions/${encodeURIComponent(sessionId)}/agents/${encodeURIComponent(slot)}/messages`,
    { text },
  );
  if (context.json) {
    printJson(context.io, sent);
    return;
  }
  context.io.out(
    `sent ${sent.id} to ${sent.sessionId}/${sent.slot}: delivered=${sent.deliveredAt === null ? "no" : "yes"}`,
  );
}

// ---------------------------------------------------------------------------
// export
// ---------------------------------------------------------------------------

/** The default export file name: `pat-a-mat-<session id>.tar`, with anything outside [A-Za-z0-9._-] replaced. */
export function exportFileName(sessionId: string): string {
  return `pat-a-mat-${sessionId.replace(/[^A-Za-z0-9._-]/g, "_")}.tar`;
}

/** A pass-through stream that counts and hashes every byte on its way to the file. */
function tap(hash: crypto.Hash, counter: { bytes: number }): Transform {
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      counter.bytes += chunk.length;
      hash.update(chunk);
      callback(null, chunk);
    },
  });
}

async function runExport(context: RunContext): Promise<void> {
  const [raw] = positionalArgs(context.spec, context.parsed) as [string];
  const sessionId = await resolveSessionId(context.client(), raw);
  const out = valueOf(context.parsed, "--out");
  const target = out === undefined ? path.resolve(context.cwd, exportFileName(sessionId)) : path.resolve(context.cwd, out);

  const response = await context.client().fetch(`/api/sessions/${encodeURIComponent(sessionId)}/export`);
  if (!response.ok) {
    const text = await response.text();
    let body: unknown = null;
    try {
      body = text === "" ? null : JSON.parse(text);
    } catch {
      body = null;
    }
    throw apiError(response.status, body, text);
  }
  if (response.body === null) throw new CliError("the Factory sent an export with no body");

  const expected = response.headers.get("x-export-sha256");
  const hash = crypto.createHash("sha256");
  const counter = { bytes: 0 };
  try {
    // The bytes go straight from the response into the file: they are never
    // decoded as text, so any archive (symlinks, modes, binary content) is
    // written exactly as the daemon sent it.
    await pipeline(
      Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]),
      tap(hash, counter),
      fs.createWriteStream(target),
    );
  } catch (error) {
    removeQuietly(target);
    throw new CliError(`could not write ${target}: ${(error as Error).message}`);
  }
  const sha256 = hash.digest("hex");
  if (expected !== null && expected !== "" && expected !== sha256) {
    removeQuietly(target);
    throw new CliError(
      `the export did not arrive intact: the bytes hash to ${sha256}, the Factory said ${expected} (nothing was kept)`,
    );
  }
  if (context.json) {
    printJson(context.io, { sessionId, file: target, bytes: counter.bytes, sha256 });
    return;
  }
  context.io.out(`exported ${target}: ${counter.bytes} bytes, sha256 ${sha256}`);
}

/** Delete a file we just wrote, without masking the error that made us do it. */
function removeQuietly(file: string): void {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // the error that brought us here is the one worth reporting
  }
}
