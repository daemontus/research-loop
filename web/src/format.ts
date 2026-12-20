/**
 * Turning what the API returns into what the Dashboard shows.
 */
import type { TranscriptEntry } from "./api.ts";

/** `awaiting_final_approval` reads as "awaiting final approval". */
export function statusLabel(status: string): string {
  return status.replace(/_/g, " ");
}

/** The statuses a Session never leaves: it is over. */
export function isTerminalStatus(status: string): boolean {
  return status === "completed" || status === "failed" || status === "aborted";
}

/** A short local time for an ISO timestamp. */
export function timeLabel(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleTimeString();
}

/** One block of a message's content. */
interface Block {
  type?: unknown;
  text?: unknown;
  thinking?: unknown;
  name?: unknown;
  arguments?: unknown;
  mimeType?: unknown;
}

function blocksOf(content: unknown): Block[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? (content as Block[]) : [];
}

/** What one transcript entry holds, in the shape the page renders. */
export interface MessageView {
  /** Text the message carries: the prompt, the Agent's words, or a tool's output. */
  text: string;
  /** Thinking blocks, when the model sent any. */
  thinking: string;
  /** Tool calls of an assistant turn, with their arguments pretty-printed. */
  toolCalls: Array<{ name: string; arguments: string }>;
  /** A tool result: which tool, and whether it failed. */
  tool?: { name: string; isError: boolean };
  /** How many image blocks the message carries. */
  images: number;
}

/** Read the pi-ai message object inside a transcript entry, defensively. */
export function readMessage(entry: TranscriptEntry): MessageView {
  const message = (typeof entry.message === "object" && entry.message !== null ? entry.message : {}) as {
    content?: unknown;
    toolName?: unknown;
    isError?: unknown;
  };
  const blocks = blocksOf(message.content);
  const view: MessageView = { text: "", thinking: "", toolCalls: [], images: 0 };
  const texts: string[] = [];
  for (const block of blocks) {
    if (block.type === "text" && typeof block.text === "string") texts.push(block.text);
    else if (block.type === "thinking" && typeof block.thinking === "string") view.thinking += block.thinking;
    else if (block.type === "toolCall" && typeof block.name === "string") {
      let args: string;
      try {
        args = JSON.stringify(block.arguments ?? {}, null, 2);
      } catch {
        args = String(block.arguments);
      }
      view.toolCalls.push({ name: block.name, arguments: args });
    } else if (block.type === "image") view.images += 1;
  }
  view.text = texts.join("\n");
  if (entry.role === "toolResult") {
    view.tool = { name: typeof message.toolName === "string" ? message.toolName : "tool", isError: message.isError === true };
  }
  return view;
}
