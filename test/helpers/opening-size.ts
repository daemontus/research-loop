/**
 * Compaction fixtures that do not depend on how long the prompts are.
 *
 * A test that wants "the third request is over the budget" has to know how big
 * the first one is: the system prompt, the tool declarations and the opening
 * message, all of which change whenever a prompt is edited. So the first
 * request is measured — a probe Session runs with a window so small that its
 * opening request is compacted, and the compaction log says how many tokens it
 * was — and the window is pinned a fixed headroom above it.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { ContainerRuntime } from "../../src/container/types.ts";
import { FactoryStore } from "../../src/daemon/store.ts";
import { FAUX_SCRIPT_ENV } from "../../src/models/faux.ts";
import { Factory } from "../../src/sessions/manager.ts";
import type { WorkflowDefinition } from "../../src/workflows/index.ts";
import { removeTestHome, waitFor } from "./daemon.ts";

/** A Container runtime for Sessions whose turns only call control tools. */
const noContainers: ContainerRuntime = {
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
    throw new Error("the opening-size probe only calls control tools: no Container may start");
  },
  removeSessionContainers: async () => [],
};

export interface OpeningProbe {
  /** The Agent whose first request is measured. */
  agent?: string;
  workflow?: string;
  prompt?: string;
  /** Extra Workflows of the build under test. */
  workflows?: readonly WorkflowDefinition<never>[];
  /** A script that ends the Session; the default is a one-shot that submits and is accepted. */
  script?: Record<string, unknown>;
}

/** How many tokens the first request of an Agent is estimated to take, by the Factory's own counting. */
export async function measureOpening(probe: OpeningProbe = {}): Promise<number> {
  const agent = probe.agent ?? "worker";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-opening-"));
  const home = path.join(dir, "home");
  const scriptFile = path.join(dir, "script.json");
  fs.writeFileSync(
    scriptFile,
    JSON.stringify({
      agents: probe.script ?? {
        worker: [{ toolCalls: [{ name: "submit_result", arguments: { summary: "s", report: "r" } }] }],
        reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "f" } }] }],
      },
    }),
  );
  const store = new FactoryStore(path.join(home, "factory.db"));
  const factory = new Factory({
    home,
    store,
    env: { ...process.env, [FAUX_SCRIPT_ENV]: scriptFile },
    containers: noContainers,
    log: () => undefined,
    ...(probe.workflows === undefined ? {} : { workflows: probe.workflows as never }),
  });
  try {
    factory.providers.ensureBuiltinProviders();
    // Smaller than any prompt: every request is over it, so the first is logged.
    factory.providers.putModel("faux", "m1", { contextWindow: 400, maxTokens: 100 });
    const session = await factory.launch({
      prompt: probe.prompt ?? "Do the task.",
      model: "faux/m1",
      workflow: (probe.workflow ?? "one-shot") as never,
      autoApproveFinal: true,
    });
    await waitFor(
      "the opening-size probe to finish",
      async () => {
        const row = store.getSession(session.id);
        assert.notEqual(row?.status, "failed", `the opening-size probe failed: ${row?.error ?? ""}`);
        return row?.status === "completed" ? row : null;
      },
      { timeoutMs: 60_000, intervalMs: 10 },
    );
    const first = store.listCompactions(session.id, agent)[0];
    assert.equal(first?.request, 1, `the probe logged no compaction of ${agent}'s first request`);
    return first?.tokensBefore ?? 0;
  } finally {
    await factory.close();
    store.close();
    removeTestHome(home);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** A pinned model window whose prompt budget is the opening request plus `headroom` tokens. */
export interface PinnedWindow {
  contextWindow: number;
  maxTokens: number;
  promptBudget: number;
}

export function windowAbove(opening: number, headroom: number, maxTokens = 1000): PinnedWindow {
  const promptBudget = opening + headroom;
  const contextWindow = promptBudget + maxTokens;
  assert.ok(Math.floor(contextWindow / 4) >= maxTokens, "the window is too small to reserve the whole output cap");
  return { contextWindow, maxTokens, promptBudget };
}

/**
 * The headroom the usual three-turn script needs (a turn of 8 000 characters,
 * one of 4 000, then the hand-over): the second request is about 2 100 tokens
 * over the opening and fits, the third about 3 200 over and does not.
 */
export const THIRD_REQUEST_OVER = 2650;
