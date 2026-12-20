/**
 * Recovery for structured tool arguments that arrive as JSON strings.
 *
 * Ported from v1. Some model/server combinations (notably Qwen-style XML tool
 * calls behind an OpenAI-compatible server) send a nested array or object
 * parameter as a string when the model's JSON for it did not parse. The usual
 * culprit on long payloads is a dropped closing bracket at the very end. The
 * schema validator then reports `artifacts.0: must be object`, which tells the
 * model nothing useful, and the model burns turns "testing the encoding".
 *
 * `prepareArguments` runs before validation (pi-agent-core). For every
 * top-level parameter whose schema is an array or object but whose value is a
 * string, we JSON.parse it; if that fails, we try to close unbalanced brackets
 * at the end; if that fails too, we throw an error that says exactly what is
 * wrong so the model can fix it in one retry.
 */

function structuredType(schema: unknown): "array" | "object" | null {
  const type = (schema as { type?: unknown } | null | undefined)?.type;
  return type === "array" || type === "object" ? type : null;
}

/**
 * Close brackets left open at the end of `text`. Returns null when the text
 * is not a plain truncation (mismatched closer, unterminated string, or
 * nothing to close).
 */
export function closeUnbalancedJson(text: string): string | null {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (const ch of text) {
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "[") stack.push("]");
    else if (ch === "{") stack.push("}");
    else if (ch === "]" || ch === "}") {
      if (stack.pop() !== ch) return null;
    }
  }
  if (inString || stack.length === 0) return null;
  return text.trimEnd() + stack.reverse().join("");
}

/** The result of parsing a string that should hold JSON of the given type. */
export type StructuredParse =
  | { ok: true; value: unknown; repaired: boolean }
  | { ok: false; error: string };

/** Parse a string that should hold JSON of the given type. */
export function parseStructuredString(value: string, type: "array" | "object"): StructuredParse {
  const matches = (candidate: unknown): boolean =>
    type === "array"
      ? Array.isArray(candidate)
      : candidate !== null && typeof candidate === "object" && !Array.isArray(candidate);
  const text = value.trim();
  let firstError = "";
  try {
    const parsed: unknown = JSON.parse(text);
    if (matches(parsed)) return { ok: true, value: parsed, repaired: false };
    return { ok: false, error: `it holds JSON of the wrong type (expected ${type})` };
  } catch (error) {
    firstError = error instanceof Error ? error.message : String(error);
  }
  const closed = closeUnbalancedJson(text);
  if (closed !== null) {
    try {
      const parsed: unknown = JSON.parse(closed);
      if (matches(parsed)) return { ok: true, value: parsed, repaired: true };
    } catch {
      // fall through to the original error
    }
  }
  return { ok: false, error: `it is not valid JSON (${firstError})` };
}

/**
 * Build a `prepareArguments` hook for a tool's parameter schema, or null when
 * the tool has no structured top-level parameters.
 */
export function makeJsonArgPreparer(
  parameters: unknown,
  toolName: string,
  log?: (message: string) => void,
): ((args: unknown) => unknown) | null {
  const properties = (parameters as { properties?: Record<string, unknown> } | null | undefined)?.properties ?? {};
  const structured = Object.entries(properties)
    .map(([key, schema]) => [key, structuredType(schema)] as const)
    .filter((entry): entry is readonly [string, "array" | "object"] => entry[1] !== null);
  if (structured.length === 0) return null;
  return (args: unknown): unknown => {
    if (typeof args !== "object" || args === null) return args;
    let next = args as Record<string, unknown>;
    for (const [key, type] of structured) {
      const value = next[key];
      if (typeof value !== "string") continue;
      const result = parseStructuredString(value, type);
      if (!result.ok) {
        throw new Error(
          `Parameter "${key}" of ${toolName} must be a JSON ${type}, but it arrived as a string and ${result.error}. ` +
            `This is an encoding problem in your tool call, not a size limit: resend the same content with "${key}" ` +
            `as a proper ${type} and check that every bracket is closed (especially the final ` +
            `"${type === "array" ? "]" : "}"}").`,
        );
      }
      if (result.repaired) {
        log?.(`[json-args] ${toolName}.${key}: closed unbalanced brackets in a stringified ${type}`);
      }
      if (next === (args as Record<string, unknown>)) next = { ...next };
      next[key] = result.value;
    }
    return next;
  };
}

/** The part of a tool this module needs: a name, a schema and maybe a preparer. */
export interface PreparerTool {
  name: string;
  parameters?: unknown;
  prepareArguments?: (args: unknown) => unknown;
}

/**
 * Attach JSON-string recovery to a tool, unless it already prepares its own
 * arguments or has no structured parameters.
 */
export function withJsonArgRecovery<T extends PreparerTool>(tool: T, log?: (message: string) => void): T {
  if (tool.prepareArguments !== undefined) return tool;
  const prepare = makeJsonArgPreparer(tool.parameters, tool.name, log);
  return prepare === null ? tool : { ...tool, prepareArguments: prepare };
}
