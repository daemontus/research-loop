/**
 * The Dashboard and API token.
 *
 * The token is created on first run and kept in an owner-only (`0600`) file in
 * the data directory. `PAT_A_MAT_TOKEN` overrides it, which is how a service
 * unit or a script supplies it. The daemon never prints the token value: it
 * prints the file path so the Operator can read it.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Where the token in use came from. */
export type TokenSource = "env" | "file";

/** The token in use, and where it came from. */
export interface ResolvedToken {
  token: string;
  source: TokenSource;
  /** The token file, or null when `PAT_A_MAT_TOKEN` supplied the token. */
  file: string | null;
}

const TOKEN_ENV = "PAT_A_MAT_TOKEN";

function newToken(): string {
  return `pat_${crypto.randomBytes(32).toString("base64url")}`;
}

function readTokenFile(file: string): string | null {
  try {
    const value = fs.readFileSync(file, "utf8").trim();
    return value === "" ? null : value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Load the token, creating the token file on first run. The data directory is
 * created (mode `0700`) when the token file has to be written.
 */
export function loadOrCreateToken(tokenFile: string, env: NodeJS.ProcessEnv = process.env): ResolvedToken {
  const fromEnv = env[TOKEN_ENV];
  if (fromEnv !== undefined && fromEnv.trim() !== "") {
    return { token: fromEnv.trim(), source: "env", file: null };
  }

  const existing = readTokenFile(tokenFile);
  if (existing !== null) {
    return { token: existing, source: "file", file: tokenFile };
  }

  fs.mkdirSync(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
  const token = newToken();
  // `wx` so two daemons starting at once cannot overwrite each other's token.
  try {
    fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600, flag: "wx" });
    fs.chmodSync(tokenFile, 0o600);
    return { token, source: "file", file: tokenFile };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const raced = readTokenFile(tokenFile);
    if (raced === null) throw new Error(`token file ${tokenFile} exists but is empty`);
    return { token: raced, source: "file", file: tokenFile };
  }
}

/** Constant-time comparison of a presented token with the expected one. */
export function tokenMatches(presented: string, expected: string): boolean {
  const a = crypto.createHash("sha256").update(presented).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

/** Extract the token from an `Authorization: Bearer <token>` header. */
export function bearerToken(header: string | string[] | undefined): string | null {
  const value = Array.isArray(header) ? header[0] : header;
  if (value === undefined) return null;
  const match = /^Bearer[ ]+(\S+)\s*$/i.exec(value);
  return match?.[1] ?? null;
}
