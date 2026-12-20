/**
 * Helpers for the nested-Podman test.
 *
 * Nested rootless Podman needs an Environment image that *has* Podman in it.
 * Building that image from `debian:stable-slim` (apt-get install podman
 * fuse-overlayfs nftables) needs the network once, so the test run's global
 * setup builds it **serially** before any test file starts — exactly what it
 * already does for the default Environment image. The test's own Environment
 * is then just `FROM localhost/pat-a-mat/nested-base:1`, which needs no network
 * at all.
 *
 * The inner `hello-world` image is prepared the same way: the host pulls it
 * once (it is 25 kB), saves it into a tar, and the base image carries that tar.
 * A Container loads it with `podman load` and runs it offline, so no test ever
 * pulls an image during `npm test`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { podman } from "./podman.ts";

/** The base image the nested-Podman test's Environment is built from. */
export const NESTED_BASE_IMAGE = "localhost/pat-a-mat/nested-base:1";

/** The inner image the nested test runs inside the Container. */
export const HELLO_WORLD_IMAGE = "docker.io/library/hello-world:latest";

/** Where the base image carries the saved `hello-world` image. */
export const INNER_HELLO_WORLD_TAR = "/opt/pat-a-mat/hello-world.tar";

/** Where the host keeps the saved `hello-world` tar between the setup and the build. */
export const HELLO_WORLD_TAR_FILE = path.join(os.tmpdir(), "pat-a-mat-test-hello-world.tar");

/** The base image's Dockerfile: Podman, fuse-overlayfs and the offline inner image. */
export const NESTED_BASE_DOCKERFILE = `FROM debian:stable-slim
RUN apt-get update && apt-get install -y --no-install-recommends \\
      podman fuse-overlayfs nftables ca-certificates && rm -rf /var/lib/apt/lists/*
COPY hello-world.tar ${INNER_HELLO_WORLD_TAR}
`;

/** Pull `hello-world` on the host and save it to a tar the base image copies. Needs the network once. */
export async function ensureHelloWorldTar(): Promise<string> {
  try {
    const existing = fs.statSync(HELLO_WORLD_TAR_FILE);
    if (existing.size > 0) return HELLO_WORLD_TAR_FILE;
  } catch {
    // not there yet
  }
  const pulled = await podman(["pull", HELLO_WORLD_IMAGE], { timeoutMs: 180_000 });
  if (pulled.code !== 0) {
    throw new Error(`could not pull ${HELLO_WORLD_IMAGE}: ${pulled.stderr.trim() || pulled.spawnError || "unknown"}`);
  }
  const saved = await podman(["save", "-o", HELLO_WORLD_TAR_FILE, HELLO_WORLD_IMAGE], { timeoutMs: 180_000 });
  if (saved.code !== 0) {
    throw new Error(`could not save ${HELLO_WORLD_IMAGE}: ${saved.stderr.trim() || saved.spawnError || "unknown"}`);
  }
  return HELLO_WORLD_TAR_FILE;
}

/**
 * Build the nested-Podman base image once per test run: Debian with Podman and
 * fuse-overlayfs, plus the saved `hello-world` image inside it.
 */
export async function ensureNestedBaseImage(): Promise<string> {
  const existing = await podman(["image", "exists", NESTED_BASE_IMAGE]);
  if (existing.code === 0) return NESTED_BASE_IMAGE;
  const tar = await ensureHelloWorldTar();
  const context = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-nested-base-"));
  try {
    fs.writeFileSync(path.join(context, "Dockerfile"), NESTED_BASE_DOCKERFILE);
    fs.copyFileSync(tar, path.join(context, "hello-world.tar"));
    const built = await podman(
      ["build", "--isolation=chroot", "--progress=plain", "-t", NESTED_BASE_IMAGE, context],
      { timeoutMs: 900_000 },
    );
    if (built.code !== 0) {
      throw new Error(
        `could not build the nested-Podman base image ${NESTED_BASE_IMAGE}: ` +
          `${built.stderr.trim().slice(-2000) || built.spawnError || "unknown"}`,
      );
    }
  } finally {
    fs.rmSync(context, { recursive: true, force: true });
  }
  return NESTED_BASE_IMAGE;
}
