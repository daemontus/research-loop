/**
 * Seed a Session with a real Sandbox store, transcripts, caches, a `/skills`
 * view, scratch, Plans and usage records — **test-only**, no Podman, no daemon.
 *
 * This is how the retention tests (ticket 14) get a finished Session whose
 * disk content they can list, archive, delete and purge: the test writes the
 * SQLite rows, the JSONL transcripts and the Sandbox store into a temporary
 * data directory itself, exactly as the Factory would have. Call it before
 * starting a daemon on that directory (a finished Session is never run or
 * recovered) or drive an in-process `Factory` straight over the same directory.
 *
 * The Sandbox store's bottom Layer comes from a `host-path` source — a copy of
 * a fixture directory, so a Sandbox with two git repositories in it (for the
 * hazard scan) costs no mount at all. With `checkpoint: true` a second Layer is
 * frozen from an Overlay and integrated, which needs the host's
 * `fuse-overlayfs`; `hazards()` checks for it.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { resolvePaths } from "../../src/daemon/paths.ts";
import { FactoryStore } from "../../src/daemon/store.ts";
import { createSandbox, openSandbox, sandboxStoreRoot } from "../../src/sandbox/store.ts";
import { estimateCostMicros } from "../../src/usage/cost.ts";
import type { SessionStatus } from "../../src/schema.ts";
import { TranscriptWriter, transcriptPath } from "../../src/transcripts/transcript.ts";
import type { Message } from "@earendil-works/pi-ai";

export interface SeedUsageSpec {
  input: number;
  output: number;
  /** The USD-per-million-token rates to store with the request (unpriced when absent). */
  price?: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

export interface SeedRetentionSessionSpec {
  id?: string;
  prompt?: string;
  /** Default `completed`. */
  status?: SessionStatus;
  /** The error text of a failed Session. */
  error?: string | null;
  /**
   * A fixture directory copied into the Sandbox's bottom Layer (a `host-path`
   * source): two git repositories, or anything else the test wants there.
   */
  fixture?: string;
  /** Freeze and integrate a Checkpoint too (needs `fuse-overlayfs`; default false). */
  checkpoint?: boolean;
  /** The Session's Cache path directories (default true). */
  caches?: boolean;
  /** The Session's `/skills` view (default true). */
  skills?: boolean;
  /** Each Agent's scratch directory with a file in it (default true). */
  scratch?: boolean;
  /** A `plans/plan-1.json` under the Session's directory (default true). */
  plans?: boolean;
  /** One usage record per entry (default two: worker and reviewer, priced). */
  usage?: SeedUsageSpec[];
  /** The number of transcript entries to write per Agent (default 3; 0 writes none). */
  transcriptEntries?: number;
}

export interface SeededRetentionSession {
  id: string;
  agentIds: Record<string, string>;
  /** The Layer ids of the Sandbox stack, bottom -> top. */
  layers: string[];
  /** Host paths the test may check after a retention action. */
  paths: {
    sessionDir: string;
    sandbox: string;
    transcripts: Record<string, string>;
    caches: string;
    skills: string;
    scratch: Record<string, string>;
    plan: string;
  };
}

const PRICE = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

/** Whether the host can mount a `fuse-overlayfs` view (needed for Checkpoints and the hazard scan). */
export function hasFuseOverlayfs(): boolean {
  const result = spawnSync("fuse-overlayfs", ["--version"], { encoding: "utf8" });
  return result.status === 0;
}

/** True when the retention tests' Seam-1/2 cases can run on this host. */
export function retentionMechanismsOk(): { ok: boolean; reason: string } {
  if (!hasFuseOverlayfs()) return { ok: false, reason: "fuse-overlayfs is not installed on this host" };
  if (spawnSync("git", ["--version"], { encoding: "utf8" }).status !== 0) {
    return { ok: false, reason: "git is not available on this host" };
  }
  return { ok: true, reason: "" };
}

/**
 * Write one finished Session into `home`, with everything a real completed
 * Session leaves behind. Returns the ids and the host paths to look at.
 */
export function seedRetentionSession(
  home: string,
  spec: SeedRetentionSessionSpec = {},
): SeededRetentionSession {
  const paths = resolvePaths(home);
  const store = new FactoryStore(paths.database);
  try {
    const id = spec.id ?? `ses_${crypto.randomBytes(6).toString("hex")}`;
    const status: SessionStatus = spec.status ?? "completed";
    const sessionDir = path.join(paths.home, "sessions", id);
    const sandbox = sandboxStoreRoot(paths.home, id);
    fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });

    store.createSession({
      id,
      workflow: "one-shot",
      prompt: spec.prompt ?? "First line of the prompt\nand a second line that is not the title.",
      model: "faux/m1",
      autoApproveFinal: true,
      status,
      paused: false,
      environment: "default",
      image: null,
      secrets: [],
      skills: [],
    });
    if (spec.error !== undefined && spec.error !== null) {
      store.setSessionStatus(id, status, spec.error);
    }

    const agentIds: Record<string, string> = {};
    const transcripts: Record<string, string> = {};
    const scratch: Record<string, string> = {};
    for (const { slot, role } of [
      { slot: "worker", role: "worker" as const },
      { slot: "reviewer", role: "reviewer" as const },
    ]) {
      const agentId = `agt_${crypto.randomBytes(4).toString("hex")}`;
      agentIds[slot] = agentId;
      store.createAgent({ id: agentId, sessionId: id, slot, role, model: "faux/m1", status: "done" });
      const file = transcriptPath(paths.home, id, slot);
      transcripts[slot] = file;
      const count = spec.transcriptEntries ?? 3;
      if (count > 0) {
        const writer = new TranscriptWriter(file, { sessionId: id, agentId, slot });
        for (let seq = 1; seq <= count; seq += 1) {
          const message =
            seq === 1
              ? ({ role: "system", content: `seeded system prompt for the ${slot}`, timestamp: seq } as Message)
              : ({
                  role: "user",
                  content: [{ type: "text", text: `seeded entry ${seq} of the ${slot}` }],
                  timestamp: seq,
                } as Message);
          writer.append(
            seq === 1 ? { source: "system-prompt", message } : { source: "factory", purpose: "nudge", message },
          );
        }
        writer.close();
      }
      if (spec.scratch !== false) {
        const dir = path.join(sessionDir, "agents", slot, "scratch");
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(dir, "notes.txt"), `scratch notes of the ${slot}\n`);
        scratch[slot] = dir;
      }
    }

    // The Session's Cache path directories: a shared cache and one Agent's.
    const caches = path.join(sessionDir, "caches");
    if (spec.caches !== false) {
      fs.mkdirSync(path.join(caches, "shared", "c0"), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(caches, "shared", "c0", "built.bin"), Buffer.alloc(2048, 7));
    }
    // The Session's `/skills` view: a copy of one skill, mounted read-only at /skills.
    const skills = path.join(sessionDir, "skills");
    if (spec.skills !== false) {
      fs.mkdirSync(path.join(skills, "seeded-skill2"), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(skills, "seeded-skill2", "SKILL.md"), "---\nname: seeded-skill2\n---\n\nSeeded.\n");
      store.setSessionSkills(id, [{ name: "seeded-skill2", contentHash: "a".repeat(64) }]);
    }
    // A Plan (ticket 19/20 puts Plans here): archive keeps it, delete removes it.
    const plan = path.join(sessionDir, "plans", "plan-1.json");
    if (spec.plans !== false) {
      fs.mkdirSync(path.dirname(plan), { recursive: true, mode: 0o700 });
      fs.writeFileSync(plan, `${JSON.stringify({ id: "plan-1", tasks: [{ title: "the seeded task" }] }, null, 2)}\n`);
    }

    // The Sandbox store: a bottom Layer from a host-path source, and optionally
    // one integrated Checkpoint on top of it.
    const layers: string[] = [];
    if (spec.fixture !== undefined) {
      const created = createSandbox(
        { root: sandbox, source: { kind: "host-path", path: spec.fixture }, importRoots: [path.dirname(spec.fixture)] },
        {},
      );
      created.close();
      const opened = openSandbox({ root: sandbox }, { garbageCollect: false });
      try {
        layers.push(...opened.stack());
        if (spec.checkpoint === true) {
          const overlay = opened.openOverlay({ id: "seeder", label: "seeder" });
          fs.writeFileSync(path.join(overlay.view, "checkpoint.txt"), "written in the seeder's Overlay\n");
          const checkpoint = opened.checkpoint(overlay);
          const integrated = opened.integrate(checkpoint);
          if (integrated.status !== "applied") {
            throw new Error(`the seeded Checkpoint was not integrated: ${JSON.stringify(integrated)}`);
          }
          opened.discardOverlay(overlay);
          layers.push(checkpoint.id);
        }
      } finally {
        opened.close();
      }
    }

    // Usage records: one per entry, priced unless the entry says otherwise.
    const usageSpecs: SeedUsageSpec[] =
      spec.usage ??
      [
        { input: 1000, output: 100, price: PRICE },
        { input: 200, output: 10, price: PRICE },
      ];
    const slots = Object.keys(agentIds);
    usageSpecs.forEach((entry, index) => {
      const slot = slots[index % slots.length] as string;
      const agentId = agentIds[slot] as string;
      const price = entry.price ?? null;
      store.recordUsage({
        requestKey: `seed:${id}:${index}`,
        sessionId: id,
        agentId,
        slot,
        providerId: "faux",
        modelId: "m1",
        tokensInput: entry.input,
        tokensOutput: entry.output,
        tokensCacheRead: 0,
        tokensCacheWrite: 0,
        price,
        // The same estimate the Factory records: tokens × the rates, in micro-USD.
        costMicros:
          price === null
            ? null
            : estimateCostMicros({ input: entry.input, output: entry.output, cacheRead: 0, cacheWrite: 0 }, price),
      });
    });

    return {
      id,
      agentIds,
      layers,
      paths: { sessionDir, sandbox, transcripts, caches, skills, scratch, plan },
    };
  } finally {
    store.close();
  }
}

/** Everything under `dir`, as sorted relative paths: what remains after a retention action. */
export function listTree(dir: string): string[] {
  const out: string[] = [];
  const visit = (current: string, prefix: string): void => {
    let names: string[] = [];
    try {
      names = fs.readdirSync(current).sort();
    } catch {
      return;
    }
    for (const name of names) {
      const relative = prefix === "" ? name : `${prefix}/${name}`;
      out.push(relative);
      const abs = path.join(current, name);
      let stats: fs.Stats;
      try {
        stats = fs.lstatSync(abs);
      } catch {
        continue;
      }
      if (stats.isDirectory()) visit(abs, relative);
    }
  };
  visit(dir, "");
  return out;
}
