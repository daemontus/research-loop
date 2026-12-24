/**
 * What the store keeps for GitHub: Bindings that are released when their
 * Session ends, the poller's cursors, the mentions, and the migration of a
 * database from before them.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { FactoryStore, MIGRATIONS, SCHEMA_VERSION } from "../src/daemon/store.ts";
import { BindingService } from "../src/github/bindings.ts";
import { newRepositoryCursor, type BindingCursor } from "../src/github/diff.ts";
import type { WatchTarget } from "../src/github/event-source.ts";
import { mentionEvent } from "../src/github/fake-event-source.ts";

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-github-store-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function openStore(t: { after: (fn: () => void) => void }): FactoryStore {
  const store = new FactoryStore(path.join(tempDir(t), "factory.db"));
  t.after(() => store.close());
  for (const id of ["ses_a", "ses_b"]) addSession(store, id);
  return store;
}

function addSession(store: FactoryStore, id: string, mentionKey?: string): void {
  store.createSession({
    id,
    workflow: "one-shot",
    prompt: "p",
    model: "faux/m1",
    autoApproveFinal: false,
    status: "working",
    environment: "default",
    image: null,
    secrets: [],
    skills: [],
    ...(mentionKey === undefined ? {} : { mentionKey }),
  });
}

function bind(store: FactoryStore, id: string, sessionId: string, repo = "Example/Project") {
  const [owner, name] = repo.split("/") as [string, string];
  return store.createBinding({
    id,
    sessionId,
    agent: "worker",
    host: "github.com",
    owner,
    repo: name,
    kind: "pr",
    number: 7,
    url: `https://github.com/${repo}/pull/7`,
    title: null,
  });
}

test("a Binding holds its resource whatever the case, until its Session is over", (t) => {
  for (const end of ["completed", "failed", "aborted", "archived"] as const) {
    const store = openStore(t);
    bind(store, "bnd_1", "ses_a");
    assert.equal(store.getBindingByResource("github.com", "example", "PROJECT", "pr", 7)?.id, "bnd_1");
    assert.throws(() => bind(store, "bnd_2", "ses_b", "example/project"), /UNIQUE/);
    store.setSessionStatus("ses_a", "awaiting_final_approval");
    assert.equal(store.listOpenBindings().length, 1, "waiting for Final approval is not over");

    if (end === "archived") store.setSessionArchived("ses_a", true);
    else store.setSessionStatus("ses_a", end);
    assert.equal(store.getBindingByResource("github.com", "example", "project", "pr", 7), null, end);
    assert.deepEqual(store.listOpenBindings(), [], end);
    const [released] = store.listBindings({ sessionId: "ses_a" });
    assert.notEqual(released?.releasedAt, null, "the row stays, for the pull request's link");
    bind(store, "bnd_2", "ses_b", "example/project");
    assert.equal(store.getBindingByResource("github.com", "example", "project", "pr", 7)?.sessionId, "ses_b");
  }
});

test("cursors are stored per Binding and per repository", (t) => {
  const store = openStore(t);
  bind(store, "bnd_1", "ses_a");
  assert.equal(store.bindingCursor("bnd_1"), null);
  const cursor: BindingCursor = { state: "open", comments: [1], reviewComments: [], reviews: [2], held: [], ci: null };
  store.setBindingCursor("bnd_1", cursor);
  store.setBindingCursor("bnd_1", { ...cursor, comments: [1, 3] });
  assert.deepEqual(store.bindingCursor("bnd_1"), { ...cursor, comments: [1, 3] });
  const repository = newRepositoryCursor(0);
  store.setRepositoryCursor("bot@example/project", repository);
  assert.deepEqual(store.repositoryCursor("bot@example/project"), repository);
  assert.equal(store.repositoryCursor("other@example/project"), null);
});

test("a mention is claimed once, and its Session is stored in the same write", (t) => {
  const store = openStore(t);
  const event = mentionEvent({ commentId: 9, owner: "example", repo: "project", number: 1, actor: "alice", body: "@bot hi" });
  assert.equal(store.claimMention("comment:9", event)?.action, "received");
  assert.equal(store.claimMention("comment:9", event), null);
  assert.notEqual(store.claimMention("review_comment:9", event), null, "an inline comment with the same number is another one");
  addSession(store, "ses_c", "comment:9");
  assert.equal(store.getMention("comment:9")?.sessionId, "ses_c");
  assert.deepEqual(store.listUnsettledMentions().map((row) => row.key), ["comment:9", "review_comment:9"]);
  store.updateMention("comment:9", { action: "started" });
  assert.deepEqual(store.listUnsettledMentions().map((row) => row.key), ["review_comment:9"]);
  assert.deepEqual(store.listMentions({ sessionId: "ses_c" }).map((row) => row.event?.body), ["@bot hi"]);
});

test("a transaction that fails leaves nothing, a nested one included", (t) => {
  const store = openStore(t);
  assert.throws(() =>
    store.transaction(() => {
      store.transaction(() => bind(store, "bnd_1", "ses_a"));
      throw new Error("no");
    }),
  );
  assert.deepEqual(store.listBindings(), []);
  bind(store, "bnd_1", "ses_a");
  assert.equal(store.listBindings().length, 1);
});

test("a version 26 database keeps its Bindings and mentions, and frees what a finished Session held", (t) => {
  const file = path.join(tempDir(t), "factory.db");
  const old = new DatabaseSync(file);
  for (const sql of MIGRATIONS.slice(0, 26)) old.exec(sql);
  old.prepare("INSERT INTO meta (key, value) VALUES ('schemaVersion', '26')").run();
  const at = "2026-01-01T00:00:00.000Z";
  for (const [id, status] of [["s_done", "completed"], ["s_first", "working"], ["s_second", "working"]] as const) {
    old
      .prepare("INSERT INTO sessions (id, workflow, prompt, model, status, created_at, updated_at) VALUES (?, 'one-shot', 'p', 'm', ?, ?, ?)")
      .run(id, status, at, at);
  }
  const binding = old.prepare(
    "INSERT INTO bindings (id, session_id, agent, host, owner, repo, kind, number, url, state, created_at, updated_at) " +
      "VALUES (?, ?, 'worker', 'github.com', ?, 'project', 'pr', ?, 'u', 'open', ?, ?)",
  );
  binding.run("b_done", "s_done", "example", 1, at, at);
  binding.run("b_first", "s_first", "example", 2, at, at);
  binding.run("b_second", "s_second", "Example", 2, at, at);
  const mention = old.prepare(
    "INSERT INTO mention_commands (comment_id, mention_id, owner, repo, number, resource_kind, actor, action, created_at, updated_at) " +
      "VALUES (?, 'm', 'example', 'project', 1, 'issue', 'alice', ?, ?, ?)",
  );
  mention.run(1, "started", at, at);
  mention.run(2, "received", at, at);
  old.close();

  const store = new FactoryStore(file);
  t.after(() => store.close());
  assert.equal(store.schemaVersion(), SCHEMA_VERSION);
  assert.deepEqual(store.listOpenBindings().map((row) => row.id), ["b_first"]);
  assert.equal(store.listBindings().length, 3);
  assert.equal(store.getMention("comment:1")?.action, "started");
  assert.equal(store.getMention("comment:2")?.action, "failed", "its text was never stored, so it cannot be taken up");
  assert.deepEqual(store.listUnsettledMentions(), []);
});

test("a pull request watched as a draft is announced once, when it is ready for review", (t) => {
  const store = openStore(t);
  const { id } = bind(store, "bnd_1", "ses_a");
  const raised: string[] = [];
  const unused = {} as never;
  const bindings = new BindingService({
    store,
    github: unused,
    identities: unused,
    projects: unused,
    secrets: unused,
    publish: () => {},
    notify: (input) => raised.push(`${input.kind} ${input.dedupeKey}`),
    log: () => {},
  });
  const target = { bindingId: id } as WatchTarget;
  const look = (draft: boolean): void =>
    bindings.observe(target, {
      state: "open",
      finishedAt: null,
      draft,
      title: "Fix the parser",
      comments: [],
      reviewComments: [],
      reviews: [],
      ci: null,
    });
  look(true);
  assert.deepEqual(raised, []);
  assert.equal(store.getBinding(id)?.title, "Fix the parser");
  look(false);
  assert.deepEqual(raised, ["pr_ready pr_ready:ses_a:7"]);
});
