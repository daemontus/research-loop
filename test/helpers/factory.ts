/**
 * An in-process Factory with a fake Container runtime, for what only the
 * Factory can show and no Container is needed for: its Agents call control
 * tools only.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { ContainerRuntime } from "../../src/container/types.ts";
import { FactoryStore } from "../../src/daemon/store.ts";
import { FAUX_SCRIPT_ENV, FAUX_TRACE_ENV } from "../../src/models/faux.ts";
import type { TranscriptEntry } from "../../src/schema.ts";
import { Factory } from "../../src/sessions/manager.ts";
import { removeTestHome, waitFor } from "./daemon.ts";

export function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A Container runtime that never starts a Container: the turns call control tools and `wait` only. */
export const fakeRuntime: ContainerRuntime = {
  name: "fake",
  ensureEnvironment: async () => ({ tag: "localhost/pat-a-mat/env:fake", hash: "fake", built: true }),
  buildImage: async (request) => ({
    tag: request.tag,
    hash: request.hash,
    built: true,
    imageId: "sha256:fake",
    log: "fake build\n",
  }),
  imageExists: async () => true,
  create: () => {
    throw new Error("these tests only call control tools: no Container may start");
  },
  removeSessionContainers: async () => [],
};

/** The transcript lines of one Agent, from the data directory's JSONL. */
export function transcriptLines(home: string, sessionId: string, agentKey: string): TranscriptEntry[] {
  const file = path.join(home, "sessions", sessionId, "agents", agentKey, "transcript.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as TranscriptEntry);
}

/** The text of a transcript entry's message. */
export function textOf(entry: TranscriptEntry): string {
  const message = entry.message as { content?: unknown };
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return (message.content as Array<{ type?: string; text?: string }>)
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join("\n");
}

/** A one-shot faux script: the worker's turns, then a reviewer that accepts. */
export function oneShotScript(dir: string, name: string, worker: unknown[]): string {
  const file = path.join(dir, name);
  fs.writeFileSync(
    file,
    JSON.stringify({
      agents: {
        worker,
        reviewer: [
          { toolCalls: [{ name: "accept_result", arguments: { feedback: "accepted", verification: ["read it"] } }] },
        ],
      },
    }),
  );
  return file;
}

export interface Harness {
  dir: string;
  home: string;
  store: FactoryStore;
  env: NodeJS.ProcessEnv;
  trace: string;
  logs: string[];
  factory: () => Factory;
  restart: () => Promise<Factory>;
}

export function harness(t: { after: (fn: () => Promise<void> | void) => void }, worker: unknown[]): Harness {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-factory-"));
  const home = path.join(dir, "home");
  const store = new FactoryStore(path.join(home, "factory.db"));
  const scriptFile = oneShotScript(dir, "faux-script.json", worker);
  const trace = path.join(dir, "trace.jsonl");
  const env: NodeJS.ProcessEnv = { ...process.env, [FAUX_SCRIPT_ENV]: scriptFile, [FAUX_TRACE_ENV]: trace };
  const logs: string[] = [];
  let current: Factory | null = null;
  t.after(async () => {
    await current?.close();
    store.close();
    removeTestHome(home);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const build = (): Factory => {
    current = new Factory({ home, store, env, containers: fakeRuntime, log: (line) => logs.push(line) });
    return current;
  };
  return {
    dir,
    home,
    store,
    env,
    trace,
    logs,
    factory: build,
    restart: async () => {
      await current?.close();
      return build();
    },
  };
}

/** Poll until one Agent of a Session is in a status. */
export async function waitForAgentStatus(
  store: FactoryStore,
  sessionId: string,
  slot: string,
  status: string,
  timeoutMs = 30_000,
): Promise<void> {
  await waitFor(
    `the ${slot} of ${sessionId} to be ${status}`,
    async () => (store.getAgent(sessionId, slot)?.status === status ? true : null),
    { timeoutMs, intervalMs: 10 },
  );
}
