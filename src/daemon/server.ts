/**
 * The Factory daemon: one long-running service per machine.
 *
 * This ticket gives it the shell the later tickets build on: a SQLite store in
 * the data directory, token auth on every API request, a localhost bind by
 * default, the health endpoint and the static Dashboard.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";

import { ApiError, HealthResponse } from "../schema.ts";
import { PACKAGE_NAME, VERSION } from "../version.ts";
import { defaultWebRoot, serveStatic } from "./static-files.ts";
import { resolvePaths, type DaemonPaths } from "./paths.ts";
import { FactoryStore } from "./store.ts";
import { bearerToken, loadOrCreateToken, tokenMatches, type ResolvedToken } from "./token.ts";

/** Default TCP port of the Dashboard and API. */
export const DEFAULT_PORT = 8787;

/** Default bind address: loopback only, so nobody on the network can reach the Factory. */
export const DEFAULT_HOST = "127.0.0.1";

/** How to start the daemon. */
export interface DaemonOptions {
  /** Data directory. Defaults to `$PAT_A_MAT_HOME`, then `~/.local/share/pat-a-mat`. */
  home: string;
  /** TCP port; `0` picks a free port. */
  port?: number;
  /** Bind address. */
  host?: string;
  /** Folder holding the built Dashboard. */
  webRoot?: string;
  /** Where startup lines go. Silent in tests by default. */
  log?: (line: string) => void;
  /** Environment used for `PAT_A_MAT_TOKEN`. */
  env?: NodeJS.ProcessEnv;
}

/** A running daemon. */
export interface Daemon {
  /** Base URL, e.g. `http://127.0.0.1:8787`. */
  url: string;
  host: string;
  port: number;
  paths: DaemonPaths;
  token: ResolvedToken;
  store: FactoryStore;
  /** Stop listening and close the store. */
  close(): Promise<void>;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(payload)),
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(payload);
}

function sendApiError(
  res: http.ServerResponse,
  status: number,
  code: string,
  message: string,
  headers: Record<string, string> = {},
): void {
  const body: ApiError = { error: { code, message } };
  sendJson(res, status, body, headers);
}

/** Start the Factory daemon and resolve once it is listening. */
export async function startDaemon(options: DaemonOptions): Promise<Daemon> {
  const log = options.log ?? (() => {});
  const paths = resolvePaths(options.home);
  const store = new FactoryStore(paths.database);
  const token = loadOrCreateToken(paths.token, options.env);
  const webRoot = options.webRoot ?? defaultWebRoot();
  const startedAt = new Date();
  const host = options.host ?? DEFAULT_HOST;

  // The Factory records the version that created its store.
  if (store.getSetting("factory.version") === null) {
    store.setSetting("factory.version", JSON.stringify({ version: VERSION }));
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const pathname = url.pathname;

    if (!pathname.startsWith("/api/")) {
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendApiError(res, 405, "method_not_allowed", `${req.method} is not allowed on ${pathname}`);
        return;
      }
      serveStatic(req, res, pathname, webRoot);
      return;
    }

    // Every API request needs the token, the health check included.
    const presented = bearerToken(req.headers.authorization);
    if (presented === null || !tokenMatches(presented, token.token)) {
      sendApiError(res, 401, "unauthorized", "a valid API token is required: send `Authorization: Bearer <token>`", {
        "WWW-Authenticate": 'Bearer realm="pat-a-mat"',
      });
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      sendApiError(res, 405, "method_not_allowed", `${req.method} is not allowed on ${pathname}`);
      return;
    }

    if (pathname === "/api/health") {
      const body: HealthResponse = {
        status: "ok",
        name: PACKAGE_NAME,
        version: VERSION,
        startedAt: startedAt.toISOString(),
        uptimeSeconds: Math.round((Date.now() - startedAt.getTime()) / 100) / 10,
      };
      sendJson(res, 200, body);
      return;
    }

    sendApiError(res, 404, "not_found", `no API route ${pathname}`);
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? DEFAULT_PORT, host, () => {
      server.removeListener("error", reject);
      const address = server.address() as AddressInfo | string | null;
      if (address === null || typeof address === "string") {
        reject(new Error(`unexpected listen address: ${String(address)}`));
        return;
      }
      resolve(address.port);
    });
  });

  const url = `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
  log(`pat-a-mat ${VERSION}`);
  log(`data dir:  ${paths.home}`);
  log(`database:  ${paths.database}`);
  log(
    token.source === "env"
      ? "API token: from PAT_A_MAT_TOKEN"
      : `API token: ${paths.token} (send it as \`Authorization: Bearer <token>\`)`,
  );
  log(`dashboard: ${url}/`);
  log(`listening on ${url}`);

  let closed = false;
  return {
    url,
    host,
    port,
    paths,
    token,
    store,
    close: async () => {
      if (closed) return;
      closed = true;
      const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections?.();
      await stopped;
      store.close();
    },
  };
}
