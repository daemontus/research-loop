/**
 * Git identities (ticket 30): a GitHub bot user plus a fine-grained token
 * stored as a named Secret.
 *
 * **What an identity is.** A record with the bot's GitHub `login`, the git
 * commit `name` and `email` (defaulting to the login and
 * `<login>@users.noreply.github.com`), the `host` its credential helper
 * answers for (`github.com` unless the record names another) and `tokenSecret`
 * — the **name** of the Secret that holds its token (`GH_TOKEN` by default,
 * which is also the environment variable `gh` reads). The token's value is never
 * part of the record, never returned by any route and never written to SQLite:
 * it lives in the owner-only secrets file, like any other named Secret.
 *
 * **How the token reaches a Session.** A Session launched with an identity is
 * granted the identity's token Secret like any other Secret (ticket 09) — its
 * value is on every tool exec's environment and its literal value is redacted
 * everywhere (`[REDACTED:<NAME>]`) — plus the git credential helper, the git
 * author and `GH_TOKEN` (see `credential-helper.ts`). The host-side clone of
 * a Session's clone source uses the same helper through ticket 07's
 * `SourceOptions.credentials` seam.
 *
 * **Rotation and deletion.** `PUT` with a `token` replaces the value of the
 * identity's Secret; a Session already running picks it up on its next tool
 * exec (the value is read per exec). Deleting an identity deletes its token
 * Secret too (no other identity may name the same Secret), so a Session that
 * was launched with it stops getting the variable and stops redacting a value
 * that no longer exists.
 */
import type { FactoryStore, GitIdentityRow } from "../daemon/store.ts";
import { conflict, FactoryError, notFound } from "../errors.ts";
import {
  DEFAULT_GITHUB_HOST,
  DEFAULT_GIT_TOKEN_SECRET,
  type CreateGitIdentityRequest,
  type GitIdentity,
  type UpdateGitIdentityRequest,
} from "../schema.ts";
import { gitIdentityEnv } from "./credential-helper.ts";
import type { SecretsService } from "../secrets/service.ts";
import { secretNameProblem } from "../secrets/service.ts";

/** A GitHub login: letters, digits and single hyphens, at most 39 characters. */
export const GITHUB_LOGIN_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}[A-Za-z0-9]?$/;

/** An identity id: a slug. */
const GIT_IDENTITY_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** A host name: labels of letters, digits and hyphens, separated by dots. No scheme, no port, no path. */
const HOST_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,252}[A-Za-z0-9])?$/;

function invalid(message: string): FactoryError {
  return new FactoryError(400, "invalid_request", message);
}

/** The id an identity gets when the request names none: its login, slugged. */
function gitIdentityIdFromLogin(login: string): string {
  const slug = login
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return slug;
}

/** What a caller needs to keep Git identities. */
interface GitIdentitiesServiceOptions {
  store: FactoryStore;
  secrets: SecretsService;
  log?: (line: string) => void;
}

/** One identity's resolved token, as a Session's tools and the clone need it. */
export interface ResolvedGitIdentity {
  identity: GitIdentity;
  login: string;
  host: string;
  name: string;
  email: string;
  tokenSecret: string;
  token: string | null;
}

/** The GitIdentity as the API reports it: `hasToken` says whether its Secret is stored. */
function toIdentity(row: GitIdentityRow, secrets: SecretsService): GitIdentity {
  return {
    id: row.id,
    login: row.login,
    name: row.name,
    email: row.email,
    host: row.host,
    tokenSecret: row.tokenSecret,
    hasToken: secrets.has(row.tokenSecret),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** The Git identities: their records, their token Secrets and their validation. */
export class GitIdentitiesService {
  #store: FactoryStore;
  #secrets: SecretsService;
  #log: (line: string) => void;

  constructor(options: GitIdentitiesServiceOptions) {
    this.#store = options.store;
    this.#secrets = options.secrets;
    this.#log = options.log ?? (() => {});
  }

  /** Every identity, oldest first. */
  list(): GitIdentity[] {
    return this.#store.listGitIdentities().map((row) => toIdentity(row, this.#secrets));
  }

  /** One identity; `404 not_found` when there is none with that id. */
  get(id: string): GitIdentity {
    const row = this.#store.getGitIdentity(id);
    if (row === null) throw notFound(`no Git identity named ${JSON.stringify(id)}`);
    return toIdentity(row, this.#secrets);
  }

  /** One identity, or null. */
  find(id: string): GitIdentity | null {
    const row = this.#store.getGitIdentity(id);
    return row === null ? null : toIdentity(row, this.#secrets);
  }

  /** The identity a launch names, checked: `400 unknown_identity` when there is none. */
  requireForLaunch(id: string): GitIdentity {
    const identity = this.find(id);
    if (identity === null) {
      throw new FactoryError(
        400,
        "unknown_identity",
        `there is no Git identity named ${JSON.stringify(id)}; create it with POST /api/git-identities first`,
      );
    }
    return identity;
  }

  /**
   * Register an identity. The token is validated like any Secret's value and
   * stored as the named Secret `tokenSecret`: a Secret already stored under
   * that name gets the new value (no other identity may name the same Secret).
   */
  create(request: CreateGitIdentityRequest): GitIdentity {
    const login = checkLogin(request.login);
    const id = request.id === undefined ? gitIdentityIdFromLogin(login) : request.id;
    if (!GIT_IDENTITY_ID_PATTERN.test(id)) {
      throw invalid(
        `unusable Git identity id ${JSON.stringify(id)}: lower-case letters, digits and dashes, at most 64 characters`,
      );
    }
    if (this.#store.getGitIdentity(id) !== null) {
      throw conflict("already_exists", `a Git identity with the id ${JSON.stringify(id)} already exists`);
    }
    const tokenSecret = request.tokenSecret ?? DEFAULT_GIT_TOKEN_SECRET;
    const secretProblem = secretNameProblem(tokenSecret);
    if (secretProblem !== null) throw invalid(`invalid tokenSecret: ${secretProblem}`);
    const owner = this.#secretOwner(tokenSecret, id);
    if (owner !== null) {
      throw conflict(
        "already_exists",
        `the Secret ${tokenSecret} is the token of the Git identity ${JSON.stringify(owner)}; ` +
          "give this identity a tokenSecret of its own",
      );
    }
    const host = checkHost(request.host ?? DEFAULT_GITHUB_HOST);
    const name = checkCommitName(request.name ?? login);
    const email = checkCommitEmail(request.email ?? `${login}@users.noreply.github.com`);
    // Store the token first: a value that cannot be a Secret's fails here,
    // before the identity exists.
    this.#storeToken(tokenSecret, request.token);
    const row = this.#store.putGitIdentity({ id, login, name, email, host, tokenSecret }, { create: true });
    this.#log(
      `git identity ${id}: registered (login ${login}, host ${host}, token in the Secret ${tokenSecret})`,
    );
    return toIdentity(row, this.#secrets);
  }

  /**
   * Change an identity. `token` rotates the token (the value of its Secret is
   * replaced, and a running Session's next tool exec picks it up); the token's
   * Secret name is fixed once the identity exists.
   */
  update(id: string, request: UpdateGitIdentityRequest): GitIdentity {
    const existing = this.#store.getGitIdentity(id);
    if (existing === null) throw notFound(`no Git identity named ${JSON.stringify(id)}`);
    const login = request.login === undefined ? existing.login : checkLogin(request.login);
    const host = request.host === undefined ? existing.host : checkHost(request.host);
    const name =
      request.name === undefined
        ? existing.name === existing.login && login !== existing.login
          ? login
          : existing.name
        : checkCommitName(request.name);
    const email =
      request.email === undefined
        ? existing.email === `${existing.login}@users.noreply.github.com` && login !== existing.login
          ? `${login}@users.noreply.github.com`
          : existing.email
        : checkCommitEmail(request.email);
    if (request.token !== undefined) this.#storeToken(existing.tokenSecret, request.token);
    const row = this.#store.putGitIdentity({
      id,
      login,
      name,
      email,
      host,
      tokenSecret: existing.tokenSecret,
    });
    this.#log(
      `git identity ${id}: updated (login ${login}, host ${host}` +
        `${request.token === undefined ? "" : ", token rotated"})`,
    );
    return toIdentity(row, this.#secrets);
  }

  /** Delete an identity and the Secret its token lived in. */
  delete(id: string): void {
    const existing = this.#store.getGitIdentity(id);
    if (existing === null) throw notFound(`no Git identity named ${JSON.stringify(id)}`);
    this.#store.deleteGitIdentity(id);
    if (this.#secretOwner(existing.tokenSecret, id) === null && this.#secrets.has(existing.tokenSecret)) {
      this.#secrets.delete(existing.tokenSecret);
      this.#log(`git identity ${id}: deleted, with its token Secret ${existing.tokenSecret}`);
      return;
    }
    this.#log(`git identity ${id}: deleted`);
  }

  /**
   * One identity with its token's value, for a Session that acts as it. The
   * token is read from the secrets file on every call, so a rotation applies
   * to the next tool exec and a deleted Secret simply yields null.
   */
  resolve(id: string): ResolvedGitIdentity | null {
    const row = this.#store.getGitIdentity(id);
    if (row === null) return null;
    const token = this.#secrets.values([row.tokenSecret])[0]?.value ?? null;
    return {
      identity: toIdentity(row, this.#secrets),
      login: row.login,
      host: row.host,
      name: row.name,
      email: row.email,
      tokenSecret: row.tokenSecret,
      token,
    };
  }

  /**
   * The exec environment of one tool call of a Session with this identity:
   * `GH_TOKEN`, the git credential helper's configuration and the bot's git
   * author. Null when the identity's token Secret is gone (there is nothing to
   * authenticate with, and the helper would answer nothing).
   */
  execEnv(resolved: ResolvedGitIdentity): Record<string, string> | null {
    if (resolved.token === null) return null;
    return gitIdentityEnv({
      login: resolved.login,
      host: resolved.host,
      email: resolved.email,
      name: resolved.name,
      token: resolved.token,
    });
  }

  /** Which identity (other than `except`) names this Secret as its token's. */
  #secretOwner(tokenSecret: string, except: string): string | null {
    for (const row of this.#store.listGitIdentities()) {
      if (row.id !== except && row.tokenSecret === tokenSecret) return row.id;
    }
    return null;
  }

  /**
   * Store (or replace) the token as the named Secret. A Secret that exists
   * already is the identity's own storage — the Operator may have stored it by
   * hand before registering the identity — and takes the new value.
   */
  #storeToken(tokenSecret: string, token: string): void {
    if (this.#secrets.has(tokenSecret)) this.#secrets.setValue(tokenSecret, token);
    else this.#secrets.create({ name: tokenSecret, value: token });
  }
}

function checkLogin(raw: string): string {
  const login = raw.trim();
  if (!GITHUB_LOGIN_PATTERN.test(login)) {
    throw invalid(
      `unusable GitHub login ${JSON.stringify(raw)}: letters, digits and single hyphens, at most 39 characters, ` +
        "not starting or ending with a hyphen",
    );
  }
  return login;
}

function checkHost(raw: string): string {
  const host = raw.trim().toLowerCase();
  if (!HOST_PATTERN.test(host) || host.includes("..")) {
    throw invalid(`unusable Git host ${JSON.stringify(raw)}: give a bare host name like \`github.com\``);
  }
  return host;
}

function checkCommitName(raw: string): string {
  const name = raw.trim();
  if (name === "" || name.length > 200) throw invalid("the git commit name must be 1–200 characters");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(name)) throw invalid("the git commit name must not hold control characters");
  return name;
}

function checkCommitEmail(raw: string): string {
  const email = raw.trim();
  if (email.length > 320 || !/^[^\s@]+@[^\s@]+$/.test(email)) {
    throw invalid(`unusable git commit email ${JSON.stringify(raw)}`);
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(email)) throw invalid("the git commit email must not hold control characters");
  return email;
}
