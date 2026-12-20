/**
 * Seam 1: the Provider API, model metadata, Provider limits and the
 * owner-only secrets file.
 *
 * No real Provider is ever contacted: a catalog Provider is created with a
 * sentinel key and never called, and the custom endpoint of these tests is a
 * loopback stub server this file starts itself.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Value } from "typebox/value";

import {
  ApiError,
  CatalogProvider as CatalogProviderSchema,
  CatalogProviderListResponse,
  DiscoverModelsResponse,
  Provider as ProviderSchema,
  ProviderListResponse,
  type Provider,
} from "../src/schema.ts";
import { keyIsMasked, maskKey } from "../src/secrets/secrets-file.ts";
import {
  getJson,
  postJson,
  sendMethod,
  startDaemonProcess,
  waitFor,
  type ApiResponse,
  type DaemonHandle,
} from "./helpers/daemon.ts";
import { readTrace, sessionOf, waitForStatus, writeScript } from "./helpers/session.ts";

/** A sentinel key: it must never come back out of the API. */
const CATALOG_KEY = "sk-ant-api03-SENTINEL-catalog-key-9876";
const ROTATED_KEY = "sk-ant-api03-SENTINEL-rotated-key-5432";
const CUSTOM_KEY = "sk-local-SENTINEL-endpoint-key-1122";

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Send a JSON body with any method and read the answer. */
async function sendJson(
  url: string,
  token: string | undefined,
  method: string,
  body?: unknown,
): Promise<ApiResponse> {
  const headers: Record<string, string> = {};
  if (token !== undefined) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(url, {
    method,
    headers,
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
  const text = await response.text();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: response.status, body: parsed, headers: response.headers };
}

function providerOf(body: unknown): Provider {
  assert.ok(Value.Check(ProviderSchema, body), `a Provider body: ${JSON.stringify(body)}`);
  return body as Provider;
}

async function listProviders(daemon: DaemonHandle): Promise<Provider[]> {
  const { status, body } = await getJson(`${daemon.url}/api/providers`, daemon.token);
  assert.equal(status, 200, JSON.stringify(body));
  assert.ok(Value.Check(ProviderListResponse, body), "the list matches the shared schema");
  return (body as ProviderListResponse).providers;
}

/** A loopback OpenAI-compatible stub: `GET /v1/models` answers the model list. */
interface Stub {
  baseUrl: string;
  requests: Array<{ url: string; authorization: string | undefined }>;
  setModels(models: unknown): void;
  setStatus(status: number): void;
  close(): Promise<void>;
}

async function startStub(t: { after: (fn: () => void) => void }): Promise<Stub> {
  const requests: Array<{ url: string; authorization: string | undefined }> = [];
  let models: unknown = {
    object: "list",
    data: [
      { id: "llama-3.2-3b", object: "model", context_length: 32768, max_completion_tokens: 4096 },
      { id: "qwen2.5-7b", object: "model", name: "Qwen 2.5 7B" },
    ],
  };
  let status = 200;
  const server = http.createServer((req, res) => {
    requests.push({ url: req.url ?? "", authorization: req.headers.authorization });
    if (status !== 200) {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "the stub is unhappy" } }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(models));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    setModels(next: unknown) {
      models = next;
    },
    setStatus(next: number) {
      status = next;
    },
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Every file under `<home>/sessions`, read as text (transcripts, prompts, ...). */
function sessionFiles(home: string): string[] {
  const root = path.join(home, "sessions");
  if (!fs.existsSync(root)) return [];
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(fs.readFileSync(full, "utf8"));
    }
  };
  walk(root);
  return out;
}

test("the built-in faux Provider is there from the start, and pi-ai's catalog can be browsed", async (t) => {
  const daemon = await startDaemonProcess();
  t.after(() => daemon.stop());

  const providers = await listProviders(daemon);
  assert.deepEqual(
    providers.map((provider) => [provider.id, provider.kind, provider.builtIn, provider.hasKey]),
    [["faux", "faux", true, false]],
  );
  const faux = providers[0] as Provider;
  assert.equal(faux.limits.concurrency, null, "no concurrency cap by default");
  assert.equal(faux.limits.requestBudget, null);
  assert.equal(faux.limits.outage.budgetMs, 0, "the built-in faux Provider does not wait out outages");
  assert.equal(faux.limits.throttle.maxRetries, 0);

  // The catalog lists what this build can add, with how many models each has.
  const catalog = await getJson(`${daemon.url}/api/providers/catalog`, daemon.token);
  assert.equal(catalog.status, 200, JSON.stringify(catalog.body));
  assert.ok(Value.Check(CatalogProviderListResponse, catalog.body), "the catalog list matches the shared schema");
  const entries = (catalog.body as CatalogProviderListResponse).providers;
  const anthropic = entries.find((entry) => entry.id === "anthropic");
  assert.ok(anthropic !== undefined, "anthropic is in the catalog");
  assert.equal(anthropic.name, "Anthropic");
  assert.ok(anthropic.modelCount > 0);
  assert.equal(anthropic.configured, false);
  assert.ok(
    entries.some((entry) => entry.id === "openrouter") && entries.some((entry) => entry.id === "opencode"),
    "the catalog holds the Providers the Operator expects",
  );

  // One catalog Provider, with its model metadata.
  const one = await getJson(`${daemon.url}/api/providers/catalog/anthropic`, daemon.token);
  assert.equal(one.status, 200);
  assert.ok(Value.Check(CatalogProviderSchema, one.body), "one catalog Provider matches the shared schema");
  const models = (one.body as { models: Array<Record<string, unknown>> }).models;
  assert.equal(models.length, anthropic.modelCount);
  const first = models[0] as { id: string; contextWindow: number; maxTokens: number; reasoningLevels: string[]; cost: unknown };
  assert.ok(first.contextWindow > 0, "the catalog knows the context window of its models");
  assert.ok(first.maxTokens > 0, "and the output cap");
  assert.ok(Array.isArray(first.reasoningLevels), "and the reasoning levels");
  assert.ok(first.cost !== null, "and the price, which ticket 13 needs");

  // An unknown catalog Provider is a 404; the catalog itself is not a Provider.
  assert.equal((await getJson(`${daemon.url}/api/providers/catalog/nope`, daemon.token)).status, 404);
  assert.equal((await getJson(`${daemon.url}/api/providers/nope`, daemon.token)).status, 404);
});

test("a catalog Provider stays configured without its key ever coming back out", async (t) => {
  const dir = tempDir(t, "pat-a-mat-providers-");
  const trace = path.join(dir, "trace.jsonl");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [{ toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "ok" } }] }],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "ok", verification: [] } }] }],
    },
  });
  const daemon = await startDaemonProcess({
    env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: trace },
  });
  t.after(() => daemon.stop());

  const created = await postJson(`${daemon.url}/api/providers`, daemon.token, {
    kind: "catalog",
    id: "anthropic",
    apiKey: CATALOG_KEY,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const provider = providerOf(created.body);
  assert.equal(provider.id, "anthropic");
  assert.equal(provider.kind, "catalog");
  assert.equal(provider.name, "Anthropic");
  assert.equal(provider.baseUrl, "https://api.anthropic.com");
  assert.equal(provider.api, "anthropic-messages");
  assert.equal(provider.hasKey, true);
  assert.equal(provider.keyMask, maskKey(CATALOG_KEY));
  assert.ok(keyIsMasked(CATALOG_KEY, provider.keyMask ?? ""));
  assert.ok(provider.models.length > 0, "the catalog's models came with it");
  assert.ok(provider.models.every((model) => model.overrides.length === 0));
  assert.equal(created.headers.get("location"), "/api/providers/anthropic");

  // The key is in the owner-only secrets file, and nowhere else on disk.
  const secretsPath = path.join(daemon.home, "secrets.json");
  assert.equal(fs.statSync(secretsPath).mode & 0o777, 0o600, "the secrets file is 0600");
  assert.deepEqual(JSON.parse(fs.readFileSync(secretsPath, "utf8")), {
    version: 1,
    secrets: { "provider/anthropic": CATALOG_KEY },
  });

  // Every response path: create, get, list, patch, limits, key, catalog.
  const responses: unknown[] = [
    created.body,
    (await getJson(`${daemon.url}/api/providers/anthropic`, daemon.token)).body,
    (await getJson(`${daemon.url}/api/providers`, daemon.token)).body,
    (await sendJson(`${daemon.url}/api/providers/anthropic`, daemon.token, "PATCH", { name: "Anthropic (work)" })).body,
    (await sendJson(`${daemon.url}/api/providers/anthropic/limits`, daemon.token, "PUT", { concurrency: 2 })).body,
    (await sendJson(`${daemon.url}/api/providers/anthropic/key`, daemon.token, "PUT", { apiKey: ROTATED_KEY })).body,
  ];
  for (const body of responses) {
    const text = JSON.stringify(body);
    assert.equal(text.includes(CATALOG_KEY), false, `the key leaked: ${text.slice(0, 400)}`);
    assert.equal(text.includes(ROTATED_KEY), false, `the new key leaked: ${text.slice(0, 400)}`);
  }
  const rotated = providerOf(responses[5]);
  assert.equal(rotated.keyMask, maskKey(ROTATED_KEY), "the mask moved with the key");
  assert.notEqual(rotated.keyMask, maskKey(CATALOG_KEY));
  assert.equal(JSON.parse(fs.readFileSync(secretsPath, "utf8")).secrets["provider/anthropic"], ROTATED_KEY);

  // Now run a Session next to that key: nothing of the Session holds it, and
  // neither does anything the daemon logged.
  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "a Session while a Provider key is configured",
    model: "faux/m1",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const done = await waitForStatus(daemon, sessionOf(launched.body).id, ["completed", "failed"]);
  assert.equal(done.status, "completed", done.error ?? "");
  assert.ok(readTrace(trace).length >= 2, "the Session really ran");
  for (const text of [...sessionFiles(daemon.home), daemon.output()]) {
    assert.equal(text.includes(CATALOG_KEY), false, "the old key is in neither a Session file nor the log");
    assert.equal(text.includes(ROTATED_KEY), false, "the new key is in neither a Session file nor the log");
  }
  assert.match(daemon.output(), /provider anthropic: API key set \(••••/);

  // Removing the key leaves the Provider, without a key.
  const stripped = await sendJson(`${daemon.url}/api/providers/anthropic/key`, daemon.token, "DELETE");
  assert.equal(stripped.status, 200);
  const keyless = providerOf(stripped.body);
  assert.equal(keyless.hasKey, false);
  assert.equal(keyless.keyMask, null);
  assert.equal(JSON.parse(fs.readFileSync(secretsPath, "utf8")).secrets["provider/anthropic"], undefined);
});

test("a custom endpoint is added with typed model ids, and nothing is fetched", async (t) => {
  const stub = await startStub(t);
  const daemon = await startDaemonProcess();
  t.after(() => daemon.stop());

  const created = await postJson(`${daemon.url}/api/providers`, daemon.token, {
    kind: "custom",
    id: "local-llama",
    name: "Local llama",
    baseUrl: `${stub.baseUrl}/`,
    apiKey: CUSTOM_KEY,
    models: ["llama-3.2-3b", "qwen2.5-7b"],
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const provider = providerOf(created.body);
  assert.equal(provider.kind, "custom");
  assert.equal(provider.name, "Local llama");
  assert.equal(provider.baseUrl, stub.baseUrl, "a trailing slash is normalised away");
  assert.equal(provider.api, "openai-completions");
  assert.equal(provider.hasKey, true);
  assert.equal(provider.keyMask, maskKey(CUSTOM_KEY));
  assert.deepEqual(
    provider.models.map((model) => model.id),
    ["llama-3.2-3b", "qwen2.5-7b"],
  );
  assert.equal(provider.models[0]?.contextWindow, null, "typed by hand: the metadata is unknown");
  assert.equal(provider.models[0]?.cost, null);
  assert.deepEqual(provider.models[0]?.reasoningLevels, []);
  assert.equal(stub.requests.length, 0, "no model list was asked for");

  // A missing base URL, an empty model list and a bad base URL are refused.
  for (const [body, pattern] of [
    [{ kind: "custom", id: "no-url", models: ["m"] }, /baseUrl/],
    [{ kind: "custom", id: "no-models", baseUrl: stub.baseUrl }, /models/],
    [{ kind: "custom", id: "bad-url", baseUrl: "not a url", models: ["m"] }, /base URL/],
    [{ kind: "custom", id: "bad-scheme", baseUrl: "ftp://example.com/v1", models: ["m"] }, /http/],
  ] as Array<[Record<string, unknown>, RegExp]>) {
    const response = await postJson(`${daemon.url}/api/providers`, daemon.token, body);
    assert.equal(response.status, 400, `${JSON.stringify(body)}: ${JSON.stringify(response.body)}`);
    assert.equal((response.body as { error: { code: string } }).error.code, "invalid_request");
    assert.match((response.body as { error: { message: string } }).error.message, pattern);
  }
});

test("discovery asks a loopback endpoint for its model list, and only when asked", async (t) => {
  const stub = await startStub(t);
  const daemon = await startDaemonProcess();
  t.after(() => daemon.stop());

  // Create with discovery: the stub is asked once, with the key.
  const created = await postJson(`${daemon.url}/api/providers`, daemon.token, {
    kind: "custom",
    id: "stub-endpoint",
    baseUrl: stub.baseUrl,
    apiKey: CUSTOM_KEY,
    discoverModels: true,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const provider = providerOf(created.body);
  assert.equal(stub.requests.length, 1, "the endpoint was asked once");
  assert.equal(stub.requests[0]?.url, "/v1/models");
  assert.equal(stub.requests[0]?.authorization, `Bearer ${CUSTOM_KEY}`, "with the stored key");
  assert.deepEqual(
    provider.models.map((model) => model.id),
    ["llama-3.2-3b", "qwen2.5-7b"],
  );
  const llama = provider.models[0];
  assert.equal(llama?.contextWindow, 32768, "the endpoint's context window is recorded");
  assert.equal(llama?.maxTokens, 4096);
  assert.equal(provider.models[1]?.name, "Qwen 2.5 7B");
  assert.equal(provider.models[1]?.contextWindow, null, "what the endpoint did not say stays unknown");

  // Discovery again later picks up a new model and keeps the one it dropped.
  stub.setModels({ object: "list", data: [{ id: "llama-3.2-3b", context_length: 65536 }, { id: "mistral-7b" }] });
  const rediscovered = await sendJson(`${daemon.url}/api/providers/stub-endpoint/discover`, daemon.token, "POST");
  assert.equal(rediscovered.status, 200, JSON.stringify(rediscovered.body));
  assert.ok(Value.Check(DiscoverModelsResponse, rediscovered.body), "the answer matches the shared schema");
  const answer = rediscovered.body as DiscoverModelsResponse;
  assert.deepEqual(answer.discovered, ["llama-3.2-3b", "mistral-7b"]);
  assert.equal(answer.kept, 1, "qwen2.5-7b is kept although the endpoint no longer lists it");
  assert.deepEqual(
    answer.provider.models.map((model) => model.id),
    ["llama-3.2-3b", "mistral-7b", "qwen2.5-7b"],
  );
  assert.equal(
    answer.provider.models[0]?.contextWindow,
    65536,
    "the discovered value is refreshed, since the Operator pinned nothing",
  );

  // A model the Operator pinned keeps their value through a discovery.
  await sendJson(`${daemon.url}/api/providers/stub-endpoint/models/llama-3.2-3b`, daemon.token, "PUT", {
    contextWindow: 8000,
  });
  stub.setModels({ object: "list", data: [{ id: "llama-3.2-3b", context_length: 65536 }] });
  const again = await sendJson(`${daemon.url}/api/providers/stub-endpoint/discover`, daemon.token, "POST");
  const pinned = (again.body as DiscoverModelsResponse).provider.models.find((model) => model.id === "llama-3.2-3b");
  assert.equal(pinned?.contextWindow, 8000, "the override wins over what discovery found");
  assert.deepEqual(pinned?.overrides, ["contextWindow"]);

  // A failed discovery is a clear 400 and changes nothing.
  stub.setStatus(500);
  const failed = await sendJson(`${daemon.url}/api/providers/stub-endpoint/discover`, daemon.token, "POST");
  assert.equal(failed.status, 400, JSON.stringify(failed.body));
  assert.equal((failed.body as { error: { code: string } }).error.code, "discovery_failed");
  assert.match((failed.body as { error: { message: string } }).error.message, /500/);
  assert.equal(JSON.stringify(failed.body).includes(CUSTOM_KEY), false, "the key is not in the error");

  // Creating a Provider whose endpoint cannot be reached leaves nothing behind.
  const broken = await postJson(`${daemon.url}/api/providers`, daemon.token, {
    kind: "custom",
    id: "unreachable",
    baseUrl: stub.baseUrl,
    apiKey: CUSTOM_KEY,
    discoverModels: true,
  });
  assert.equal(broken.status, 400);
  assert.equal((broken.body as { error: { code: string } }).error.code, "discovery_failed");
  assert.equal((await getJson(`${daemon.url}/api/providers/unreachable`, daemon.token)).status, 404);
  const secretsFile = JSON.parse(fs.readFileSync(path.join(daemon.home, "secrets.json"), "utf8")) as {
    secrets: Record<string, string>;
  };
  assert.equal(secretsFile.secrets["provider/unreachable"], undefined, "no key was stored for the failed Provider");
});

test("model metadata is editable, overrides win over discovery, and clearing a field reverts it", async (t) => {
  const home = path.join(tempDir(t, "pat-a-mat-providers-"), "home");
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const daemon = await startDaemonProcess({ home });
  t.after(() => daemon.stop());

  const created = await postJson(`${daemon.url}/api/providers`, daemon.token, {
    kind: "catalog",
    id: "anthropic",
    apiKey: CATALOG_KEY,
  });
  const provider = providerOf(created.body);
  const model = provider.models[0];
  assert.ok(model !== undefined);
  const discoveredWindow = model.contextWindow;
  assert.ok(discoveredWindow !== null && discoveredWindow > 0);

  // Pin a context window, a name, an output cap, reasoning levels and a price.
  const pinned = await sendJson(
    `${daemon.url}/api/providers/anthropic/models/${encodeURIComponent(model.id)}`,
    daemon.token,
    "PUT",
    {
      name: "My name for it",
      contextWindow: 123456,
      maxTokens: 4096,
      reasoningLevels: ["low", "high"],
      cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0.25 },
    },
  );
  assert.equal(pinned.status, 200, JSON.stringify(pinned.body));
  const after = providerOf(pinned.body).models.find((entry) => entry.id === model.id);
  assert.equal(after?.name, "My name for it");
  assert.equal(after?.contextWindow, 123456);
  assert.equal(after?.maxTokens, 4096);
  assert.deepEqual(after?.reasoningLevels, ["low", "high"]);
  assert.deepEqual(after?.cost, { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0.25 });
  assert.deepEqual([...(after?.overrides ?? [])].sort(), [
    "contextWindow",
    "cost",
    "maxTokens",
    "name",
    "reasoningLevels",
  ]);

  // The edit persists across a daemon restart: it is in the store, not memory.
  await daemon.stop();
  const restarted = await startDaemonProcess({ home });
  t.after(() => restarted.stop());
  const reread = providerOf((await getJson(`${restarted.url}/api/providers/anthropic`, restarted.token)).body);
  const persisted = reread.models.find((entry) => entry.id === model.id);
  assert.equal(persisted?.contextWindow, 123456, "the pinned value survived the restart");
  assert.equal(persisted?.overrides.length, 5);

  // Clearing a field hands it back to the discovered value; the rest stays pinned.
  const cleared = await sendJson(
    `${restarted.url}/api/providers/anthropic/models/${encodeURIComponent(model.id)}`,
    restarted.token,
    "PUT",
    { contextWindow: null },
  );
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  const reverted = providerOf(cleared.body).models.find((entry) => entry.id === model.id);
  assert.equal(reverted?.contextWindow, discoveredWindow, "the catalog's value is back");
  assert.equal(reverted?.maxTokens, 4096, "the other pins are untouched");
  assert.equal(reverted?.overrides.includes("contextWindow"), false);

  // A model can be added to a Provider by hand.
  const added = await sendJson(`${restarted.url}/api/providers/anthropic/models/claude-handmade`, restarted.token, "PUT", {
    contextWindow: 2000,
  });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  const handmade = providerOf(added.body).models.find((entry) => entry.id === "claude-handmade");
  assert.equal(handmade?.contextWindow, 2000);
  assert.deepEqual(handmade?.overrides, ["contextWindow"]);

  // And dropped again.
  const dropped = await sendJson(`${restarted.url}/api/providers/anthropic/models/claude-handmade`, restarted.token, "DELETE");
  assert.equal(dropped.status, 200);
  assert.equal(
    providerOf(dropped.body).models.some((entry) => entry.id === "claude-handmade"),
    false,
  );
  const missing = await sendJson(`${restarted.url}/api/providers/anthropic/models/nope`, restarted.token, "DELETE");
  assert.equal(missing.status, 404);
});

test("Provider limits round-trip, per-model overrides included, and bad limits are refused", async (t) => {
  const daemon = await startDaemonProcess();
  t.after(() => daemon.stop());

  const before = (await listProviders(daemon))[0] as Provider;
  assert.equal(before.limits.concurrency, null);
  assert.deepEqual(before.limits.perModel, {});

  const set = await sendJson(`${daemon.url}/api/providers/faux/limits`, daemon.token, "PUT", {
    concurrency: 3,
    requestBudget: { requests: 100, windowMs: 3_600_000 },
    throttle: { baseMs: 2000, maxMs: 60_000, maxRetries: 5, jitter: 0.1 },
    outage: { baseMs: 10_000, maxMs: 600_000, budgetMs: 3_600_000, jitter: 0 },
    perModel: { m1: { concurrency: 1, requestBudget: { requests: 10, windowMs: 1000 } } },
  });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  const limits = providerOf(set.body).limits;
  assert.equal(limits.concurrency, 3);
  assert.deepEqual(limits.requestBudget, { requests: 100, windowMs: 3_600_000 });
  assert.equal(limits.throttle.maxRetries, 5);
  assert.equal(limits.outage.baseMs, 10_000);
  assert.deepEqual(limits.perModel, { m1: { concurrency: 1, requestBudget: { requests: 10, windowMs: 1000 } } });

  // A partial update keeps what it does not mention.
  const partial = await sendJson(`${daemon.url}/api/providers/faux/limits`, daemon.token, "PUT", { concurrency: null });
  const after = providerOf(partial.body).limits;
  assert.equal(after.concurrency, null, "explicitly unlimited again");
  assert.equal(after.throttle.maxRetries, 5, "the rest is untouched");
  assert.deepEqual(after.perModel, limits.perModel);

  // An empty override means "no override".
  const cleared = await sendJson(`${daemon.url}/api/providers/faux/limits`, daemon.token, "PUT", {
    perModel: { m1: {}, m2: { concurrency: 2 } },
  });
  assert.deepEqual(providerOf(cleared.body).limits.perModel, { m2: { concurrency: 2 } });

  // Bad limits are refused, and the stored limits are unchanged.
  for (const body of [
    { concurrency: 0 },
    { concurrency: "two" },
    { requestBudget: { requests: 0, windowMs: 1000 } },
    { requestBudget: { requests: 1, windowMs: 0 } },
    { throttle: { baseMs: 1, maxMs: 1, maxRetries: 1 } },
    { outage: { baseMs: -1, maxMs: 1, budgetMs: 1 } },
    { perModel: { m1: { concurrency: -1 } } },
    { concurrency: 1, extra: true },
  ]) {
    const response = await sendJson(`${daemon.url}/api/providers/faux/limits`, daemon.token, "PUT", body);
    assert.equal(response.status, 400, `${JSON.stringify(body)}: ${JSON.stringify(response.body)}`);
    assert.equal((response.body as { error: { code: string } }).error.code, "invalid_request");
  }
  const unchanged = providerOf((await getJson(`${daemon.url}/api/providers/faux`, daemon.token)).body);
  assert.equal(unchanged.limits.throttle.maxRetries, 5);
  assert.deepEqual(unchanged.limits.perModel, { m2: { concurrency: 2 } });
});

test("a launch is refused cleanly when its Provider or model is not configured", async (t) => {
  const dir = tempDir(t, "pat-a-mat-providers-");
  const scriptFile = writeScript(dir, "faux-script.json", { agents: { worker: [], reviewer: [] } });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());

  /**
   * Every launch here must be refused before a request could be made: no
   * Session of this test ever runs on a configured Provider, because that
   * would be a real request to a real endpoint.
   */
  async function expectRefusal(model: string, code: string, message: RegExp): Promise<void> {
    const response = await postJson(`${daemon.url}/api/sessions`, daemon.token, { prompt: "x", model });
    assert.equal(response.status, 400, `${model}: ${JSON.stringify(response.body)}`);
    assert.ok(Value.Check(ApiError, response.body), "the failure uses the ApiError body");
    const error = (response.body as { error: { code: string; message: string } }).error;
    assert.equal(error.code, code, `${model}: ${JSON.stringify(response.body)}`);
    assert.match(error.message, message, model);
    assert.match(error.message, /api\/providers|faux|model|Provider/, "the message says what to do about it");
  }

  // A Provider nobody configured, and a malformed model string.
  await expectRefusal("nope/m1", "provider_not_configured", /no Provider "nope" is configured/);
  await expectRefusal("no-slash", "unsupported_model", /must look like/);
  // A catalog Provider that was never added.
  await expectRefusal("anthropic/claude-fable-5", "provider_not_configured", /Provider "anthropic" is not configured/);

  // A catalog Provider that was added without a key: refused before any
  // request could be made with a missing key.
  const keyless = await postJson(`${daemon.url}/api/providers`, daemon.token, { kind: "catalog", id: "anthropic" });
  assert.equal(keyless.status, 201, JSON.stringify(keyless.body));
  await expectRefusal("anthropic/claude-fable-5", "provider_not_configured", /has no API key/);

  // A custom Provider whose model list does not hold the model asked for, and
  // one that has the model but no key yet.
  const custom = await postJson(`${daemon.url}/api/providers`, daemon.token, {
    kind: "custom",
    id: "local-llama",
    baseUrl: "http://127.0.0.1:1/v1",
    models: ["llama-3.2-3b"],
  });
  assert.equal(custom.status, 201, JSON.stringify(custom.body));
  await expectRefusal("local-llama/other-model", "unsupported_model", /has no model "other-model"; it has: llama-3.2-3b/);
  await expectRefusal("local-llama/llama-3.2-3b", "provider_not_configured", /has no API key/);

  // With a key, an unknown model is still refused — and a known model is not
  // launched here: that would call the real Provider.
  await sendJson(`${daemon.url}/api/providers/anthropic/key`, daemon.token, "PUT", { apiKey: CATALOG_KEY });
  await expectRefusal("anthropic/no-such-model", "unsupported_model", /has no model "no-such-model"/);

  const listed = await getJson(`${daemon.url}/api/sessions`, daemon.token);
  assert.deepEqual(listed.body, { sessions: [] }, "no refused launch stored a Session");
});

test("the REST API rejects invalid Provider requests, unknown ids and wrong methods", async (t) => {
  const daemon = await startDaemonProcess();
  t.after(() => daemon.stop());

  async function expectFailure(
    response: ApiResponse,
    status: number,
    code: string,
  ): Promise<{ code: string; message: string }> {
    assert.equal(response.status, status, `expected ${status} ${code}: ${JSON.stringify(response.body)}`);
    assert.ok(Value.Check(ApiError, response.body), "every failure uses the ApiError body");
    const error = (response.body as { error: { code: string; message: string } }).error;
    assert.equal(error.code, code, JSON.stringify(response.body));
    return error;
  }

  // Auth first.
  await expectFailure(
    await getJson(`${daemon.url}/api/providers`),
    401,
    "unauthorized",
  );

  // Bodies that are not bodies.
  await expectFailure(await postJson(`${daemon.url}/api/providers`, daemon.token, "{ nope"), 400, "invalid_json");
  await expectFailure(await postJson(`${daemon.url}/api/providers`, daemon.token, {}), 400, "invalid_request");
  await expectFailure(
    await postJson(`${daemon.url}/api/providers`, daemon.token, { kind: "faux", id: "faux" }),
    400,
    "invalid_request",
  );
  await expectFailure(
    await postJson(`${daemon.url}/api/providers`, daemon.token, { kind: "catalog", id: "Not A Slug", apiKey: "x" }),
    400,
    "invalid_request",
  );
  await expectFailure(
    await postJson(`${daemon.url}/api/providers`, daemon.token, { kind: "catalog", id: "catalog", apiKey: "x" }),
    400,
    "invalid_request",
  );
  const unknownCatalog = await expectFailure(
    await postJson(`${daemon.url}/api/providers`, daemon.token, { kind: "catalog", id: "not-in-catalog", apiKey: "x" }),
    400,
    "unknown_provider",
  );
  assert.match(unknownCatalog.message, /catalog/);
  await expectFailure(
    await postJson(`${daemon.url}/api/providers`, daemon.token, {
      kind: "catalog",
      id: "anthropic",
      models: ["m"],
    }),
    400,
    "invalid_request",
  );

  // A duplicate id, and the built-in faux Provider.
  assert.equal(
    (await postJson(`${daemon.url}/api/providers`, daemon.token, { kind: "catalog", id: "anthropic" })).status,
    201,
  );
  await expectFailure(
    await postJson(`${daemon.url}/api/providers`, daemon.token, { kind: "catalog", id: "anthropic" }),
    409,
    "already_exists",
  );
  await expectFailure(
    await sendJson(`${daemon.url}/api/providers/faux`, daemon.token, "DELETE"),
    409,
    "invalid_state",
  );
  await expectFailure(
    await sendJson(`${daemon.url}/api/providers/faux`, daemon.token, "PATCH", { baseUrl: "http://127.0.0.1:1/v1" }),
    400,
    "invalid_request",
  );
  assert.equal(
    (await sendJson(`${daemon.url}/api/providers/anthropic`, daemon.token, "PATCH", { baseUrl: "http://127.0.0.1:1/v1" }))
      .status,
    400,
    "a catalog Provider's base URL is fixed",
  );

  // Unknown ids everywhere.
  await expectFailure(await getJson(`${daemon.url}/api/providers/nope`, daemon.token), 404, "not_found");
  await expectFailure(await sendJson(`${daemon.url}/api/providers/nope/limits`, daemon.token, "PUT", {}), 404, "not_found");
  await expectFailure(
    await sendJson(`${daemon.url}/api/providers/nope/key`, daemon.token, "PUT", { apiKey: "x" }),
    404,
    "not_found",
  );
  await expectFailure(await sendJson(`${daemon.url}/api/providers/nope`, daemon.token, "DELETE"), 404, "not_found");
  await expectFailure(
    await sendJson(`${daemon.url}/api/providers/nope/models/m1`, daemon.token, "PUT", { maxTokens: 10 }),
    404,
    "not_found",
  );

  // Wrong methods are 405s.
  for (const [url, method] of [
    [`${daemon.url}/api/providers`, "DELETE"],
    [`${daemon.url}/api/providers/faux`, "POST"],
    [`${daemon.url}/api/providers/faux/key`, "POST"],
    [`${daemon.url}/api/providers/faux/limits`, "GET"],
    [`${daemon.url}/api/providers/faux/discover`, "GET"],
    [`${daemon.url}/api/providers/faux/models/m1`, "GET"],
    [`${daemon.url}/api/providers/catalog`, "POST"],
  ] as Array<[string, string]>) {
    await expectFailure(await sendMethod(url, daemon.token, method), 405, "method_not_allowed");
  }

  // A Provider can be deleted, and then it is gone (key included).
  await sendJson(`${daemon.url}/api/providers/anthropic/key`, daemon.token, "PUT", { apiKey: CATALOG_KEY });
  const deleted = await sendJson(`${daemon.url}/api/providers/anthropic`, daemon.token, "DELETE");
  assert.equal(deleted.status, 204, JSON.stringify(deleted.body));
  assert.equal((await getJson(`${daemon.url}/api/providers/anthropic`, daemon.token)).status, 404);
  const listed = await listProviders(daemon);
  assert.deepEqual(
    listed.map((provider) => provider.id),
    ["faux"],
  );
  const secretsFile = JSON.parse(fs.readFileSync(path.join(daemon.home, "secrets.json"), "utf8")) as {
    secrets: Record<string, string>;
  };
  assert.equal(secretsFile.secrets["provider/anthropic"], undefined, "deleting a Provider drops its key");
  assert.equal(JSON.stringify(secretsFile).includes(CATALOG_KEY), false);
});

test("a Provider created through the API is visible to the next request and its key is 0600 on disk", async (t) => {
  const daemon = await startDaemonProcess();
  t.after(() => daemon.stop());

  // The daemon has logged nothing about the key, before or after.
  assert.equal(daemon.output().includes(CATALOG_KEY), false);
  await postJson(`${daemon.url}/api/providers`, daemon.token, {
    kind: "catalog",
    id: "openai",
    apiKey: CATALOG_KEY,
  });
  await waitFor("the Providers to be listed", async () =>
    (await listProviders(daemon)).some((provider) => provider.id === "openai") ? true : null,
  );
  assert.equal(daemon.output().includes(CATALOG_KEY), false, "the key is never logged");
  assert.match(daemon.output(), /provider openai: added from the catalog \(\d+ models, API key ••••9876\)/);
  assert.equal(fs.statSync(path.join(daemon.home, "secrets.json")).mode & 0o777, 0o600);
  assert.equal(fs.statSync(daemon.home).mode & 0o777, 0o700, "the data directory stays owner-only too");
});
