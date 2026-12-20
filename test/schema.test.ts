/**
 * The shared typebox schemas are the contract between the daemon, the CLI and
 * the Dashboard, so they are checked directly.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Value } from "typebox/value";

import { ApiError, ConfigRecord, HealthResponse } from "../src/schema.ts";

test("HealthResponse accepts a health payload and rejects a malformed one", () => {
  const health = {
    status: "ok",
    name: "pat-a-mat",
    version: "0.1.0",
    startedAt: new Date().toISOString(),
    uptimeSeconds: 1.5,
  };
  assert.ok(Value.Check(HealthResponse, health));
  assert.ok(!Value.Check(HealthResponse, { ...health, version: undefined }));
  assert.ok(!Value.Check(HealthResponse, { ...health, status: "degraded" }));
  assert.ok(!Value.Check(HealthResponse, { ...health, uptimeSeconds: -1 }));
});

test("ApiError accepts an error payload and rejects a malformed one", () => {
  assert.ok(Value.Check(ApiError, { error: { code: "unauthorized", message: "a token is required" } }));
  assert.ok(!Value.Check(ApiError, { error: { code: "unauthorized" } }));
  assert.ok(!Value.Check(ApiError, { message: "no error envelope" }));
});

test("ConfigRecord requires a non-empty key and JSON text", () => {
  const record = { key: "factory.version", value: JSON.stringify({ version: "0.1.0" }), updatedAt: new Date().toISOString() };
  assert.ok(Value.Check(ConfigRecord, record));
  assert.ok(!Value.Check(ConfigRecord, { ...record, key: "" }));
  assert.ok(!Value.Check(ConfigRecord, { ...record, value: { version: "0.1.0" } }));
});
