/**
 * The client side of the API: where the Factory is, how to authenticate, and
 * one thin wrapper around `fetch`.
 *
 * Nothing here calls a model, Podman or the store directly — the CLI is a
 * client of the daemon's REST API and of nothing else.
 *
 * The token is never a command-line option (a token in argv is readable by
 * every process of the machine): it comes from `PAT_A_MAT_TOKEN` or the
 * owner-only `<data dir>/token` file, and it is only ever put in an
 * `Authorization: Bearer` header — never in a URL, never printed, never
 * logged.
 */
import fs from "node:fs";

import { ApiRequestError, CliError } from "./errors.ts";
import { resolveHome, resolvePaths } from "../daemon/paths.ts";
import { DEFAULT_PORT } from "../daemon/server.ts";
import type { UploadResponse } from "../schema.ts";
import { errorMessage } from "../errors.ts";

/** How long a client waits for one API answer before giving up (ms). */
export const REQUEST_TIMEOUT_MS = 300_000;

/**
 * The Factory's base URL: `--url`, then `PAT_A_MAT_URL`, then
 * `http://127.0.0.1:<PAT_A_MAT_PORT>`, then the daemon's default port. A URL
 * without a scheme gets `http://`. Any trailing slash is dropped.
 */
export function resolveBaseUrl(flag: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.PAT_A_MAT_URL;
  const raw = flag ?? (fromEnv !== undefined && fromEnv.trim() !== "" ? fromEnv.trim() : undefined);
  let chosen = raw;
  if (chosen === undefined) {
    const port = env.PAT_A_MAT_PORT;
    const portNumber = port !== undefined && port.trim() !== "" ? Number.parseInt(port, 10) : DEFAULT_PORT;
    chosen = `http://127.0.0.1:${Number.isInteger(portNumber) ? portNumber : DEFAULT_PORT}`;
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(chosen) ? chosen : `http://${chosen}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new CliError(`not a usable --url: ${chosen}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new CliError(`not a usable --url (http or https): ${chosen}`);
  }
  return url.href.replace(/\/+$/, "");
}

/**
 * The API token: `PAT_A_MAT_TOKEN` when it is set and not empty, else the
 * token file of the data directory (`--home`, `PAT_A_MAT_HOME`, else the
 * default data directory). The message of a missing token names both, never a
 * value.
 */
export function resolveToken(home: string, env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.PAT_A_MAT_TOKEN;
  if (fromEnv !== undefined && fromEnv.trim() !== "") return fromEnv.trim();
  const tokenPath = resolvePaths(home).token;
  let raw: string;
  try {
    raw = readTokenFile(tokenPath);
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError(
      `no API token: set PAT_A_MAT_TOKEN or start the Factory once so that it writes ${tokenPath} ` +
        `(${errorMessage(error)})`,
    );
  }
  const token = raw.trim();
  if (token === "") {
    throw new CliError(`the token file ${tokenPath} is empty: set PAT_A_MAT_TOKEN or restart the Factory`);
  }
  return token;
}

function readTokenFile(tokenPath: string): string {
  return fs.readFileSync(tokenPath, "utf8");
}

/** Where a client command reaches the Factory and how it authenticates. */
export interface Connection {
  baseUrl: string;
  token: string;
  /** The data directory the token file was looked up in (`--home` or the environment). */
  home: string;
}

/** Resolve the connection of a client command from its flags and the environment. */
export function resolveConnection(
  flags: { url?: string | undefined; home?: string | undefined },
  env: NodeJS.ProcessEnv = process.env,
): Connection {
  const home = resolveHome(flags.home, env);
  const baseUrl = resolveBaseUrl(flags.url, env);
  const token = resolveToken(home, env);
  return { baseUrl, token, home };
}

/** What `fetch` accepts as a request body, taken from `fetch` itself (no DOM lib here). */
type RequestBody = NonNullable<NonNullable<Parameters<typeof fetch>[1]>["body"]>;

/** A thin client of the daemon's REST API. */
export class DaemonClient {
  readonly baseUrl: string;
  readonly token: string;

  constructor(connection: { baseUrl: string; token: string }) {
    this.baseUrl = connection.baseUrl;
    this.token = connection.token;
  }

  /**
   * Send one request and answer with the `Response` (whatever its status) —
   * for the streaming download of an export. Never retries.
   */
  async fetch(
    path: string,
    init: { method?: string; body?: RequestBody; headers?: Record<string, string> } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = { Authorization: `Bearer ${this.token}`, ...(init.headers ?? {}) };
    try {
      return await fetch(`${this.baseUrl}${path}`, {
        method: init.method ?? "GET",
        headers,
        ...(init.body === undefined ? {} : { body: init.body }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      throw unreachable(this.baseUrl, error);
    }
  }

  /** One JSON request: resolves with the parsed body, throws an ApiRequestError on a failed status. */
  async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const init: { method: string; body?: RequestBody; headers?: Record<string, string> } = { method };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
      init.headers = { "Content-Type": "application/json" };
    }
    const response = await this.fetch(path, init);
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text === "" ? null : JSON.parse(text);
    } catch {
      parsed = null;
    }
    if (!response.ok) throw apiError(response.status, parsed, text);
    return parsed as T;
  }

  /** `GET` a JSON resource. */
  async get<T>(path: string): Promise<T> {
    return await this.json<T>("GET", path);
  }

  /** `POST` a JSON body (or no body) and answer with the parsed response. */
  async post<T>(path: string, body?: unknown): Promise<T> {
    return await this.json<T>("POST", path, body);
  }

  /** Upload raw bytes (the archive source) and answer with the UploadResponse. */
  async upload(bytes: Buffer, name: string): Promise<UploadResponse> {
    const response = await this.fetch(`/api/uploads?name=${encodeURIComponent(name)}`, {
      method: "POST",
      body: new Uint8Array(bytes),
      headers: { "Content-Type": "application/octet-stream" },
    });
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text === "" ? null : JSON.parse(text);
    } catch {
      parsed = null;
    }
    if (!response.ok) throw apiError(response.status, parsed, text);
    return parsed as UploadResponse;
  }
}

/** Turn a failed HTTP status into an ApiRequestError (or a CliError when the body is not an ApiError). */
export function apiError(status: number, body: unknown, text: string): CliError {
  if (
    typeof body === "object" &&
    body !== null &&
    "error" in body &&
    typeof (body as { error?: { code?: unknown } }).error?.code === "string" &&
    typeof (body as { error?: { message?: unknown } }).error?.message === "string"
  ) {
    const error = (body as { error: { code: string; message: string } }).error;
    return new ApiRequestError(status, error.code, error.message, body);
  }
  const detail = text.trim() === "" ? "" : `: ${text.trim().slice(0, 200)}`;
  return new CliError(`the Factory answered HTTP ${status}${detail}`);
}

function unreachable(baseUrl: string, error: unknown): CliError {
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return new CliError(`the Factory at ${baseUrl} did not answer within ${REQUEST_TIMEOUT_MS / 1000} s`);
  }
  const cause = error instanceof Error && "cause" in error ? (error as { cause?: unknown }).cause : undefined;
  const reason = cause instanceof Error ? cause.message : errorMessage(error);
  return new CliError(`cannot reach the Factory at ${baseUrl}: ${reason}`);
}
