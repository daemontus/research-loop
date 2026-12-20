/**
 * Serving the built Dashboard: static files from `dist/web`, with a
 * single-page-app fallback so that any non-API path loads the app.
 */
import fs from "node:fs";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";

import { PACKAGE_ROOT } from "../version.ts";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
};

/** Where `npm run build` puts the Dashboard. */
export function defaultWebRoot(): string {
  return path.join(PACKAGE_ROOT, "dist", "web");
}

function contentType(file: string): string {
  return MIME_TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream";
}

/**
 * Resolve a URL path inside `webRoot`, refusing anything that escapes it.
 * Returns null when the path is not a plain relative path.
 */
function resolveInside(webRoot: string, pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const relative = decoded.replace(/^\/+/, "");
  const resolved = path.resolve(webRoot, relative);
  const root = path.resolve(webRoot);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;
  return resolved;
}

function send(
  res: ServerResponse,
  status: number,
  headers: Record<string, string>,
  body: string | Buffer,
  headOnly: boolean,
): void {
  res.writeHead(status, { ...headers, "Content-Length": String(Buffer.byteLength(body)) });
  res.end(headOnly ? undefined : body);
}

function sendFile(res: ServerResponse, file: string, headOnly: boolean): void {
  const body = fs.readFileSync(file);
  const cacheControl = file.endsWith("index.html")
    ? "no-cache"
    : "public, max-age=3600";
  send(res, 200, { "Content-Type": contentType(file), "Cache-Control": cacheControl }, body, headOnly);
}

/**
 * Serve a static file or the SPA shell. Returns true when the response was
 * written.
 */
export function serveStatic(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  webRoot: string = defaultWebRoot(),
): boolean {
  const headOnly = req.method === "HEAD";
  const indexFile = path.join(webRoot, "index.html");
  if (!fs.existsSync(indexFile)) {
    send(
      res,
      503,
      { "Content-Type": "text/plain; charset=utf-8" },
      "The Dashboard has not been built yet. Run `npm run build` in the pat-a-mat checkout.\n",
      headOnly,
    );
    return true;
  }

  const resolved = resolveInside(webRoot, pathname === "/" ? "/index.html" : pathname);
  if (resolved === null) {
    send(res, 400, { "Content-Type": "text/plain; charset=utf-8" }, "bad path\n", headOnly);
    return true;
  }

  if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
    sendFile(res, resolved, headOnly);
    return true;
  }

  // A missing asset is a 404; a missing route is the app shell.
  const lastSegment = pathname.slice(pathname.lastIndexOf("/") + 1);
  if (pathname.startsWith("/assets/") || lastSegment.includes(".")) {
    send(res, 404, { "Content-Type": "text/plain; charset=utf-8" }, "not found\n", headOnly);
    return true;
  }
  sendFile(res, indexFile, headOnly);
  return true;
}
