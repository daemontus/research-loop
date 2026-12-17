/**
 * Context compaction for the research-loop agent when it hits a length stop.
 *
 * Compaction rules (applied to AgentMessage[] before restarting the turn loop):
 * 1. Strip tool-result bodies, except the results of the most recent assistant
 *    turn (clipped): those usually have not been seen by the model yet, and
 *    stripping them makes an agent that compacts every turn blind.
 * 2. Strip thinking/reasoning from every session except the previous one
 *    (messages after the last compaction marker, or all messages if none yet).
 * 3. Shrink earlier compaction notes to their marker line.
 * 4. With a size budget, drop the oldest messages (the bootstrap stays) until
 *    the history fits, so repeated compactions actually reduce the prompt.
 * 5. Inject a compaction user message; the original bootstrap stays in history.
 *
 * The full unredacted transcript is kept separately by the caller.
 */

export const COMPACTION_MARKER_PREFIX = "[context compaction ";

export const TOOL_OUTPUT_OMITTED =
  "[tool output omitted during context compaction; re-run the tool if you still need the data]";

export const TOOL_ARGS_OMITTED = "[older tool-call arguments truncated during context compaction]";

export const TOOL_OUTPUT_CLIPPED = "[tool output clipped during context compaction; re-run the tool for the rest]";

export const COMPACTION_NOTE_SHRUNK = "[earlier compaction note shortened]";

export const MESSAGES_DROPPED_PREFIX = "[context compaction removed ";

/** Longest text kept for one recent tool result that survives compaction. */
export const RECENT_TOOL_RESULT_MAX_CHARS = 8000;

/** Maximum length kept for any single string inside older tool-call arguments. */
const MAX_TOOL_ARG_STRING = 500;

function truncateArgValue(value, maxLen) {
  if (typeof value === "string") {
    return value.length > maxLen ? `${value.slice(0, maxLen)}…${TOOL_ARGS_OMITTED}` : value;
  }
  if (Array.isArray(value)) return value.map((v) => truncateArgValue(v, maxLen));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = truncateArgValue(v, maxLen);
    return out;
  }
  return value;
}

/**
 * Truncate long strings inside an assistant message's tool-call arguments.
 * Large `write_file`/`edit_file` bodies are the main driver of context growth
 * and are otherwise never reclaimed by compaction.
 * @param {any} message
 * @param {number} [maxLen]
 */
export function stripAssistantToolArgs(message, maxLen = MAX_TOOL_ARG_STRING) {
  if (!message || message.role !== "assistant") return message;
  const content = Array.isArray(message.content) ? message.content : [];
  let changed = false;
  const mapped = content.map((c) => {
    if (c?.type === "toolCall" && c.arguments && typeof c.arguments === "object") {
      const truncated = truncateArgValue(c.arguments, maxLen);
      if (JSON.stringify(truncated) !== JSON.stringify(c.arguments)) {
        changed = true;
        return { ...c, arguments: truncated };
      }
    }
    return c;
  });
  return changed ? { ...message, content: mapped } : message;
}

/** @param {string | undefined | null} stopReason */
export function isCompactionTrigger(stopReason) {
  const reason = String(stopReason || "").toLowerCase();
  return reason === "length";
}

/** @param {string | undefined | null} stopReason */
export function isProviderErrorStop(stopReason) {
  const reason = String(stopReason || "").toLowerCase();
  return reason === "error" || reason === "aborted";
}

/** @param {import("@earendil-works/pi-ai").Message | { role?: string, content?: unknown }} message */
export function isCompactionMarker(message) {
  if (!message || message.role !== "user") return false;
  const text = userMessageText(message);
  return text.startsWith(COMPACTION_MARKER_PREFIX);
}

/** @param {{ role?: string, content?: unknown }} message */
export function userMessageText(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((c) => c && c.type === "text")
    .map((c) => c.text || "")
    .join("\n");
}

/**
 * Index of the first message belonging to the previous session
 * (after the last compaction marker). If no marker exists, the whole history
 * is the previous session → returns 0.
 *
 * @param {unknown[]} messages
 */
export function previousSessionStartIndex(messages) {
  let lastMarker = -1;
  for (let i = 0; i < messages.length; i++) {
    if (isCompactionMarker(messages[i])) lastMarker = i;
  }
  return lastMarker === -1 ? 0 : lastMarker + 1;
}

/**
 * Strip tool-result bodies; keep toolName / toolCallId / isError.
 * @param {any} message
 */
export function stripToolResultContent(message) {
  if (!message || message.role !== "toolResult") return message;
  return {
    ...message,
    content: [{ type: "text", text: TOOL_OUTPUT_OMITTED }],
  };
}

/**
 * Remove thinking blocks from an assistant message.
 * @param {any} message
 */
export function stripAssistantReasoning(message) {
  if (!message || message.role !== "assistant") return message;
  const content = Array.isArray(message.content) ? message.content : [];
  const filtered = content.filter((c) => c?.type !== "thinking");
  if (filtered.length === content.length) return message;
  return { ...message, content: filtered };
}

/**
 * Ids of the tool calls made by the last assistant message (whose results the
 * model has usually not seen yet when compaction runs).
 * @param {any[]} messages
 */
export function lastTurnToolCallIds(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role !== "assistant") continue;
    const ids = new Set();
    for (const c of Array.isArray(msg.content) ? msg.content : []) {
      if (c?.type === "toolCall" && c.id) ids.add(c.id);
    }
    return ids;
  }
  return new Set();
}

/**
 * Keep a tool result's text (clipped), dropping images.
 * @param {any} message
 * @param {number} [maxChars]
 */
export function clipToolResultContent(message, maxChars = RECENT_TOOL_RESULT_MAX_CHARS) {
  if (!message || message.role !== "toolResult") return message;
  const content = Array.isArray(message.content) ? message.content : [];
  const text = content
    .filter((c) => c?.type === "text")
    .map((c) => c.text || "")
    .join("\n");
  const hadOther = content.some((c) => c?.type !== "text");
  if (!hadOther && text.length <= maxChars) return message;
  let clipped = text.length > maxChars ? `${text.slice(0, maxChars)}\n${TOOL_OUTPUT_CLIPPED}` : text;
  if (hadOther) clipped = `${clipped}${clipped ? "\n" : ""}[non-text tool output omitted during context compaction]`;
  return { ...message, content: [{ type: "text", text: clipped }] };
}

/**
 * Reduce an earlier compaction note to its marker line (its snapshot and
 * partial reasoning are stale once a newer compaction happens).
 * @param {any} message
 */
export function shrinkCompactionNote(message) {
  if (!isCompactionMarker(message)) return message;
  const text = userMessageText(message);
  const firstLine = text.split("\n", 1)[0];
  if (text === firstLine || text === `${firstLine}\n${COMPACTION_NOTE_SHRUNK}`) return message;
  return { ...message, content: [{ type: "text", text: `${firstLine}\n${COMPACTION_NOTE_SHRUNK}` }] };
}

/** Rough serialized size of a message, used for the compaction budget. */
export function messageChars(message) {
  try {
    return JSON.stringify(message)?.length || 0;
  } catch {
    return 0;
  }
}

/**
 * Drop the oldest messages until the history fits `maxChars`. The head (every
 * message before the first assistant reply: injected system context and the
 * bootstrap prompt) and the last assistant turn always stay; the
 * kept tail never starts with an orphaned tool result. A short note says how
 * many messages were removed.
 *
 * @param {any[]} messages
 * @param {number} maxChars
 */
export function trimToCharBudget(messages, maxChars) {
  const list = Array.isArray(messages) ? messages : [];
  if (!(maxChars > 0) || list.length < 3) return list;
  const sizes = list.map(messageChars);
  const total = sizes.reduce((a, b) => a + b, 0);
  if (total <= maxChars) return list;

  let headEnd = list.findIndex((m) => m?.role === "assistant");
  if (headEnd <= 0) return list;
  const headSize = sizes.slice(0, headEnd).reduce((a, b) => a + b, 0);

  // Latest point the kept tail may start at: the last assistant message.
  let latestStart = list.length - 1;
  for (let i = list.length - 1; i >= headEnd; i--) {
    if (list[i]?.role === "assistant") {
      latestStart = i;
      break;
    }
  }
  const noteReserve = 200;
  let budget = maxChars - headSize - noteReserve;
  let start = list.length;
  while (start - 1 >= headEnd && (start > latestStart || budget - sizes[start - 1] >= 0)) {
    start -= 1;
    budget -= sizes[start];
  }
  // Never begin with a tool result whose call was dropped.
  while (start < list.length && list[start]?.role === "toolResult") start += 1;
  if (start <= headEnd) return list;
  const dropped = start - headEnd;
  const note = {
    role: "user",
    content: [
      {
        type: "text",
        text:
          `${MESSAGES_DROPPED_PREFIX}${dropped} older message${dropped === 1 ? "" : "s"} to fit the context window; ` +
          "the goal tree and the workspace hold the durable state]",
      },
    ],
    timestamp: list[start]?.timestamp ?? Date.now(),
  };
  return [...list.slice(0, headEnd), note, ...list.slice(start)];
}

/**
 * Compact conversation for a new session after a length stop.
 *
 * @param {any[]} messages
 * @param {{ maxChars?: number, keepRecentToolResults?: boolean }} [opts]
 * @returns {any[]}
 */
export function compactMessages(messages, opts = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const keepReasoningFrom = previousSessionStartIndex(list);
  const recentIds = opts.keepRecentToolResults === false ? new Set() : lastTurnToolCallIds(list);
  const stripped = list.map((msg, index) => {
    // Tool-call arguments (file bodies, etc.) are truncated for every session:
    // they are the dominant source of unbounded growth and are recoverable from
    // the workspace. Reasoning is only dropped from sessions older than the
    // previous one. Results of the last turn are kept (clipped): the model has
    // not read them yet.
    let next =
      msg?.role === "toolResult" && recentIds.has(msg.toolCallId)
        ? clipToolResultContent(msg)
        : stripToolResultContent(msg);
    next = stripAssistantToolArgs(next);
    next = shrinkCompactionNote(next);
    if (index < keepReasoningFrom) {
      next = stripAssistantReasoning(next);
    }
    return next;
  });
  return trimToCharBudget(stripped, Number(opts.maxChars) || 0);
}

export const TOOL_CALLS_PRUNED = "[tool calls removed when the plan was accepted]";

/**
 * Remove every tool call and tool result except the last call of each tool
 * named in `keep` (and its result). Reasoning and text stay as the record of
 * how the conversation got here. An assistant message left without any
 * content gets a short placeholder so the history stays well-formed.
 *
 * @param {any[]} messages
 * @param {string[]} keep tool names whose last call survives
 */
export function pruneToolCalls(messages, keep = []) {
  const list = Array.isArray(messages) ? messages : [];
  const keepIds = new Set();
  for (const name of keep) {
    for (let i = list.length - 1; i >= 0; i--) {
      const call = (list[i]?.role === "assistant" ? list[i].content || [] : []).find(
        (c) => c?.type === "toolCall" && c.name === name,
      );
      if (call) {
        keepIds.add(call.id);
        break;
      }
    }
  }
  const out = [];
  for (const msg of list) {
    if (msg?.role === "toolResult") {
      if (keepIds.has(msg.toolCallId)) out.push(msg);
      continue;
    }
    if (msg?.role !== "assistant" || !Array.isArray(msg.content)) {
      out.push(msg);
      continue;
    }
    const content = msg.content.filter((c) => c?.type !== "toolCall" || keepIds.has(c.id));
    if (content.length === msg.content.length) {
      out.push(msg);
      continue;
    }
    const hasVisible = content.some((c) => c?.type === "toolCall" || (c?.type === "text" && c.text));
    out.push({ ...msg, content: hasVisible ? content : [...content, { type: "text", text: TOOL_CALLS_PRUNED }] });
  }
  return out;
}

/**
 * @param {object} opts
 * @param {number} opts.compactionIndex 1-based compaction count
 * @param {string} opts.stopReason
 * @param {string} [opts.sandboxSnapshot]
 * @param {string} [opts.partialReasoning]
 */
export function buildCompactionUserMessage({
  compactionIndex,
  stopReason,
  sandboxSnapshot = "",
  partialReasoning = "",
  goalSnapshot = "",
}) {
  const lines = [
    `${COMPACTION_MARKER_PREFIX}${compactionIndex}]`,
    "",
    "Context compaction occurred.",
    "",
    `The previous session stopped because of an output/context limit (stopReason: ${stopReason}).`,
    "Older tool outputs were removed from chat history to free context (results of the",
    "latest tool calls were kept, possibly clipped). Files on disk are unchanged: inspect",
    "the workspace (and list_goals / read_goal) before re-running tools.",
    "Reasoning from sessions older than the previous one was also dropped.",
    "",
    "Continue with your current step; do not restart finished work.",
  ];
  if (goalSnapshot && String(goalSnapshot).trim()) {
    const goals = String(goalSnapshot).trim();
    const clippedGoals = goals.length > 12000 ? `${goals.slice(0, 12000)}\n… (clipped; call list_goals for the rest)` : goals;
    lines.push("", "Goal tree (current, from list_goals):", clippedGoals);
  }
  if (sandboxSnapshot && String(sandboxSnapshot).trim()) {
    lines.push("", "Workspace snapshot:", String(sandboxSnapshot).trim());
  }
  if (partialReasoning && String(partialReasoning).trim()) {
    const clipped = String(partialReasoning).trim().slice(0, 8000);
    lines.push(
      "",
      "Partial reasoning from the interrupted turn (may be incomplete):",
      clipped,
    );
  }
  return lines.join("\n");
}

/**
 * Summarize the workspace for the compaction prompt: a shallow listing of
 * top-level entries (bounded).
 *
 * @param {string} sandbox
 * @param {typeof import("node:fs")} fs
 * @param {typeof import("node:path")} path
 */
export function buildSandboxSnapshot(sandbox, fs, path) {
  const lines = [];

  const entries = [];
  const walk = (dir, base, depth) => {
    if (!fs.existsSync(dir) || depth > 2) return;
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (name === ".git" || name === "node_modules" || name === "__MACOSX") continue;
      const abs = path.join(dir, name);
      let st;
      try {
        st = fs.statSync(abs);
      } catch {
        continue;
      }
      const rel = path.relative(base, abs).replace(/\\/g, "/");
      if (st.isDirectory()) {
        entries.push(`${rel}/`);
        walk(abs, base, depth + 1);
      } else {
        entries.push(rel);
      }
    }
  };
  walk(sandbox, sandbox, 0);
  if (entries.length === 0) {
    lines.push("- workspace: empty");
  } else {
    const shown = entries.slice(0, 60);
    lines.push(`- workspace (${entries.length} entries): ${shown.join(", ")}`);
    if (entries.length > shown.length) {
      lines.push(`  … and ${entries.length - shown.length} more`);
    }
  }
  return lines.join("\n");
}

/**
 * Extract thinking text from the last assistant message (for the compaction note).
 * @param {any[]} messages
 */
export function lastAssistantReasoning(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role !== "assistant") continue;
    const parts = [];
    for (const c of msg.content || []) {
      if (c?.type === "thinking" && c.thinking) parts.push(c.thinking);
    }
    return parts.join("\n");
  }
  return "";
}

/**
 * Last assistant stopReason in a message list.
 * @param {any[]} messages
 */
export function lastAssistantStopReason(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role === "assistant" && msg.stopReason) return msg.stopReason;
  }
  return null;
}

/**
 * Last assistant turn that ended with provider error/aborted.
 * @param {any[]} messages
 * @returns {{ stopReason: string, errorMessage: string | null } | null}
 */
export function lastAssistantErrorDetail(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role !== "assistant") continue;
    if (!isProviderErrorStop(msg.stopReason)) continue;
    return {
      stopReason: String(msg.stopReason),
      errorMessage: msg.errorMessage ? String(msg.errorMessage) : null,
    };
  }
  return null;
}

/**
 * @param {Array<{ turn?: number, stopReason?: string, errorMessage?: string | null }>} providerErrors
 * @param {{ stopReason?: string, errorMessage?: string | null, turn?: number } | null} [latest]
 */
export function formatProviderErrorSummary(providerErrors, latest = null) {
  const entries = Array.isArray(providerErrors) ? providerErrors : [];
  let last = latest || (entries.length ? entries[entries.length - 1] : null);
  if (entries.length) {
    const withMessage = [...entries].reverse().find((e) => e?.errorMessage);
    if (withMessage) last = withMessage;
  }
  if (!last) return null;
  const detail = last.errorMessage || last.stopReason || "unknown";
  const turn = last.turn != null ? ` at turn ${last.turn}` : "";
  if (entries.length > 1) {
    return `provider errors (${entries.length} turns); last${turn}: ${detail}`;
  }
  return `provider ${last.stopReason || "error"}${turn}: ${detail}`;
}

/**
 * @param {string | null | undefined} baseError
 * @param {string | null | undefined} providerSummary
 */
export function combineRunErrors(baseError, providerSummary) {
  const base = String(baseError || "").trim();
  const provider = String(providerSummary || "").trim();
  if (base && provider) return `${base}; ${provider}`;
  return base || provider || null;
}
