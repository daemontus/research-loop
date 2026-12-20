/**
 * Package identity of the running daemon.
 *
 * The version always comes from package.json, so the health endpoint, the CLI
 * and the Dashboard all report the version of the checkout that is running.
 */
import fs from "node:fs";
import { fileURLToPath } from "node:url";

interface PackageJson {
  name: string;
  version: string;
}

const PACKAGE_JSON_URL = new URL("../package.json", import.meta.url);

function readPackageJson(): PackageJson {
  const raw = fs.readFileSync(PACKAGE_JSON_URL, "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error(`package.json at ${PACKAGE_JSON_URL.href} is not an object`);
  }
  const { name, version } = parsed as Partial<PackageJson>;
  if (typeof name !== "string" || typeof version !== "string") {
    throw new Error(`package.json at ${PACKAGE_JSON_URL.href} has no name or version`);
  }
  return { name, version };
}

const pkg = readPackageJson();

/** Package name, `pat-a-mat`. */
export const PACKAGE_NAME: string = pkg.name;

/** Daemon version, read from package.json. */
export const VERSION: string = pkg.version;

/** Absolute path of the repository root (the folder holding package.json). */
export const PACKAGE_ROOT: string = fileURLToPath(new URL("..", import.meta.url));
