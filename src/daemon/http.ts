/**
 * The small HTTP plumbing the daemon's API routes share: JSON responses, the
 * one error body shape, and request-body reading and validation.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Static, TSchema } from "typebox";
import { Value } from "typebox/value";

import { FactoryError } from "../errors.ts";
import type { ApiError } from "../schema.ts";

/** Largest request body the API accepts. */
export const MAX_BODY_BYTES = 1024 * 1024;

/** Send a JSON response. */
export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(payload)),
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(payload);
}

/** Send the one error body shape every failed API request uses. */
export function sendApiError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  headers: Record<string, string> = {},
): void {
  const body: ApiError = { error: { code, message } };
  sendJson(res, status, body, headers);
}

/** Read a JSON request body. An empty body reads as `{}`. */
export async function readJsonBody(req: IncomingMessage, maxBytes: number = MAX_BODY_BYTES): Promise<unknown> {
  const text = (await readRawBody(req, maxBytes)).toString("utf8").trim();
  if (text === "") return {};
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new FactoryError(
      400,
      "invalid_json",
      `the request body is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Read a request body as raw bytes, refusing anything over `maxBytes` with
 * `413 payload_too_large` before it is held in memory.
 */
export async function readRawBody(req: IncomingMessage, maxBytes: number = MAX_BODY_BYTES): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    total += buffer.length;
    if (total > maxBytes) {
      throw new FactoryError(413, "payload_too_large", `the request body is larger than ${maxBytes} bytes`);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

/** Validate a request body against a schema, or fail with a 400 that says why. */
export function validateBody<T extends TSchema>(schema: T, body: unknown): Static<T> {
  if (Value.Check(schema, body)) return body as Static<T>;
  const problems = [...Value.Errors(schema, body)]
    .slice(0, 5)
    .map((error) => `${error.instancePath === "" ? "(body)" : error.instancePath}: ${error.message}`);
  throw new FactoryError(400, "invalid_request", `invalid request body: ${problems.join("; ")}`);
}
