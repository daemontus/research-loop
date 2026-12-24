/**
 * Environments (ticket 08): a Dockerfile the Factory builds, an agent-facing
 * description that is injected into system prompts, the Environment's **Cache
 * paths** and its nested-Podman flag.
 *
 * The Dockerfile is a plain file in the data directory
 * (`<data dir>/environments/<id>/Dockerfile`, the same layout ticket 03 gave
 * the default Environment), so the Operator can read or diff it; this service
 * keeps the record — description, Cache paths, nested-Podman flag and build
 * state — in SQLite. Nothing here caches the file's content: the Dockerfile is
 * read on every call, so an edit by hand is seen at once.
 *
 * Images are tagged by the hash of the Dockerfile's content
 * (`localhost/pat-a-mat/env:<hash12>`): an edit makes a new tag, an unchanged
 * Dockerfile reuses the image that is already there, and `force` rebuilds it
 * anyway. A build's log is streamed as it is produced and kept on the record.
 */
import fs from "node:fs";
import path from "node:path";

import type { ContainerRuntime } from "../container/types.ts";
import type { EnvironmentRow, FactoryStore } from "../daemon/store.ts";
import { FactoryError, conflict } from "../errors.ts";
import {
  DEFAULT_ENVIRONMENT_DESCRIPTION,
  DEFAULT_ENVIRONMENT_DOCKERFILE,
  DEFAULT_ENVIRONMENT_ID,
  ENVIRONMENT_ID_PATTERN,
  environmentDir,
  environmentDockerfilePath,
  environmentHash,
  environmentTag,
  FORMER_DEFAULT_DESCRIPTION,
  upgradeEnvironmentDockerfile,
  writeEnvironmentDockerfile,
} from "./default-environment.ts";
import type {
  ContainerLimits,
  CreateEnvironmentRequest,
  Environment,
  UpdateEnvironmentRequest,
} from "../schema.ts";
import { TERMINAL_SESSION_STATUSES } from "../schema.ts";

/** The Sandbox root inside every Container: Cache paths live inside it. */
export const SANDBOX_PREFIX = "/sandbox/";

/** Most Cache paths one Environment may declare. */
export const MAX_CACHE_PATHS = 20;

/** Most of a build log that is recorded on the Environment (the head and the tail are kept). */
export const MAX_RECORDED_BUILD_LOG = 512 * 1024;

/**
 * Keep a recorded build log readable: a log longer than the cap keeps its first
 * and its last lines, with a note in between saying how much was dropped. (The
 * `text/plain` build response still streams the whole log.)
 */
export function clipBuildLog(log: string): string {
  if (log.length <= MAX_RECORDED_BUILD_LOG) return log;
  const head = log.slice(0, 64 * 1024);
  const tail = log.slice(log.length - (MAX_RECORDED_BUILD_LOG - 64 * 1024));
  return `${head}\n[pat-a-mat] … ${log.length - head.length - tail.length} characters of the build log were dropped here …\n${tail}`;
}

function invalid(message: string): FactoryError {
  return new FactoryError(400, "invalid_request", message);
}

/**
 * Normalise and check an Environment's Cache paths: paths inside the Sandbox
 * view, `/sandbox/<path>` or the same path relative to it. A path may not be
 * the Sandbox root, hold `..`, escape `/sandbox`, or contain another Cache path.
 */
export function normalizeCachePaths(input: readonly string[]): string[] {
  if (input.length > MAX_CACHE_PATHS) {
    throw invalid(`an Environment may declare at most ${MAX_CACHE_PATHS} Cache paths (got ${input.length})`);
  }
  const out: string[] = [];
  for (const raw of input) {
    const trimmed = String(raw).trim().replace(/\\/g, "/");
    if (trimmed === "") throw invalid("a Cache path must not be empty");
    let relative = trimmed;
    if (relative.startsWith("/")) {
      if (relative === "/sandbox" || relative === "/sandbox/") {
        throw invalid("a Cache path must be a path inside /sandbox, not /sandbox itself");
      }
      if (!relative.startsWith(SANDBOX_PREFIX)) {
        throw invalid(`the Cache path ${JSON.stringify(raw)} is not inside /sandbox`);
      }
      relative = relative.slice(SANDBOX_PREFIX.length);
    }
    const parts: string[] = [];
    for (const segment of relative.split("/")) {
      if (segment === "" || segment === ".") continue;
      if (segment === "..") throw invalid(`the Cache path ${JSON.stringify(raw)} must not hold ".."`);
      parts.push(segment);
    }
    if (parts.length === 0) throw invalid(`the Cache path ${JSON.stringify(raw)} is empty`);
    const normalized = `${SANDBOX_PREFIX}${parts.join("/")}`;
    if (out.includes(normalized)) throw invalid(`the Cache path ${normalized} is listed twice`);
    for (const other of out) {
      if (normalized.startsWith(`${other}/`) || other.startsWith(`${normalized}/`)) {
        throw invalid(`the Cache paths ${other} and ${normalized} overlap; cache paths may not nest`);
      }
    }
    out.push(normalized);
  }
  return out;
}

/** The Cache path without its `/sandbox/` prefix: what the Sandbox store calls a path. */
export function sandboxRelativeCachePath(cachePath: string): string {
  return cachePath.startsWith(SANDBOX_PREFIX) ? cachePath.slice(SANDBOX_PREFIX.length) : cachePath;
}

/** The recorded limits as the API shows them: one that is not set is null. */
function limitsOf(recorded: string): ContainerLimits {
  let set: Partial<ContainerLimits> = {};
  try {
    set = JSON.parse(recorded) as Partial<ContainerLimits>;
  } catch {
    // Unreadable: the defaults.
  }
  return { memoryMb: set.memoryMb ?? null, cpus: set.cpus ?? null, pids: set.pids ?? null };
}

/** A name to an id slug: lower-case letters, digits and dashes. */
export function slugifyEnvironmentId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
  return slug;
}

/** What one build did. */
export interface EnvironmentBuildOutcome {
  environment: Environment;
  /** True when a build ran; false when the image was reused. */
  built: boolean;
  /** True when the image was reused because the Dockerfile did not change. */
  reused: boolean;
  /** The build's failure, when it failed. */
  error: string | null;
}

export interface EnvironmentServiceOptions {
  home: string;
  store: FactoryStore;
  containers: ContainerRuntime;
  log?: (line: string) => void;
}

/** The tools an image has that GitHub work needs. */
export interface ImageTools {
  git: boolean;
  gh: boolean;
}

/** The Environments of one Factory. */
export class EnvironmentService {
  #home: string;
  #store: FactoryStore;
  #containers: ContainerRuntime;
  #log: (line: string) => void;
  /** Which tools an image has, by image id: an image never changes, so each is started once. */
  #tools = new Map<string, Promise<ImageTools | null>>();

  constructor(options: EnvironmentServiceOptions) {
    this.#home = path.resolve(options.home);
    this.#store = options.store;
    this.#containers = options.containers;
    this.#log = options.log ?? (() => {});
  }

  /**
   * Seed the built-in default Environment: its Dockerfile is written into the
   * data directory when it is not there yet and its record is created on first
   * start. An existing record (and an existing Dockerfile) is the Operator's
   * and is left alone, unless it is exactly what an older Factory seeded.
   */
  ensureBuiltin(): Environment {
    const { hash } = writeEnvironmentDockerfile(this.#home);
    if (this.#store.getEnvironment(DEFAULT_ENVIRONMENT_ID) === null) {
      this.#store.createEnvironment({
        id: DEFAULT_ENVIRONMENT_ID,
        name: "Default",
        description: DEFAULT_ENVIRONMENT_DESCRIPTION,
        cachePaths: "[]",
        nestedPodman: false,
        builtIn: true,
      });
      this.#log(`environments: seeded the built-in ${DEFAULT_ENVIRONMENT_ID} Environment (Dockerfile ${hash})`);
    }
    if (upgradeEnvironmentDockerfile(this.#home)) {
      if (this.get(DEFAULT_ENVIRONMENT_ID).description === FORMER_DEFAULT_DESCRIPTION) {
        this.#store.updateEnvironment(DEFAULT_ENVIRONMENT_ID, { description: DEFAULT_ENVIRONMENT_DESCRIPTION });
      }
      this.#log("environments: the built-in default Environment now installs git and gh; the next launch builds its image");
    }
    return this.get(DEFAULT_ENVIRONMENT_ID);
  }

  /** Every Environment, ordered by id. */
  list(): Environment[] {
    return this.#store.listEnvironments().map((row) => this.#toEnvironment(row));
  }

  /** One Environment, or null when there is none with that id (a launch or a Project validating a reference). */
  find(id: string): Environment | null {
    const row = this.#store.getEnvironment(id);
    return row === null ? null : this.#toEnvironment(row);
  }

  /** One Environment. Throws a 404 `FactoryError` when there is none with that id. */
  get(id: string): Environment {
    return this.#toEnvironment(this.#require(id));
  }

  /** Create an Environment. Its id is derived from the name when it is not given. */
  create(request: CreateEnvironmentRequest): Environment {
    const id = request.id ?? slugifyEnvironmentId(request.name);
    if (!ENVIRONMENT_ID_PATTERN.test(id)) {
      throw invalid(
        `the Environment id ${JSON.stringify(id)} must be lower-case letters, digits and dashes (at most 64 characters)`,
      );
    }
    if (this.#store.getEnvironment(id) !== null) {
      throw conflict("already_exists", `an Environment with the id ${id} already exists`);
    }
    const dockerfile = request.dockerfile ?? DEFAULT_ENVIRONMENT_DOCKERFILE;
    if (dockerfile.trim() === "") throw invalid("an Environment needs a Dockerfile");
    const cachePaths = normalizeCachePaths(request.cachePaths ?? []);
    const row = this.#store.createEnvironment({
      id,
      name: request.name,
      description: request.description ?? "",
      cachePaths: JSON.stringify(cachePaths),
      nestedPodman: request.nestedPodman === true,
      limits: JSON.stringify(request.limits ?? {}),
    });
    this.#writeDockerfile(id, dockerfile);
    this.#log(`environments: created ${id} (Dockerfile ${environmentHash(dockerfile)})`);
    return this.#toEnvironment(row);
  }

  /** Edit an Environment. Absent fields keep their value. */
  update(id: string, request: UpdateEnvironmentRequest): Environment {
    const row = this.#require(id);
    if (request.name === undefined && request.dockerfile === undefined && request.description === undefined &&
        request.cachePaths === undefined && request.nestedPodman === undefined &&
        request.limits === undefined) {
      return this.#toEnvironment(row);
    }
    const cachePaths = request.cachePaths === undefined ? undefined : normalizeCachePaths(request.cachePaths);
    let dockerfileChanged = false;
    if (request.dockerfile !== undefined) {
      if (request.dockerfile.trim() === "") throw invalid("an Environment needs a Dockerfile");
      const current = this.#dockerfileOf(id);
      dockerfileChanged = current !== request.dockerfile;
      this.#writeDockerfile(id, request.dockerfile);
    }
    const updated = this.#store.updateEnvironment(id, {
      ...(request.name === undefined ? {} : { name: request.name }),
      ...(request.description === undefined ? {} : { description: request.description }),
      ...(cachePaths === undefined ? {} : { cachePaths: JSON.stringify(cachePaths) }),
      ...(request.nestedPodman === undefined ? {} : { nestedPodman: request.nestedPodman }),
      ...(request.limits === undefined
        ? {}
        : { limits: JSON.stringify({ ...limitsOf(row.limits), ...request.limits }) }),
    });
    if (updated === null) throw new FactoryError(404, "not_found", `no Environment ${id}`);
    if (dockerfileChanged) {
      // A failed build of the Dockerfile that is no longer there says nothing
      // about the new one; the image and the hash that made it stay recorded.
      this.#store.setEnvironmentBuild(id, {
        image: updated.image,
        imageId: updated.imageId,
        builtHash: updated.builtHash,
        builtAt: updated.builtAt,
        buildLog: updated.buildLog,
        buildError: null,
      });
      this.#log(
        `environments: ${id} Dockerfile changed (${environmentHash(request.dockerfile as string)}); ` +
          "its image needs a build",
      );
    }
    return this.get(id);
  }

  /**
   * Delete an Environment. The built-in default Environment cannot be deleted,
   * and neither can one a Session that is not over is running in: that Session
   * may still need its image. The image itself stays in Podman's store (ticket
   * 14 prunes images nothing uses), so a Session that already ran keeps the
   * image it ran in.
   */
  delete(id: string): void {
    const row = this.#require(id);
    if (row.builtIn) {
      throw conflict("invalid_state", `the built-in ${DEFAULT_ENVIRONMENT_ID} Environment cannot be deleted`);
    }
    const inUse = this.#store
      .listSessions()
      .find((session) => session.environment === id && !isTerminal(session.status));
    if (inUse !== undefined) {
      throw conflict(
        "invalid_state",
        `the Session ${inUse.id} is ${inUse.status} in the Environment ${id}, so the Environment cannot be deleted`,
      );
    }
    this.#store.deleteEnvironment(id);
    fs.rmSync(environmentDir(this.#home, id), { recursive: true, force: true });
    this.#log(`environments: deleted ${id}; its image ${row.image ?? "(none)"} stays in Podman's store`);
  }

  /**
   * Build an Environment's image. An unchanged Dockerfile reuses the image
   * that is already there unless `force` is set; the log is streamed through
   * `onLog` as `podman build` produces it and recorded on the Environment.
   *
   * A failed build is not an exception here: the error is recorded on the
   * Environment (`buildError`), the previous image stays recorded, and the log
   * is returned so the caller can show it.
   */
  async build(id: string, options: { force?: boolean; onLog?: (chunk: string) => void } = {}): Promise<EnvironmentBuildOutcome> {
    const row = this.#require(id);
    const dockerfile = this.#dockerfileOf(id);
    const hash = environmentHash(dockerfile);
    const tag = environmentTag(hash);
    const force = options.force === true;
    const unchanged = row.builtHash === hash && row.image === tag;
    if (!force && unchanged && (await this.#containers.imageExists(tag))) {
      const note = `[pat-a-mat] reused ${tag}: the image already matches this Dockerfile (force rebuilds it)\n`;
      options.onLog?.(note);
      this.#log(`environments: ${id} image ${tag} is already built from this Dockerfile; reused`);
      return { environment: this.get(id), built: false, reused: true, error: null };
    }
    const startedAt = Date.now();
    options.onLog?.(`[pat-a-mat] building ${tag} from the Dockerfile of ${id}\n`);
    try {
      const result = await this.#containers.buildImage({
        tag,
        hash,
        context: environmentDir(this.#home, id),
        ...(force ? { force: true } : {}),
        ...(options.onLog === undefined ? {} : { onLog: options.onLog }),
      });
      const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
      const note = `[pat-a-mat] ${result.built ? "built" : "reused"} ${tag} in ${seconds} s\n`;
      options.onLog?.(note);
      const log = result.built ? result.log : row.buildLog;
      this.#store.setEnvironmentBuild(id, {
        image: tag,
        imageId: result.imageId,
        builtHash: hash,
        builtAt: new Date().toISOString(),
        buildLog: clipBuildLog(result.built ? `${log}${note}` : log),
        buildError: null,
      });
      return { environment: this.get(id), built: result.built, reused: !result.built, error: null };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const log = (error as { log?: string }).log ?? "";
      const note = `[pat-a-mat] the build of ${tag} FAILED: ${message}\n`;
      options.onLog?.(note);
      this.#store.setEnvironmentBuild(id, {
        image: row.image,
        imageId: row.imageId,
        builtHash: row.builtHash,
        builtAt: row.builtAt,
        buildLog: clipBuildLog(`${log}${note}`),
        buildError: message,
      });
      this.#log(`environments: the build of ${id} (${tag}) failed: ${message}`);
      return { environment: this.get(id), built: false, reused: false, error: message };
    }
  }

  /**
   * Whether the image of a built Environment has git and gh; null when it could
   * not be started (which is not remembered, so the next call tries again).
   */
  async imageTools(id: string): Promise<ImageTools | null> {
    const row = this.#require(id);
    if (row.image === null || this.#containers.runOnce === undefined) return null;
    const image = row.image;
    const key = row.imageId ?? image;
    const known = this.#tools.get(key);
    if (known !== undefined) return await known;
    const probe = this.#containers
      .runOnce(image, ["sh", "-c", "command -v git; command -v gh; echo probed"])
      .then((result): ImageTools | null => {
        const found = result.stdout.split("\n").map((line) => path.posix.basename(line.trim()));
        return found.includes("probed") ? { git: found.includes("git"), gh: found.includes("gh") } : null;
      });
    this.#tools.set(key, probe);
    const tools = await probe;
    if (tools === null) this.#tools.delete(key);
    return tools;
  }

  /**
   * What a launch runs in: the Environment it names (the built-in default when
   * it names none) and its image. An Environment that is not there, has no
   * image for its Dockerfile, or whose image is no longer in Podman's store is
   * a `400` on the launch — before any Session or Sandbox is created.
   *
   * The built-in default Environment is built on demand, as it always was; any
   * other Environment has to be built first.
   */
  async resolveForLaunch(ref: string | undefined): Promise<{
    environment: Environment;
    image: { tag: string; hash: string; built: boolean };
  }> {
    const id = ref ?? DEFAULT_ENVIRONMENT_ID;
    let row = this.#store.getEnvironment(id);
    if (row === null) {
      throw new FactoryError(
        400,
        "unknown_environment",
        `there is no Environment ${JSON.stringify(id)}; GET /api/environments lists them`,
      );
    }
    let environment = this.#toEnvironment(row);
    if (!environment.built) {
      if (environment.builtIn) {
        // The default Environment is built when it is first needed, which is
        // what every launch did before Environments were records.
        const outcome = await this.build(DEFAULT_ENVIRONMENT_ID);
        if (outcome.error !== null) {
          throw new FactoryError(
            500,
            "container_runtime_unavailable",
            `the default Environment image could not be built: ${outcome.error}`,
          );
        }
        row = this.#require(id);
        environment = this.#toEnvironment(row);
      } else {
        throw new FactoryError(
          400,
          "environment_not_built",
          `the Environment ${id} has no image for its Dockerfile yet; build it first ` +
            `(POST /api/environments/${id}/build)`,
        );
      }
    }
    const tag = environment.image;
    if (tag === null || !(await this.#containers.imageExists(tag))) {
      throw new FactoryError(
        400,
        "environment_not_built",
        `the image ${tag ?? "(none)"} of the Environment ${id} is not in Podman's store any more; ` +
          `build the Environment again (POST /api/environments/${id}/build)`,
      );
    }
    return {
      environment,
      image: { tag, hash: environment.dockerfileHash, built: environment.built },
    };
  }

  /** Read one Environment's Dockerfile from disk. */
  dockerfileOf(id: string): string {
    this.#require(id);
    return this.#dockerfileOf(id);
  }

  /** The directory that holds an Environment's Dockerfile: the build context. */
  contextOf(id: string): string {
    return environmentDir(this.#home, id);
  }

  #require(id: string): EnvironmentRow {
    const row = this.#store.getEnvironment(id);
    if (row === null) throw new FactoryError(404, "not_found", `no Environment ${id}`);
    return row;
  }

  #dockerfileOf(id: string): string {
    const file = environmentDockerfilePath(this.#home, id);
    try {
      return fs.readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return "";
    }
  }

  #writeDockerfile(id: string, content: string): void {
    const dir = environmentDir(this.#home, id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(environmentDockerfilePath(this.#home, id), content, { mode: 0o600 });
  }

  #toEnvironment(row: EnvironmentRow): Environment {
    const dockerfile = this.#dockerfileOf(row.id);
    const dockerfileHash = environmentHash(dockerfile);
    let cachePaths: string[] = [];
    try {
      const parsed: unknown = JSON.parse(row.cachePaths);
      if (Array.isArray(parsed)) cachePaths = parsed.map((entry) => String(entry));
    } catch {
      cachePaths = [];
    }
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      dockerfile,
      cachePaths,
      nestedPodman: row.nestedPodman,
      limits: limitsOf(row.limits),
      builtIn: row.builtIn,
      image: row.image,
      imageId: row.imageId,
      dockerfileHash,
      builtHash: row.builtHash,
      built: row.builtHash === dockerfileHash && row.image === environmentTag(dockerfileHash),
      builtAt: row.builtAt,
      buildLog: row.buildLog,
      buildError: row.buildError,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
}

function isTerminal(status: string): boolean {
  return (TERMINAL_SESSION_STATUSES as readonly string[]).includes(status);
}
