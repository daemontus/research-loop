/**
 * What a launch request comes to: the definition, model, Environment, skills and
 * compaction of every Slot, the Sandbox source, the Git identity. Everything here is
 * checked before a Session exists, and changes nothing.
 */
import { AgentDefinitionService, DEFAULT_REASONING } from "../agents/definitions.ts";
import { CompactionRegistry, DEFAULT_COMPACTION_STRATEGY, resolveCompactionOptions } from "../compaction/registry.ts";
import type { ContainerRuntime, EnvironmentImage } from "../container/types.ts";
import type { FactoryStore, SessionRow } from "../daemon/store.ts";
import { EnvironmentService } from "../environments/service.ts";
import { FactoryError, errorMessage } from "../errors.ts";
import { GitHubApiClient, GitHubApiError, type GitHubIssue, type IssueReference } from "../github/api.ts";
import { GitIdentitiesService, type ResolvedGitIdentity } from "../github/identity.ts";
import { parseModelSpec, resolveModel } from "../models/model.ts";
import { ProviderService } from "../providers/service.ts";
import type { ResolvedModel } from "../runtime/types.ts";
import { SandboxError, type SandboxSource } from "../sandbox/types.ts";
import {
  AGENT_GENERIC_TOOLS,
  type CompactionBinding,
  type Environment,
  type LaunchSessionRequest,
  type ResolvedCompactionBinding,
  type ResolvedSlotBinding,
  type SandboxSourceSpec,
  type SlotBinding,
  type Tier,
  type TierSlotBinding,
} from "../schema.ts";
import { SkillsService } from "../skills/service.ts";
import { UploadStore } from "../uploads.ts";
import { effectiveSlot } from "../workflows/engine.ts";
import { INTEGRATION_TIER } from "../workflows/multi-task.ts";
import type { RegisteredWorkflow } from "../workflows/registry.ts";
import type { SlotSpec } from "../workflows/types.ts";
import type { RunningSlot } from "./running.ts";

/**
 * The generic tools a Slot's Agent is actually given (ticket 21): its Agent
 * definition's `allowedTools`, except that a Slot its Workflow declares
 * `read-only` and a Workflow option turns into a writer (`SlotSpec.overlayWhen`)
 * gets **every** generic tool the Factory offers. The definition of a
 * read-only Slot — the bundled `orchestrator`, say — lists read tools because
 * the Slot is read-only; when the Session is launched with `orchestratorWrites`
 * the orchestrator has an Overlay of its own to write in, and a tool list that
 * cannot write would make the option useless.
 */
export function allowedToolsFor(
  slot: SlotSpec,
  declaration: SlotSpec,
  definition: { allowedTools: readonly string[] },
  options: Readonly<Record<string, boolean>> | undefined,
): string[] {
  if (declaration.overlay === "read-only" && slot.overlay !== "read-only") return [...AGENT_GENERIC_TOOLS];
  return [...definition.allowedTools];
}

/**
 * The API's answer for a Sandbox source that cannot be used: a `400` naming
 * what was wrong (an Import root denial, a bad URL or archive, an oversized
 * archive, an entry that cannot be imported), or a `502` for a clone that the
 * network or the server failed. Anything else is a `500`.
 */
export function sourceError(error: unknown): FactoryError {
  if (error instanceof FactoryError) return error;
  if (error instanceof SandboxError) {
    switch (error.code) {
      case "import_root_denied":
        return new FactoryError(400, "import_root_denied", error.message);
      case "invalid_source":
        return new FactoryError(400, "invalid_source", error.message);
      case "source_unavailable":
        return new FactoryError(502, "source_unavailable", error.message);
      case "unsupported_entry":
        return new FactoryError(400, "unsupported_entry", error.message);
      case "archive_too_large":
        return new FactoryError(400, "archive_too_large", error.message);
      default:
        return new FactoryError(500, "internal_error", `the Sandbox could not be created: ${error.message}`);
    }
  }
  return new FactoryError(500, "internal_error", errorMessage(error));
}

/** Resolve one Slot's compaction model (ticket 26): any configured Provider's model. */
export function resolveCompactionModel(
  spec: string,
  options: { slot: string; env: NodeJS.ProcessEnv; providers?: ProviderService },
): ResolvedModel {
  return resolveModel(spec.trim(), {
    slot: compactionModelSlotKey(options.slot),
    env: options.env,
    ...(options.providers === undefined ? {} : { providers: options.providers }),
  });
}

/**
 * The key a Slot's compaction model resolves under (ticket 26). A compaction
 * model is resolved exactly like an Agent's model, except that its faux script
 * key is `<slot>:compaction`: a scripted compaction model has turns of its own
 * and never eats the Agent's.
 */
export function compactionModelSlotKey(slot: string): string {
  return `${slot}:compaction`;
}

export function invalid(message: string): FactoryError {
  return new FactoryError(400, "invalid_request", message);
}

/** What LaunchPlanner works with: the Factory's own parts. */
export interface LaunchPlannerDeps {
  store: FactoryStore;
  env: NodeJS.ProcessEnv;
  containers: ContainerRuntime;
  providers: ProviderService;
  uploads: UploadStore;
  environments: EnvironmentService;
  skills: SkillsService;
  definitions: AgentDefinitionService;
  identities: GitIdentitiesService;
  github: GitHubApiClient;
  compactionStrategies: CompactionRegistry;
}

/** Resolves and checks what a launch, or a Subagent, runs with. */
export class LaunchPlanner {
  readonly #store: FactoryStore;
  readonly #env: NodeJS.ProcessEnv;
  readonly #containers: ContainerRuntime;
  readonly #providers: ProviderService;
  readonly #uploads: UploadStore;
  readonly #environments: EnvironmentService;
  readonly #skills: SkillsService;
  readonly #definitions: AgentDefinitionService;
  readonly #identities: GitIdentitiesService;
  readonly #github: GitHubApiClient;
  readonly #compactionStrategies: CompactionRegistry;

  constructor(deps: LaunchPlannerDeps) {
    this.#store = deps.store;
    this.#env = deps.env;
    this.#containers = deps.containers;
    this.#providers = deps.providers;
    this.#uploads = deps.uploads;
    this.#environments = deps.environments;
    this.#skills = deps.skills;
    this.#definitions = deps.definitions;
    this.#identities = deps.identities;
    this.#github = deps.github;
    this.#compactionStrategies = deps.compactionStrategies;
  }

  /**
   * Resolve and validate the per-Slot bindings of a launch (ticket 18),
   * before anything is created. For each Slot of the Workflow: the binding
   * the launch gave it, or the Workflow's default binding (a Slot with neither
   * is `400 missing_slot_binding`); the Agent definition it names
   * (`400 unknown_agent_definition` or `400 invalid_agent_definition`), whose
   * Role must be the Slot's (`400 role_mismatch`); then the Slot's model
   * (`binding.model ?? definition.model ?? request.model`), its Environment
   * (`binding.environment ?? definition.environment ?? request.environment`),
   * and its skills (`binding.skills ?? definition.skills`, plus the launch's
   * own `skills`).
   */
  async resolveBindings(
    workflow: RegisteredWorkflow,
    request: LaunchSessionRequest,
    options: Readonly<Record<string, boolean>>,
    launchModel: string,
  ): Promise<{ bindings: ResolvedSlotBinding[]; slots: Map<string, RunningSlot> }> {
    const requested = (request.bindings ?? {}) as Record<string, SlotBinding | undefined>;
    const slotIds = workflow.slots.map((slot) => slot.id);
    for (const key of Object.keys(requested)) {
      if (!slotIds.includes(key)) {
        throw invalid(
          `unknown Slot ${JSON.stringify(key)} for the ${workflow.name} Workflow (its Slots: ${slotIds.join(", ")})`,
        );
      }
    }
    const sessionSkills = this.#skills.requireForLaunch(request.skills ?? []);
    const sessionSkillNames = sessionSkills.map((skill) => skill.name);
    const bindings: ResolvedSlotBinding[] = [];
    const slots = new Map<string, RunningSlot>();
    const environmentCache = new Map<string, { environment: Environment; image: EnvironmentImage }>();
    for (const slot of workflow.slots) {
      const binding = requested[slot.id];
      const definitionId = binding?.definition ?? workflow.defaultBindings?.[slot.id]?.definition;
      if (definitionId === undefined) {
        throw new FactoryError(
          400,
          "missing_slot_binding",
          `the ${workflow.name} Workflow's Slot ${JSON.stringify(slot.id)} (${slot.role}) was not bound to an Agent ` +
            `definition: give bindings.${slot.id}.definition; GET /api/agent-definitions lists the definitions`,
        );
      }
      const definition = this.#definitions.resolveForLaunch(definitionId);
      if (definition.role !== slot.role) {
        throw new FactoryError(
          400,
          "role_mismatch",
          `the Agent definition ${JSON.stringify(definition.id)} has the Role ${definition.role}, but the Slot ` +
            `${JSON.stringify(slot.id)} of the ${workflow.name} Workflow requires a ${slot.role}`,
        );
      }
      const model = binding?.model ?? definition.model ?? launchModel;
      resolveModel(model, { slot: slot.id, env: this.#env, providers: this.#providers });
      const environmentRef = binding?.environment ?? definition.environment ?? request.environment;
      const cacheKey = environmentRef ?? "";
      let resolved = environmentCache.get(cacheKey);
      if (resolved === undefined) {
        const outcome = await this.#environments.resolveForLaunch(environmentRef);
        resolved = {
          environment: outcome.environment,
          image: { tag: outcome.image.tag, hash: outcome.image.hash, built: outcome.image.built },
        };
        environmentCache.set(cacheKey, resolved);
      }
      // The binding's own `skills` replace the definition's defaults; the
      // Session's launch skills apply to every Slot.
      const extraSkills = binding?.skills ?? definition.skills;
      this.#skills.requireForLaunch(extraSkills);
      const skills = [...sessionSkillNames];
      for (const name of extraSkills) if (!skills.includes(name)) skills.push(name);
      const compaction = this.#resolveCompaction(slot.id, binding?.compaction, model);
      const resolvedBinding: ResolvedSlotBinding = {
        slot: slot.id,
        role: slot.role,
        definition: definition.id,
        model,
        environment: resolved.environment.id,
        image: resolved.image.tag,
        skills,
        allowedTools: allowedToolsFor(effectiveSlot(slot, options), slot, definition, options),
        compaction,
        reasoning: binding?.reasoning ?? definition.reasoning ?? DEFAULT_REASONING[slot.role],
      };
      bindings.push(resolvedBinding);
      slots.set(slot.id, { binding: resolvedBinding, environment: resolved.environment, image: resolved.image });
    }
    return { bindings, slots };
  }

  /**
   * Validate the Tiers a launch defines (ticket 20) before anything is
   * created: each name, each binding's Slot-id key, and every definition,
   * model, Environment and skill a binding names. A Tier binding's Role can
   * only be checked against the child Slot whose Workflow an orchestrator
   * proposes later; that refusal is a `Correction:` on the proposal.
   */
  async resolveTiers(raw: readonly Tier[]): Promise<Tier[]> {
    const out: Tier[] = [];
    const seen = new Set<string>();
    for (const tier of raw) {
      const name = typeof tier.name === "string" ? tier.name : "";
      if (!/^(?!.*\.\.)[a-z0-9][a-z0-9_-]{0,31}$/.test(name)) {
        throw invalid(
          `invalid Tier name ${JSON.stringify(name)}: use lower-case letters, digits, dash or underscore, ` +
            'at most 32 characters, and no ".."',
        );
      }
      if (seen.has(name)) throw invalid(`the launch names the Tier ${JSON.stringify(name)} twice`);
      seen.add(name);
      const bindings: Record<string, TierSlotBinding> = {};
      for (const [slotId, binding] of Object.entries(tier.bindings ?? {})) {
        if (!/^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(slotId)) {
          throw invalid(
            `the Tier ${name} has an unusable binding key ${JSON.stringify(slotId)}: it must be a Slot id ` +
              "(letters, digits, underscore or dash)",
          );
        }
        if (binding.definition !== undefined) this.#definitions.resolveForLaunch(binding.definition);
        if (binding.model !== undefined) {
          const parsed = parseModelSpec(binding.model);
          if (parsed === null) {
            throw invalid(
              `invalid model string ${JSON.stringify(binding.model)} in the Tier ${name}: it must look like ` +
                "`<provider>/<model>`",
            );
          }
          if (parsed.provider !== "faux") this.#providers.endpoint(parsed.provider, parsed.modelId);
        }
        if (binding.environment !== undefined) await this.#environments.resolveForLaunch(binding.environment);
        if (binding.skills !== undefined) this.#skills.requireForLaunch(binding.skills);
        bindings[slotId] = { ...binding };
      }
      out.push({ name, bindings });
    }
    return out;
  }

  /**
   * Resolve one Slot's compaction binding at launch (tickets 26–27), before
   * anything is created. In this order: the strategy must be one the registry
   * holds (`400 unknown_compaction_strategy`, naming what is registered); the
   * Slot's `options` must be ones the strategy declared, whole numbers inside
   * their ranges (`400 invalid_compaction_option`; a strategy that declares
   * none takes `{}` only); a strategy that needs the compaction model must be
   * given one (`400 compaction_model_required`); and the model must resolve
   * (`400 unsupported_model` / `invalid_request` / `provider_not_configured`,
   * like any other model string — the compaction model may be a model of
   * **any** configured Provider). The resolved binding persists the
   * **effective** options: every declared option, the Slot's value or the
   * strategy's default. A Slot that names no compaction truncates.
   */
  #resolveCompaction(
    slotId: string,
    requested: CompactionBinding | undefined,
    /** The Slot's own model: what a `handoff` strategy writes its note with when the Slot names no compaction model. */
    slotModel: string,
  ): ResolvedCompactionBinding {
    const strategy = requested?.strategy ?? DEFAULT_COMPACTION_STRATEGY;
    const entry = this.#compactionStrategies.get(strategy);
    if (entry === null) {
      const known = this.#compactionStrategies.names();
      throw new FactoryError(
        400,
        "unknown_compaction_strategy",
        `Slot ${JSON.stringify(slotId)} names the Compaction strategy ${JSON.stringify(strategy)}, which this build ` +
          `does not register: it registers ${known.map((name) => JSON.stringify(name)).join(", ")}`,
      );
    }
    let options: Record<string, number>;
    try {
      options = resolveCompactionOptions(entry, requested?.options);
    } catch (error) {
      throw new FactoryError(
        400,
        "invalid_compaction_option",
        `Slot ${JSON.stringify(slotId)}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const raw = requested?.model?.trim() ?? "";
    const model = raw === "" ? null : raw;
    if (entry.requiresModel && model === null) {
      throw new FactoryError(
        400,
        "compaction_model_required",
        `Slot ${JSON.stringify(slotId)} names the Compaction strategy ${JSON.stringify(strategy)}, which compacts ` +
          `with a model of its own: give bindings.${slotId}.compaction.model (for example \`faux/m1\`)`,
      );
    }
    if (model !== null) {
      // The compaction model resolves exactly like an Agent's model, with one
      // difference: its faux script key is `<slot>:compaction`, so a scripted
      // compaction model has turns of its own and never eats the Agent's.
      resolveCompactionModel(model, { slot: slotId, env: this.#env, providers: this.#providers });
    } else if (entry.handoff === true) {
      // Ticket 29: a strategy that restarts the Agent in a fresh context
      // writes its handoff note with the Agent's own model when the Slot named
      // no compaction model. Resolve it here too, under the same script key,
      // so a script that cannot serve the note is a `400` at launch rather
      // than a compaction that fails on every request.
      resolveCompactionModel(slotModel, { slot: slotId, env: this.#env, providers: this.#providers });
    }
    return { strategy, model, options };
  }

  /**
   * The Git identity a launch names, resolved with its token (ticket 30). An
   * identity whose token Secret is gone cannot authenticate anything, so it is
   * a `400 identity_without_token` before a Session exists.
   */
  requireIdentity(id: string): ResolvedGitIdentity {
    const identity = this.#identities.requireForLaunch(id);
    const resolved = this.#identities.resolve(identity.id);
    if (resolved === null) throw new FactoryError(400, "unknown_identity", `there is no Git identity named ${JSON.stringify(id)}`);
    if (resolved.token === null) {
      throw new FactoryError(
        400,
        "identity_without_token",
        `the Git identity ${JSON.stringify(identity.id)} has no stored token: its Secret ` +
          `(${identity.tokenSecret}) is gone. Set the identity's token again (PUT /api/git-identities/${identity.id})`,
      );
    }
    return resolved;
  }

  /**
   * Fetch the GitHub issue an issue-URL prompt names (ticket 30), through the
   * GitHub API client with the Session's identity token. A 404 is a
   * `400 issue_not_found`; any other failure is a `502 github_api_error` —
   * both before anything is created. The message never carries the token.
   */
  async fetchIssue(
    reference: IssueReference,
    identity: ResolvedGitIdentity | null,
  ): Promise<GitHubIssue> {
    if (identity === null) {
      throw new FactoryError(
        400,
        "issue_identity_required",
        `the prompt is the GitHub issue ${reference.url}, so the Factory has to fetch it: launch in a Project with a ` +
          "Git identity, or name one with `identity`",
      );
    }
    try {
      return await this.#github.getIssue(reference.owner, reference.repo, reference.number, {
        token: identity.token,
      });
    } catch (error) {
      if (error instanceof GitHubApiError) {
        if (error.status === 404) {
          throw new FactoryError(
            400,
            "issue_not_found",
            `GitHub issue ${reference.url} was not found: the GitHub API answered 404 (check the repository and the ` +
              "issue number, and that the identity's token can read it)",
          );
        }
        throw new FactoryError(
          502,
          "github_api_error",
          `the GitHub issue ${reference.url} could not be fetched: ${error.message}`,
        );
      }
      throw error;
    }
  }

  sandboxSourceOf(source: SandboxSourceSpec | undefined): SandboxSource {
    if (source === undefined) return { kind: "empty" };
    switch (source.kind) {
      case "empty":
        return { kind: "empty" };
      case "clone":
        return {
          kind: "clone",
          url: source.url,
          ...(source.branch === undefined ? {} : { branch: source.branch }),
        };
      case "host-path":
        return { kind: "host-path", path: source.path };
      case "archive": {
        const file = this.#uploads.file(source.upload);
        if (file === null) {
          throw new FactoryError(
            400,
            "invalid_source",
            `there is no uploaded archive ${source.upload}; upload it with POST /api/uploads first`,
          );
        }
        return { kind: "archive", file };
      }
      default: {
        const unknown = source as { kind?: unknown };
        throw new FactoryError(400, "invalid_source", `unknown Sandbox source: ${JSON.stringify(unknown.kind)}`);
      }
    }
  }

  /** A pre-ticket-18 Session's bindings: the Workflow's defaults with the Session's own model and Environment. */
  fallbackBindings(row: SessionRow, workflow: RegisteredWorkflow): ResolvedSlotBinding[] {
    return workflow.slots.map((slot) => {
      const definitionId = workflow.defaultBindings?.[slot.id]?.definition ?? slot.id;
      let allowedTools: string[] = [...AGENT_GENERIC_TOOLS];
      try {
        const definition = this.#definitions.get(definitionId);
        if (definition !== null) allowedTools = [...definition.allowedTools];
      } catch {
        // A broken definition file must not stop a Session resuming: the
        // recorded transcript already holds its system prompt.
      }
      return {
        slot: slot.id,
        role: slot.role,
        definition: definitionId,
        model: row.model,
        environment: row.environment,
        image: row.image,
        skills: row.skills.map((entry) => entry.name),
        allowedTools,
        // A pre-ticket-18 Session predates compaction too: its Slots truncate.
        compaction: { strategy: DEFAULT_COMPACTION_STRATEGY, model: null, options: {} },
        reasoning: "off",
      };
    });
  }

  /** Resolve the Environments and images of a resumed Session's Slots. */
  async resumeSlots(
    workflow: RegisteredWorkflow,
    bindings: readonly ResolvedSlotBinding[],
  ): Promise<Map<string, RunningSlot>> {
    const slots = new Map<string, RunningSlot>();
    for (const slot of workflow.slots) {
      const binding = bindings.find((entry) => entry.slot === slot.id);
      if (binding === undefined) {
        throw new Error(`it has no binding for the ${workflow.name} Slot ${JSON.stringify(slot.id)} (${slot.role})`);
      }
      if (binding.role !== slot.role) {
        throw new Error(
          `the binding of the Slot ${JSON.stringify(slot.id)} has the Role ${binding.role} but the ${workflow.name} ` +
            `Workflow requires a ${slot.role}`,
        );
      }
      const resumed = await this.#resumeEnvironment(binding.environment, binding.image);
      slots.set(slot.id, { binding, environment: resumed.environment, image: resumed.image });
    }
    return slots;
  }

  /**
   * What a Slot of a Session that is being resumed runs in: its Environment
   * and the image it ran in. The image has to be there (or, for the built-in
   * default Environment, be buildable as it always was); anything else fails
   * the Session's resume with a message that says why.
   */
  async #resumeEnvironment(
    environmentId: string,
    storedImage: string | null,
  ): Promise<{ environment: Environment; image: EnvironmentImage }> {
    const stored = this.#store.getEnvironment(environmentId);
    if (stored === null) {
      throw new Error(`the Environment ${environmentId} of this Session no longer exists`);
    }
    let environment = this.#environments.get(environmentId);
    const tag = storedImage ?? environment.image;
    if (tag !== null && (await this.#containers.imageExists(tag))) {
      return {
        environment,
        image: { tag, hash: environment.dockerfileHash, built: environment.built },
      };
    }
    if (!environment.builtIn) {
      throw new Error(`the image ${tag ?? "(none)"} of the Environment ${environmentId} is not in Podman's store`);
    }
    // The built-in default Environment has always been built when it is needed.
    const outcome = await this.#environments.build(environment.id);
    if (outcome.error !== null || outcome.environment.image === null) {
      throw new Error(`the default Environment image could not be built: ${outcome.error ?? "no image"}`);
    }
    environment = outcome.environment;
    return {
      environment,
      image: { tag: outcome.environment.image, hash: environment.dockerfileHash, built: environment.built },
    };
  }

  /**
   * Resolve the bindings of a child Workflow run (ticket 20). Precedence,
   * field by field:
   *
   * 1. the selected Tier's binding for the child Slot's id (`tier.bindings[slot]`);
   * 2. the Session's own binding for the same Slot id;
   * 3. the Session's binding with the same Role;
   * 4. the child Workflow's default binding for the Slot, else the bundled
   *    definition named after the Slot's Role;
   * 5. the definition's own defaults (`model`, `environment`, `skills`);
   * 6. the Session's launch model and Environment.
   *
   * `definition` comes from steps 1-4; `model`, `environment` and `skills`
   * take the first step that names them (with the definition's defaults and
   * the Session's launch values last). An unknown Tier, an unknown definition,
   * a Role mismatch, a malformed or unknown model, an unknown or unbuilt
   * Environment and an unknown skill throw a `FactoryError`.
   *
   * The Tier name `integration` always resolves (ticket 21): a launch's own
   * Tier of that name wins, and otherwise the multi-task Workflow's implicit
   * Tier binds the child's worker Slot to the bundled `integration-worker`
   * definition — the integration worker an orchestrator proposes for a
   * Conflict.
   */
  childBindings(
    row: SessionRow,
    workflow: RegisteredWorkflow,
    tierName: string | null,
  ): { bindings: ResolvedSlotBinding[]; slots: Map<string, RunningSlot> } {
    let tier: Tier | null = null;
    if (tierName !== null) {
      // A Tier the launch defined wins; otherwise the multi-task Workflow's
      // implicit `integration` Tier (ticket 21) binds an integration worker.
      tier = row.tiers.find((entry) => entry.name === tierName) ?? null;
      if (tier === null && tierName === INTEGRATION_TIER.name) tier = INTEGRATION_TIER;
      if (tier === null) {
        const names = row.tiers.map((entry) => entry.name);
        throw new FactoryError(
          400,
          "unknown_tier",
          `this Session has no Tier ${JSON.stringify(tierName)}: ` +
            (names.length === 0 ? "it defines no Tiers" : `its Tiers are ${names.map((name) => JSON.stringify(name)).join(", ")}`) +
            `. The Tier \`${INTEGRATION_TIER.name}\` is always available: it binds a child's worker Slot to the ` +
            "bundled integration worker",
        );
      }
    }
    const bindings: ResolvedSlotBinding[] = [];
    const slots = new Map<string, RunningSlot>();
    for (const slot of workflow.slots) {
      const tierBinding = tier?.bindings[slot.id];
      const sessionSlot = row.bindings.find((binding) => binding.slot === slot.id);
      const sessionRole = row.bindings.find((binding) => binding.role === slot.role);
      const definitionId =
        tierBinding?.definition ??
        sessionSlot?.definition ??
        sessionRole?.definition ??
        workflow.defaultBindings?.[slot.id]?.definition ??
        slot.role;
      const definition = this.#definitions.resolveForLaunch(definitionId);
      if (definition.role !== slot.role) {
        throw new FactoryError(
          400,
          "role_mismatch",
          `the Agent definition ${JSON.stringify(definition.id)} has the Role ${definition.role}, but the Slot ` +
            `${JSON.stringify(slot.id)} of the ${workflow.name} Workflow requires a ${slot.role}` +
            `${tier === null ? "" : ` (Tier ${tier.name})`}`,
        );
      }
      const model = tierBinding?.model ?? sessionSlot?.model ?? sessionRole?.model ?? definition.model ?? row.model;
      const parsed = parseModelSpec(model);
      if (parsed === null) {
        throw invalid(
          `invalid model string ${JSON.stringify(model)} for Slot ${slot.id}: it must look like ` +
            "`<provider>/<model>`, e.g. `faux/m1`",
        );
      }
      if (parsed.provider !== "faux") this.#providers.endpoint(parsed.provider, parsed.modelId);
      const environmentId =
        tierBinding?.environment ??
        sessionSlot?.environment ??
        sessionRole?.environment ??
        definition.environment ??
        row.environment;
      if (this.#store.getEnvironment(environmentId) === null) {
        throw new FactoryError(
          400,
          "unknown_environment",
          `there is no Environment ${JSON.stringify(environmentId)}; GET /api/environments lists them`,
        );
      }
      const environment = this.#environments.get(environmentId);
      if (!environment.built || environment.image === null) {
        throw new FactoryError(
          400,
          "environment_not_built",
          `the Environment ${environmentId} has no image for its Dockerfile yet; build it first ` +
            `(POST /api/environments/${environmentId}/build)`,
        );
      }
      const extraSkills = tierBinding?.skills ?? sessionSlot?.skills ?? sessionRole?.skills ?? definition.skills;
      this.#skills.requireForLaunch(extraSkills);
      const skills: string[] = [];
      for (const name of extraSkills) if (!skills.includes(name)) skills.push(name);
      const resolved: ResolvedSlotBinding = {
        slot: slot.id,
        role: slot.role,
        definition: definition.id,
        model,
        environment: environment.id,
        image: environment.image,
        skills,
        allowedTools: allowedToolsFor(effectiveSlot(slot, row.options), slot, definition, row.options),
        // A child Workflow's Slot compacts the way the Session's binding for
        // the same Slot id (or else the same Role) does — its strategy, its
        // compaction model and its effective options (ticket 27); a child Slot
        // with neither truncates (ticket 26).
        compaction: sessionSlot?.compaction ??
          sessionRole?.compaction ?? { strategy: DEFAULT_COMPACTION_STRATEGY, model: null, options: {} },
        reasoning:
          tierBinding?.reasoning ??
          sessionSlot?.reasoning ??
          sessionRole?.reasoning ??
          definition.reasoning ??
          DEFAULT_REASONING[slot.role],
      };
      bindings.push(resolved);
      slots.set(slot.id, {
        binding: resolved,
        environment,
        image: { tag: environment.image, hash: environment.dockerfileHash, built: environment.built },
      });
    }
    return { bindings, slots };
  }
}
