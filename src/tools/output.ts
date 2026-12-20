/**
 * Shaping tool output so a model can read it: capped, with the middle cut out
 * of very long output (the start shows what ran, the end is where errors and
 * summaries usually are).
 */

/** Most characters one tool result may carry. */
export const MAX_TOOL_OUTPUT = 40000;
/** Lines `read_file` returns when the Agent does not say. */
export const DEFAULT_READ_LINES = 2000;
/** Longer lines are shortened in read output (minified JS, CSV blobs, ...). */
export const MAX_READ_LINE_CHARS = 2000;

/** Shorten long output by cutting the middle. */
export function truncateMiddle(text: string, max: number = MAX_TOOL_OUTPUT): string {
  const value = String(text ?? "");
  if (value.length <= max) return value;
  const head = Math.floor(max * 0.3);
  const tail = max - head;
  const omitted = value.length - head - tail;
  return `${value.slice(0, head)}\n[... ${omitted} characters omitted ...]\n${value.slice(value.length - tail)}`;
}

/** Lines of a text file with their 1-based numbers, as `read_file` shows them. */
export interface ReadRange {
  text: string;
  /** The last line included, when the read was cut short. */
  lastLine: number;
  total: number;
}

/** Read a range of lines from text, numbered like `cat -n`. Ported from v1. */
export function formatLineRange(
  display: string,
  content: string,
  options: { offset?: number; limit?: number; maxChars?: number },
): ReadRange {
  const maxChars = options.maxChars ?? MAX_TOOL_OUTPUT;
  const lines = content.split("\n");
  // A trailing newline does not start another line.
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  const total = lines.length;
  if (content === "") return { text: "(empty file)", lastLine: 0, total: 0 };

  const start = Math.max(1, Math.floor(Number(options.offset) || 1));
  const count = Math.max(1, Math.floor(Number(options.limit) || DEFAULT_READ_LINES));
  if (start > total) {
    return {
      text: `[${display} has ${total} line${total === 1 ? "" : "s"}; offset ${start} is past the end]`,
      lastLine: total,
      total,
    };
  }
  const end = Math.min(total, start + count - 1);
  const width = String(end).length;
  const out: string[] = [];
  let used = 0;
  let last = start - 1;
  for (let number = start; number <= end; number += 1) {
    let line = (lines[number - 1] ?? "").replace(/\r$/, "");
    if (line.length > MAX_READ_LINE_CHARS) {
      line = `${line.slice(0, MAX_READ_LINE_CHARS)}… [line truncated; ${line.length} chars]`;
    }
    const row = `${String(number).padStart(width)}\t${line}`;
    // Always show at least one line; otherwise stay within the budget.
    if (out.length > 0 && used + row.length + 1 > maxChars) break;
    out.push(row);
    used += row.length + 1;
    last = number;
  }
  if (start === 1 && last === total) return { text: out.join("\n"), lastLine: last, total };
  const more = last < total ? `; continue with offset=${last + 1}` : "";
  out.push(`[lines ${start}-${last} of ${total}${more}]`);
  return { text: out.join("\n"), lastLine: last, total };
}
