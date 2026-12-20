/**
 * Seed a data directory with a finished Session and its transcripts, using the
 * daemon's own store and transcript writer — **test-only**.
 *
 * This is how the 20 000-entry Dashboard test gets its synthetic Session: no
 * HTTP endpoint and no environment hook creates transcript content in the
 * daemon. The test writes the SQLite rows and the JSONL files into a temporary
 * data directory itself, before it starts a daemon on that directory. The
 * Session is `completed`, so the daemon never tries to run or recover it and no
 * Container or Podman image is involved.
 */
import crypto from "node:crypto";

import type { Message } from "@earendil-works/pi-ai";

import { resolvePaths } from "../../src/daemon/paths.ts";
import { FactoryStore } from "../../src/daemon/store.ts";
import type { SessionStatus } from "../../src/schema.ts";
import { TranscriptWriter, transcriptPath } from "../../src/transcripts/transcript.ts";

export interface SeedTranscriptSpec {
  /** The Agent Slot, e.g. `worker`. */
  slot: string;
  role: "worker" | "reviewer";
  /** How many entries to write; `seq` runs 1..count. */
  count: number;
  /** The text of entry `seq` (default: a short fixed line carrying the seq). */
  text?: (seq: number) => string;
}

export interface SeedSessionSpec {
  id?: string;
  prompt?: string;
  status?: SessionStatus;
  transcripts: SeedTranscriptSpec[];
}

export interface SeededSession {
  id: string;
  agentIds: Record<string, string>;
  /** Entries written per Slot. */
  counts: Record<string, number>;
}

/** A deterministic entry body of about 380 bytes, so the file size matches a real transcript's order of magnitude. */
export function fillerText(seq: number): string {
  return `entry ${seq}: ${"the synthetic transcript line carries a realistic amount of text ".repeat(5)}`;
}

/**
 * Write one finished `one-shot` Session into `home`. Call it before starting
 * the daemon on that data directory; the daemon picks the Session up as a
 * completed record.
 */
export function seedCompletedSession(home: string, spec: SeedSessionSpec): SeededSession {
  const paths = resolvePaths(home);
  const store = new FactoryStore(paths.database);
  try {
    const id = spec.id ?? `ses_${crypto.randomBytes(6).toString("hex")}`;
    const status: SessionStatus = spec.status ?? "completed";
    store.createSession({
      id,
      workflow: "one-shot",
      prompt: spec.prompt ?? "A synthetic Session seeded for the Dashboard test.",
      model: "faux/m1",
      autoApproveFinal: false,
      status,
      paused: false,
      environment: "default",
      image: null,
      secrets: [],
      skills: [],
    });
    const agentIds: Record<string, string> = {};
    const counts: Record<string, number> = {};
    for (const transcript of spec.transcripts) {
      const agentId = `agt_${crypto.randomBytes(4).toString("hex")}`;
      agentIds[transcript.slot] = agentId;
      store.createAgent({
        id: agentId,
        sessionId: id,
        slot: transcript.slot,
        role: transcript.role,
        model: "faux/m1",
        status: "done",
      });
      const writer = new TranscriptWriter(transcriptPath(home, id, transcript.slot), {
        sessionId: id,
        agentId,
        slot: transcript.slot,
      });
      const text = transcript.text ?? fillerText;
      for (let seq = 1; seq <= transcript.count; seq += 1) {
        const message =
          seq === 1
            ? ({ role: "system", content: `synthetic system prompt for ${transcript.slot}`, timestamp: seq } as Message)
            : ({
                role: "user",
                content: [{ type: "text", text: text(seq) }],
                timestamp: seq,
              } as Message);
        writer.append(
          seq === 1
            ? { source: "system-prompt", message }
            : { source: "factory", purpose: "nudge", message },
        );
      }
      writer.close();
      counts[transcript.slot] = transcript.count;
    }
    return { id, agentIds, counts };
  } finally {
    store.close();
  }
}
