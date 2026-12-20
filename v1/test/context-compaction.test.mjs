import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  COMPACTION_MARKER_PREFIX,
  TOOL_CALLS_PRUNED,
  TOOL_OUTPUT_OMITTED,
  pruneToolCalls,
  buildCompactionUserMessage,
  buildSandboxSnapshot,
  compactMessages,
  trimToCharBudget,
  TOOL_OUTPUT_CLIPPED,
  COMPACTION_NOTE_SHRUNK,
  MESSAGES_DROPPED_PREFIX,
  isCompactionMarker,
  isCompactionTrigger,
  lastAssistantReasoning,
  lastAssistantStopReason,
  lastAssistantErrorDetail,
  isProviderErrorStop,
  formatProviderErrorSummary,
  combineRunErrors,
  previousSessionStartIndex,
  stripAssistantReasoning,
  stripToolResultContent,
} from "../agent/lib/context-compaction.mjs";

describe("isCompactionTrigger", () => {
  it("matches length only", () => {
    assert.equal(isCompactionTrigger("length"), true);
    assert.equal(isCompactionTrigger("LENGTH"), true);
    assert.equal(isCompactionTrigger("aborted"), false);
    assert.equal(isCompactionTrigger("toolUse"), false);
    assert.equal(isCompactionTrigger(null), false);
  });
});

describe("compactMessages", () => {
  const toolResult = (id, text) => ({
    role: "toolResult",
    toolCallId: id,
    toolName: "bash",
    isError: false,
    content: [{ type: "text", text }],
    timestamp: 1,
  });
  const assistant = (thinking, stopReason = "toolUse") => ({
    role: "assistant",
    content: [
      ...(thinking ? [{ type: "thinking", thinking }] : []),
      { type: "text", text: "ok" },
      { type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } },
    ],
    stopReason,
    timestamp: 1,
  });
  const user = (text) => ({
    role: "user",
    content: [{ type: "text", text }],
    timestamp: 1,
  });

  it("strips all tool outputs and keeps reasoning when no prior compaction", () => {
    const messages = [
      user("bootstrap"),
      assistant("reason-0"),
      toolResult("t1", "HUGE OUTPUT"),
    ];
    const out = compactMessages(messages);
    assert.equal(out[0].content[0].text, "bootstrap");
    assert.equal(out[1].content.find((c) => c.type === "thinking")?.thinking, "reason-0");
    assert.equal(out[1].content.find((c) => c.type === "toolCall")?.name, "bash");
    assert.equal(out[2].content[0].text, TOOL_OUTPUT_OMITTED);
  });

  it("truncates long tool-call arguments in older sessions", () => {
    const big = "x".repeat(5000);
    const messages = [
      user("bootstrap"),
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "r" },
          { type: "text", text: "writing" },
          {
            type: "toolCall",
            id: "c1",
            name: "write_file",
            arguments: { path: "src/a.rs", content: big },
          },
        ],
        stopReason: "toolUse",
        timestamp: 1,
      },
      toolResult("t1", "done"),
    ];
    const out = compactMessages(messages);
    const tc = out[1].content.find((c) => c.type === "toolCall");
    assert.equal(tc.arguments.path, "src/a.rs");
    assert.ok(tc.arguments.content.length < big.length, "large argument should be truncated");
    assert.ok(tc.arguments.content.includes("truncated"));
  });

  it("drops reasoning from sessions older than the previous one", () => {
    const messages = [
      user("bootstrap"),
      assistant("old-session-reason"),
      toolResult("t1", "A"),
      user(`${COMPACTION_MARKER_PREFIX}1]`),
      assistant("prev-session-reason"),
      toolResult("t2", "B"),
    ];
    const out = compactMessages(messages);
    assert.equal(
      out[1].content.find((c) => c.type === "thinking"),
      undefined,
    );
    assert.equal(
      out[4].content.find((c) => c.type === "thinking")?.thinking,
      "prev-session-reason",
    );
    assert.equal(out[2].content[0].text, TOOL_OUTPUT_OMITTED);
    assert.equal(out[5].content[0].text, TOOL_OUTPUT_OMITTED);
  });

  it("keeps (clipped) results of the last turn and strips older ones", () => {
    const call = (id) => ({
      role: "assistant",
      content: [{ type: "toolCall", id, name: "list_goals", arguments: {} }],
      stopReason: "toolUse",
      timestamp: 1,
    });
    const result = (id, text) => ({ ...toolResult(id, text), toolCallId: id });
    const messages = [
      user("bootstrap"),
      call("a"),
      result("a", "OLD"),
      call("b"),
      result("b", "G1 G2 G3"),
    ];
    const out = compactMessages(messages);
    assert.equal(out[2].content[0].text, TOOL_OUTPUT_OMITTED);
    assert.equal(out[4].content[0].text, "G1 G2 G3");

    const big = compactMessages([user("b"), call("c"), result("c", "z".repeat(20000))]);
    const text = big[2].content[0].text;
    assert.ok(text.length < 9000);
    assert.ok(text.includes(TOOL_OUTPUT_CLIPPED));

    const none = compactMessages(messages, { keepRecentToolResults: false });
    assert.equal(none[4].content[0].text, TOOL_OUTPUT_OMITTED);
  });

  it("shrinks earlier compaction notes to their marker line", () => {
    const out = compactMessages([
      user("bootstrap"),
      user(`${COMPACTION_MARKER_PREFIX}1]\n\nlots of stale snapshot and reasoning`),
      assistant("r"),
    ]);
    assert.equal(out[1].content[0].text, `${COMPACTION_MARKER_PREFIX}1]\n${COMPACTION_NOTE_SHRUNK}`);
    assert.equal(isCompactionMarker(out[1]), true);
  });

  it("drops the oldest messages to fit a size budget", () => {
    const call = (id) => ({
      role: "assistant",
      content: [{ type: "text", text: "t".repeat(1000) }, { type: "toolCall", id, name: "bash", arguments: {} }],
      stopReason: "toolUse",
      timestamp: 1,
    });
    const result = (id) => ({ ...toolResult(id, "r"), toolCallId: id });
    const messages = [user("bootstrap")];
    for (let i = 0; i < 20; i++) messages.push(call(`c${i}`), result(`c${i}`));
    const out = trimToCharBudget(messages, 5000);
    assert.equal(out[0].content[0].text, "bootstrap");
    assert.ok(out[1].content[0].text.startsWith(MESSAGES_DROPPED_PREFIX));
    assert.notEqual(out[2].role, "toolResult", "kept tail must not start with an orphaned result");
    assert.equal(out.at(-1).toolCallId, "c19");
    assert.ok(JSON.stringify(out).length <= 5000);
    // Injected context before the bootstrap stays too.
    const withSystem = trimToCharBudget([{ role: "system", content: "ctx" }, ...messages], 5000);
    assert.equal(withSystem[0].role, "system");
    assert.equal(withSystem[1].content[0].text, "bootstrap");
    assert.ok(withSystem[2].content[0].text.startsWith(MESSAGES_DROPPED_PREFIX));
    // Under budget: untouched.
    assert.equal(trimToCharBudget(messages, 10_000_000), messages);
    // Tiny budget: the last turn still stays.
    const tiny = trimToCharBudget(messages, 10);
    assert.equal(tiny.at(-2).content.at(-1).id, "c19");
  });

  it("previousSessionStartIndex finds last marker", () => {
    const messages = [
      user("a"),
      user(`${COMPACTION_MARKER_PREFIX}1]`),
      user("b"),
      user(`${COMPACTION_MARKER_PREFIX}2]`),
      user("c"),
    ];
    assert.equal(previousSessionStartIndex(messages), 4);
    assert.equal(previousSessionStartIndex([user("only")]), 0);
  });
});

describe("helpers", () => {
  it("isCompactionMarker recognizes marker user messages", () => {
    assert.equal(
      isCompactionMarker({
        role: "user",
        content: [{ type: "text", text: `${COMPACTION_MARKER_PREFIX}2]` }],
      }),
      true,
    );
    assert.equal(
      isCompactionMarker({ role: "user", content: [{ type: "text", text: "hello" }] }),
      false,
    );
  });

  it("stripAssistantReasoning removes thinking only", () => {
    const msg = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "x" },
        { type: "text", text: "y" },
        { type: "toolCall", id: "1", name: "bash", arguments: {} },
      ],
    };
    const out = stripAssistantReasoning(msg);
    assert.deepEqual(
      out.content.map((c) => c.type),
      ["text", "toolCall"],
    );
  });

  it("stripToolResultContent replaces body", () => {
    const out = stripToolResultContent({
      role: "toolResult",
      toolName: "bash",
      toolCallId: "x",
      content: [{ type: "text", text: "big" }],
    });
    assert.equal(out.content[0].text, TOOL_OUTPUT_OMITTED);
    assert.equal(out.toolName, "bash");
  });

  it("buildCompactionUserMessage includes marker and stopReason", () => {
    const text = buildCompactionUserMessage({
      compactionIndex: 2,
      stopReason: "length",
      sandboxSnapshot: "- workspace: empty",
    });
    assert.ok(text.startsWith(`${COMPACTION_MARKER_PREFIX}2]`));
    assert.ok(text.includes("stopReason: length"));
    assert.ok(text.includes("workspace: empty"));
    assert.ok(text.includes("list_goals / read_goal"));
    assert.ok(text.includes("Continue with your current step"));
    assert.ok(!text.includes("GOALS.md"), "there is no goals file any more");
    const withGoals = buildCompactionUserMessage({ compactionIndex: 1, stopReason: "length", goalSnapshot: "- [ ] G3" });
    assert.ok(withGoals.includes("Goal tree"));
    assert.ok(withGoals.includes("- [ ] G3"));
  });

  it("lastAssistantStopReason and lastAssistantReasoning", () => {
    const messages = [
      {
        role: "assistant",
        content: [{ type: "thinking", thinking: "r1" }],
        stopReason: "toolUse",
      },
      {
        role: "assistant",
        content: [{ type: "thinking", thinking: "r2" }],
        stopReason: "length",
      },
    ];
    assert.equal(lastAssistantStopReason(messages), "length");
    assert.equal(lastAssistantReasoning(messages), "r2");
  });

  it("buildSandboxSnapshot lists workspace entries", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-snap-"));
    fs.mkdirSync(path.join(tmp, "src"));
    fs.writeFileSync(path.join(tmp, "src", "apply.rs"), "fn main() {}\n");
    const snap = buildSandboxSnapshot(tmp, fs, path);
    assert.ok(snap.includes("src/apply.rs"));
    assert.ok(!snap.includes("GOALS.md"));
  });

  it("pruneToolCalls keeps only the last call of the named tools (and its result)", () => {
    const call = (id, name) => ({ type: "toolCall", id, name, arguments: {} });
    const result = (id) => ({ role: "toolResult", toolCallId: id, content: [{ type: "text", text: `out ${id}` }] });
    const messages = [
      { role: "user", content: "plan the task" },
      { role: "assistant", content: [{ type: "thinking", thinking: "look around" }, call("1", "bash")] },
      result("1"),
      { role: "assistant", content: [{ type: "text", text: "first draft" }, call("2", "propose_plan")] },
      result("2"),
      { role: "user", content: "changes requested" },
      { role: "assistant", content: [{ type: "thinking", thinking: "revise" }, call("3", "read_file"), call("4", "propose_plan")] },
      result("3"),
      result("4"),
    ];
    const out = pruneToolCalls(messages, ["propose_plan", "accept_plan"]);
    const calls = out.flatMap((m) => (m.role === "assistant" ? m.content.filter((c) => c.type === "toolCall").map((c) => c.id) : []));
    assert.deepEqual(calls, ["4"], "only the last propose_plan call survives");
    assert.deepEqual(out.filter((m) => m.role === "toolResult").map((m) => m.toolCallId), ["4"]);
    // Reasoning and messages stay; an emptied assistant turn gets a placeholder.
    assert.deepEqual(out[1].content, [{ type: "thinking", thinking: "look around" }, { type: "text", text: TOOL_CALLS_PRUNED }]);
    assert.equal(out[2].content[0].text, "first draft");
    assert.equal(out.filter((m) => m.role === "user").length, 2);
  });
});

describe("provider error helpers", () => {
  it("detects provider error stops", () => {
    assert.equal(isProviderErrorStop("error"), true);
    assert.equal(isProviderErrorStop("aborted"), true);
    assert.equal(isProviderErrorStop("toolUse"), false);
  });

  it("finds last assistant error detail", () => {
    const messages = [
      { role: "assistant", stopReason: "toolUse" },
      {
        role: "assistant",
        stopReason: "error",
        errorMessage: "HTTP 502 Bad Gateway",
      },
    ];
    assert.deepEqual(lastAssistantErrorDetail(messages), {
      stopReason: "error",
      errorMessage: "HTTP 502 Bad Gateway",
    });
  });

  it("formats and combines provider errors", () => {
    const entries = [
      { turn: 17, stopReason: "error", errorMessage: "upstream timeout" },
      { turn: 18, stopReason: "error", errorMessage: "HTTP 503" },
    ];
    assert.equal(
      formatProviderErrorSummary(entries),
      "provider errors (2 turns); last at turn 18: HTTP 503",
    );
    const emptyLast = [
      { turn: 17, stopReason: "error", errorMessage: "upstream timeout" },
      { turn: 18, stopReason: "error", errorMessage: null },
    ];
    assert.equal(
      formatProviderErrorSummary(emptyLast),
      "provider errors (2 turns); last at turn 17: upstream timeout",
    );
    assert.equal(
      combineRunErrors("report.json was not written", formatProviderErrorSummary(entries)),
      "report.json was not written; provider errors (2 turns); last at turn 18: HTTP 503",
    );
  });
});
