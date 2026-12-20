/**
 * The default Environment.
 *
 * An Environment is a container image definition plus an agent-facing
 * description and its Cache paths (ticket 08 adds the rest). The Factory
 * builds one default Environment for every Session of this ticket: a small
 * Debian image with bash and coreutils, which is all an Environment must
 * provide.
 *
 * The Dockerfile is a plain file in the data directory
 * (`<data dir>/environments/default/Dockerfile`) so the Operator can read or
 * diff it, and the image is tagged by the hash of its content, so changing the
 * Dockerfile makes a new image instead of overwriting the old one.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** The name of the bundled default Environment. */
export const DEFAULT_ENVIRONMENT_NAME = "default";

/** The default Environment's Dockerfile. */
export const DEFAULT_ENVIRONMENT_DOCKERFILE = `# pat-a-mat default Environment.
# bash and coreutils are all an Environment has to provide.
FROM debian:stable-slim
LABEL pat-a-mat.environment="default"
RUN echo "pat-a-mat default Environment" > /etc/pat-a-mat-environment
`;

/** The description an Agent sees; ticket 08 puts it in the system prompt. */
export const DEFAULT_ENVIRONMENT_DESCRIPTION =
  "Debian slim with bash and coreutils. /sandbox is the Sandbox and /scratch is this Agent's own scratch space.";

/** Where the default Environment's Dockerfile lives under the data directory. */
export function environmentDir(home: string): string {
  return path.join(home, "environments", DEFAULT_ENVIRONMENT_NAME);
}

/** The content hash of a Dockerfile: the image tag is derived from it. */
export function environmentHash(dockerfile: string): string {
  return crypto.createHash("sha256").update(dockerfile, "utf8").digest("hex").slice(0, 12);
}

/** The image reference for an Environment with this Dockerfile hash. */
export function environmentTag(hash: string): string {
  return `localhost/pat-a-mat/env-${DEFAULT_ENVIRONMENT_NAME}:${hash}`;
}

/**
 * Write the default Environment's Dockerfile into the data directory when it
 * is not there yet (or when the bundled one changed), and return its path and
 * the hash of the content on disk.
 */
export function writeEnvironmentDockerfile(home: string): { dir: string; dockerfile: string; hash: string } {
  const dir = environmentDir(home);
  const dockerfile = path.join(dir, "Dockerfile");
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
