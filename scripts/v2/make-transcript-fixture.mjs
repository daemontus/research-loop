#!/usr/bin/env node
/**
 * Generates `scripts/v2/fixtures/long-transcript.jsonl` — the recorded,
 * deterministic transcript the compaction comparison harness replays by
 * default (R3).
 *
 * What it is: a synthetic but realistic **long one-shot Session transcript**
 * in the daemon's own `transcript.jsonl` format (`TranscriptEntry` lines:
 * `seq`, `id`, `at`, `sessionId`, `agentId`, `slot`, `role`, `source`,
 * `purpose?`, `message`), with the `message` objects in pi-ai's own shape.
 * It has a system prompt, the worker's task opening, 30 tool turns (bash
 * output, `read_file`, `write_file`, `edit_file`, `grep` results of a few
 * kilobytes each) with one nudge, and a final `submit_result` call with its
 * result. Every tool call has its paired tool result.
 *
 * Why synthetic: the checked-in fixture must be tiny enough for the repo, the
 * same on every machine and require no Podman, no Provider and no network to
 * regenerate. The message shapes are exactly what the real daemon writes (see
 * `src/transcripts/transcript.ts` and `test/helpers/seed.ts`). The harness
 * replays any real transcript the same way:
 *
 *     node scripts/v2/compare-compaction.ts <home>/sessions/<id>/agents/<slot>/transcript.jsonl
 *
 * Regenerate with:
 *
 *     node scripts/v2/make-transcript-fixture.mjs
 *
 * The output is deterministic: the same bytes on every run.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, "fixtures", "long-transcript.jsonl");

const SESSION_ID = "ses_7f3c9a1b2d4e";
const AGENT_ID = "agt_c41f8e2a90b7";
const SLOT = "worker";

/** Deterministic UUID-shaped id for entry `seq`. */
function entryId(seq) {
  return `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`;
}

/** Deterministic ISO timestamp: 4 seconds per entry from a fixed base. */
function at(seq) {
  return new Date(Date.UTC(2026, 0, 15, 9, 0, 0) + seq * 4000).toISOString();
}

const BASE = Date.UTC(2026, 0, 15, 9, 0, 0);

/** A run of deterministic numbered lines (the shape of `bash` test output). */
function logLines(label, count) {
  const lines = [];
  for (let index = 1; index <= count; index += 1) {
    lines.push(
      `${label} step ${String(index).padStart(2, "0")}: built module ${["parser", "renderer", "index", "cache"][index % 4]} ` +
        `(${120 + ((index * 37) % 800)} ms, ${(index * 13) % 97} checks, ${index % 7} skipped) — ok`,
    );
  }
  return lines.join("\n");
}

/** A numbered source file listing (`read_file`'s format: `<line>\t<text>`). */
function numberedFile(name, count) {
  const lines = [];
  for (let index = 1; index <= count; index += 1) {
    lines.push(
      `${String(index).padStart(6)}\t// ${name} part ${index}: ${["validates", "normalises", "collects", "emits"][index % 4]} ` +
        `the ${name.replace(/\..*$/, "")} record before it is handed to the next stage`,
    );
  }
  return lines.join("\n");
}

function systemPrompt() {
  return [
    "You are the worker Agent of a pat-a-mat Session running the one-shot Workflow.",
    "Your work lives in /sandbox, the Sandbox view mounted into your Container. Your own scratch space is /scratch.",
    "Use bash, read_file, list_files, grep, write_file and edit_file inside those roots.",
    "You must finish by calling one control tool: submit_result (a summary, a report and the artifacts you produced).",
    "When the work is done and verified, call submit_result as the only tool call in its turn.",
    "Never invent command output; run the commands and read what they print.",
  ].join("\n");
}

function taskMessage() {
  return [
    "Write a small deterministic report generator in /sandbox and make its tests pass.",
    "It should read data/records.jsonl, group the records by their `kind`, write reports/summary.md with one section per",
    "kind, and keep the code in src/. Run the test command and show that everything passes.",
    "When the work is done, call submit_result with the files you wrote.",
  ].join("\n");
}


function pushTurn(entries, { text, calls, results, purpose }) {
  const seq = entries.length + 1;
  const timestamp = BASE + seq * 4000;
  const assistant = {
    role: "assistant",
    content: [
      ...(text === "" ? [] : [{ type: "text", text }]),
      ...calls.map((call) => ({
        type: "toolCall",
        id: call.id,
        name: call.name,
        arguments: call.arguments,
      })),
    ],
    api: "faux",
    provider: "faux",
    model: "m1",
    usage: {
      input: 1200 + (seq % 9) * 130,
      output: 80 + (seq % 5) * 17,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 1280 + (seq % 9) * 130,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp,
  };
  entries.push({
    seq,
    id: entryId(seq),
    at: at(seq),
    sessionId: SESSION_ID,
    agentId: AGENT_ID,
    slot: SLOT,
    role: "assistant",
    source: "agent",
    ...(purpose === undefined ? {} : { purpose }),
    message: assistant,
  });
  for (const result of results) {
    const rseq = entries.length + 1;
    entries.push({
      seq: rseq,
      id: entryId(rseq),
      at: at(rseq),
      sessionId: SESSION_ID,
      agentId: AGENT_ID,
      slot: SLOT,
      role: "toolResult",
      source: "tool",
      message: {
        role: "toolResult",
        toolCallId: result.toolCallId,
        toolName: result.toolName,
        isError: result.isError === true,
        content: [{ type: "text", text: result.text }],
        timestamp: BASE + rseq * 4000,
      },
    });
  }
}

function userMessage(entries, text, purpose) {
  const seq = entries.length + 1;
  entries.push({
    seq,
    id: entryId(seq),
    at: at(seq),
    sessionId: SESSION_ID,
    agentId: AGENT_ID,
    slot: SLOT,
    role: "user",
    source: "factory",
    purpose,
    message: { role: "user", content: [{ type: "text", text }], timestamp: BASE + seq * 4000 },
  });
}

function build() {
  const entries = [];
  // 1: the system prompt is entry 1 in every real transcript.
  entries.push({
    seq: 1,
    id: entryId(1),
    at: at(1),
    sessionId: SESSION_ID,
    agentId: AGENT_ID,
    slot: SLOT,
    role: "system",
    source: "system-prompt",
    message: { role: "system", content: systemPrompt(), timestamp: BASE + 4000 },
  });
  // 2: the worker's task opening.
  userMessage(entries, taskMessage(), "task");

  let tool = 0;
  const nextId = () => `tool:${String(++tool).padStart(4, "0")}`;

  // Turn 1: look around and read the task's data.
  {
    const list = nextId();
    const read = nextId();
    pushTurn(entries, {
      text: "I will start by listing the Sandbox and inspecting the input data.",
      calls: [
        { id: list, name: "list_dir", arguments: { path: "." } },
        { id: read, name: "read_file", arguments: { path: "data/records.jsonl", limit: 120 } },
      ],
      results: [
        {
          toolCallId: list,
          toolName: "list_dir",
          text: ["data/", "README.md", "package.json", "src/", "tests/", "tools/"].join("\n"),
        },
        {
          toolCallId: read,
          toolName: "read_file",
          text: numberedFile("data/records.jsonl", 110),
        },
      ],
    });
  }

  // Turns 2..30: alternating source writes, greps, edits, builds and test runs.
  const phases = [
    "write",
    "build",
    "read",
    "grep",
    "edit",
    "build",
    "read",
  ];
  for (let round = 2; round <= 30; round += 1) {
    const phase = phases[(round - 2) % phases.length];
    if (phase === "write") {
      const write = nextId();
      const readFile = nextId();
      pushTurn(entries, {
        text: `Round ${round}: I will write the next module (${["parser", "grouper", "renderer", "cli"][round % 4]}) and read it back.`,
        calls: [
          {
            id: write,
            name: "write_file",
            arguments: { path: `src/${["parser", "grouper", "renderer", "cli"][round % 4]}.js`, content: "// written this turn\n" },
          },
          { id: readFile, name: "read_file", arguments: { path: `src/${["parser", "grouper", "renderer", "cli"][(round + 1) % 4]}.js` } },
        ],
        results: [
          { toolCallId: write, toolName: "write_file", text: `wrote src/${["parser", "grouper", "renderer", "cli"][round % 4]}.js (${1400 + round * 37} bytes)` },
          {
            toolCallId: readFile,
            toolName: "read_file",
            text: numberedFile(`src/${["parser", "grouper", "renderer", "cli"][(round + 1) % 4]}.js`, 70),
          },
        ],
      });
    } else if (phase === "build") {
      const build = nextId();
      pushTurn(entries, {
        text: `Round ${round}: build and run the unit tests to see where the code stands.`,
        calls: [{ id: build, name: "bash", arguments: { command: "npm run build && npm test" } }],
        results: [
          {
            toolCallId: build,
            toolName: "bash",
            text: [
              "> report-generator@1.0.0 build",
              "> node tools/build.js",
              logLines(`round ${round} build`, 22),
              "",
              "> report-generator@1.0.0 test",
              "> node --test test/*.test.js",
              logLines(`round ${round} test`, 26),
              `# pass ${18 + (round % 5)}`,
              `# fail ${round % 3}`,
            ].join("\n"),
          },
        ],
      });
    } else if (phase === "read") {
      const read = nextId();
      const grep = nextId();
      pushTurn(entries, {
        text: `Round ${round}: read the failing test and search for the function it exercises.`,
        calls: [
          { id: read, name: "read_file", arguments: { path: `tests/${["parser", "grouper", "renderer", "cli"][round % 4]}.test.js`, limit: 90 } },
          { id: grep, name: "grep", arguments: { pattern: "groupRecords", path: "src" } },
        ],
        results: [
          {
            toolCallId: read,
            toolName: "read_file",
            text: numberedFile(`tests/${["parser", "grouper", "renderer", "cli"][round % 4]}.test.js`, 80),
          },
          {
            toolCallId: grep,
            toolName: "grep",
            text: [
              `src/grouper.js:12: export function groupRecords(records) {`,
              `src/grouper.js:40: const grouped = groupRecords(records);`,
              `src/index.js:8: import { groupRecords } from "./grouper.js";`,
              `src/index.js:21: const byKind = groupRecords(await readRecords(input));`,
              `src/renderer.js:15: for (const [kind, rows] of Object.entries(groupRecords(records))) {`,
              "[showing 5 of 5 matches]",
            ].join("\n"),
          },
        ],
      });
    } else if (phase === "grep") {
      const grep = nextId();
      const read = nextId();
      pushTurn(entries, {
        text: `Round ${round}: find every place that formats the summary heading, then read that file.`,
        calls: [
          { id: grep, name: "grep", arguments: { pattern: "## ", path: "src", maxResults: 40 } },
          { id: read, name: "read_file", arguments: { path: "src/renderer.js", limit: 60 } },
        ],
        results: [
          {
            toolCallId: grep,
            toolName: "grep",
            text: ["src/renderer.js:9: result.push(`## ${kind}`);", "src/renderer.js:31: lines.push(`## Summary`);", "[showing 2 of 2 matches]"].join("\n"),
          },
          { toolCallId: read, toolName: "read_file", text: numberedFile("src/renderer.js", 68) },
        ],
      });
    } else {
      const edit = nextId();
      const test = nextId();
      pushTurn(entries, {
        text: `Round ${round}: edit the file to fix the failing assertion and re-run the suite.`,
        calls: [
          { id: edit, name: "edit_file", arguments: { path: "src/renderer.js", oldString: "lines.push(`## Summary`);", newString: "lines.push(`## Summary of records`);" } },
          { id: test, name: "bash", arguments: { command: "node --test test/*.test.js" } },
        ],
        results: [
          { toolCallId: edit, toolName: "edit_file", text: `edited src/renderer.js (1 replacement at line 31)` },
          {
            toolCallId: test,
            toolName: "bash",
            text: [logLines(`round ${round} quick test`, 18), "# pass 19", "# fail 0"].join("\n"),
          },
        ],
      });
    }
    // A nudge in the middle of the run (a turn without a control tool).
    if (round === 11) {
      userMessage(
        entries,
        "You ended your turn without calling a control tool (legal control tools: submit_result). " +
          "Continue the task; when the work is finished, call submit_result as the only tool call in its turn.",
        "nudge",
      );
    }
  }

  // Final turn: the comment about where the work stands, then submit_result + its result.
  {
    const submit = "tool:submit";
    pushTurn(entries, {
      text: "The report generator is complete and the suite passes. I will submit the result with the files I wrote.",
      calls: [
        {
          id: submit,
          name: "submit_result",
          arguments: {
            summary: "Built the deterministic report generator and its tests",
            report:
              "Wrote src/parser.js, src/grouper.js, src/renderer.js and src/index.js; reports/summary.md lists one section " +
              "per kind found in data/records.jsonl and the test suite passes.",
            artifacts: ["src/parser.js", "src/grouper.js", "src/renderer.js", "src/index.js"],
          },
        },
      ],
      results: [
        {
          toolCallId: submit,
          toolName: "submit_result",
          text: "Result submitted to the reviewer: Built the deterministic report generator and its tests",
        },
      ],
    });
  }
  return entries;
}

const entries = build();
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
console.log(`wrote ${OUT}: ${entries.length} entries, ${fs.statSync(OUT).size} bytes`);
