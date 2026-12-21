/**
 * Per-exec Secret injection (ticket 09).
 *
 * A Session's granted Secrets reach its Agents' tool execs and nothing else:
 * the **exec's** environment carries them, never the Container's own
 * (`--env` of `podman run` is `CONTAINER_ENV` and the helper `PATH`, and
 * `PodmanContainer` never merges a Secret into it). So neither
 * `podman inspect` (`Config.Env`) nor `/proc/1/environ` of the Container holds
 * a value, and an exec of another Session — or one granted nothing — never
 * sees it.
 *
 * `containerWithSecretEnv` is the seam: it hands the tools a `Container` whose
 * every `exec` gets the environment of the moment. The values are looked up
 * per exec, so a replaced value takes effect on the next call and a deleted
 * Secret stops being injected.
 */
import type { Container, ExecOptions, ExecResult } from "../container/types.ts";
import type { SecretValue } from "./redact.ts";

/**
 * The environment variables for a set of Secret values: a Secret's name is the
 * environment variable's name, so `OPENALEX_KEY` becomes `OPENALEX_KEY=...`.
 */
export function secretEnvOf(values: readonly SecretValue[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const entry of values) env[entry.name] = entry.value;
  return env;
}

/**
 * A view of one Container whose `exec` calls carry `env()` as extra
 * environment variables for that exec alone. Everything else — the name, the
 * mounts, the current view, starting and removing — is the Container's own,
 * read through on every access (the Factory moves a reviewer's `/sandbox`
 * between rounds).
 */
export function containerWithSecretEnv(container: Container, env: () => Record<string, string>): Container {
  return {
    get name(): string {
      return container.name;
    },
    get mounts() {
      return container.mounts;
    },
    get view() {
      return container.view;
    },
    ensureStarted: (): Promise<void> => container.ensureStarted(),
    remove: (): Promise<void> => container.remove(),
    exec: async (argv: string[], options: ExecOptions = {}): Promise<ExecResult> => {
      const extra = env();
      const names = Object.keys(extra);
      if (names.length === 0) return await container.exec(argv, options);
      return await container.exec(argv, { ...options, env: { ...extra, ...(options.env ?? {}) } });
    },
    // A background Job's detached exec carries the Session's granted Secrets
    // exactly as a foreground exec does (ticket 24): the Secret's value is on
    // that one `podman exec` and nowhere else.
    ...(container.execDetached === undefined
      ? {}
      : {
          execDetached: async (argv: string[], options: ExecOptions = {}): Promise<ExecResult> => {
            const extra = env();
            const names = Object.keys(extra);
            if (names.length === 0) return await (container.execDetached as NonNullable<Container["execDetached"]>)(argv, options);
            return await (container.execDetached as NonNullable<Container["execDetached"]>)(argv, {
              ...options,
              env: { ...extra, ...(options.env ?? {}) },
            });
          },
        }),
    ...(container.adoptExisting === undefined ? {} : { adoptExisting: (): Promise<boolean> => container.adoptExisting!() }),
  };
}
