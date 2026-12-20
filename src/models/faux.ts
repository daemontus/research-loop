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
 * `stopReason` and `errorMessage`. A turn with tool calls stops as `toolUse`
 * unless it says otherwise. When a Slot's turns run out, the faux provider
 * answers with an error turn ("No more faux responses queued"), so a script
 * that does not match the Workflow fails the Session with a clear message.
 */
import fs from "node:fs";

import { fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import type { AssistantMessage, FauxResponseStep, JsonObject } from "@earendil-works/pi-ai";

import { FactoryError } from "../errors.ts";
import type { ResolvedModel } from "../runtime/types.ts";

/** Name of the environment variable that holds the path of the turn script. */
export const FAUX_SCRIPT_ENV = "PAT_A_MAT_FAUX_SCRIPT";

/** The provider name of the faux provider. */
export const FAUX_PROVIDER = "faux";

/** One scripted tool call. */
export interface FauxToolCall {
  name: string;
  arguments?: Record<string, unknown>;
  id?: string;
}

/** One scripted turn: what the faux model answers one request with. */
export interface FauxTurn {
  text?: string;
  thinking?: string;
  toolCalls?: FauxToolCall[];
  stopReason?: string;
  errorMessage?: string;
}

/** A script of turns, one list per Slot name. */
export interface FauxScript {
  agents: Record<string, FauxTurn[]>;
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
    if (content.length === 0) content.push(fauxText(""));
    const stopReason = (turn.stopReason ?? ((turn.toolCalls?.length ?? 0) > 0 ? "toolUse" : "stop")) as
      AssistantMessage["stopReason"];
    return fauxAssistantMessage(content, {
      stopReason,
      ...(turn.errorMessage === undefined ? {} : { errorMessage: turn.errorMessage }),
    });
  });
}

/**
 * Resolve a `faux/<id>` model string for one Slot: its own faux provider, its
 * own list of scripted turns, consumed in order by that Agent's requests.
 */
export function resolveFauxModel(
  spec: string,
  options: { slot: string; modelId: string; env: NodeJS.ProcessEnv },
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
  const turns = script.agents[options.slot];
  if (turns === undefined) {
    const known = Object.keys(script.agents).join(", ") || "(none)";
    throw new FactoryError(
      400,
      "faux_script_invalid",
      `the faux script ${file} has no turns for Slot "${options.slot}" (it has: ${known})`,
    );
  }
  const faux = fauxProvider({ provider: FAUX_PROVIDER, models: [{ id: options.modelId }] });
  faux.setResponses(fauxTurnsToResponses(turns));
  const model = faux.getModel(options.modelId);
  if (model === undefined) throw new Error(`the faux provider did not create model ${options.modelId}`);
  return {
    spec,
    provider: FAUX_PROVIDER,
    modelId: options.modelId,
    model,
    streamSimple: (requested, context, streamOptions) =>
      faux.provider.streamSimple(requested, context, streamOptions),
  };
}
