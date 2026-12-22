/**
 * The compaction strategy comparison harness (R3):
 * `scripts/v2/compare-compaction.ts`.
 *
 * It spawns the real script as a subprocess (the one documented command),
 * with an environment that holds no token or key, and checks what it prints:
 * one table row per registered strategy, the header with the budget and the
 * options, numbers that are the strategies' own returned token counts, and
 * that a second run gives the same bytes. Then a small transcript of its own
 * (budget options, a torn trailing line, a window-size option) proves the
 * script takes the human's own transcript and options.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { Message } from "@earendil-works/pi-ai";

import {
  contextBudgetFor,
  defaultCompactionRegistry,
  estimateMessagesTokens,
  resolveCompactionOptions,
} from "../src/compaction/index.ts";
import { replayedEntries } from "../src/sessions/handoff-replay.ts";
import type { TranscriptEntry } from "../src/schema.ts";
import { REPO_ROOT } from "./helpers/daemon.ts";

const SCRIPT = path.join(REPO_ROOT, "scripts", "v2", "compare-compaction.ts");
const FIXTURE = path.join(REPO_ROOT, "scripts", "v2", "fixtures", "long-transcript.jsonl");
const STRATEGIES = ["truncation", "threshold-summary", "triage-walk", "handoff-restart"];

/**
 * The environment the harness runs in: PATH only (Node needs it for nothing
 * here, but keep it), a temp HOME, and no PAT_A_MAT_*, provider key or proxy
 * variable the runner may hold.
 */
function cleanEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: os.tmpdir() };
  return env;
}

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
}

function runHarness(args: readonly string[], home: string, timeout = 60_000): Run {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: REPO_ROOT,
    env: cleanEnv(home),
    encoding: "utf8",
    timeout,
  });
  assert.equal(result.error, undefined, `spawning the harness failed: ${String(result.error)}`);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

interface TableRow {
  strategy: string;
  messagesBefore: number;
  messagesAfter: number;
  tokensBefore: number;
  tokensAfter: number;
  reduction: string;
  overBudget: string;
  modelCalls: number;
}

/** Parse the table's data rows out of the plain-text report. */
function tableRows(stdout: string): TableRow[] {
  const rows: TableRow[] = [];
  const pattern =
    /^(truncation|threshold-summary|triage-walk|handoff-restart)\s+(\d+) → (\d+)\s+(\d+) → (\d+)\s+([\d.]+)%\s+(yes|no)\s+(\d+)\s*$/;
  for (const line of stdout.split("\n")) {
    const match = pattern.exec(line);
    if (match === null) continue;
    rows.push({
      strategy: match[1] as string,
      messagesBefore: Number(match[2]),
      messagesAfter: Number(match[3]),
      tokensBefore: Number(match[4]),
      tokensAfter: Number(match[5]),
      reduction: match[6] as string,
      overBudget: match[7] as string,
      modelCalls: Number(match[8]),
    });
  }
  return rows;
}

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function readFixture(file: string): TranscriptEntry[] {
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as TranscriptEntry);
}

test("the comparison harness runs offline, prints a table row per strategy with the strategies' own numbers, and is deterministic", (t) => {
  const home = tempDir(t, "pat-a-mat-compare-home-");

  const first = runHarness([], home);
  assert.equal(first.status, 0, `the harness failed: ${first.stderr}`);
  assert.equal(first.stderr, "", "nothing on stderr on a clean run");

  // The header states the transcript, the budget and the resolved options.
  assert.match(first.stdout, /^compaction strategy comparison \(offline, deterministic\)/m);
  assert.match(
    first.stdout,
    /^transcript: scripts\/v2\/fixtures\/long-transcript\.jsonl — 87 entries → 87 messages replayed$/m,
  );
  assert.match(
    first.stdout,
    /^budget: context window 32768, max output 4096 → output reserve 4096, prompt budget 28672 tokens$/m,
  );
  assert.match(
    first.stdout,
    /^options: .*threshold-summary thresholdPercent=80 oldestPercent=50.*triage-walk windowSize=20/m,
  );
  assert.match(first.stdout, /^compaction model: offline scripted answers \(no network, no daemon, no Provider\)$/m);

  // One row per registered strategy, in registry order.
  const rows = tableRows(first.stdout);
  assert.deepEqual(
    rows.map((row) => row.strategy),
    STRATEGIES,
    "one row for each of the four registered strategies",
  );
  for (const row of rows) {
    assert.ok(row.tokensAfter < row.tokensBefore, `${row.strategy} reduced the context: ${JSON.stringify(row)}`);
    assert.ok(row.messagesAfter <= row.messagesBefore);
    assert.equal(row.overBudget, row.tokensAfter > 28672 ? "yes" : "no");
  }
  const byName = new Map(rows.map((row) => [row.strategy, row]));
  assert.equal(byName.get("truncation")?.modelCalls, 0, "truncation calls no model");
  assert.equal(byName.get("threshold-summary")?.modelCalls, 1, "threshold-summary made one summary call");
  assert.equal(byName.get("triage-walk")?.modelCalls, 2, "triage-walk asked two windows (87 entries = 32 interactions)");
  assert.equal(byName.get("handoff-restart")?.modelCalls, 1, "handoff-restart wrote one note");
  assert.equal(byName.get("handoff-restart")?.messagesAfter, 5, "bootstrap (2) + note + state + continue");
  assert.match(first.stdout, /\[handoff: 3 entries replace the conversation\]/);

  // The same bytes on a second run: deterministic.
  const second = runHarness([], home);
  assert.equal(second.status, 0);
  assert.equal(second.stdout, first.stdout, "the harness is deterministic");

  // `--json` reports the same rows and numbers as the table.
  const json = runHarness(["--json"], home);
  assert.equal(json.status, 0, json.stderr);
  const document = JSON.parse(json.stdout) as {
    transcript: string;
    entries: number;
    messages: number;
    ignoredTrailingLines: number;
    budget: { contextWindow: number; maxOutputTokens: number; outputReserve: number; promptBudget: number };
    options: Record<string, Record<string, number>>;
    rows: Array<{
      strategy: string;
      messagesBefore: number;
      messagesAfter: number;
      tokensBefore: number;
      tokensAfter: number;
      reductionPercent: number;
      overBudget: boolean;
      modelCalls: number;
      handoff: boolean;
      handoffEntries: number;
    }>;
  };
  assert.equal(document.entries, 87);
  assert.equal(document.messages, 87);
  assert.equal(document.ignoredTrailingLines, 0);
  assert.deepEqual(document.budget, { contextWindow: 32768, maxOutputTokens: 4096, outputReserve: 4096, promptBudget: 28672 });
  assert.deepEqual(document.options["threshold-summary"], { thresholdPercent: 80, oldestPercent: 50 });
  assert.deepEqual(document.options["triage-walk"], { windowSize: 20 });
  assert.deepEqual(document.options.truncation, {});
  assert.deepEqual(document.options["handoff-restart"], {});
  assert.deepEqual(
    document.rows.map((row) => row.strategy),
    STRATEGIES,
  );
  for (const [index, row] of document.rows.entries()) {
    const table = rows[index] as TableRow;
    assert.equal(row.messagesBefore, table.messagesBefore);
    assert.equal(row.messagesAfter, table.messagesAfter);
    assert.equal(row.tokensBefore, table.tokensBefore);
    assert.equal(row.tokensAfter, table.tokensAfter);
    assert.equal(row.reductionPercent.toFixed(1), table.reduction);
    assert.equal(row.overBudget, table.overBudget === "yes");
    assert.equal(row.modelCalls, table.modelCalls);
  }

  // The numbers are the strategies' own: replay the fixture here with the
  // daemon's own replay and counting rules and run `truncation` (no model)
  // through the default registry, and compare against the harness's columns.
  const messages = replayedEntries(readFixture(FIXTURE)).map((entry) => entry.message as Message);
  const budget = contextBudgetFor({ contextWindow: 32_768, maxTokens: 4_096 });
  assert.equal(document.rows[0]?.tokensBefore, estimateMessagesTokens(messages));
  assert.equal(document.entries, readFixture(FIXTURE).length);
  const registry = defaultCompactionRegistry();
  const truncation = registry.get("truncation");
  assert.ok(truncation !== null, "truncation is registered");
  const direct = await_(
    truncation.run(messages, budget, undefined, resolveCompactionOptions(truncation, {})),
  );
  assert.equal(document.rows[0]?.messagesAfter, direct.messages.length);
  assert.equal(document.rows[0]?.tokensAfter, estimateMessagesTokens(direct.messages));
  assert.equal(document.rows[0]?.overBudget, estimateMessagesTokens(direct.messages) > budget.promptBudget);
  // handoff-restart's report is a fresh context: the numbers are its own
  // fresh-context count, not a truncation of the old messages.
  const handoff = document.rows[3] as (typeof document.rows)[number];
  assert.equal(handoff.handoff, true);
  assert.equal(handoff.handoffEntries, 3);
  assert.ok(handoff.tokensAfter < 1_000, `the fresh context is small: ${handoff.tokensAfter} tokens`);

  // --help documents the one command and exits 0.
  const help = runHarness(["--help"], home);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^usage: node scripts\/v2\/compare-compaction\.ts \[transcript\.jsonl\] \[options\]/);
  assert.match(help.stdout, /--context-window <n>/);
});

/** `await_` runs a synchronously-resolved strategy result, keeping the test body plain. */
function await_<T>(value: T | Promise<T>): T {
  assert.ok(!(value instanceof Promise), "truncation is synchronous");
  return value as T;
}

/** Build a small transcript JSONL: system prompt, task, a nudge, one big tool turn, and a submit. */
function writeSmallTranscript(file: string): void {
  const big = "x".repeat(30_000);
  const entries: Array<Partial<TranscriptEntry> & { message: unknown }> = [
    { role: "system", source: "system-prompt", message: { role: "system", content: "You are a test worker.", timestamp: 1 } },
    {
      role: "user",
      source: "factory",
      purpose: "task",
      message: { role: "user", content: [{ type: "text", text: "Do the task and call submit_result." }], timestamp: 2 },
    },
    {
      role: "assistant",
      source: "agent",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Reading everything first." },
          { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "cat big.log" } },
        ],
        timestamp: 3,
      },
    },
    {
      role: "toolResult",
      source: "tool",
      message: {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "bash",
        isError: false,
        content: [{ type: "text", text: big }],
        timestamp: 4,
      },
    },
    {
      role: "user",
      source: "factory",
      purpose: "nudge",
      message: { role: "user", content: [{ type: "text", text: "Call a control tool." }], timestamp: 5 },
    },
    {
      role: "assistant",
      source: "agent",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Submitting now." },
          { type: "toolCall", id: "call-2", name: "submit_result", arguments: { summary: "done", report: "Did it." } },
        ],
        timestamp: 6,
      },
    },
    {
      role: "toolResult",
      source: "tool",
      message: {
        role: "toolResult",
        toolCallId: "call-2",
        toolName: "submit_result",
        isError: false,
        content: [{ type: "text", text: "Result submitted to the reviewer: done" }],
        timestamp: 7,
      },
    },
  ];
  const lines = entries.map((entry, index) => {
    const seq = index + 1;
    return JSON.stringify({
      seq,
      id: `entry-${seq}`,
      at: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString(),
      sessionId: "ses_small",
      agentId: "agt_small",
      slot: "worker",
      ...entry,
    });
  });
  fs.writeFileSync(file, lines.join("\n") + "\n");
}

test("the harness takes a transcript path and budget/strategy options, ignores a torn trailing line, and reports them", (t) => {
  const dir = tempDir(t, "pat-a-mat-compare-own-");
  const home = path.join(dir, "home");
  fs.mkdirSync(home);
  const transcript = path.join(dir, "transcript.jsonl");
  writeSmallTranscript(transcript);

  const plain = runHarness([transcript, "--context-window", "2048", "--max-tokens", "512"], home);
  assert.equal(plain.status, 0, plain.stderr);
  // The transcript path is shown as given (outside the repo) and replayed as 7 messages.
  assert.match(plain.stdout, /^transcript: .*transcript\.jsonl — 7 entries → 7 messages replayed$/m);
  assert.match(plain.stdout, /^budget: context window 2048, max output 512 → output reserve 512, prompt budget 1536 tokens$/m);
  const rows = tableRows(plain.stdout);
  assert.deepEqual(
    rows.map((row) => row.strategy),
    STRATEGIES,
  );
  const smallMessages = readFixture(transcript).map((entry) => entry.message as Message);
  const expectedBefore = estimateMessagesTokens(smallMessages);
  for (const row of rows) {
    assert.equal(row.messagesBefore, 7);
    assert.equal(row.tokensBefore, expectedBefore, `${row.strategy} reported the daemon's own token count`);
    assert.ok(row.tokensAfter < row.tokensBefore, `${row.strategy} compacted ${JSON.stringify(row)}`);
    assert.equal(row.overBudget, row.tokensAfter > 1536 ? "yes" : "no");
  }
  assert.equal(rows.find((row) => row.strategy === "triage-walk")?.modelCalls, 1, "one window for 3 interactions");

  // A window-size of 1 asks one question per interaction instead.
  const narrow = runHarness(
    [transcript, "--context-window", "2048", "--max-tokens", "512", "--window-size", "1"],
    home,
  );
  assert.equal(narrow.status, 0, narrow.stderr);
  assert.match(narrow.stdout, /triage-walk windowSize=1/);
  const narrowRows = tableRows(narrow.stdout);
  assert.ok(
    (narrowRows.find((row) => row.strategy === "triage-walk")?.modelCalls ?? 0) >= 3,
    `windowSize 1 asks about each interaction: ${JSON.stringify(narrowRows)}`,
  );

  // A torn trailing line (what a crash can leave) is ignored and said so.
  fs.appendFileSync(transcript, '{"seq":8,"id":"torn","at":"2026-01-01T00:00:08.000Z","message":');
  const torn = runHarness([transcript, "--context-window", "2048", "--max-tokens", "512", "--json"], home);
  assert.equal(torn.status, 0, torn.stderr);
  const tornDocument = JSON.parse(torn.stdout) as { entries: number; ignoredTrailingLines: number; rows: TableRow[] };
  assert.equal(tornDocument.entries, 7, "the torn line is not an entry");
  assert.equal(tornDocument.ignoredTrailingLines, 1);
  assert.deepEqual(
    tornDocument.rows.map((row) => row.tokensBefore),
    rows.map((row) => row.tokensBefore),
    "the torn line changed no row",
  );

  // Bad usage is exit 2 with a message and nothing on stdout; a missing file is exit 1.
  const unknown = runHarness(["--bogus"], home);
  assert.equal(unknown.status, 2);
  assert.equal(unknown.stdout, "");
  assert.match(unknown.stderr, /unknown option --bogus/);
  const outOfRange = runHarness([transcript, "--threshold-percent", "500"], home);
  assert.equal(outOfRange.status, 2);
  assert.match(outOfRange.stderr, /thresholdPercent must be a whole number between 1 and 99/);
  const missing = runHarness([path.join(dir, "nope.jsonl")], home);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /cannot read the transcript/);
});
