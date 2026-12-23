/**
 * Projects (ticket 30): a repository registered with the Factory, plus the
 * defaults its Sessions start from and its **Allowlist**.
 *
 * A Project is a record — not a watcher. What it does is make a launch short:
 * a launch that names a Project starts with the Project's Environment,
 * Workflow, model, per-Slot bindings, skills, Secrets, Git identity,
 * recipients, Workflow options, tree limits and token budget filled in, and
 * with the Project's repository as its `clone` source. What the launch itself
 * names wins (the merge rules are in `docs/v2/api.md`).
 *
 * Every record a Project names is checked **when it is written** (an unknown
 * Environment, Workflow, skill, Secret, Git identity or Agent definition is a
 * `400` and the Project is not stored) and again at launch — a Project may
 * name a Secret that is deleted later, and then a launch in it fails with the
 * same `400 unknown_secret` any launch would.
 *
 * The **Allowlist** is the GitHub users whose comments the Project accepts as
 * commands and trusted messages. Ticket 30 stores it (and validates the
 * logins); tickets 31 and 34 are what read it.
 */
import type { FactoryStore, ProjectRow, SlotBindingRow } from "../daemon/store.ts";
import { conflict, FactoryError, notFound } from "../errors.ts";
import { normalizeEmailRecipients } from "../notifications/recipients.ts";
import { validateCloneBranch, validateCloneUrl } from "../sandbox/sources.ts";
import { SandboxError } from "../sandbox/types.ts";
import type {
  CreateProjectRequest,
  Project,
  ProjectRepo,
  SessionLimits,
  SessionLimitsRequest,
  UpdateProjectRequest,
} from "../schema.ts";
import { resolveSessionLimits, resolveTokenBudget } from "../sessions/limits.ts";
import { ONE_SHOT_WORKFLOW } from "../workflows/one-shot.ts";
import type { AgentDefinitionService } from "../agents/definitions.ts";
import type { EnvironmentService } from "../environments/service.ts";
import type { SecretsService } from "../secrets/service.ts";
import type { SkillsService } from "../skills/service.ts";
import type { WorkflowRegistry } from "../workflows/registry.ts";
import type { CompactionRegistry } from "../compaction/registry.ts";
import type { GitIdentitiesService } from "../github/identity.ts";
import { GITHUB_LOGIN_PATTERN } from "../github/identity.ts";
import { repoSlugOf } from "../github/mention.ts";

/** A Project id: a slug. */
const PROJECT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

function invalid(message: string): FactoryError {
  return new FactoryError(400, "invalid_request", message);
}

/** What a caller needs to keep Projects. */
interface ProjectsServiceOptions {
  store: FactoryStore;
  workflows: WorkflowRegistry;
  environments: EnvironmentService;
  skills: SkillsService;
  secrets: SecretsService;
  identities: GitIdentitiesService;
  definitions: AgentDefinitionService;
  compactionStrategies: CompactionRegistry;
  /** Check a model string the way a launch does; throws a `FactoryError` when it cannot be used. */
  validateModel: (spec: string) => void;
  log?: (line: string) => void;
}

/** The Project as the API reports it. */
function toProject(row: ProjectRow): Project {
  return {
    id: row.id,
    name: row.name,
    repo: { url: row.repo.url, branch: row.repo.branch },
    environment: row.environment,
    workflow: row.workflow as Project["workflow"],
    model: row.model,
    bindings: row.bindings,
    skills: row.skills,
    secrets: row.secrets,
    identity: row.identity,
    recipients: row.recipients,
    allowlist: row.allowlist,
    replyToMentions: row.replyToMentions,
    options: row.options,
    limits: partialLimitsOf(row.limits),
    tokenBudget: row.tokenBudget,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * A Project stores only the limits it names: a field left at the daemon
 * default is not the Project's opinion, so a later change of the daemon's
 * default reaches the Project's Sessions.
 */
function partialLimitsOf(limits: SessionLimitsRequest | SessionLimits): SessionLimitsRequest {
  const out: SessionLimitsRequest = {};
  for (const key of ["maxDepth", "maxConcurrentActiveAgents", "maxTotalSpawned", "maxReviewRejections"] as const) {
    const value = (limits as Record<string, unknown>)[key];
    if (value !== undefined) (out as Record<string, unknown>)[key] = value;
  }
  return out;
}

/** A Project's id from its name or repository when the request names none. */
function projectIdFrom(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

/** The Projects: their records, their validation and the defaults a launch applies. */
export class ProjectsService {
  #store: FactoryStore;
  #workflows: WorkflowRegistry;
  #environments: EnvironmentService;
  #skills: SkillsService;
  #secrets: SecretsService;
  #identities: GitIdentitiesService;
  #definitions: AgentDefinitionService;
  #compaction: CompactionRegistry;
  #validateModel: (spec: string) => void;
  #log: (line: string) => void;

  constructor(options: ProjectsServiceOptions) {
    this.#store = options.store;
    this.#workflows = options.workflows;
    this.#environments = options.environments;
    this.#skills = options.skills;
    this.#secrets = options.secrets;
    this.#identities = options.identities;
    this.#definitions = options.definitions;
    this.#compaction = options.compactionStrategies;
    this.#validateModel = options.validateModel;
    this.#log = options.log ?? (() => {});
  }

  /** Every Project, oldest first. */
  list(): Project[] {
    return this.#store.listProjects().map(toProject);
  }

  /** One Project; `404 not_found` when there is none with that id. */
  get(id: string): Project {
    const row = this.#store.getProject(id);
    if (row === null) throw notFound(`no Project named ${JSON.stringify(id)}`);
    return toProject(row);
  }

  /** One Project, or null. */
  find(id: string): Project | null {
    const row = this.#store.getProject(id);
    return row === null ? null : toProject(row);
  }

  /**
   * The Project that is for the GitHub repository `<owner>/<repo>`, or null
   * (ticket 34): what a `@mention` on that repository belongs to.
   *
   * A Project's repository is matched by the `<owner>/<repo>` its URL names —
   * `https://github.com/<owner>/<repo>` (`parseGitHubRepo`), or the last two
   * segments of any other URL or local path (a self-hosted mirror, or the local
   * remote a test clones from). When no Project names it, a mention there is
   * not a command. When **two** Projects name the same repository the answer is
   * `{ ambiguous }`: a mention is only ever a command where it is unambiguous.
   */
  forRepository(owner: string, repo: string): { project: Project | null; ambiguous: string[] } {
    const wanted = `${owner}/${repo}`.toLowerCase();
    const matches = this.list().filter((project) => {
      const slug = repoSlugOf(project.repo.url);
      return slug !== null && `${slug.owner}/${slug.repo}`.toLowerCase() === wanted;
    });
    if (matches.length === 1) return { project: matches[0] as Project, ambiguous: [] };
    return { project: null, ambiguous: matches.map((project) => project.id) };
  }

  /** The Project a launch names, checked: `400 unknown_project` when there is none. */
  requireForLaunch(id: string): Project {
    const project = this.find(id);
    if (project === null) {
      throw new FactoryError(
        400,
        "unknown_project",
        `there is no Project named ${JSON.stringify(id)}; create it with POST /api/projects first`,
      );
    }
    return project;
  }

  create(request: CreateProjectRequest): Project {
    const name = (request.name ?? request.id ?? "").trim();
    if (name === "") throw invalid("a Project needs a name (or an id to take its name from)");
    if (name.length > 200) throw invalid("a Project's name must be at most 200 characters");
    const id = request.id ?? projectIdFrom(name);
    if (!PROJECT_ID_PATTERN.test(id)) {
      throw invalid(
        `unusable Project id ${JSON.stringify(id)}: lower-case letters, digits and dashes, at most 64 characters`,
      );
    }
    if (this.#store.getProject(id) !== null) {
      throw conflict("already_exists", `a Project with the id ${JSON.stringify(id)} already exists`);
    }
    const draft: ProjectRow = {
      id,
      name,
      repo: checkRepo({ url: request.repo.url, branch: request.repo.branch ?? null }),
      environment: request.environment ?? null,
      workflow: request.workflow ?? null,
      model: request.model ?? null,
      bindings: request.bindings ?? {},
      skills: [...new Set(request.skills ?? [])],
      secrets: [...new Set(request.secrets ?? [])],
      identity: request.identity ?? null,
      recipients: checkRecipients(request.recipients ?? []),
      allowlist: checkAllowlist(request.allowlist ?? []),
      replyToMentions: request.replyToMentions === true,
      options: { ...(request.options ?? {}) },
      limits: partialLimitsOf(request.limits ?? {}),
      tokenBudget: request.tokenBudget ?? null,
      createdAt: "",
      updatedAt: "",
    };
    this.#validate(draft);
    const row = this.#store.putProject(draft, { create: true });
    this.#log(
      `project ${id}: created (repo ${row.repo.url}, environment ${row.environment ?? "default"}, ` +
        `workflow ${row.workflow ?? "one-shot"}, identity ${row.identity ?? "none"})`,
    );
    return toProject(row);
  }

  update(id: string, request: UpdateProjectRequest): Project {
    const existing = this.#store.getProject(id);
    if (existing === null) throw notFound(`no Project named ${JSON.stringify(id)}`);
    const name = request.name === undefined ? existing.name : request.name.trim();
    if (name === "" || name.length > 200) throw invalid("a Project's name must be 1–200 characters");
    const draft: ProjectRow = {
      id,
      name,
      repo:
        request.repo === undefined
          ? existing.repo
          : checkRepo({ url: request.repo.url, branch: request.repo.branch ?? null }),
      environment: request.environment === undefined ? existing.environment : request.environment,
      workflow: request.workflow === undefined ? existing.workflow : request.workflow,
      model: request.model === undefined ? existing.model : request.model,
      bindings: request.bindings === undefined ? existing.bindings : request.bindings,
      skills: request.skills === undefined ? existing.skills : [...new Set(request.skills)],
      secrets: request.secrets === undefined ? existing.secrets : [...new Set(request.secrets)],
      identity: request.identity === undefined ? existing.identity : request.identity,
      recipients: request.recipients === undefined ? existing.recipients : checkRecipients(request.recipients),
      allowlist: request.allowlist === undefined ? existing.allowlist : checkAllowlist(request.allowlist),
      replyToMentions: request.replyToMentions === undefined ? existing.replyToMentions : request.replyToMentions,
      options: request.options === undefined ? existing.options : { ...request.options },
      limits: request.limits === undefined ? existing.limits : partialLimitsOf(request.limits),
      tokenBudget: request.tokenBudget === undefined ? existing.tokenBudget : request.tokenBudget,
      createdAt: existing.createdAt,
      updatedAt: existing.updatedAt,
    };
    this.#validate(draft);
    const row = this.#store.putProject(draft);
    this.#log(`project ${id}: updated`);
    return toProject(row);
  }

  /** Delete a Project. Sessions already launched in it keep their `project` id. */
  delete(id: string): void {
    if (this.#store.getProject(id) === null) throw notFound(`no Project named ${JSON.stringify(id)}`);
    this.#store.deleteProject(id);
    this.#log(`project ${id}: deleted`);
  }

  /**
   * Check everything a Project names, before anything is stored: the
   * Environment, the Workflow, the model, the per-Slot bindings, the skills,
   * the Secrets, the Git identity, the recipients, the Allowlist and the
   * Workflow options.
   */
  #validate(project: ProjectRow): void {
    const environment = project.environment;
    if (environment !== null && this.#environments.find(environment) === null) {
      throw new FactoryError(
        400,
        "unknown_environment",
        `the Project names the Environment ${JSON.stringify(environment)}, which does not exist; GET /api/environments lists them`,
      );
    }
    // A Project with no Workflow launches the one-shot one, so that is the
    // Workflow its bindings and options are checked against.
    const workflowName = project.workflow ?? ONE_SHOT_WORKFLOW;
    const workflow = this.#workflows.get(workflowName);
    if (workflow === null) {
      throw invalid(
        `the Project names the Workflow ${JSON.stringify(workflowName)}, which this build does not run: it runs ` +
          this.#workflows.names().map((name) => JSON.stringify(name)).join(", "),
      );
    }
    if (project.model !== null) this.#validateModel(project.model);
    const slotIds = workflow.slots.map((slot) => slot.id);
    for (const key of Object.keys(project.bindings)) {
      if (!slotIds.includes(key)) {
        throw invalid(
          `the Project binds the Slot ${JSON.stringify(key)} of the ${workflow.name} Workflow, which has no such Slot ` +
            `(its Slots: ${slotIds.join(", ")})`,
        );
      }
    }
    const declared = Object.keys(workflow.options ?? {});
    for (const key of Object.keys(project.options)) {
      if (!declared.includes(key)) {
        throw invalid(
          `the Project sets the option ${JSON.stringify(key)} of the ${workflow.name} Workflow, which it does not ` +
            `declare${declared.length === 0 ? " (it declares none)" : ` (its options: ${declared.join(", ")})`}`,
        );
      }
    }
    for (const [slotId, binding] of Object.entries(project.bindings)) {
      this.#validateBinding(slotId, binding, workflow.slots.find((slot) => slot.id === slotId)?.role);
    }
    this.#skills.requireForLaunch(project.skills);
    this.#secrets.requireGranted(project.secrets);
    if (project.identity !== null) this.#identities.requireForLaunch(project.identity);
    checkRecipients(project.recipients);
    checkAllowlist(project.allowlist);
    const limits = resolveSessionLimits(project.limits);
    if (!limits.ok) throw invalid(limits.reason);
    const budget = resolveTokenBudget(project.tokenBudget);
    if (!budget.ok) throw invalid(budget.reason);
  }

  #validateBinding(slotId: string, binding: SlotBindingRow, role: string | undefined): void {
    if (typeof binding.definition !== "string" || binding.definition.trim() === "") {
      throw invalid(`the Project's binding for the Slot ${JSON.stringify(slotId)} needs an Agent definition`);
    }
    const definition = this.#definitions.resolveForLaunch(binding.definition);
    if (role !== undefined && definition.role !== role) {
      throw new FactoryError(
        400,
        "role_mismatch",
        `the Project binds the Slot ${JSON.stringify(slotId)} (${role}) to the Agent definition ` +
          `${JSON.stringify(definition.id)}, which has the Role ${definition.role}`,
      );
    }
    if (binding.model !== undefined) this.#validateModel(binding.model);
    if (binding.environment !== undefined && this.#environments.find(binding.environment) === null) {
      throw new FactoryError(
        400,
        "unknown_environment",
        `the Project's binding for the Slot ${JSON.stringify(slotId)} names the Environment ` +
          `${JSON.stringify(binding.environment)}, which does not exist`,
      );
    }
    if (binding.skills !== undefined) this.#skills.requireForLaunch(binding.skills);
    if (binding.compaction?.strategy !== undefined && this.#compaction.get(binding.compaction.strategy) === null) {
      throw new FactoryError(
        400,
        "unknown_compaction_strategy",
        `the Project's binding for the Slot ${JSON.stringify(slotId)} names the Compaction strategy ` +
          `${JSON.stringify(binding.compaction.strategy)}, which this build does not register`,
      );
    }
  }
}

/** A Project's repository: a clone URL (or host path) the Factory accepts, and an optional branch. */
function checkRepo(repo: { url: string; branch: string | null }): ProjectRepo {
  try {
    const url = validateCloneUrl(repo.url);
    const branch = repo.branch === null ? null : validateCloneBranch(repo.branch);
    return { url, branch };
  } catch (error) {
    if (error instanceof SandboxError) throw new FactoryError(400, error.code, error.message);
    throw error;
  }
}

/** A Project's recipients: plain email addresses, as a Session's are (ticket 15). */
function checkRecipients(list: readonly string[]): string[] {
  return normalizeEmailRecipients([...list], "");
}

/** A Project's Allowlist: GitHub logins, deduplicated. */
function checkAllowlist(list: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    const login = raw.trim();
    if (!GITHUB_LOGIN_PATTERN.test(login)) {
      throw invalid(
        `unusable Allowlist entry ${JSON.stringify(raw)}: give GitHub logins (letters, digits and single hyphens)`,
      );
    }
    const key = login.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(login);
  }
  return out;
}
