/**
 * The faux provider: scripted turns for tests and demos.
 *
 * The Factory never calls a real LLM in its tests. Instead the daemon reads a
 * JSON script of turns from the file named by `PAT_A_MAT_FAUX_SCRIPT` and
 * hands each Slot's turns to pi-ai's faux provider, consumed in order, one
 * model request each. A model string `faux/<id>` selects it (see
 * `model.ts`); every other Provider is refused until ticket 05 adds Providers.
 *
 * The script is a JSON object mapping a Slot name to its turns:
 *
 * ```json
 * {
 *   "agents": {
 *     "worker": [
 *       "I will write the file first.",
 *       { "text": "Writing it.", "toolCalls": [{ "name": "write_file",
 *         "arguments": { "path": "notes.txt", "content": "hello\n" } }] },
 *       { "toolCalls": [{ "name": "submit_result",
 *         "arguments": { "summary": "wrote notes.txt", "report": "..." } }] }
 *     ],
 *     "reviewer": [
 *       { "toolCalls": [{ "name": "read_file", "arguments": { "path": "notes.txt" } }] },
 *       { "toolCalls": [{ "name": "request_result_changes",
 *         "arguments": { "feedback": "add a second line", "required": ["a second line"] } }] }
 *     ]
 *   }
 * }
 * ```
 *
 * A turn is either a string (a text-only turn) or an object with `text`,
 * `thinking`, `toolCalls` (`name`, optional `arguments` and `id`), and optional
 * `stopReason`, `errorMessage` and `delayMs`. A turn with tool calls stops as
 * `toolUse` unless it says otherwise. When a Slot's turns run out, the faux
 * provider answers with an error turn ("No more faux responses queued"), so a
 * script that does not match the Workflow fails the Session with a clear
 * message.
 *
 * Ticket 05 added `delayMs` and the pre-loaded error turns, so a test can
 * script the three things Provider limits have to survive:
 *
 * ```json
 * { "stopReason": "error", "errorMessage": "HTTP 429 Too Many Requests" }
 * { "stopReason": "error", "errorMessage": "You have reached your usage limit for this 5-hour window" }
 * { "stopReason": "error", "errorMessage": "503 Service Unavailable" }
 * { "text": "a slow turn", "delayMs": 800 }
 * ```
 *
 * (`stopReason` and `errorMessage` were already there in ticket 03; `delayMs`
 * holds the answer back for that many milliseconds, which is how two requests
 * can be made to overlap.)
 *
 * A resumed Agent (`consumed`) skips the turns its transcript shows it has
 * already answered, so a Session that survives a Factory restart continues the
 * script and never repeats a turn.
 *
 * Ticket 13 added `usage`, so a test can script the token counts a turn
 * reports — that is what the usage records and the cost estimates are checked
 * against:
 *
 * ```json
 * { "text": "Done.", "usage": { "input": 1200, "output": 300, "cacheRead": 800, "cacheWrite": 100 } }
 * ```
 *
 * Without it the faux Provider reports the usage pi-ai estimates from the
 * prompt and the answer (non-zero, but a test that checks totals must not
 * depend on how text is chunked, so it scripts the counts it wants). A turn
 * that ends as an error or aborted and reports no `usage` reports no tokens at
 * all — like a Provider that failed before serving anything — so a failed
 * attempt adds no usage record; the retry that answers does.
 *
 * For tests that need to know which requests reached the model, the optional
 * `PAT_A_MAT_FAUX_TRACE` names a file the adapter appends one JSON line to per
 * model request, after the pause gate of the `AgentRuntime`: a request that is
 * held back by a pause leaves no line. The line holds the Slot, the request's
 * ordinal and a short summary of the context the model was given.
 */
import crypto from "node:crypto";
import fs from "node:fs";

import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import type { AssistantMessage, FauxResponseStep, JsonObject } from "@earendil-works/pi-ai";

import { FactoryError } from "../errors.ts";
import type { ResolvedModel } from "../runtime/types.ts";

/** Name of the environment variable that holds the path of the turn script. */
export const FAUX_SCRIPT_ENV = "PAT_A_MAT_FAUX_SCRIPT";

/** Name of the environment variable that names the optional request trace file. */
export const FAUX_TRACE_ENV = "PAT_A_MAT_FAUX_TRACE";

/** The provider name of the faux provider. */
export const FAUX_PROVIDER = "faux";

/** One scripted tool call. */
export interface FauxToolCall {
  name: string;
  arguments?: Record<string, unknown>;
  id?: string;
}

/** The token counts a scripted turn reports as the usage of its response (ticket 13). */
export interface FauxUsage {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/** One scripted turn: what the faux model answers one request with. */
export interface FauxTurn {
  text?: string;
  thinking?: string;
  toolCalls?: FauxToolCall[];
  stopReason?: string;
  errorMessage?: string;
  /** Hold the answer back for this many milliseconds (a slow turn). */
  delayMs?: number;
  /** The token counts the response reports (ticket 13); absent: pi-ai's estimate. */
  usage?: FauxUsage;
}

/** A script of turns, one list per Slot name. */
export interface FauxScript {
  agents: Record<string, FauxTurn[]>;
  /**
   * Optional streaming pace (ticket 11): how many faux tokens per second the
   * Provider emits, so a test can watch partial tokens arrive over time instead
   * of in one burst. Absent means no pacing (every chunk is emitted at once).
   */
  tokensPerSecond?: number;
}

function invalid(message: string): FactoryError {
  return new FactoryError(400, "faux_script_invalid", `the faux script is invalid: ${message}`);
}

function parseTurn(raw: unknown, where: string): FauxTurn {
  if (typeof raw === "string") return { text: raw };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw invalid(`${where} must be a string or an object`);
  }
  const record = raw as Record<string, unknown>;
  const turn: FauxTurn = {};
  for (const key of ["text", "thinking", "stopReason", "errorMessage"] as const) {
    const value = record[key];
    if (value === undefined) continue;
    if (typeof value !== "string") throw invalid(`${where}.${key} must be a string`);
    turn[key] = value;
  }
  if (record.delayMs !== undefined) {
    if (typeof record.delayMs !== "number" || !Number.isFinite(record.delayMs) || record.delayMs < 0) {
      throw invalid(`${where}.delayMs must be a non-negative number`);
    }
    turn.delayMs = record.delayMs;
  }
  if (record.usage !== undefined) {
    if (typeof record.usage !== "object" || record.usage === null || Array.isArray(record.usage)) {
      throw invalid(`${where}.usage must be an object like { "input": 1200, "output": 300 }`);
    }
    const raw = record.usage as Record<string, unknown>;
    const usage: FauxUsage = { input: 0, output: 0 };
    let named = 0;
    for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
      const value = raw[key];
      if (value === undefined) continue;
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
        throw invalid(`${where}.usage.${key} must be a whole, non-negative number of tokens`);
      }
      usage[key] = value;
      named += 1;
    }
    for (const key of Object.keys(raw)) {
      if (key !== "input" && key !== "output" && key !== "cacheRead" && key !== "cacheWrite") {
        throw invalid(`${where}.usage.${key} is not a token count: use input, output, cacheRead and cacheWrite`);
      }
    }
    if (named === 0) {
      throw invalid(`${where}.usage must name at least one of input, output, cacheRead and cacheWrite`);
    }
    turn.usage = usage;
  }
  if (record.toolCalls !== undefined) {
    if (!Array.isArray(record.toolCalls)) throw invalid(`${where}.toolCalls must be an array`);
    turn.toolCalls = record.toolCalls.map((entry, index) => {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
        throw invalid(`${where}.toolCalls[${index}] must be an object`);
      }
      const call = entry as Record<string, unknown>;
      if (typeof call.name !== "string" || call.name === "") {
        throw invalid(`${where}.toolCalls[${index}].name must be a non-empty string`);
      }
      if (call.arguments !== undefined && (typeof call.arguments !== "object" || call.arguments === null)) {
        throw invalid(`${where}.toolCalls[${index}].arguments must be an object`);
      }
      if (call.id !== undefined && typeof call.id !== "string") {
        throw invalid(`${where}.toolCalls[${index}].id must be a string`);
      }
      return {
        name: call.name,
        ...(call.arguments === undefined ? {} : { arguments: call.arguments as Record<string, unknown> }),
        ...(call.id === undefined ? {} : { id: call.id }),
      };
    });
  }
  return turn;
}

/** Validate a parsed faux script. Throws a `FactoryError` when it is malformed. */
export function parseFauxScript(raw: unknown): FauxScript {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw invalid("it must be a JSON object with an `agents` field");
  }
  const agents = (raw as { agents?: unknown }).agents;
  if (typeof agents !== "object" || agents === null || Array.isArray(agents)) {
    throw invalid("`agents` must be an object mapping a Slot name to a list of turns");
  }
  const script: FauxScript = { agents: {} };
  for (const [slot, turns] of Object.entries(agents as Record<string, unknown>)) {
    if (!Array.isArray(turns)) throw invalid(`agents.${slot} must be an array of turns`);
    script.agents[slot] = turns.map((turn, index) => parseTurn(turn, `agents.${slot}[${index}]`));
  }
  const rate = (raw as { tokensPerSecond?: unknown }).tokensPerSecond;
  if (rate !== undefined) {
    if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) {
      throw invalid("`tokensPerSecond` must be a positive number");
    }
    script.tokensPerSecond = rate;
  }
  return script;
}

/** Read and validate the faux script at `file`. */
export function loadFauxScript(file: string): FauxScript {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new FactoryError(
      400,
      "faux_script_missing",
      `cannot read the faux script ${file}: ${code === "ENOENT" ? "no such file" : String(error)}`,
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw invalid(`it is not valid JSON (${error instanceof Error ? error.message : String(error)})`);
  }
  return parseFauxScript(raw);
}

/** Turn the scripted turns into pi-ai faux responses. */
export function fauxTurnsToResponses(turns: readonly FauxTurn[]): FauxResponseStep[] {
  return turns.map((turn) => {
    const content = [];
    if (turn.text !== undefined && turn.text !== "") content.push(fauxText(turn.text));
    if (turn.thinking !== undefined && turn.thinking !== "") content.push(fauxThinking(turn.thinking));
    for (const call of turn.toolCalls ?? []) {
      content.push(fauxToolCall(call.name, (call.arguments ?? {}) as JsonObject, call.id === undefined ? {} : { id: call.id }));
    }
    const stopReason = (turn.stopReason ?? ((turn.toolCalls?.length ?? 0) > 0 ? "toolUse" : "stop")) as
      AssistantMessage["stopReason"];
    // A failed turn carries no content: a Provider that answers with an error
    // has said nothing, and a retried request must not look like an answer.
    if (content.length === 0 && stopReason !== "error" && stopReason !== "aborted") content.push(fauxText(""));
    const message = fauxAssistantMessage(content, {
      stopReason,
      ...(turn.errorMessage === undefined ? {} : { errorMessage: turn.errorMessage }),
    });
    const delayMs = turn.delayMs ?? 0;
    if (delayMs <= 0) return message;
    // A slow turn: the answer arrives after `delayMs`, so two requests can be
    // made to overlap.
    return async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, delayMs);
      });
      return message;
    };
  });
}

/** One message of a request, as the faux request trace records it. */
export interface FauxTraceMessage {
  role: string;
  /** The message's text (or a tool result's output), cut to 200 characters. */
  text?: string;
  /** The tool calls of an assistant turn. */
  toolCalls?: Array<{ id: string; name: string }>;
  /** Which tool call a tool result answers. */
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  stopReason?: string;
}

/** The start of one model request: a line of the faux request trace. */
export interface FauxTraceRecord {
  kind: "request";
  /** Identifies the request; its end line carries the same id. */
  id: string;
  at: string;
  slot: string;
  provider: string;
  model: string;
  /** The ordinal of this request within the Agent's conversation. */
  request: number;
  messages: FauxTraceMessage[];
}

/**
 * The end of one model request: written when the stream settled, so a test can
 * tell how long a request was in flight and whether two overlapped.
 */
export interface FauxTraceEndRecord {
  kind: "end";
  id: string;
  at: string;
  slot: string;
  provider: string;
  model: string;
  request: number;
  /** How long the stream was in flight, in milliseconds. */
  durationMs: number;
  /** How the response ended: `stop`, `toolUse`, `error`, `aborted`, ... */
  stopReason: string;
}

const TRACE_TEXT_LIMIT = 200;

function traceText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content as Array<{ type?: unknown; text?: unknown }>) {
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
    else if (block.type === "image") parts.push("[image]");
  }
  return parts.join("\n");
}

/** A short, JSON-friendly summary of the messages one request carried. */
export function summarizeContext(messages: readonly unknown[]): FauxTraceMessage[] {
  return messages.map((raw) => {
    const message = (typeof raw === "object" && raw !== null ? raw : {}) as {
      role?: unknown;
      content?: unknown;
      stopReason?: unknown;
      toolCallId?: unknown;
      toolName?: unknown;
      isError?: unknown;
    };
    const role = typeof message.role === "string" ? message.role : "unknown";
    if (role === "system") return { role };
    const text = traceText(message.content).slice(0, TRACE_TEXT_LIMIT);
    if (role === "assistant") {
      const toolCalls: Array<{ id: string; name: string }> = [];
      if (Array.isArray(message.content)) {
        for (const block of message.content as Array<{ type?: unknown; id?: unknown; name?: unknown }>) {
          if (block.type === "toolCall" && typeof block.id === "string" && typeof block.name === "string") {
            toolCalls.push({ id: block.id, name: block.name });
          }
        }
      }
      return {
        role,
        ...(text === "" ? {} : { text }),
        ...(toolCalls.length === 0 ? {} : { toolCalls }),
        ...(typeof message.stopReason === "string" ? { stopReason: message.stopReason } : {}),
      };
    }
    if (role === "toolResult") {
      return {
        role,
        text,
        ...(typeof message.toolCallId === "string" ? { toolCallId: message.toolCallId } : {}),
        ...(typeof message.toolName === "string" ? { toolName: message.toolName } : {}),
        isError: message.isError === true,
      };
    }
    return { role, text };
  });
}

function appendTrace(file: string, record: FauxTraceRecord | FauxTraceEndRecord): void {
  try {
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  } catch (error) {
    // A trace that cannot be written must fail loudly: a test that counts
    // requests would otherwise pass on an empty file.
    throw new Error(
      `could not append to the faux request trace ${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

const ZERO_USAGE_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

/**
 * Put a turn's scripted usage on the response it produced (ticket 13).
 *
 * Without a scripted `usage`, a response that ended as `error` or `aborted`
 * reports **no** tokens: a Provider that failed before serving anything bills
 * nothing, and the failed attempt of a retried request must add no usage
 * record. (pi-ai's faux provider would otherwise report the prompt it
 * estimated for the failed request.) A successful response keeps pi-ai's
 * estimate.
 */
function applyScriptedUsage(message: AssistantMessage, scripted: FauxUsage | undefined): void {
  if (scripted === undefined) {
    if (message.stopReason !== "error" && message.stopReason !== "aborted") return;
    message.usage = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { ...ZERO_USAGE_COST },
    };
    return;
  }
  const input = scripted.input;
  const output = scripted.output;
  const cacheRead = scripted.cacheRead ?? 0;
  const cacheWrite = scripted.cacheWrite ?? 0;
  message.usage = {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
    cost: { ...ZERO_USAGE_COST },
  };
}

/**
 * Resolve a `faux/<id>` model string for one Slot: its own faux provider, its
 * own list of scripted turns, consumed in order by that Agent's requests.
 * `consumed` turns are skipped — that many responses the Agent's transcript
 * already holds — so a Session continued after a restart picks up the script
 * where it stopped.
 */
export function resolveFauxModel(
  spec: string,
  options: {
    /** The Agent's id: the Slot id at the root, `<subagentId>.<slot>` for a nested Agent (ticket 20). */
    slot: string;
    /** The Workflow Slot's name, when `slot` is a nested Agent id: the script's key for the Slot is the fallback. */
    slotName?: string;
    modelId: string;
    env: NodeJS.ProcessEnv;
    consumed?: number;
    /**
     * The Operator's metadata for this model (ticket 26): a pinned
     * `contextWindow` / `maxTokens` is what the faux model reports, so a test
     * can set a small context window and watch a Session compact. pi-ai's
     * defaults (128 000 / 16 384) apply when nothing is pinned.
     */
    contextWindow?: number | null;
    maxTokens?: number | null;
  },
): ResolvedModel {
  const file = options.env[FAUX_SCRIPT_ENV];
  if (file === undefined || file.trim() === "") {
    throw new FactoryError(
      400,
      "faux_script_missing",
      `the faux Provider needs scripted turns: set ${FAUX_SCRIPT_ENV} to the path of a JSON script of turns`,
    );
  }
  const script = loadFauxScript(file.trim());
  // A script may name one Agent instance (`agents["sa-1.worker"]`, ticket 20)
  // or all Agents of a Slot (`agents["worker"]`, the original key); the
  // instance key wins, so a test can script a Subagent's Agent apart from the
  // Session's own Slot of the same name.
  const instanceKey = options.slot;
  const slotKey = options.slotName ?? options.slot;
  const turns = script.agents[instanceKey] ?? script.agents[slotKey];
  if (turns === undefined) {
    const known = Object.keys(script.agents).join(", ") || "(none)";
    throw new FactoryError(
      400,
      "faux_script_invalid",
      `the faux script ${file} has no turns for Slot "${slotKey}"` +
        `${instanceKey === slotKey ? "" : ` (or Agent "${instanceKey}")`} (it has: ${known})`,
    );
  }
  const consumed = Math.max(0, Math.floor(options.consumed ?? 0));
  const remaining = turns.slice(Math.min(consumed, turns.length));
  const faux = fauxProvider({
    provider: FAUX_PROVIDER,
    models: [
      {
        id: options.modelId,
        ...(typeof options.contextWindow === "number" && options.contextWindow > 0
          ? { contextWindow: options.contextWindow }
          : {}),
        ...(typeof options.maxTokens === "number" && options.maxTokens > 0 ? { maxTokens: options.maxTokens } : {}),
      },
    ],
    ...(script.tokensPerSecond === undefined ? {} : { tokensPerSecond: script.tokensPerSecond }),
  });
  faux.setResponses(fauxTurnsToResponses(remaining));
  const model = faux.getModel(options.modelId);
  if (model === undefined) throw new Error(`the faux provider did not create model ${options.modelId}`);
  const trace = options.env[FAUX_TRACE_ENV]?.trim();
  let requests = consumed;
  // One tag per Agent, so two Agents' first requests do not share a trace id.
  const tag = crypto.randomBytes(3).toString("hex");
  return {
    spec,
    provider: FAUX_PROVIDER,
    modelId: options.modelId,
    model,
    streamSimple: (requested, context, streamOptions) => {
      requests += 1;
      const request = requests;
      const id = `${options.slot}:${request}:${tag}`;
      const tracing = trace !== undefined && trace !== "";
      if (tracing) {
        appendTrace(trace, {
          kind: "request",
          id,
          at: new Date().toISOString(),
          slot: options.slot,
          provider: FAUX_PROVIDER,
          model: options.modelId,
          request,
          messages: summarizeContext(context.messages),
        });
      }
      const startedAt = Date.now();
      const inner = faux.provider.streamSimple(requested, context, streamOptions);
      // The turn this request consumes: the faux provider answers with the
      // turns in order, one per request, and `request` counts from the turns
      // this Agent's transcript had already answered (`consumed`), so the turn
      // is the one at `request - 1` of the Slot's list.
      const scripted = turns[request - 1]?.usage;
      // The response passes through one stream of our own: the scripted usage
      // goes on the terminal message before the consumer sees it (and the
      // trace's end line is written first, so a test never waits for it).
      const out = createAssistantMessageEventStream();
      const end = (stopReason: string): void => {
        if (!tracing) return;
        appendTrace(trace, {
          kind: "end",
          id,
          at: new Date().toISOString(),
          slot: options.slot,
          provider: FAUX_PROVIDER,
          model: options.modelId,
          request,
          durationMs: Date.now() - startedAt,
          stopReason,
        });
      };
      void (async () => {
        try {
          for await (const event of inner) {
            if (event.type === "done" || event.type === "error") {
              const terminal = event.type === "done" ? event.message : event.error;
              applyScriptedUsage(terminal, scripted);
              end(terminal.stopReason);
              out.push(event);
              out.end(terminal);
              return;
            }
            out.push(event);
          }
          end("none");
          out.end();
        } catch (error) {
          end("error");
          const message = fauxAssistantMessage("", {
            stopReason: "error",
            errorMessage: error instanceof Error ? error.message : String(error),
          });
          out.push({ type: "error", reason: "error", error: message });
          out.end(message);
        }
      })();
      return out;
    },
  };
}
