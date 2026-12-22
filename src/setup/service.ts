/**
 * The first-run setup of a Factory (ticket 17).
 *
 * A fresh data directory has nothing configured: no Provider with an API key
 * and no built Environment, so no Session could run. The Dashboard shows the
 * **setup flow** until the Operator has been through it.
 *
 * `needed` is derived, never only remembered:
 *
 *   needed = no setup has been completed (no `setup.state` record)
 *            AND NOT (a Provider other than the built-in faux one has an API
 *                     key AND at least one Environment is built)
 *
 * So a fresh data directory always shows the flow, a data directory that was
 * configured some other way (the API, the CLI) never shows it, and finishing or
 * skipping the flow writes `setup.state` — with the time and whether the
 * Operator skipped it and whether the Podman check passed at that moment —
 * after which the flow stays away even if the Podman check fails.
 *
 * The steps are the four things a Factory needs, in order:
 *
 *   podman        the Podman check (`src/setup/podman-check.ts`);
 *   provider      the first Provider with an API key (`POST /api/providers`);
 *   environment   the first built Environment (`POST /api/environments/{id}/build`);
 *   git-identity  optional, and done when at least one Git identity is stored (ticket
 *                 30): a bot account and its token, stored as a Secret. A Factory
 *                 runs Sessions fine without one, so the step is never part of
 *                 `missing`.
 *
 * A failing Podman check does **not** block the flow: the Operator sees every
 * failed check with its remediation, can retry the check, and can finish or
 * skip setup anyway — the outcome is recorded in `setup.state`.
 */
import type { FactoryStore } from "../daemon/store.ts";
import type { EnvironmentService } from "../environments/service.ts";
import type { ProviderService } from "../providers/service.ts";
import type { PodmanCheckReport, SetupStatus, SetupStep, SetupStepId } from "../schema.ts";
import { checkPodman } from "./podman-check.ts";

/** The configuration record that holds the setup state. */
export const SETUP_STATE_SETTING = "setup.state";

/** What is stored under `setup.state`. */
interface StoredSetupState {
  completedAt: string;
  skipped: boolean;
  podmanOk: boolean;
}

/** Options for the setup service. */
export interface SetupServiceOptions {
  store: FactoryStore;
  providers: ProviderService;
  environments: EnvironmentService;
  env?: NodeJS.ProcessEnv;
  /** Replaces the Podman check; a test uses it to describe a host that fails. */
  podmanCheck?: (env: NodeJS.ProcessEnv) => Promise<PodmanCheckReport>;
  /**
   * The logins of the stored Git identities (ticket 30). The optional
   * `git-identity` step is done when this is not empty; without it the step
   * reports itself as not done.
   */
  gitIdentities?: () => string[];
  log?: (line: string) => void;
}

/** The title of each step, as the Dashboard shows it. */
const STEP_TITLES: Record<SetupStepId, string> = {
  podman: "Podman",
  provider: "Add the first Provider",
  environment: "Build the first Environment",
  "git-identity": "Add a Git identity (optional)",
};

/** What the Git identity step says when no identity is stored yet (ticket 30). */
export const GIT_IDENTITY_NOTE =
  "No Git identity yet: add one on the Identities page — a GitHub bot user and a fine-grained token, stored as a " +
  "Secret — so Sessions you launch with it clone, push and open pull requests as the bot. The step is optional: " +
  "you can skip it.";

/** The Factory's first-run setup state. */
export class SetupService {
  #store: FactoryStore;
  #providers: ProviderService;
  #environments: EnvironmentService;
  #env: NodeJS.ProcessEnv;
  #podmanCheck: (env: NodeJS.ProcessEnv) => Promise<PodmanCheckReport>;
  #gitIdentities: () => string[];
  #log: (line: string) => void;

  constructor(options: SetupServiceOptions) {
    this.#store = options.store;
    this.#providers = options.providers;
    this.#environments = options.environments;
    this.#env = options.env ?? process.env;
    this.#podmanCheck = options.podmanCheck ?? checkPodman;
    this.#gitIdentities = options.gitIdentities ?? (() => []);
    this.#log = options.log ?? (() => {});
  }

  /** The setup state: what is done, what is missing and whether the flow is needed. */
  async status(): Promise<SetupStatus> {
    const podman = await this.#podmanCheck(this.#env);
    return this.#statusFrom(podman);
  }

  /** Run the Podman check again, without recomputing anything else. */
  async check(): Promise<PodmanCheckReport> {
    return await this.#podmanCheck(this.#env);
  }

  /**
   * Mark the first-run setup as completed: the Operator finished the flow or
   * skipped it. The Podman check is run once more so the outcome is recorded
   * with the completion.
   */
  async complete(request: { skipped?: boolean } = {}): Promise<SetupStatus> {
    const podman = await this.#podmanCheck(this.#env);
    const state: StoredSetupState = {
      completedAt: new Date().toISOString(),
      skipped: request.skipped === true,
      podmanOk: podman.ok,
    };
    this.#store.setSetting(SETUP_STATE_SETTING, JSON.stringify(state));
    this.#log(
      `setup: marked completed (${state.skipped ? "skipped" : "finished"}; the Podman check ${podman.ok ? "passed" : "failed"})`,
    );
    return this.#statusFrom(podman);
  }

  /** The stored completion state, or null when the flow has never been completed. */
  #storedState(): StoredSetupState | null {
    const record = this.#store.getSetting(SETUP_STATE_SETTING);
    if (record === null) return null;
    try {
      const parsed: unknown = JSON.parse(record.value);
      if (typeof parsed !== "object" || parsed === null) return null;
      const value = parsed as Record<string, unknown>;
      if (typeof value.completedAt !== "string") return null;
      return {
        completedAt: value.completedAt,
        skipped: value.skipped === true,
        podmanOk: value.podmanOk === true,
      };
    } catch {
      // A record that cannot be read counts as "never completed": a fresh start
      // shows the flow again, which is the safe direction.
      return null;
    }
  }

  #statusFrom(podman: PodmanCheckReport): SetupStatus {
    const state = this.#storedState();

    // A Provider counts as configured when it is not the built-in faux one and
    // it has an API key: a Provider without a key cannot run a Session.
    const configured = this.#providers
      .list()
      .filter((provider) => provider.kind !== "faux" && provider.hasKey)
      .map((provider) => provider.name);
    const providerDone = configured.length > 0;

    const built = this.#environments
      .list()
      .filter((environment) => environment.built)
      .map((environment) => environment.name);
    const environmentDone = built.length > 0;

    // The Git identities (ticket 30): the optional step is done as soon as one
    // is stored. It never counts as missing, so it cannot hold the flow back.
    const identities = this.#gitIdentities();
    const identityDone = identities.length > 0;

    const failedChecks = podman.checks.filter((check) => !check.ok).map((check) => check.name);
    const steps: SetupStep[] = [
      {
        id: "podman",
        title: STEP_TITLES.podman,
        done: podman.ok,
        optional: false,
        detail: podman.ok
          ? `Podman ${podman.version ?? "(unknown version)"} is ready (${podman.binary})`
          : `The Podman check failed: ${failedChecks.join(", ")}. Each failure is listed with what to do about it.`,
      },
      {
        id: "provider",
        title: STEP_TITLES.provider,
        done: providerDone,
        optional: false,
        detail: providerDone
          ? `Providers with an API key: ${configured.join(", ")}`
          : "No Provider has an API key yet: Sessions need one to have a model to run on.",
      },
      {
        id: "environment",
        title: STEP_TITLES.environment,
        done: environmentDone,
        optional: false,
        detail: environmentDone
          ? `Environments built: ${built.join(", ")}`
          : "No Environment is built yet: the built-in `default` Environment has to be built before a Session can run.",
      },
      {
        id: "git-identity",
        title: STEP_TITLES["git-identity"],
        done: identityDone,
        optional: true,
        detail: identityDone ? `Git identities: ${identities.join(", ")}` : GIT_IDENTITY_NOTE,
      },
    ];

    const missing = steps.filter((step) => !step.done && !step.optional).map((step) => step.id);
    const configuredHome = providerDone && environmentDone;
    const needed = state === null && !configuredHome;

    return {
      needed,
      completedAt: state?.completedAt ?? null,
      skipped: state?.skipped ?? false,
      podmanOk: state === null ? null : state.podmanOk,
      podman,
      steps,
      missing,
    };
  }
}
