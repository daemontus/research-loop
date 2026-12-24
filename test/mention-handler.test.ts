/**
 * `MentionHandler` on its own, with a Factory that is only a `launch`: which
 * failures of a launch are tried again.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { FactoryStore } from "../src/daemon/store.ts";
import { FactoryError } from "../src/errors.ts";
import { mentionEvent } from "../src/github/fake-event-source.ts";
import { MentionHandler, type MentionHost } from "../src/github/mention-handler.ts";
import { waitFor } from "./helpers/daemon.ts";

const event = mentionEvent({
  commentId: 1,
  owner: "example",
  repo: "project",
  number: 12,
  actor: "octocat",
  body: '@bot one-shot "Do it"',
});

/** What a mention came to when every launch fails like this. */
async function outcomeOf(t: { after: (fn: () => void) => void }, failure: Error): Promise<{ action: string; launches: number }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-mention-handler-"));
  const store = new FactoryStore(path.join(dir, "factory.db"));
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let launches = 0;
  const project = { id: "widget", identity: "bot", allowlist: ["octocat"], replyToMentions: false };
  const handler = new MentionHandler(
    {
      store,
      projects: { forRepository: () => ({ project, ambiguous: [] }), find: () => project },
      identities: { resolve: () => ({ identity: { id: "bot" }, login: "bot", token: "t" }) },
      workflows: { names: () => ["one-shot"] },
      secrets: { redactAll: (text: string) => text },
      launch: async () => {
        launches += 1;
        throw failure;
      },
      log: () => {},
    } as unknown as MentionHost,
    { retryDelaysMs: [1, 1] },
  );
  handler.receive(event);
  const row = await waitFor("the mention to be given up", async () => {
    const mention = store.getMention("comment:1");
    return mention?.action === "failed" ? mention : null;
  });
  return { action: row.action, launches };
}

test("a launch that failed for a reason that passes is tried again; a refused one is not", async (t) => {
  for (const [status, code] of [[409, "disk_guard_active"], [409, "shutting_down"], [502, "source_unavailable"], [502, "github_api_error"]] as const) {
    assert.deepEqual(await outcomeOf(t, new FactoryError(status, code, "no")), { action: "failed", launches: 3 }, code);
  }
  for (const [status, code] of [[400, "invalid_source"], [400, "environment_not_built"], [409, "invalid_state"]] as const) {
    assert.deepEqual(await outcomeOf(t, new FactoryError(status, code, "no")), { action: "failed", launches: 1 }, code);
  }
});
