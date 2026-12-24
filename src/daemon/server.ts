/**
 * The Factory daemon: one long-running service per machine.
 *
 * It owns the SQLite store in the data directory, token auth on every API
 * request, a localhost bind by default, the static Dashboard, and the REST
 * API that launches Sessions, reports them, pauses, resumes and aborts them
 * and takes the Operator's Final approval (see `docs/v2/api.md`).
 *
 * On start it resumes every Session the previous run of the daemon left
 * unfinished (`Factory.recover`), before it listens for requests.
 */
import fs from "node:fs";
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";

import { defaultLimits } from "../container/limits.ts";
import { errorMessage, FactoryError } from "../errors.ts";
import type { EventSource } from "../github/event-source.ts";
import { ARCHIVE_LIMITS } from "../sandbox/tar.ts";
import { projectReadiness } from "../projects/readiness.ts";
import type { Factory } from "../sessions/manager.ts";
import { Factory as SessionFactory } from "../sessions/manager.ts";
import { SecretFile } from "../secrets/secrets-file.ts";
import { SecretsService } from "../secrets/service.ts";
import {
  CompleteSetupRequest,
  CreateAgentDefinitionRequest,
  CreateBindingRequest,
  CreateEnvironmentRequest,
  CreateProviderRequest,
  CheckGitIdentityRequest,
  CreateGitIdentityRequest,
  CreateProjectRequest,
  CreateSecretRequest,
  UpdateGitIdentityRequest,
  UpdateProjectRequest,
  EnvironmentBuildRequest,
  FinalApprovalRequest,
  HealthResponse,
  HumanMessageRequest,
  InstallSkillRequest,
  LaunchSessionRequest,
  PinSkillRequest,
  ProviderLimitsRequest,
  SessionControlRequest,
  SetProviderKeyRequest,
  SetTokenBudgetRequest,
  SetSecretValueRequest,
  UpdateProviderRequest,
  ModelMetadataPatch,
  UpdateAgentDefinitionRequest,
  UpdateEnvironmentRequest,
  UpdateSettingsRequest,
  type EventView,
} from "../schema.ts";
import { PACKAGE_NAME, VERSION } from "../version.ts";
import { EventHub, WS_CLOSE_GOING_AWAY } from "./events.ts";
import { readJsonBody, readRawBody, sendApiError, sendJson, validateBody } from "./http.ts";
import { defaultWebRoot, serveStatic } from "./static-files.ts";
import { resolvePaths, type DaemonPaths } from "./paths.ts";
import { readRunningMarker, removeRunningMarker, writeRunningMarker, type RunningMarker } from "./running-marker.ts";
import { FactoryStore } from "./store.ts";
import { bearerToken, loadOrCreateToken, tokenMatches, type ResolvedToken } from "./token.ts";
import { wsSink } from "./ws-sink.ts";
import type { FreeSpaceProbe } from "../storage/disk.ts";
import type { MailTransport } from "../notifications/mail.ts";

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
  /** Environment used for `PAT_A_MAT_TOKEN`, `PAT_A_MAT_FAUX_SCRIPT` and Podman. */
  env?: NodeJS.ProcessEnv;
  /**
   * How long a new WebSocket connection has to authenticate (ticket 11);
   * defaults to 5 s. Tests start in-process daemons with a short timeout.
   */
  wsAuthTimeoutMs?: number;
  /**
   * Where free space is read from (ticket 14). Absent in production — the
   * Factory measures the data directory's filesystem with `statfs` — and set
   * by a test that wants a **fake free-space probe** to drive the disk guard.
   */
  freeSpace?: FreeSpaceProbe;
  /** How often the disk guard looks at free space (default 30 s); a test passes a short interval. */
  diskGuardIntervalMs?: number;
  /**
   * A mail transport for notification email (ticket 15), chosen explicitly by
   * an in-process test. The daemon passes nothing in production: the Factory
   * then uses the SMTP settings and the `SMTP_PASSWORD` Secret, or the
   * **test-only** fake selected with `PAT_A_MAT_MAIL_TRANSPORT`.
   */
  mailTransport?: MailTransport;
  /**
   * The GitHub API's base URL (ticket 30): a loopback fake GitHub server in a
   * test. The daemon passes nothing in production — the Factory then uses
   * `PAT_A_MAT_GITHUB_API_URL` and, failing that, the real API.
   */
  githubApiUrl?: string;
  /**
   * Where GitHub events come from (ticket 31): the **fake** `EventSource` an
   * end-to-end test drives itself, injected into a real daemon in-process. The
   * daemon passes nothing in production: the Factory then polls GitHub with
   * its `PollingEventSource`, through the same GitHub API client (so the same
   * `githubApiUrl`, or `PAT_A_MAT_GITHUB_API_URL`). There is no environment
   * variable and no API route for this: it is a constructor seam only.
   */
  eventSource?: EventSource;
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
  /** The Session manager, for tests that drive the daemon in-process. */
  factory: Factory;
  /** Stop listening, stop running Sessions and close the store. */
  close(): Promise<void>;
}

const READ_METHODS = new Set(["GET", "HEAD"]);

function decodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new FactoryError(400, "invalid_request", `the path holds an invalid escape: ${raw}`);
  }
}

function methodNotAllowed(res: ServerResponse, req: IncomingMessage, pathname: string): void {
  sendApiError(res, 405, "method_not_allowed", `${req.method ?? "?"} is not allowed on ${pathname}`);
}

/**
 * The Provider routes: the Operator's Providers, their API keys, their model
 * metadata and their Provider limits. No response of these routes ever carries
 * an API key: `Provider` reports `hasKey` and the masked `keyMask` only.
 */
async function handleProviders(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  parts: string[],
  factory: Factory,
): Promise<void> {
  const method = req.method ?? "GET";
  const pathname = url.pathname;
  const providers = factory.providers;

  // /api/providers
  if (parts.length === 2) {
    if (READ_METHODS.has(method)) {
      sendJson(res, 200, { providers: providers.list() });
      return;
    }
    if (method === "POST") {
      const request = validateBody(CreateProviderRequest, await readJsonBody(req));
      const provider = await providers.create(request);
      sendJson(res, 201, provider, { Location: `/api/providers/${provider.id}` });
      return;
    }
    return methodNotAllowed(res, req, pathname);
  }

  const providerId = decodeSegment(parts[2] ?? "");

  // /api/providers/catalog and /api/providers/catalog/{catalogId}
  if (providerId === "catalog") {
    if (!READ_METHODS.has(method)) return methodNotAllowed(res, req, pathname);
    if (parts.length === 3) {
      sendJson(res, 200, { providers: providers.catalogList() });
      return;
    }
    if (parts.length === 4) {
      sendJson(res, 200, providers.catalogOne(decodeSegment(parts[3] ?? "")));
      return;
    }
    sendApiError(res, 404, "not_found", `no API route ${method} ${pathname}`);
    return;
  }

  // /api/providers/{id}
  if (parts.length === 3) {
    if (READ_METHODS.has(method)) {
      sendJson(res, 200, providers.get(providerId));
      return;
    }
    if (method === "PATCH") {
      const request = validateBody(UpdateProviderRequest, await readJsonBody(req));
      sendJson(res, 200, providers.update(providerId, request));
      return;
    }
    if (method === "DELETE") {
      providers.delete(providerId);
      res.writeHead(204, { "Cache-Control": "no-store" });
      res.end();
      return;
    }
    return methodNotAllowed(res, req, pathname);
  }

  // /api/providers/{id}/key
  if (parts.length === 4 && parts[3] === "key") {
    if (method === "PUT") {
      const request = validateBody(SetProviderKeyRequest, await readJsonBody(req));
      sendJson(res, 200, providers.setKey(providerId, request.apiKey));
      return;
    }
    if (method === "DELETE") {
      sendJson(res, 200, providers.deleteKey(providerId));
      return;
    }
    return methodNotAllowed(res, req, pathname);
  }

  // /api/providers/{id}/limits
  if (parts.length === 4 && parts[3] === "limits") {
    if (method !== "PUT") return methodNotAllowed(res, req, pathname);
    const request = validateBody(ProviderLimitsRequest, await readJsonBody(req));
    sendJson(res, 200, providers.setLimits(providerId, request));
    return;
  }

  // /api/providers/{id}/discover
  if (parts.length === 4 && parts[3] === "discover") {
    if (method !== "POST") return methodNotAllowed(res, req, pathname);
    await readJsonBody(req);
    sendJson(res, 200, await providers.discover(providerId));
    return;
  }

  // /api/providers/{id}/models/{modelId}
  if (parts.length === 5 && parts[3] === "models") {
    const modelId = decodeSegment(parts[4] ?? "");
    if (method === "PUT") {
      const request = validateBody(ModelMetadataPatch, await readJsonBody(req));
      sendJson(res, 200, providers.putModel(providerId, modelId, request));
      return;
    }
    if (method === "DELETE") {
      sendJson(res, 200, providers.deleteModel(providerId, modelId));
      return;
    }
    return methodNotAllowed(res, req, pathname);
  }

  sendApiError(res, 404, "not_found", `no API route ${method} ${pathname}`);
}

/**
 * The Environment routes (ticket 08): the Operator's Environments, their
 * Dockerfiles, their images and their build logs.
 *
 * `POST /api/environments/{id}/build` answers `text/plain` and **streams the
 * build log as `podman build` produces it**; the response ends when the build
 * does. Whether it worked is on the Environment record (`built`, `image`,
 * `buildError`), which the client reads back. Ticket 11's WebSocket does not
 * change that: a build log is one response, not an event stream.
 */
async function handleEnvironments(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  parts: string[],
  factory: Factory,
): Promise<void> {
  const method = req.method ?? "GET";
  const pathname = url.pathname;
  const environments = factory.environments;

  // /api/environments
  if (parts.length === 2) {
    if (READ_METHODS.has(method)) {
      sendJson(res, 200, { environments: environments.list(), defaultLimits: defaultLimits() });
      return;
    }
    if (method === "POST") {
      const request = validateBody(CreateEnvironmentRequest, await readJsonBody(req));
      const environment = environments.create(request);
      sendJson(res, 201, environment, { Location: `/api/environments/${environment.id}` });
      return;
    }
    return methodNotAllowed(res, req, pathname);
  }

  const environmentId = decodeSegment(parts[2] ?? "");

  // /api/environments/{id}
  if (parts.length === 3) {
    if (READ_METHODS.has(method)) {
      sendJson(res, 200, environments.get(environmentId));
      return;
    }
    if (method === "PUT" || method === "PATCH") {
      const request = validateBody(UpdateEnvironmentRequest, await readJsonBody(req));
      sendJson(res, 200, environments.update(environmentId, request));
      return;
    }
    if (method === "DELETE") {
      environments.delete(environmentId);
      res.writeHead(204, { "Cache-Control": "no-store" });
      res.end();
      return;
    }
    return methodNotAllowed(res, req, pathname);
  }

  // /api/environments/{id}/build: build the image and stream the build log.
  if (parts.length === 4 && parts[3] === "build") {
    if (method !== "POST") return methodNotAllowed(res, req, pathname);
    const request = validateBody(EnvironmentBuildRequest, await readJsonBody(req));
    // A missing Environment is a 404 before the log starts, not inside it.
    environments.get(environmentId);
    res.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Environment-Id": environmentId,
    });
    const write = (chunk: string): void => {
      if (!res.writableEnded) res.write(chunk);
    };
    try {
      await environments.build(environmentId, {
        ...(request.force === undefined ? {} : { force: request.force }),
        onLog: write,
      });
    } catch (error) {
      write(`\n[pat-a-mat] the build could not run: ${errorMessage(error)}\n`);
    }
    res.end();
    return;
  }

  sendApiError(res, 404, "not_found", `no API route ${method} ${pathname}`);
}

/**
 * The Secret routes (ticket 09): the Operator's named Secrets.
 *
 * **No response of these routes ever carries a value.** `GET /api/secrets` and
 * `GET /api/secrets/{name}` answer the `Secret` metadata (name, the environment
 * variable it maps to, timestamps); creating or replacing a value answers the
 * same metadata. The value goes into the owner-only secrets file and is read
 * again only when a Session's tool exec needs it.
 *
 *   GET    /api/secrets           -> 200 { secrets: [Secret] }
 *   POST   /api/secrets           -> 201 Secret   (body { name, value })
 *   GET    /api/secrets/{name}    -> 200 Secret
 *   PUT    /api/secrets/{name}    -> 200 Secret   (body { value })
 *   DELETE /api/secrets/{name}    -> 204
 */
async function handleSecrets(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  parts: string[],
  factory: Factory,
): Promise<void> {
  const method = req.method ?? "GET";
  const pathname = url.pathname;
  const secrets = factory.secrets;

  if (parts.length === 2) {
    if (READ_METHODS.has(method)) {
      sendJson(res, 200, { secrets: secrets.list() });
      return;
    }
    if (method === "POST") {
      const request = validateBody(CreateSecretRequest, await readJsonBody(req));
      const secret = secrets.create({ name: request.name, value: request.value });
      sendJson(res, 201, secret, { Location: `/api/secrets/${encodeURIComponent(secret.name)}` });
      return;
    }
    return methodNotAllowed(res, req, pathname);
  }

  const name = decodeSegment(parts[2] ?? "");
  if (parts.length === 3) {
    if (READ_METHODS.has(method)) {
      sendJson(res, 200, secrets.get(name));
      return;
    }
    if (method === "PUT") {
      const request = validateBody(SetSecretValueRequest, await readJsonBody(req));
      sendJson(res, 200, secrets.setValue(name, request.value));
      return;
    }
    if (method === "DELETE") {
      secrets.delete(name);
      res.writeHead(204, { "Cache-Control": "no-store" });
      res.end();
      return;
    }
    return methodNotAllowed(res, req, pathname);
  }

  sendApiError(res, 404, "not_found", `no API route ${method} ${pathname}`);
}

/**
 * The Agent definition routes (ticket 18): the Agent definitions, as editable
 * Markdown files with frontmatter under `<data dir>/agent-definitions`.
 *
 *   GET    /api/agent-definitions              -> 200 { definitions: [AgentDefinition], problems: [AgentDefinitionProblem] }
 *   POST   /api/agent-definitions              -> 201 AgentDefinition   (body CreateAgentDefinitionRequest)
 *   GET    /api/agent-definitions/{id}         -> 200 AgentDefinition
 *   PUT    /api/agent-definitions/{id}         -> 200 AgentDefinition   (body UpdateAgentDefinitionRequest)
 *   DELETE /api/agent-definitions/{id}         -> 204
 *   POST   /api/agent-definitions/{id}/reset   -> 200 AgentDefinition   (a bundled definition: restore its text)
 *
 * Failures: `400 invalid_agent_definition` (the file cannot be parsed: the
 * message names the file and the line), `400 invalid_request` (a bad body),
 * `400 not_bundled` (resetting a custom definition), `404 not_found`,
 * `409 already_exists` (creating an id that is taken) and `409
 * bundled_definition` (deleting a bundled definition: edit it or reset it).
 */
async function handleAgentDefinitions(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  parts: string[],
  factory: Factory,
): Promise<void> {
  const method = req.method ?? "GET";
  const pathname = url.pathname;
  const definitions = factory.agentDefinitions;

  if (parts.length === 2) {
    if (READ_METHODS.has(method)) {
      sendJson(res, 200, definitions.list());
      return;
    }
    if (method === "POST") {
      const request = validateBody(CreateAgentDefinitionRequest, await readJsonBody(req));
      const definition = definitions.create(request);
      sendJson(res, 201, definition, { Location: `/api/agent-definitions/${encodeURIComponent(definition.id)}` });
      return;
    }
    return methodNotAllowed(res, req, pathname);
  }

  const id = decodeSegment(parts[2] ?? "");
  if (parts.length === 3) {
    if (READ_METHODS.has(method)) {
      sendJson(res, 200, definitions.require(id));
      return;
    }
    if (method === "PUT") {
      const request = validateBody(UpdateAgentDefinitionRequest, await readJsonBody(req));
      sendJson(res, 200, definitions.update(id, request));
      return;
    }
    if (method === "DELETE") {
      definitions.delete(id);
      res.writeHead(204, { "Cache-Control": "no-store" });
      res.end();
      return;
    }
    return methodNotAllowed(res, req, pathname);
  }

  if (parts.length === 4 && parts[3] === "reset") {
    if (method !== "POST") return methodNotAllowed(res, req, pathname);
    validateBody(SessionControlRequest, await readJsonBody(req));
    sendJson(res, 200, definitions.reset(id));
    return;
  }

  sendApiError(res, 404, "not_found", `no API route ${method} ${pathname}`);
}

/**
 * The Skill library routes (ticket 10): install a skill from a local folder or
 * from skills.sh (through the `skills` CLI on the host), list, pin, unpin and
 * remove them.
 *
 *   GET    /api/skills             -> 200 { skills: [Skill] }
 *   POST   /api/skills             -> 201 Skill   (body InstallSkillRequest)
 *   GET    /api/skills/{name}      -> 200 Skill
 *   DELETE /api/skills/{name}      -> 204
 *   PUT    /api/skills/{name}/pin  -> 200 Skill   (body { pinned })
 *
 * Failures: `400 invalid_skill` (not a usable skill folder or SKILL.md),
 * `400 invalid_request` (bad body or source value), `404 not_found`,
 * `409 skill_pinned` (installing a pinned skill without `repin: true`),
 * `502 skill_install_failed` (the `skills` CLI failed, timed out or reported
 * something unusable) and `503 skills_cli_unavailable` (no `skills` CLI and no
 * `npx` to run it with).
 */
async function handleSkills(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  parts: string[],
  factory: Factory,
): Promise<void> {
  const method = req.method ?? "GET";
  const pathname = url.pathname;
  const skills = factory.skills;

  if (parts.length === 2) {
    if (READ_METHODS.has(method)) {
      sendJson(res, 200, { skills: skills.list() });
      return;
    }
    if (method === "POST") {
      const request = validateBody(InstallSkillRequest, await readJsonBody(req));
      const options = {
        ...(request.pin === undefined ? {} : { pin: request.pin }),
        ...(request.repin === undefined ? {} : { repin: request.repin }),
      };
      const skill =
        request.source.kind === "local"
          ? skills.installLocal({ path: request.source.path, ...options })
          : await skills.installRegistry({
              ref: request.source.ref,
              ...(request.source.skill === undefined ? {} : { skill: request.source.skill }),
              ...options,
            });
      sendJson(res, 201, skill, { Location: `/api/skills/${encodeURIComponent(skill.name)}` });
      return;
    }
    return methodNotAllowed(res, req, pathname);
  }

  const name = decodeSegment(parts[2] ?? "");
  if (parts.length === 3) {
    if (READ_METHODS.has(method)) {
      sendJson(res, 200, skills.get(name));
      return;
    }
    if (method === "DELETE") {
      skills.delete(name);
      res.writeHead(204, { "Cache-Control": "no-store" });
      res.end();
      return;
    }
    return methodNotAllowed(res, req, pathname);
  }

  if (parts.length === 4 && parts[3] === "pin") {
    if (method !== "PUT") return methodNotAllowed(res, req, pathname);
    const request = validateBody(PinSkillRequest, await readJsonBody(req));
    sendJson(res, 200, skills.pin(name, request.pinned));
    return;
  }

  sendApiError(res, 404, "not_found", `no API route ${method} ${pathname}`);
}

/**
 * The Git identity routes (ticket 30): the bot accounts Agents act as on
 * GitHub, each with its fine-grained token stored as a named Secret.
 *
 *   GET    /api/git-identities           -> 200 { identities: [GitIdentity] }
 *   POST   /api/git-identities           -> 201 GitIdentity   (body CreateGitIdentityRequest)
 *   GET    /api/git-identities/{id}      -> 200 GitIdentity
 *   PUT    /api/git-identities/{id}      -> 200 GitIdentity   (body UpdateGitIdentityRequest)
 *   DELETE /api/git-identities/{id}      -> 204
 *   POST   /api/git-identities/{id}/check -> 200 GitIdentityCheck   (body CheckGitIdentityRequest)
 *
 * No response ever carries a token: `tokenSecret` names the Secret it lives in
 * and `hasToken` says whether it is there.
 *
 * Failures: `400 invalid_request` (a bad login, host, email or id, or a bad
 * body), `400 invalid_secret` (a token that cannot be a Secret's value),
 * `404 not_found` and `409 already_exists` (an id that is taken, or a
 * `tokenSecret` another identity already uses).
 */
async function handleGitIdentities(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  parts: string[],
  factory: Factory,
): Promise<void> {
  const method = req.method ?? "GET";
  const pathname = url.pathname;
  const identities = factory.gitIdentities;

  if (parts.length === 2) {
    if (READ_METHODS.has(method)) {
      sendJson(res, 200, { identities: identities.list() });
      return;
    }
    if (method === "POST") {
      const request = validateBody(CreateGitIdentityRequest, await readJsonBody(req));
      const identity = identities.create(request);
      sendJson(res, 201, identity, { Location: `/api/git-identities/${encodeURIComponent(identity.id)}` });
      return;
    }
    return methodNotAllowed(res, req, pathname);
  }

  const id = decodeSegment(parts[2] ?? "");
  if (parts.length === 4 && parts[3] === "check") {
    if (method !== "POST") return methodNotAllowed(res, req, pathname);
    const request = validateBody(CheckGitIdentityRequest, await readJsonBody(req));
    sendJson(res, 200, await factory.checkGitIdentity(id, request.project));
    return;
  }
  if (parts.length === 3) {
    if (READ_METHODS.has(method)) {
      sendJson(res, 200, identities.get(id));
      return;
    }
    if (method === "PUT") {
      const request = validateBody(UpdateGitIdentityRequest, await readJsonBody(req));
      sendJson(res, 200, identities.update(id, request));
      return;
    }
    if (method === "DELETE") {
      identities.delete(id);
      res.writeHead(204, { "Cache-Control": "no-store" });
      res.end();
      return;
    }
    return methodNotAllowed(res, req, pathname);
  }

  sendApiError(res, 404, "not_found", `no API route ${method} ${pathname}`);
}

/**
 * The Project routes (ticket 30): a repository registered with the Factory,
 * the defaults a launch in it starts from and its Allowlist.
 *
 *   GET    /api/projects           -> 200 { projects: [Project] }
 *   POST   /api/projects           -> 201 Project   (body CreateProjectRequest)
 *   GET    /api/projects/{id}      -> 200 Project
 *   PUT    /api/projects/{id}      -> 200 Project   (body UpdateProjectRequest)
 *   DELETE /api/projects/{id}      -> 204
 *
 * Failures: `400 invalid_request` (a bad name, id, Allowlist entry or option),
 * `400 invalid_source` (an unusable repository URL or branch), `400
 * unknown_environment` / `unknown_workflow` / `unknown_skill` / `unknown_secret`
 * / `unknown_identity` / `unknown_agent_definition` / `invalid_agent_definition`
 * / `role_mismatch` / `unknown_compaction_strategy` (a record the Project names
 * that does not exist), `400 invalid_recipient`, `404 not_found` and `409
 * already_exists`.
 */
async function handleProjects(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  parts: string[],
  factory: Factory,
): Promise<void> {
  const method = req.method ?? "GET";
  const pathname = url.pathname;
  const projects = factory.projects;

  if (parts.length === 2) {
    if (READ_METHODS.has(method)) {
      sendJson(res, 200, { projects: projects.list() });
      return;
    }
    if (method === "POST") {
      const request = validateBody(CreateProjectRequest, await readJsonBody(req));
      const project = projects.create(request);
      sendJson(res, 201, project, { Location: `/api/projects/${encodeURIComponent(project.id)}` });
      return;
    }
    return methodNotAllowed(res, req, pathname);
  }

  const id = decodeSegment(parts[2] ?? "");
  if (parts.length === 3) {
    if (READ_METHODS.has(method)) {
      sendJson(res, 200, projects.get(id));
      return;
    }
    if (method === "PUT") {
      const request = validateBody(UpdateProjectRequest, await readJsonBody(req));
      sendJson(res, 200, projects.update(id, request));
      return;
    }
    if (method === "DELETE") {
      projects.delete(id);
      res.writeHead(204, { "Cache-Control": "no-store" });
      res.end();
      return;
    }
    return methodNotAllowed(res, req, pathname);
  }

  // GET /api/projects/{id}/readiness: would a launch in the Project work now?
  if (parts.length === 4 && parts[3] === "readiness") {
    if (!READ_METHODS.has(method)) return methodNotAllowed(res, req, pathname);
    sendJson(res, 200, await projectReadiness(projects.get(id), factory));
    return;
  }

  sendApiError(res, 404, "not_found", `no API route ${method} ${pathname}`);
}

/** Route one `/api/*` request. Every route here has already passed token auth. */
async function handleApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  factory: Factory,
  startedAt: Date,
): Promise<void> {
  const method = req.method ?? "GET";
  const pathname = url.pathname;
  const parts = pathname.split("/").filter((part) => part !== "");

  if (pathname === "/api/health") {
    if (!READ_METHODS.has(method)) return methodNotAllowed(res, req, pathname);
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

  // /api/settings: the Operator's settings (the Import roots, ticket 07).
  // /api/usage: what every recorded model request used and is estimated to
  // have cost (ticket 13), rolled up overall and per UTC day, Provider,
  // Session and Agent. It is built from the usage records alone, so it stays
  // complete after a Session's record is deleted (ticket 14).
  if (parts[1] === "usage") {
    if (parts.length !== 2) {
      sendApiError(res, 404, "not_found", `no API route ${method} ${pathname}`);
      return;
    }
    if (!READ_METHODS.has(method)) return methodNotAllowed(res, req, pathname);
    sendJson(res, 200, factory.usageReport());
    return;
  }

  // /api/storage: free space, the disk guard, what the Factory's data
  // directory holds, and what each Session and each of its Layers uses (ticket 14).
  if (parts[1] === "storage") {
    if (parts.length !== 2) {
      sendApiError(res, 404, "not_found", `no API route ${method} ${pathname}`);
      return;
    }
    if (!READ_METHODS.has(method)) return methodNotAllowed(res, req, pathname);
    sendJson(res, 200, await factory.storageReport());
    return;
  }

  // /api/tombstones: the Tombstones a delete left (ticket 14).
  if (parts[1] === "tombstones") {
    if (parts.length !== 2) {
      sendApiError(res, 404, "not_found", `no API route ${method} ${pathname}`);
      return;
    }
    if (!READ_METHODS.has(method)) return methodNotAllowed(res, req, pathname);
    sendJson(res, 200, { tombstones: factory.tombstones() });
    return;
  }

  // /api/notices: durable messages for the Operator's eyes only (ticket 14).
  if (parts[1] === "notices") {
    if (parts.length === 2) {
      if (!READ_METHODS.has(method)) return methodNotAllowed(res, req, pathname);
      const unreadOnly = url.searchParams.get("unread") === "true" || url.searchParams.get("unread") === "1";
      sendJson(res, 200, { notices: factory.notices(unreadOnly ? { unreadOnly: true } : {}) });
      return;
    }
    if (parts.length === 4 && parts[3] === "read") {
      if (method !== "POST") return methodNotAllowed(res, req, pathname);
      validateBody(SessionControlRequest, await readJsonBody(req));
      sendJson(res, 200, factory.markNoticeRead(decodeSegment(parts[2] ?? "")));
      return;
    }
    sendApiError(res, 404, "not_found", `no API route ${method} ${pathname}`);
    return;
  }

  // /api/inbox: the Operator's **needs-you inbox** (ticket 15) — Final
  // approvals, blocked Sessions and open owner notices, derived from live
  // state so an item clears itself when the Session is approved or resumed.
  if (parts[1] === "inbox") {
    if (parts.length === 2) {
      if (!READ_METHODS.has(method)) return methodNotAllowed(res, req, pathname);
      sendJson(res, 200, factory.inbox());
      return;
    }
    // POST /api/inbox/{id}/dismiss: dismiss one owner notice. A derived item
    // (a Final approval, a blocked Session) cannot be dismissed: `409 invalid_state`.
    if (parts.length === 4 && parts[3] === "dismiss") {
      if (method !== "POST") return methodNotAllowed(res, req, pathname);
      validateBody(SessionControlRequest, await readJsonBody(req));
      sendJson(res, 200, factory.dismissInboxItem(decodeSegment(parts[2] ?? "")));
      return;
    }
    sendApiError(res, 404, "not_found", `no API route ${method} ${pathname}`);
    return;
  }

  // /api/notifications: every notification raised, with how its email went
  // (ticket 15). `?sessionId=` narrows it to one Session's. No email body and
  // no Secret value is ever part of it.
  if (parts[1] === "notifications") {
    if (parts.length !== 2) {
      sendApiError(res, 404, "not_found", `no API route ${method} ${pathname}`);
      return;
    }
    if (!READ_METHODS.has(method)) return methodNotAllowed(res, req, pathname);
    const sessionId = url.searchParams.get("sessionId");
    sendJson(res, 200, {
      notifications: factory.notificationList(sessionId === null || sessionId === "" ? {} : { sessionId }),
    });
    return;
  }

  // /api/setup: the first-run setup (ticket 17) — the Podman check with its
  // remediation, the four steps, and whether the Dashboard should show the
  // setup flow. `POST /api/setup/complete` marks it done (or skipped);
  // `POST /api/setup/check` runs the Podman check again.
  if (parts[1] === "setup") {
    if (parts.length === 2) {
      if (!READ_METHODS.has(method)) return methodNotAllowed(res, req, pathname);
      sendJson(res, 200, await factory.setup.status());
      return;
    }
    if (parts.length === 3 && parts[2] === "complete") {
      if (method !== "POST") return methodNotAllowed(res, req, pathname);
      const request = validateBody(CompleteSetupRequest, await readJsonBody(req));
      sendJson(res, 200, await factory.setup.complete(request));
      return;
    }
    if (parts.length === 3 && parts[2] === "check") {
      if (method !== "POST") return methodNotAllowed(res, req, pathname);
      validateBody(SessionControlRequest, await readJsonBody(req));
      sendJson(res, 200, await factory.setup.check());
      return;
    }
    sendApiError(res, 404, "not_found", `no API route ${method} ${pathname}`);
    return;
  }

  if (parts[1] === "settings") {
    // POST /api/settings/test-email: try the stored mail settings on the Operator's own address.
    if (parts.length === 3 && parts[2] === "test-email") {
      if (method !== "POST") return methodNotAllowed(res, req, pathname);
      validateBody(SessionControlRequest, await readJsonBody(req));
      sendJson(res, 200, await factory.notifications.sendTestEmail());
      return;
    }
    if (parts.length !== 2) {
      sendApiError(res, 404, "not_found", `no API route ${method} ${pathname}`);
      return;
    }
    if (READ_METHODS.has(method)) {
      sendJson(res, 200, factory.settings.get());
      return;
    }
    if (method === "PUT") {
      const request = validateBody(UpdateSettingsRequest, await readJsonBody(req));
      sendJson(res, 200, factory.settings.update(request));
      return;
    }
    return methodNotAllowed(res, req, pathname);
  }

  // /api/workflows: the Workflows this build runs (ticket 18), with the Slots
  // a launch must bind. Workflows are code in the bundle, not dashboard data:
  // there is no route to create or edit one.
  if (parts[1] === "workflows") {
    if (parts.length !== 2) {
      sendApiError(res, 404, "not_found", `no API route ${method} ${pathname}`);
      return;
    }
    if (!READ_METHODS.has(method)) return methodNotAllowed(res, req, pathname);
    sendJson(res, 200, { workflows: factory.workflows.list() });
    return;
  }

  // /api/compaction-strategies: the Compaction strategies a Slot may be bound
  // to (ticket 26). Like Workflows they are code in the bundle: the list is
  // what the launch form offers.
  if (parts[1] === "compaction-strategies") {
    if (parts.length !== 2) {
      sendApiError(res, 404, "not_found", `no API route ${method} ${pathname}`);
      return;
    }
    if (!READ_METHODS.has(method)) return methodNotAllowed(res, req, pathname);
    sendJson(res, 200, factory.compactionStrategyList());
    return;
  }

  // /api/uploads: an uploaded archive for the `archive` Sandbox source.
  if (parts[1] === "uploads") {
    if (parts.length !== 2) {
      sendApiError(res, 404, "not_found", `no API route ${method} ${pathname}`);
      return;
    }
    if (method !== "POST") return methodNotAllowed(res, req, pathname);
    const body = await readRawBody(req, ARCHIVE_LIMITS.maxBytes);
    if (body.length === 0) {
      sendApiError(res, 400, "invalid_request", "the upload is empty: send the archive's bytes as the request body");
      return;
    }
    const record = factory.uploads.save(body, url.searchParams.get("name"));
    sendJson(res, 201, record, { Location: `/api/uploads/${record.id}` });
    return;
  }

  if (parts[1] === "environments") {
    return await handleEnvironments(req, res, url, parts, factory);
  }

  if (parts[1] === "providers") {
    return await handleProviders(req, res, url, parts, factory);
  }

  if (parts[1] === "secrets") {
    return await handleSecrets(req, res, url, parts, factory);
  }

  if (parts[1] === "agent-definitions") {
    return await handleAgentDefinitions(req, res, url, parts, factory);
  }

  if (parts[1] === "skills") {
    return await handleSkills(req, res, url, parts, factory);
  }

  if (parts[1] === "git-identities") {
    return await handleGitIdentities(req, res, url, parts, factory);
  }

  if (parts[1] === "projects") {
    return await handleProjects(req, res, url, parts, factory);
  }

  // /api/bindings: the Bindings of every Agent to the pull request or issue it
  // is responsible for (ticket 31). `?sessionId=` narrows it to one Session's;
  // a POST binds an Agent exactly as its `watch` control tool would.
  if (parts[1] === "bindings") {
    if (parts.length !== 2) {
      sendApiError(res, 404, "not_found", `no API route ${method} ${pathname}`);
      return;
    }
    if (READ_METHODS.has(method)) {
      const sessionId = url.searchParams.get("sessionId");
      sendJson(res, 200, { bindings: factory.bindings(sessionId === null ? undefined : sessionId) });
      return;
    }
    if (method === "POST") {
      const request = validateBody(CreateBindingRequest, await readJsonBody(req));
      const result = await factory.createBinding(request.sessionId, request.agent, {
        github: request.github,
        ref: request.ref,
      });
      sendJson(res, result.created ? 201 : 200, result.binding, { Location: `/api/bindings` });
      return;
    }
    return methodNotAllowed(res, req, pathname);
  }

  // /api/mentions: the mentions of the bot on GitHub and what came of each,
  // newest first. `?sessionId=` narrows it to one Session's.
  if (parts[1] === "mentions" && parts.length === 2) {
    if (!READ_METHODS.has(method)) return methodNotAllowed(res, req, pathname);
    const sessionId = url.searchParams.get("sessionId");
    const limit = url.searchParams.get("limit");
    if (limit !== null && !/^[1-9][0-9]{0,2}$/.test(limit)) {
      sendApiError(res, 400, "invalid_request", "`limit` must be a number from 1 to 999");
      return;
    }
    sendJson(res, 200, {
      mentions: factory.mentionList({
        ...(sessionId === null ? {} : { sessionId }),
        ...(limit === null ? {} : { limit: Number(limit) }),
      }),
    });
    return;
  }

  // /api/github/status: what the Factory reads on GitHub, per Git identity.
  if (parts[1] === "github" && parts[2] === "status" && parts.length === 3) {
    if (!READ_METHODS.has(method)) return methodNotAllowed(res, req, pathname);
    sendJson(res, 200, factory.githubStatus());
    return;
  }

  if (parts[1] === "sessions") {
    // /api/sessions
    if (parts.length === 2) {
      if (READ_METHODS.has(method)) {
        sendJson(res, 200, { sessions: factory.listSessions() });
        return;
      }
      if (method === "POST") {
        const request = validateBody(LaunchSessionRequest, await readJsonBody(req));
        const session = await factory.launch(request);
        sendJson(res, 201, session, { Location: `/api/sessions/${session.id}` });
        return;
      }
      return methodNotAllowed(res, req, pathname);
    }

    const sessionId = decodeSegment(parts[2] ?? "");

    // /api/sessions/{id}
    if (parts.length === 3) {
      if (!READ_METHODS.has(method)) return methodNotAllowed(res, req, pathname);
      sendJson(res, 200, factory.getSession(sessionId));
      return;
    }

    // /api/sessions/{id}/export: download the Sandbox as a tar archive.
    if (parts.length === 4 && parts[3] === "export") {
      if (!READ_METHODS.has(method)) return methodNotAllowed(res, req, pathname);
      const result = factory.exportSession(sessionId);
      const size = fs.statSync(result.file).size;
      const headers = {
        "Content-Type": "application/x-tar",
        "Content-Disposition": `attachment; filename="${result.filename}"`,
        "Content-Length": String(size),
        "Cache-Control": "no-store",
        "X-Export-Sha256": result.sha256,
      };
      if (method === "HEAD") {
        res.writeHead(200, headers);
        res.end();
        return;
      }
      await new Promise<void>((resolve, reject) => {
        res.writeHead(200, headers);
        const stream = fs.createReadStream(result.file);
        stream.on("error", reject);
        res.on("close", () => resolve());
        stream.pipe(res);
      });
      return;
    }

    // /api/sessions/{id}/storage: what this one Session uses on disk.
    if (parts.length === 4 && parts[3] === "storage") {
      if (!READ_METHODS.has(method)) return methodNotAllowed(res, req, pathname);
      sendJson(res, 200, await factory.sessionStorage(sessionId));
      return;
    }

    // /api/sessions/{id}/hazards: the git hazard scan of the Session's Sandbox
    // (ticket 14) — a warning the Dashboard shows before an archive or delete.
    if (parts.length === 4 && parts[3] === "hazards") {
      if (!READ_METHODS.has(method)) return methodNotAllowed(res, req, pathname);
      sendJson(res, 200, factory.sessionHazards(sessionId));
      return;
    }

    // /api/sessions/{id}/archive, /delete, /purge: the retention actions (ticket 14).
    if (parts.length === 4 && (parts[3] === "archive" || parts[3] === "delete" || parts[3] === "purge")) {
      if (method !== "POST") return methodNotAllowed(res, req, pathname);
      validateBody(SessionControlRequest, await readJsonBody(req));
      const action = parts[3];
      const body =
        action === "archive"
          ? await factory.archiveSession(sessionId)
          : action === "delete"
            ? factory.deleteSession(sessionId)
            : factory.purgeSession(sessionId);
      sendJson(res, 200, body);
      return;
    }

    // /api/sessions/{id}/final-approval
    if (parts.length === 4 && parts[3] === "final-approval") {
      if (method !== "POST") return methodNotAllowed(res, req, pathname);
      const request = validateBody(FinalApprovalRequest, await readJsonBody(req));
      sendJson(res, 200, await factory.giveFinalApproval(sessionId, request.note));
      return;
    }

    // /api/sessions/{id}/budget: the Session's token budget (ticket 22).
    // Raising it above what the Session has used clears a `token_budget`
    // block and lets the Session carry on; `null` removes the budget.
    if (parts.length === 4 && parts[3] === "budget") {
      if (method !== "PUT") return methodNotAllowed(res, req, pathname);
      const request = validateBody(SetTokenBudgetRequest, await readJsonBody(req));
      sendJson(res, 200, factory.setTokenBudget(sessionId, request.tokenBudget));
      return;
    }

    // /api/sessions/{id}/pause, /resume, /abort
    if (parts.length === 4 && (parts[3] === "pause" || parts[3] === "resume" || parts[3] === "abort")) {
      if (method !== "POST") return methodNotAllowed(res, req, pathname);
      validateBody(SessionControlRequest, await readJsonBody(req));
      const action = parts[3];
      const session =
        action === "pause"
          ? await factory.pause(sessionId)
          : action === "resume"
            ? await factory.resume(sessionId)
            : await factory.abort(sessionId);
      sendJson(res, 200, session);
      return;
    }

    // /api/sessions/{id}/agents/{slot}/messages: a human message to one Agent (ticket 12).
    if (parts.length === 6 && parts[3] === "agents" && parts[5] === "messages") {
      const slot = decodeSegment(parts[4] ?? "");
      if (READ_METHODS.has(method)) {
        sendJson(res, 200, { messages: factory.humanMessages(sessionId, slot) });
        return;
      }
      if (method === "POST") {
        const request = validateBody(HumanMessageRequest, await readJsonBody(req));
        sendJson(res, 201, factory.sendHumanMessage(sessionId, slot, request.text));
        return;
      }
      return methodNotAllowed(res, req, pathname);
    }

    // /api/sessions/{id}/agents/{slot}/jobs: the Agent's background Jobs (ticket 24).
    if (parts.length === 6 && parts[3] === "agents" && parts[5] === "jobs") {
      if (!READ_METHODS.has(method)) return methodNotAllowed(res, req, pathname);
      const slot = decodeSegment(parts[4] ?? "");
      sendJson(res, 200, { jobs: factory.jobs(sessionId, slot) });
      return;
    }

    // /api/sessions/{id}/agents/{slot}/compactions: the Agent's compaction log
    // (ticket 26): what each compaction did to the context it was sent with.
    if (parts.length === 6 && parts[3] === "agents" && parts[5] === "compactions") {
      if (!READ_METHODS.has(method)) return methodNotAllowed(res, req, pathname);
      const slot = decodeSegment(parts[4] ?? "");
      sendJson(res, 200, { compactions: factory.compactions(sessionId, slot) });
      return;
    }

    // /api/sessions/{id}/agents/{slot}/transcript
    if (parts.length === 6 && parts[3] === "agents" && parts[5] === "transcript") {
      if (!READ_METHODS.has(method)) return methodNotAllowed(res, req, pathname);
      const slot = decodeSegment(parts[4] ?? "");
      sendJson(
        res,
        200,
        factory.transcript(sessionId, slot, {
          ...(url.searchParams.get("after") === null ? {} : { after: url.searchParams.get("after") ?? "" }),
          ...(url.searchParams.get("before") === null ? {} : { before: url.searchParams.get("before") ?? "" }),
          ...(url.searchParams.get("limit") === null ? {} : { limit: url.searchParams.get("limit") ?? "" }),
        }),
      );
      return;
    }
  }

  sendApiError(res, 404, "not_found", `no API route ${method} ${pathname}`);
}

/** True when a client may subscribe to this view: its Session (and Slot) exists now. */
function eventViewExists(factory: Factory, view: EventView): boolean {
  if (view.kind === "overview" || view.kind === "inbox") return true;
  try {
    const session = factory.getSession(view.sessionId);
    if (view.kind === "session") return true;
    // An Agent id of the Session's own Slots, or a nested Agent of a Subagent
    // (`<subagentId>.<slot>`, ticket 20).
    return (
      session.agents.some((agent) => agent.slot === view.slot) ||
      session.subagents.some((subagent) => subagent.agents.some((agent) => agent.slot === view.slot))
    );
  } catch {
    return false;
  }
}

/** Start the Factory daemon and resolve once it is listening. */
export async function startDaemon(options: DaemonOptions): Promise<Daemon> {
  const rawLog = options.log ?? (() => {});
  // Every line the daemon logs passes the redactor of the stored Secrets (see
  // `Factory.redactAll`): a Secret's value must never reach the log, whatever
  // an exception or a tool result happened to carry.
  let redact = (text: string): string => text;
  const log = (line: string): void => {
    rawLog(redact(line));
  };
  const paths = resolvePaths(options.home);
  // The running marker (ticket 15): a marker that is here now was left by a
  // daemon that never finished its shutdown, so this start raises one
  // owner-only crash notice. It is written again below, once the port is open.
  const staleMarker: RunningMarker | null = readRunningMarker(paths.running);
  const store = new FactoryStore(paths.database);
  const token = loadOrCreateToken(paths.token, options.env);
  const webRoot = options.webRoot ?? defaultWebRoot();
  const startedAt = new Date();
  const host = options.host ?? DEFAULT_HOST;
  const env = options.env ?? process.env;

  // The Factory records the version that created its store.
  if (store.getSetting("factory.version") === null) {
    store.setSetting("factory.version", JSON.stringify({ version: VERSION }));
  }

  const secrets = new SecretsService({ secrets: new SecretFile(paths.secrets), store, log });
  // The live event hub: one WebSocket per Dashboard client, a subscription per
  // view (ticket 11). The Factory publishes Session changes, finalized
  // transcript entries and partial tokens through it.
  let factoryRef: Factory | null = null;
  const hub = new EventHub({
    token: token.token,
    lookup: { exists: (view: EventView): boolean => factoryRef !== null && eventViewExists(factoryRef, view) },
    ...(options.wsAuthTimeoutMs === undefined ? {} : { authTimeoutMs: options.wsAuthTimeoutMs }),
    log,
  });
  const factory = new SessionFactory({
    home: paths.home,
    store,
    env,
    log,
    secrets,
    events: hub,
    ...(options.freeSpace === undefined ? {} : { freeSpace: options.freeSpace }),
    ...(options.diskGuardIntervalMs === undefined ? {} : { diskGuardIntervalMs: options.diskGuardIntervalMs }),
    ...(options.mailTransport === undefined ? {} : { mailTransport: options.mailTransport }),
    ...(options.githubApiUrl === undefined ? {} : { githubApiUrl: options.githubApiUrl }),
    ...(options.eventSource === undefined ? {} : { eventSource: options.eventSource }),
  });
  factoryRef = factory;
  redact = (text: string): string => factory.redactAll(text);
  // The built-in faux Provider of tests and demos is a real record, so its
  // limits can be edited like any other Provider's.
  factory.providers.ensureBuiltinProviders();

  // Pick up every Session the last run of the daemon left unfinished. This
  // runs before the port opens, so no request can race the recovery.
  await factory.recover();
  // Then start the disk guard (ticket 14): one check right away — a Factory
  // that starts on a full disk pauses its recovered Sessions at once — and one
  // every interval after that. `factory.close()` clears its one timer.
  factory.startDiskGuard();

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const pathname = url.pathname;

    if (!pathname.startsWith("/api/")) {
      if (req.method !== "GET" && req.method !== "HEAD") {
        methodNotAllowed(res, req, pathname);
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

    // A plain HTTP request to the event endpoint: the token was fine, but the
    // live stream is a WebSocket (ticket 11).
    if (pathname === "/api/events") {
      sendApiError(
        res,
        426,
        "upgrade_required",
        "the live event stream is a WebSocket: connect to /api/events with `Upgrade: websocket` and send " +
          '{ "type": "auth", "token": ... } as the first frame',
        { Upgrade: "websocket", Connection: "Upgrade" },
      );
      return;
    }

    void handleApi(req, res, url, factory, startedAt).catch((error: unknown) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (error instanceof FactoryError) {
        sendApiError(res, error.status, error.code, error.message);
        return;
      }
      const message = factory.redactAll(errorMessage(error));
      log(`api error on ${req.method ?? "?"} ${pathname}: ${message}`);
      sendApiError(res, 500, "internal_error", message);
    });
  });

  // `/api/events` is the one WebSocket endpoint. The upgrade request carries no
  // credentials — the browser cannot set an Authorization header on a
  // WebSocket, and a token in the URL would end up in logs and history — so the
  // token arrives in the first frame (`{ type: "auth", token }`). A query
  // string is ignored.
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  server.on("upgrade", (req, socket, head) => {
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    if (pathname !== "/api/events") {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
      const connection = hub.attach(wsSink(ws));
      ws.on("message", (data: unknown) => {
        if (typeof data === "string") connection.receive(data);
        else if (Buffer.isBuffer(data)) connection.receive(data.toString("utf8"));
        else if (Array.isArray(data)) connection.receive(Buffer.concat(data as Buffer[]).toString("utf8"));
        else connection.receive(Buffer.from(data as ArrayBuffer).toString("utf8"));
      });
      ws.on("close", () => connection.socketClosed());
      ws.on("error", () => connection.socketClosed());
    });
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
  // This run's marker: written now that the port is open (a start that failed
  // before this point leaves nothing behind to mistake for a crash), and
  // removed by `close()` as the last thing a clean shutdown does.
  const marker: RunningMarker = { pid: process.pid, startedAt: startedAt.toISOString(), version: VERSION };
  writeRunningMarker(paths.running, marker);
  if (staleMarker !== null) {
    log(
      `crash: the previous run did not shut down cleanly (the running marker ${paths.running} was left behind` +
        `${staleMarker.pid === 0 ? "" : ` by process ${staleMarker.pid}`}); raising an owner notice`,
    );
    factory.raiseCrashNotice({ startedAt: staleMarker.startedAt, pid: staleMarker.pid });
  }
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
    factory,
    close: async () => {
      if (closed) return;
      closed = true;
      // WebSocket clients get a close frame (`1001 going away`) and the server
      // stops accepting connections; a client that does not finish the closing
      // handshake is terminated by the sink so shutdown never waits on it.
      hub.closeAll(WS_CLOSE_GOING_AWAY, "the Factory is shutting down");
      wss.close();
      const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections?.();
      await stopped;
      await factory.close();
      store.close();
      // The last thing a clean shutdown does: its own marker goes, so the next
      // start is not reported as a crash. A marker another daemon wrote in the
      // meantime (a second daemon on the same data directory) is left alone.
      removeRunningMarker(paths.running, marker);
    },
  };
}
