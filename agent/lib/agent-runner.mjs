/**
 * AgentSession: a long-lived pi-agent-core Agent plus the retry/compaction
 * driver and the handoff protocol.
 *
 * One session spans the whole run for a single role. Between phases the Agent
 * is NOT recreated, so workspace state and (importantly) conversation
 * continuity persist. A new user prompt is appended on each inbound handoff.
 */
import { Agent } from "@earendil-works/pi-agent-core";

import {
  canContinueFromMessages,
  shouldRetryAbortedTurn,
  shouldRetryContextOverflow,
  shouldRetryRateLimitTurn,
  shouldRetryTransientProviderTurn,
  trimToLastConsistentMessages,
} from "./abort-retry.mjs";
import {
  buildCompactionUserMessage,
  buildSandboxSnapshot,
  compactMessages,
  messageChars,
  pruneToolCalls,
  isCompactionTrigger,
  lastAssistantErrorDetail,
  lastAssistantReasoning,
  lastAssistantStopReason,
} from "./context-compaction.mjs";
import { hasUnlimitedMaxTokens, stripMaxTokensOnPayload } from "./model-providers.mjs";
import { PauseGate } from "./pause.mjs";
import fs from "node:fs";
import path from "node:path";
import { providerRequestHeaders } from "./client-identity.mjs";
import { streamAgentEvent } from "./partial-stream.mjs";

const DEFAULT_MAX_ABORT_RETRIES = 5;
// Provider outages (5xx, dropped connections, 429, gateway errors) are retried
// with exponential backoff until a time budget runs out, rather than a fixed
// number of attempts: base * 2^n, capped per wait, with +-20% jitter. The
// budget restarts after any successful model turn.
const DEFAULT_RETRY_BUDGET_MS = 8 * 60 * 60 * 1000;
const DEFAULT_RETRY_MAX_DELAY_MS = 15 * 60 * 1000;
const DEFAULT_RATE_LIMIT_BACKOFF_MS = 30000;
const DEFAULT_PROVIDER_ERROR_BACKOFF_MS = 5000;
const RETRY_JITTER = 0.2;

/** Compact human duration, e.g. "8m 32s" / "1h 5m". */
export function formatWait(ms) {
  const sec = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${s}s`;
  return `${s}s`;
}

/**
 * Delay before retry number `attempt` (0-based): base * 2^attempt, capped at
 * `maxDelayMs`, with symmetric jitter (`random` returns [0, 1)).
 */
export function backoffDelay(attempt, { baseMs, maxDelayMs, jitter = RETRY_JITTER, random = Math.random }) {
  if (!(baseMs > 0)) return 0;
  const raw = Math.min(maxDelayMs, baseMs * 2 ** Math.min(attempt, 30));
  return Math.max(0, Math.round(raw * (1 + jitter * (2 * random() - 1))));
}

/** Seconds from a "retry after N" hint in a provider error, if any. */
export function retryAfterMs(text) {
  const m = /retry[-_ ]?after["':\s]+(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds)?/i.exec(String(text || ""));
  if (!m) return 0;
  const n = Number(m[1]);
  return m[2] === "ms" ? n : n * 1000;
}

/** Collect text blocks from the last assistant message. */
function lastAssistantText(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role !== "assistant") continue;
    const parts = (msg.content || [])
      .filter((c) => c?.type === "text" && c.text)
      .map((c) => c.text);
    return parts.join("\n").trim();
  }
  return "";
}

/**
 * @param {object} opts
 * @param {"researcher"|"advisor"} opts.role
 * @param {import("@earendil-works/pi-ai").Model<any>} opts.model
 * @param {import("@earendil-works/pi-ai").Models} opts.models
 * @param {string} opts.systemPrompt
 * @param {Array<object>} opts.tools
 * @param {string} opts.sandbox
 * @param {object} opts.transcript createTranscriptWriter() instance
 * @param {string} [opts.thinkingLevel]
 * @param {number} [opts.maxTurnsPerPhase]
 * @param {number} [opts.abortTimeoutMs]
 * @param {PauseGate} [opts.pauseGate] the run's pause state (shared by every
 *   session of the process); timers and budgets run on its paused-aware clock
 */
function newPhaseRetries() {
  return { abort: 0, rateLimit: 0, contextOverflow: 0, providerError: 0, proximity: 0 };
}

export class AgentSession {
  constructor(opts) {
    this.role = opts.role;
    this.model = opts.model;
    this.models = opts.models;
    this.systemPrompt = opts.systemPrompt;
    this.tools = opts.tools;
    this.sandbox = opts.sandbox;
    this.transcript = opts.transcript;
    // Optional live display of in-progress output (see partial-stream.mjs).
    this.partialStreamer = opts.partialStreamer || null;
    // Provider-facing session id (e.g. OpenCode's x-opencode-session).
    this.clientSessionId = opts.clientSessionId || null;
    this.thinkingLevel = opts.thinkingLevel || "off";
    // 0 = unlimited turns per phase.
    this.maxTurnsPerPhase = opts.maxTurnsPerPhase ?? 1000;
    // 0 = no per-attempt abort (run may continue indefinitely; monitor via UI).
    this.abortTimeoutMs = opts.abortTimeoutMs ?? 0;
    this.maxAbortRetries = opts.maxAbortRetries ?? DEFAULT_MAX_ABORT_RETRIES;
    // Optional hard caps on outage retries per phase (default: time budget only).
    this.maxRateLimitRetries = opts.maxRateLimitRetries ?? Infinity;
    this.rateLimitBackoffMs = opts.rateLimitBackoffMs ?? DEFAULT_RATE_LIMIT_BACKOFF_MS;
    // Total time to keep retrying one outage (0 = do not retry outages).
    this.retryBudgetMs = opts.retryBudgetMs ?? DEFAULT_RETRY_BUDGET_MS;
    this.retryMaxDelayMs = opts.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS;
    this.random = opts.random ?? Math.random;
    // While the run is paused no model request starts (see makeAgent), an
    // in-flight one is interrupted and retried after resume, and the timers
    // below are measured on this clock, which stands still while paused.
    this.pauseGate = opts.pauseGate || new PauseGate();
    // Set when a pause interrupted the in-flight request (recovered without
    // counting against any retry cap).
    this.pauseInterrupted = false;
    // The current outage: when it started (wall time, for display; `activeSince`
    // on the pause clock, for the budget) and how many retries it has had.
    // Cleared by any successful model turn.
    this.outage = null;
    // Set when history was compacted because of a context-overflow error; if
    // the (now much smaller) request is rejected the same way, the "overflow"
    // was really the provider failing, so it is retried with backoff instead.
    this.overflowCompacted = false;
    this.maxContextOverflowRetries = opts.maxContextOverflowRetries ?? 3;
    // Safety cap on proximity-triggered compactions within a run, so a prompt
    // that cannot be shrunk enough does not compact forever.
    this.maxProximityCompactions = opts.maxProximityCompactions ?? 20;
    // Compactions in a row that did not bring the prompt back under the
    // threshold; each one compacts to a smaller budget, and after this many
    // the phase stops with an error instead of compacting forever.
    this.maxCompactionsWithoutProgress = opts.maxCompactionsWithoutProgress ?? 3;
    this.compactionsWithoutProgress = 0;
    this.compactionFailure = null;
    // Optional async () => string with the current goal tree, put into the
    // compaction note so the agent does not depend on re-reading it.
    this.goalSnapshot = typeof opts.goalSnapshot === "function" ? opts.goalSnapshot : null;
    // pi-ai's own quick retries inside each attempt; kept low so they do not
    // multiply with the outage backoff below.
    this.maxProviderRetries = opts.maxProviderRetries ?? 2;
    this.maxRetryDelayMs = opts.maxRetryDelayMs ?? 60000;
    // Transient provider/transport errors (e.g. "terminated") recovered by
    // trimming the failed turn and continuing from the last consistent point.
    this.maxProviderErrorRetries = opts.maxProviderErrorRetries ?? Infinity;
    this.providerErrorBackoffMs =
      opts.providerErrorBackoffMs ?? DEFAULT_PROVIDER_ERROR_BACKOFF_MS;
    // 0 = no hard per-phase wall clock.
    this.phaseTimeoutMs = opts.phaseTimeoutMs ?? 0;
    // Per-attempt window: each aborted attempt is retried with a fresh window
    // (bounded by phaseTimeoutMs and maxAbortRetries).
    this.abortTimer = null;
    this.phaseStart = 0;
    // Effective per-model limits (used for proactive compaction / clamping).
    this.contextWindow = Number(opts.model?.contextWindow) || 0;
    this.maxOutputTokens = Number(opts.model?.maxTokens) || 0;
    this.lastInputTokens = 0;
    // Serialized size of the history the last reported prompt was built from,
    // used to turn a token budget into a character budget.
    this.lastPromptChars = 0;

    this.totalTurns = 0;
    this.phaseTurns = 0;
    this.compacted = 0;
    this.lengthStops = 0;
    this.abortRetries = 0;
    this.rateLimitRetries = 0;
    this.contextOverflowRetries = 0;
    this.providerErrorRetries = 0;
    this.proximityCompactions = 0;
    // Retry/compaction caps apply per phase; the totals above are for stats.
    this.phaseRetries = newPhaseRetries();
    this.agentWarnings = [];
    this.tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };

    /** @type {{ pendingHandoff: { kind: string, goalId: string|null, payload: object }|null }} */
    this.controlState = opts.controlState || { pendingHandoff: null };

    this.agent = null;
    // Messages injected into the running conversation (see steer()) that the
    // agent loop has not consumed yet; re-queued when the Agent is recreated.
    this.pendingSteer = [];
    this.running = false;
  }

  makeAgent() {
    const session = this;
    const agent = new Agent({
      initialState: {
        systemPrompt: this.systemPrompt,
        model: this.model,
        thinkingLevel: this.thinkingLevel,
        tools: this.tools,
      },
      streamFn: async (model, context, options) => {
        // Safe point for a pause: no model request starts while paused.
        const gate = session.pauseGate;
        const outer = options?.signal;
        if (gate.paused && !outer?.aborted) {
          session.transcript.write("system", { content: "paused: waiting for the run to be resumed before the next model request" });
          await gate.waitUntilResumed(outer);
          if (!outer?.aborted) session.transcript.write("system", { content: "resumed: continuing" });
        }
        // Inject a provider-level retry policy (pi-ai defaults to maxRetries=0,
        // which makes transient 5xx/408/network errors fatal). Callers can
        // still override per call.
        const merged = { ...options };
        if (merged.maxRetries === undefined) merged.maxRetries = session.maxProviderRetries;
        if (merged.maxRetryDelayMs === undefined) merged.maxRetryDelayMs = session.maxRetryDelayMs;
        // With an "unlimited" model, pi-ai would force max_tokens=1 when the
        // context window is unknown; drop the cap so the provider decides.
        if (hasUnlimitedMaxTokens(model)) {
          merged.onPayload = stripMaxTokensOnPayload(merged.onPayload);
        }
        // Provider-required identification (OpenCode session/client headers).
        const extraHeaders = providerRequestHeaders(model, session.clientSessionId);
        if (Object.keys(extraHeaders).length) {
          merged.headers = { ...extraHeaders, ...merged.headers };
        }
        // Own signal, so a pause can interrupt just this request (tools that
        // are running are left alone); the agent's own aborts still apply.
        const ac = new AbortController();
        const forward = () => ac.abort(outer.reason);
        if (outer?.aborted) ac.abort(outer.reason);
        else outer?.addEventListener("abort", forward, { once: true });
        const release = gate.beginRequest(() => {
          session.pauseInterrupted = true;
          ac.abort(new Error("paused"));
        });
        const done = () => {
          release();
          outer?.removeEventListener("abort", forward);
        };
        merged.signal = ac.signal;
        let stream;
        try {
          stream = session.models.streamSimple(model, context, merged);
        } catch (e) {
          done();
          throw e;
        }
        if (typeof stream?.result === "function") Promise.resolve(stream.result()).then(done, done);
        else done();
        return stream;
      },
      toolExecution: "sequential",
      // pi-agent-core >= 1.x: `finishTurn` replaces `shouldStopAfterTurn`;
      // returning { action: "end" } stops the run after this turn.
      finishTurn: (turn) => {
        const end = { action: "end" };
        if (session.controlState.pendingHandoff) return end;
        const stop =
          turn?.message?.stopReason ?? lastAssistantStopReason(session.agent?.state?.messages || []);
        if (isCompactionTrigger(stop) || String(stop).toLowerCase() === "aborted") return end;
        // Stop mid-phase when the prompt approaches the context window, so the
        // runner can compact before the next request instead of letting the
        // provider reject it.
        if (session.#shouldStopToCompact()) return end;
        if (session.maxTurnsPerPhase > 0 && session.phaseTurns >= session.maxTurnsPerPhase) {
          return end;
        }
        return undefined;
      },
    });
    for (const message of this.pendingSteer) agent.steer(message);
    return agent;
  }

  /**
   * Inject a user message into the conversation without starting a phase:
   * it is added after the current model turn of a running phase, or at the
   * start of the next phase if none is running (the agent loop drains its
   * steering queue at both points, and stopping after a control tool leaves
   * the queue intact).
   */
  steer(text) {
    const message = { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
    this.pendingSteer.push(message);
    this.agent?.steer(message);
  }

  isRunning() {
    return this.running;
  }

  wire(agent) {
    const session = this;
    agent.subscribe((event) => {
      streamAgentEvent(session.partialStreamer, event);
      if (event.type === "turn_start") {
        session.phaseTurns += 1;
        session.totalTurns += 1;
      }
      if (event.type === "message_end") {
        const steered = session.pendingSteer.indexOf(event.message);
        if (steered !== -1) session.pendingSteer.splice(steered, 1);
        session.transcript.writeMessage(event.message);
        const msg = event.message;
        if (msg?.role === "assistant" && String(msg.stopReason || "").toLowerCase() !== "error") {
          if (session.outage) {
            session.transcript.write("system", {
              content: `provider-recovered: after ${session.outage.attempts} retries over ${formatWait(Date.now() - session.outage.since)}`,
            });
          }
          session.outage = null;
          if (String(msg.stopReason || "").toLowerCase() !== "aborted") session.overflowCompacted = false;
        }
        if (msg?.role === "assistant" && msg.usage) {
          session.tokens.input += msg.usage.input || 0;
          session.tokens.output += msg.usage.output || 0;
          session.tokens.cacheRead += msg.usage.cacheRead || 0;
          session.tokens.cacheWrite += msg.usage.cacheWrite || 0;
          session.tokens.reasoning += msg.usage.reasoning || 0;
          // The effective prompt size is the full prompt: uncached input plus
          // the cached read/write portions (pi-ai defines prompt_tokens this
          // way). Using only `input` undercounts badly when prompt caching is
          // active (e.g. `input` is a tiny delta while `cacheRead` holds the
          // bulk of the prompt), which stops proactive compaction from firing.
          const promptTokens =
            (msg.usage.input || 0) +
            (msg.usage.cacheRead || 0) +
            (msg.usage.cacheWrite || 0);
          if (promptTokens > 0) {
            session.lastInputTokens = promptTokens;
            const history = session.agent?.state?.messages || [];
            session.lastPromptChars = history
              .filter((m) => m !== msg)
              .reduce((n, m) => n + messageChars(m), 0);
            if (!session.#shouldStopToCompact()) session.compactionsWithoutProgress = 0;
          }
        }
        if (isCompactionTrigger(msg?.stopReason)) session.lengthStops += 1;
      }
    });
  }

  async start() {
    this.agent = this.makeAgent();
    this.wire(this.agent);
  }

  // Phase budget and per-attempt abort timer run on the pause clock: paused
  // time does not count.
  #phaseBudgetExceeded() {
    return (
      this.phaseTimeoutMs > 0 &&
      this.phaseStart > 0 &&
      this.pauseGate.activeNow() - this.phaseStart > this.phaseTimeoutMs
    );
  }

  #armPhaseTimer() {
    this.#clearPhaseTimer();
    if (!(this.abortTimeoutMs > 0)) return;
    this.abortTimer = this.pauseGate.timeout(() => {
      this.abortTimer = null;
      try {
        this.agent.abort();
      } catch {
        // ignore
      }
    }, this.abortTimeoutMs);
  }

  #clearPhaseTimer() {
    if (this.abortTimer) {
      this.abortTimer.clear();
      this.abortTimer = null;
    }
  }

  /**
   * A pause interrupted the in-flight model request: drop the unfinished turn
   * and continue from the last consistent point. The continued request waits
   * in streamFn until the run is resumed. Not counted against any retry cap.
   */
  async #maybeRetryAfterPause(caughtError = null) {
    if (!this.pauseInterrupted) return false;
    this.pauseInterrupted = false;
    const msgs = this.agent?.state?.messages || [];
    if (!shouldRetryAbortedTurn(msgs, caughtError)) return false;
    try {
      await this.agent.waitForIdle();
    } catch {
      // ignore
    }
    const trimmed = trimToLastConsistentMessages(this.agent.state.messages);
    if (!canContinueFromMessages(trimmed)) {
      this.agentWarnings.push("pause retry skipped: no consistent continue point");
      return false;
    }
    this.transcript.write("system", {
      content: `paused: the in-flight model request was interrupted at turn ${this.totalTurns}; it is repeated after resume`,
    });
    await this.#continueFromTrimmed(trimmed);
    return true;
  }

  async #maybeRetryAbort(caughtError = null) {
    const msgs = this.agent?.state?.messages || [];
    if (!shouldRetryAbortedTurn(msgs, caughtError)) return false;
    if (this.#phaseBudgetExceeded()) {
      this.agentWarnings.push("phase budget exceeded; skipping abort retry");
      return false;
    }
    if (this.maxTurnsPerPhase > 0 && this.phaseTurns >= this.maxTurnsPerPhase) return false;
    if (this.phaseRetries.abort >= this.maxAbortRetries) {
      this.agentWarnings.push(`abort retry cap (${this.maxAbortRetries})`);
      return false;
    }
    try {
      await this.agent.waitForIdle();
    } catch {
      // ignore
    }
    const trimmed = trimToLastConsistentMessages(this.agent.state.messages);
    if (!canContinueFromMessages(trimmed)) {
      this.agentWarnings.push("abort retry skipped: no consistent continue point");
      return false;
    }
    this.abortRetries += 1;
    this.phaseRetries.abort += 1;
    const warning = `abort-retry:${this.abortRetries} at turn ${this.totalTurns}`;
    this.agentWarnings.push(warning);
    this.transcript.write("system", { content: warning });
    await this.#continueFromTrimmed(trimmed);
    return true;
  }

  async #maybeRetryRateLimit(caughtError = null) {
    const msgs = this.agent?.state?.messages || [];
    if (!shouldRetryRateLimitTurn(msgs, caughtError)) return false;
    if (this.phaseRetries.rateLimit >= this.maxRateLimitRetries) {
      this.agentWarnings.push(`rate-limit retry cap (${this.maxRateLimitRetries})`);
      return false;
    }
    const detail =
      lastAssistantErrorDetail(msgs)?.errorMessage || (caughtError ? String(caughtError) : "HTTP 429");
    const ok = await this.#retryOutage({
      label: "rate-limit-retry",
      what: "rate limited (HTTP 429)",
      detail,
      baseMs: this.rateLimitBackoffMs,
      minDelayMs: retryAfterMs(detail),
    });
    if (!ok) return false;
    this.rateLimitRetries += 1;
    this.phaseRetries.rateLimit += 1;
    return true;
  }

  /**
   * Wait out a provider outage with exponential backoff and continue from the
   * last consistent point. Returns false (giving up) once the outage has
   * lasted longer than the retry budget, or when retrying is not possible.
   * The transcript note carries `retryAt` so the WebUI can show the wait.
   */
  async #retryOutage({ label, what, detail, baseMs, minDelayMs = 0 }) {
    if (this.#phaseBudgetExceeded()) {
      this.agentWarnings.push(`phase budget exceeded; skipping ${label}`);
      return false;
    }
    if (this.maxTurnsPerPhase > 0 && this.phaseTurns >= this.maxTurnsPerPhase) return false;
    if (!(this.retryBudgetMs > 0)) return false;
    // The budget is measured on the pause clock, so a pause (e.g. to restart
    // the provider) does not spend it.
    const now = this.pauseGate.activeNow();
    if (!this.outage) this.outage = { since: Date.now(), activeSince: now, attempts: 0 };
    const elapsed = now - this.outage.activeSince;
    const left = this.retryBudgetMs - elapsed;
    if (left <= 0) {
      const warning =
        `${label}: giving up after ${this.outage.attempts} retries over ${formatWait(elapsed)} ` +
        `(retry budget ${formatWait(this.retryBudgetMs)}): ${what}`;
      this.agentWarnings.push(warning);
      this.transcript.write("system", { content: warning });
      return false;
    }
    try {
      await this.agent.waitForIdle();
    } catch {
      // ignore
    }
    const trimmed = trimToLastConsistentMessages(this.agent.state.messages);
    if (!canContinueFromMessages(trimmed)) {
      this.agentWarnings.push(`${label} skipped: no consistent continue point`);
      return false;
    }
    const delay = Math.min(
      left,
      Math.max(
        minDelayMs,
        backoffDelay(this.outage.attempts, {
          baseMs,
          maxDelayMs: this.retryMaxDelayMs,
          random: this.random,
        }),
      ),
    );
    this.outage.attempts += 1;
    const retryAt = Date.now() + delay;
    const warning =
      `${label}:${this.outage.attempts} ${what} at turn ${this.totalTurns}` +
      (detail ? ` (${String(detail).slice(0, 300)})` : "") +
      `; next attempt in ${formatWait(delay)}, ${formatWait(left - delay)} of retry budget left`;
    this.agentWarnings.push(warning);
    this.transcript.write("system", { content: warning, retryAt, outageSince: this.outage.since });
    if (delay > 0) await this.pauseGate.sleep(delay);
    await this.#continueFromTrimmed(trimmed);
    return true;
  }

  async #continueFromTrimmed(trimmed) {
    const continueFrom = async (target) => {
      target.state.messages = trimmed;
      await target.continue();
    };
    try {
      await continueFrom(this.agent);
    } catch {
      this.agent = this.makeAgent();
      this.wire(this.agent);
      await continueFrom(this.agent);
    }
    // Fresh per-attempt window for the continued work.
    this.#armPhaseTimer();
  }

  /** Replace the agent with a fresh one holding compacted history (no prompt). */
  #compactAgentHistory(messages) {
    const compacted = compactMessages(messages, { maxChars: this.#compactionCharBudget() });
    this.compacted += 1;
    this.compactionsWithoutProgress += 1;
    this.agent = this.makeAgent();
    this.wire(this.agent);
    this.agent.state.messages = compacted;
    this.lastInputTokens = 0;
    return true;
  }

  /**
   * The provider rejected a request because input + max output exceeded the
   * context window (common when a model's real window is larger/smaller than
   * configured). Trim the failed turn, compact, and continue.
   */
  async #maybeRetryContextOverflow(caughtError = null) {
    const msgs = this.agent?.state?.messages || [];
    if (!shouldRetryContextOverflow(msgs, caughtError)) return false;
    if (this.overflowCompacted) {
      // Rejected as too large again although history was just compacted: the
      // error was most likely the provider failing (gateways word outages this
      // way too), so wait it out instead of compacting again.
      const detail =
        lastAssistantErrorDetail(msgs)?.errorMessage || (caughtError ? String(caughtError) : "");
      const ok = await this.#retryOutage({
        label: "provider-error-retry",
        what: "request rejected as too large again right after compaction; treating it as a provider failure",
        detail,
        baseMs: this.providerErrorBackoffMs,
      });
      if (ok) this.providerErrorRetries += 1;
      return ok;
    }
    if (this.#phaseBudgetExceeded()) {
      this.agentWarnings.push("phase budget exceeded; skipping context-overflow retry");
      return false;
    }
    if (this.phaseRetries.contextOverflow >= this.maxContextOverflowRetries) {
      this.agentWarnings.push(`context-overflow retry cap (${this.maxContextOverflowRetries})`);
      return false;
    }
    try {
      await this.agent.waitForIdle();
    } catch {
      // ignore
    }
    const trimmed = trimToLastConsistentMessages(msgs);
    if (!canContinueFromMessages(trimmed)) {
      this.agentWarnings.push("context-overflow retry skipped: no consistent continue point");
      return false;
    }
    this.contextOverflowRetries += 1;
    this.phaseRetries.contextOverflow += 1;
    const warning =
      `context-overflow-retry:${this.contextOverflowRetries} at turn ${this.totalTurns}; ` +
      "compacting history";
    this.agentWarnings.push(warning);
    this.transcript.write("system", { content: warning });
    this.#compactAgentHistory(trimmed);
    this.overflowCompacted = true;
    await this.agent.continue();
    this.#armPhaseTimer();
    return true;
  }

  /**
   * The provider failed in any way other than a rate limit, context overflow
   * or abort (5xx, dropped stream such as undici "terminated", gateway errors,
   * "KV pool exhausted" while the GPUs are busy, ...). Trim the failed turn and
   * continue from the last consistent point after an exponential backoff,
   * until the outage outlasts the retry budget.
   */
  async #maybeRetryProviderError(caughtError = null) {
    const msgs = this.agent?.state?.messages || [];
    if (!shouldRetryTransientProviderTurn(msgs, caughtError)) return false;
    if (this.phaseRetries.providerError >= this.maxProviderErrorRetries) {
      this.agentWarnings.push(`provider-error retry cap (${this.maxProviderErrorRetries})`);
      return false;
    }
    const detail =
      lastAssistantErrorDetail(msgs)?.errorMessage || (caughtError ? String(caughtError) : "unknown");
    const ok = await this.#retryOutage({
      label: "provider-error-retry",
      what: "provider failure",
      detail,
      baseMs: this.providerErrorBackoffMs,
      minDelayMs: retryAfterMs(detail),
    });
    if (!ok) return false;
    this.providerErrorRetries += 1;
    this.phaseRetries.providerError += 1;
    return true;
  }

  /**
   * Output-token headroom reserved for the next request when compacting.
   * Capped at a quarter of the window: a configured `maxTokens` close to (or
   * above) the context window would otherwise make every prompt look "near
   * the limit" and compact after every turn. pi-ai clamps the requested
   * output to the remaining window anyway.
   */
  #outputReserve() {
    const out = this.maxOutputTokens || 8192;
    const capped = this.contextWindow > 0 ? Math.min(out, Math.floor(this.contextWindow / 4)) : out;
    return capped + 4096;
  }

  /**
   * Character budget for compacted history: aim for half of the usable window,
   * halved again for every compaction in a row that did not help. 0 (no
   * budget) when the window or the prompt size is unknown.
   */
  #compactionCharBudget() {
    if (!(this.contextWindow > 0) || !(this.lastInputTokens > 0) || !(this.lastPromptChars > 0)) return 0;
    const usable = this.contextWindow - this.#outputReserve();
    const targetTokens =
      Math.max(usable * 0.5, this.contextWindow * 0.1) / 2 ** this.compactionsWithoutProgress;
    // The reported prompt also counts the system prompt and tool schemas, so
    // this ratio underestimates chars per token: the budget errs small.
    const charsPerToken = this.lastPromptChars / this.lastInputTokens;
    return Math.max(1000, Math.floor(targetTokens * charsPerToken));
  }

  /** Whether compacting again is pointless; records the failure if so. */
  #compactionStalled() {
    if (this.compactionsWithoutProgress < this.maxCompactionsWithoutProgress) return false;
    const msg =
      `context compaction made no progress after ${this.compactionsWithoutProgress} attempts in a row ` +
      `(last prompt ~${this.lastInputTokens} tokens, context window ${this.contextWindow}, ` +
      `output reserve ${this.#outputReserve()}); check the model's contextWindow/maxTokens configuration`;
    if (!this.compactionFailure) {
      this.compactionFailure = msg;
      this.agentWarnings.push(msg);
      this.transcript.write("system", { content: msg });
    }
    return true;
  }

  /** Current goal tree for the compaction note ("" if unavailable). */
  async #readGoalSnapshot() {
    if (!this.goalSnapshot) return "";
    let timer;
    try {
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve(""), 5000);
      });
      const text = await Promise.race([Promise.resolve().then(() => this.goalSnapshot()), timeout]);
      return typeof text === "string" ? text : "";
    } catch {
      return "";
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Whether the prompt is close enough to the context window that we should
   * stop the phase and compact. Only applies when a context window is known
   * and the provider has actually reported a prompt size.
   */
  #shouldStopToCompact() {
    if (this.controlState.pendingHandoff) return false;
    if (!(this.contextWindow > 0) || !(this.lastInputTokens > 0)) return false;
    return this.lastInputTokens + this.#outputReserve() > this.contextWindow;
  }

  /** Compact before prompting if the last reported prompt is near the window. */
  #maybeCompactProactively() {
    if (!this.#shouldStopToCompact()) return;
    if (this.#compactionStalled()) return;
    const reserve = this.#outputReserve();
    const warning =
      `proactive-compaction: last prompt ~${this.lastInputTokens} tokens; ` +
      `context window ${this.contextWindow}, reserve ${reserve}`;
    this.agentWarnings.push(warning);
    this.transcript.write("system", { content: warning });
    this.#compactAgentHistory(this.agent.state.messages);
  }

  /**
   * Replace history with a compacted copy and continue the current task.
   * @param {string} stopReason
   * @param {string} label short reason recorded in the warning
   */
  async #compactNow(stopReason, label) {
    try {
      await this.agent.waitForIdle();
    } catch {
      // ignore
    }
    const before = this.agent.state.messages;
    const partialReasoning = lastAssistantReasoning(before);
    const compactedMsgs = compactMessages(before, { maxChars: this.#compactionCharBudget() });
    this.compacted += 1;
    this.compactionsWithoutProgress += 1;
    const warning = `compaction:${this.compacted} (${label}) at turn ${this.totalTurns}`;
    this.agentWarnings.push(warning);
    this.transcript.write("system", { content: warning });
    const compactionText = buildCompactionUserMessage({
      compactionIndex: this.compacted,
      stopReason,
      sandboxSnapshot: buildSandboxSnapshot(this.sandbox, fs, path),
      partialReasoning,
      goalSnapshot: await this.#readGoalSnapshot(),
    });
    this.agent = this.makeAgent();
    this.wire(this.agent);
    this.agent.state.messages = compactedMsgs;
    this.lastInputTokens = 0;
    await this.agent.prompt(compactionText);
    this.#armPhaseTimer();
    return true;
  }

  async #maybeCompact() {
    const stopReason = lastAssistantStopReason(this.agent?.state?.messages || []);
    if (!isCompactionTrigger(stopReason)) return false;
    if (this.#phaseBudgetExceeded()) {
      this.agentWarnings.push("phase budget exceeded; skipping compaction");
      return false;
    }
    if (this.maxTurnsPerPhase > 0 && this.phaseTurns >= this.maxTurnsPerPhase) return false;
    if (this.#compactionStalled()) return false;
    return this.#compactNow(stopReason, "length");
  }

  /**
   * Compact mid-phase when the prompt is approaching the context window but the
   * provider did not emit a `length` stop (e.g. servers that reject an
   * over-long request instead of truncating it).
   */
  async #maybeCompactOnProximity() {
    if (!this.#shouldStopToCompact()) return false;
    if (this.#phaseBudgetExceeded()) {
      this.agentWarnings.push("phase budget exceeded; skipping proximity compaction");
      return false;
    }
    if (this.maxTurnsPerPhase > 0 && this.phaseTurns >= this.maxTurnsPerPhase) return false;
    if (this.#compactionStalled()) return false;
    if (this.phaseRetries.proximity >= this.maxProximityCompactions) {
      this.agentWarnings.push(`proximity-compaction cap (${this.maxProximityCompactions})`);
      return false;
    }
    this.proximityCompactions += 1;
    this.phaseRetries.proximity += 1;
    const stopReason = lastAssistantStopReason(this.agent?.state?.messages || []) || "proximity";
    return this.#compactNow(stopReason, "context-proximity");
  }

  async #recoverTurns(caughtError = null) {
    let retried = false;
    let error = caughtError;
    // Alternate recovery actions until none applies. Each action continues the
    // agent loop; when it stops again we re-evaluate from the top.
    for (let guard = 0; guard < 100; guard += 1) {
      if (await this.#maybeRetryAfterPause(error)) {
        retried = true;
        error = null;
        guard -= 1; // pauses are not failures; do not use up the guard
        continue;
      }
      if (await this.#maybeRetryAbort(error)) {
        retried = true;
        error = null;
        continue;
      }
      if (await this.#maybeRetryRateLimit(error)) {
        retried = true;
        error = null;
        continue;
      }
      if (await this.#maybeRetryContextOverflow(error)) {
        retried = true;
        error = null;
        continue;
      }
      if (await this.#maybeRetryProviderError(error)) {
        retried = true;
        error = null;
        continue;
      }
      if (await this.#maybeCompact()) {
        retried = true;
        error = null;
        continue;
      }
      if (await this.#maybeCompactOnProximity()) {
        retried = true;
        error = null;
        continue;
      }
      break;
    }
    return retried;
  }

  /**
   * Run one phase: prompt the agent and recover provider failures.
   * @returns {Promise<{ error: string|null, stopReason: string|null }>}
   */
  async runPrompt(text) {
    this.phaseTurns = 0;
    this.phaseRetries = newPhaseRetries();
    this.controlState.pendingHandoff = null;
    this.pauseInterrupted = false;
    this.phaseStart = this.pauseGate.activeNow();
    this.compactionFailure = null;
    this.#maybeCompactProactively();
    this.#armPhaseTimer();
    let promptError = null;
    this.running = true;
    try {
      await this.agent.prompt(text);
      if (await this.#recoverTurns(null)) promptError = null;
    } catch (e) {
      const caught = e?.message || String(e);
      try {
        if (await this.#recoverTurns(caught)) {
          promptError = null;
        } else {
          promptError = caught;
        }
      } catch (retryErr) {
        promptError = retryErr?.message || String(retryErr);
      }
    } finally {
      this.running = false;
      this.#clearPhaseTimer();
    }
    return {
      error: promptError || this.compactionFailure,
      stopReason: lastAssistantStopReason(this.agent?.state?.messages || []),
    };
  }

  /**
   * Apply context operations requested by the control plane before the next
   * phase (e.g. pruning tool calls once the plan is accepted).
   * @param {Array<{ op: string, keep?: string[] }>} ops
   */
  applyContextOps(ops) {
    for (const op of ops || []) {
      if (op?.op !== "prune_tool_calls" || !this.agent) continue;
      const before = this.agent.state.messages.length;
      this.agent.state.messages = pruneToolCalls(this.agent.state.messages, op.keep || []);
      const warning = `context-pruned: tool calls removed (kept: ${(op.keep || []).join(", ") || "none"}); ${before} -> ${this.agent.state.messages.length} messages`;
      this.agentWarnings.push(warning);
      this.transcript.write("system", { content: warning });
    }
  }

  hasPendingHandoff() {
    return Boolean(this.controlState.pendingHandoff);
  }

  /**
   * Produce the outbound envelope from the pending handoff (must be called
   * after runPrompt, before the next runPrompt).
   */
  takeHandoff() {
    const pending = this.controlState.pendingHandoff;
    if (!pending) return null;
    const text = lastAssistantText(this.agent?.state?.messages || []);
    this.controlState.pendingHandoff = null;
    return {
      role: this.role,
      kind: pending.kind,
      goalId: pending.goalId ?? null,
      text,
      payload: pending.payload ?? {},
      ts: Date.now(),
    };
  }

  abort() {
    try {
      this.agent?.abort();
    } catch {
      // ignore
    }
  }

  stats() {
    return {
      role: this.role,
      turns: this.totalTurns,
      tokens: this.tokens,
      compacted: this.compacted,
      proximityCompactions: this.proximityCompactions,
      lengthStops: this.lengthStops,
      abortRetries: this.abortRetries,
      rateLimitRetries: this.rateLimitRetries,
      contextOverflowRetries: this.contextOverflowRetries,
      providerErrorRetries: this.providerErrorRetries,
      contextWindow: this.contextWindow,
      maxOutputTokens: this.maxOutputTokens,
      warnings: this.agentWarnings,
    };
  }
}
