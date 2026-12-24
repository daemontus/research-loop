/**
 * The built-in default Environment, and the conventions every Environment
 * shares: where its Dockerfile lives under the data directory, how the image
 * reference is derived from the Dockerfile's content, and the id rule.
 *
 * An Environment is a Dockerfile plus an agent-facing description and its Cache
 * paths (`src/environments/service.ts`, ticket 08). The **default** Environment
 * is seeded when the Factory starts: a small Debian image with bash, coreutils,
 * git and gh. It is the Environment a launch that names none runs in.
 *
 * The Dockerfile is a plain file in the data directory
 * (`<data dir>/environments/<id>/Dockerfile`) so the Operator can read or diff
 * it; the Environment record in SQLite holds the rest. The image is tagged by
 * the hash of the Dockerfile's content, so changing the Dockerfile makes a new
 * image instead of overwriting the old one.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** The id of the built-in default Environment. */
export const DEFAULT_ENVIRONMENT_ID = "default";

/** An Environment id: a slug, like a Provider id. */
export const ENVIRONMENT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** The default Environment's Dockerfile. */
export const DEFAULT_ENVIRONMENT_DOCKERFILE = `# pat-a-mat default Environment.
# bash and coreutils are all an Environment has to provide; git and gh are what
# an Agent needs to work on a GitHub repository.
FROM debian:stable-slim
LABEL pat-a-mat.environment="default"
RUN apt-get update \\
 && apt-get install -y --no-install-recommends git gh ca-certificates \\
 && rm -rf /var/lib/apt/lists/*
RUN echo "pat-a-mat default Environment" > /etc/pat-a-mat-environment
`;

/** The Dockerfile seeded before git and gh were in it: a copy nobody edited is upgraded at start. */
const FORMER_DEFAULT_DOCKERFILE = `# pat-a-mat default Environment.
# bash and coreutils are all an Environment has to provide.
FROM debian:stable-slim
LABEL pat-a-mat.environment="default"
RUN echo "pat-a-mat default Environment" > /etc/pat-a-mat-environment
`;

/** The description an Agent sees: it is injected into the system prompt. */
export const DEFAULT_ENVIRONMENT_DESCRIPTION =
  "Debian slim with bash and coreutils, git and gh (the GitHub CLI). /sandbox is the Sandbox and /scratch is this " +
  "Agent's own scratch space.";

/** The description seeded with the former Dockerfile. */
export const FORMER_DEFAULT_DESCRIPTION =
  "Debian slim with bash and coreutils. /sandbox is the Sandbox and /scratch is this Agent's own scratch space.";

/** Where an Environment's directory lives under the data directory. */
export function environmentDir(home: string, id: string = DEFAULT_ENVIRONMENT_ID): string {
  return path.join(home, "environments", id);
}

/** Where an Environment's Dockerfile lives: the file is the Dockerfile's source of truth. */
export function environmentDockerfilePath(home: string, id: string = DEFAULT_ENVIRONMENT_ID): string {
  return path.join(environmentDir(home, id), "Dockerfile");
}

/** The content hash of a Dockerfile: the image tag is derived from it. */
export function environmentHash(dockerfile: string): string {
  return crypto.createHash("sha256").update(dockerfile, "utf8").digest("hex").slice(0, 12);
}

/** The image reference for a Dockerfile with this content hash. */
export function environmentTag(hash: string): string {
  return `localhost/pat-a-mat/env:${hash}`;
}

/**
 * Write the default Environment's Dockerfile into the data directory when it
 * is not there yet (an existing file is the Operator's and is left alone), and
 * return its path and the hash of the content on disk.
 */
export function writeEnvironmentDockerfile(home: string): { dir: string; dockerfile: string; hash: string } {
  const dir = environmentDir(home);
  const dockerfile = environmentDockerfilePath(home);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let existing: string | null = null;
  try {
    existing = fs.readFileSync(dockerfile, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (existing === null) {
    fs.writeFileSync(dockerfile, DEFAULT_ENVIRONMENT_DOCKERFILE, { mode: 0o600 });
  }
  const content = existing ?? DEFAULT_ENVIRONMENT_DOCKERFILE;
  return { dir, dockerfile, hash: environmentHash(content) };
}

/** Replace the default Dockerfile when it is still the former one, unedited. True when it was. */
export function upgradeEnvironmentDockerfile(home: string): boolean {
  const file = environmentDockerfilePath(home);
  if (fs.readFileSync(file, "utf8") !== FORMER_DEFAULT_DOCKERFILE) return false;
  fs.writeFileSync(file, DEFAULT_ENVIRONMENT_DOCKERFILE, { mode: 0o600 });
  return true;
}
