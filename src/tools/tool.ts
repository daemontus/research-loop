/**
 * Building tools for the `AgentRuntime`.
 *
 * A tool is a name, a description, a typebox parameter schema (shared with
 * the model's tool declaration) and an `execute` that returns text, or text
 * and an image, for the model. Throwing turns into an error tool result with
 * the thrown message, which is how a correction reaches the model.
 */
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Static, TSchema } from "typebox";

import { withJsonArgRecovery, type PreparerTool } from "./json-args.ts";

/** One block of a tool result: text, or an image by base64. */
export type ToolContent =
  | { type: "text"; text: string }
  | { type: "image"; mimeType: string; data: string };

/** What a tool's `execute` returns. */
export interface ToolResultBody {
  content: ToolContent[];
  details: unknown;
  /** Report a failure without throwing (the model sees an error result). */
  isError?: boolean;
  /** Hint that the run should stop after this tool batch (control tools). */
  terminate?: boolean;
}

/** What a tool's `execute` is told besides its parameters. */
export interface ToolCallContext {
  toolCallId: string;
  signal?: AbortSignal;
}

/** A tool definition before it becomes an `AgentTool`. */
export interface ToolSpec<S extends TSchema> {
  name: string;
  label: string;
  description: string;
  parameters: S;
  execute: (params: Static<S>, context: ToolCallContext) => Promise<ToolResultBody>;
}

/** Text-only result, the common case. */
export function textResult(text: string): ToolResultBody {
  return { content: [{ type: "text", text }], details: {} };
}

/**
 * Turn a tool definition into an `AgentTool`, attaching the ported
 * JSON-string argument recovery (a no-op unless a parameter is an array or an
 * object).
 */
export function defineTool<S extends TSchema>(spec: ToolSpec<S>): AgentTool {
  const tool: AgentTool = {
    name: spec.name,
    label: spec.label,
    description: spec.description,
    parameters: spec.parameters as unknown as object,
    execute: async (toolCallId, params, signal) =>
      spec.execute(params as unknown as Static<S>, {
        toolCallId,
        ...(signal === undefined ? {} : { signal }),
      }),
  };
  return withJsonArgRecovery(tool as unknown as PreparerTool) as unknown as AgentTool;
}
