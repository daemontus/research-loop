/**
 * Whether a launch in a Project, or a mention on its repository, would work
 * right now. A Project is checked when it is written, but what it names changes
 * later: a Secret is deleted, an image is never built, a key is missing. These
 * checks say so before a Session fails on it. They warn; nothing refuses a
 * launch because of them.
 */
import type { EnvironmentService } from "../environments/service.ts";
import { parseGitHubRepo } from "../github/api.ts";
import type { GitIdentitiesService } from "../github/identity.ts";
import { parseModelSpec } from "../models/model.ts";
import type { Project, ProjectReadiness, Provider, ReadinessCheck } from "../schema.ts";
import type { SecretsService } from "../secrets/service.ts";
import type { SkillsService } from "../skills/service.ts";
import type { ProjectsService } from "./service.ts";

export interface ReadinessServices {
  projects: Pick<ProjectsService, "forRepository">;
  environments: Pick<EnvironmentService, "find" | "imageTools">;
  providers: { list: () => Provider[] };
  secrets: Pick<SecretsService, "has">;
  skills: Pick<SkillsService, "find">;
  gitIdentities: Pick<GitIdentitiesService, "find">;
}

const passed = (name: string, detail: string): ReadinessCheck => ({ name, ok: true, detail, remediation: "" });
const failed = (name: string, detail: string, remediation: string): ReadinessCheck => ({
  name,
  ok: false,
  detail,
  remediation,
});

/** Run every check of one Project. */
export async function projectReadiness(project: Project, services: ReadinessServices): Promise<ProjectReadiness> {
  const github = parseGitHubRepo(project.repo.url);
  const checks = [
    ...(await environmentChecks(project, services, github !== null || project.identity !== null)),
    ...modelChecks(project, services),
    ...namedRecordChecks(project, services),
    ...(github === null ? [] : mentionChecks(project, services, github)),
  ];
  return { project: project.id, ready: checks.every((check) => check.ok), checks };
}

/** Every Environment a Slot of the Project runs in: does it have an image, and the tools GitHub work needs? */
async function environmentChecks(
  project: Project,
  services: ReadinessServices,
  needsGitHubTools: boolean,
): Promise<ReadinessCheck[]> {
  const ids = new Set([project.environment ?? "default"]);
  for (const binding of Object.values(project.bindings)) {
    if (binding.environment !== undefined) ids.add(binding.environment);
  }
  const checks: ReadinessCheck[] = [];
  for (const id of ids) {
    const environment = services.environments.find(id);
    if (environment === null) {
      checks.push(failed("environment", `the Environment ${id} does not exist`, "Choose another Environment for the Project."));
      continue;
    }
    if (!environment.built && !environment.builtIn) {
      checks.push(
        failed("environment", `the Environment ${id} has no image for its Dockerfile`, "Build it on the Environments page."),
      );
      continue;
    }
    if (!environment.built) {
      checks.push(passed("environment", `the Environment ${id} is built by the first launch`));
      continue;
    }
    if (!needsGitHubTools) {
      checks.push(passed("environment", `the Environment ${id} is built`));
      continue;
    }
    const tools = await services.environments.imageTools(id);
    if (tools === null) {
      checks.push(
        failed(
          "environment-tools",
          `the image of the Environment ${id} could not be started to look for git and gh`,
          "Build it again on the Environments page.",
        ),
      );
      continue;
    }
    const missing = [...(tools.git ? [] : ["git"]), ...(tools.gh ? [] : ["gh"])];
    checks.push(
      missing.length === 0
        ? passed("environment-tools", `the Environment ${id} is built and has git and gh`)
        : failed(
            "environment-tools",
            `the Environment ${id} has no ${missing.join(" and no ")}`,
            `Install ${missing.join(" and ")} in its Dockerfile, or no Agent in it can push or open a pull request.`,
          ),
    );
  }
  return checks;
}

/** Is there a model, and can its Provider be called? */
function modelChecks(project: Project, services: ReadinessServices): ReadinessCheck[] {
  if (project.model === null) {
    return [
      failed(
        "model",
        "the Project has no default model",
        "Set one: a mention cannot start a Session without it, and every other launch has to name a model.",
      ),
    ];
  }
  const models = new Set([project.model]);
  for (const binding of Object.values(project.bindings)) {
    if (binding.model !== undefined) models.add(binding.model);
    if (binding.compaction?.model !== undefined) models.add(binding.compaction.model);
  }
  const providers = services.providers.list();
  const checks: ReadinessCheck[] = [];
  for (const id of new Set([...models].map((model) => parseModelSpec(model)?.provider ?? model))) {
    const provider = providers.find((entry) => entry.id === id);
    if (provider === undefined) {
      checks.push(failed("provider", `there is no Provider ${id}`, "Add it on the Providers page, or choose another model."));
    } else if (!provider.hasKey && !provider.builtIn) {
      checks.push(failed("provider", `the Provider ${id} has no API key`, "Store its key on the Providers page."));
    } else {
      checks.push(passed("provider", `the Provider ${id} is configured`));
    }
  }
  return checks;
}

/** The Secrets, skills and Git identity the Project names. */
function namedRecordChecks(project: Project, services: ReadinessServices): ReadinessCheck[] {
  const checks: ReadinessCheck[] = [];
  const secrets = project.secrets.filter((name) => !services.secrets.has(name));
  if (secrets.length > 0) {
    checks.push(
      failed("secrets", `no Secret is stored as ${secrets.join(", ")}`, "Store it on the Secrets page, or untick it in the Project."),
    );
  }
  const named = [...project.skills, ...Object.values(project.bindings).flatMap((binding) => binding.skills ?? [])];
  const skills = [...new Set(named)].filter((name) => services.skills.find(name) === null);
  if (skills.length > 0) {
    checks.push(
      failed("skills", `the library has no skill ${skills.join(", ")}`, "Add it on the Skills page, or unselect it in the Project."),
    );
  }
  if (project.identity !== null) {
    const identity = services.gitIdentities.find(project.identity);
    if (identity === null) {
      checks.push(failed("identity", `there is no Git identity ${project.identity}`, "Choose another one for the Project."));
    } else if (!identity.hasToken) {
      checks.push(
        failed("identity", `the Git identity ${identity.id} has no token`, "Store its token on the Git identities page."),
      );
    } else {
      checks.push(passed("identity", `the Git identity ${identity.id} has a token`));
    }
  }
  return checks;
}

/** What a mention on the Project's GitHub repository needs to start a Session. */
function mentionChecks(
  project: Project,
  services: ReadinessServices,
  github: { owner: string; repo: string },
): ReadinessCheck[] {
  const { ambiguous } = services.projects.forRepository(github.owner, github.repo);
  const others = ambiguous.filter((id) => id !== project.id);
  if (others.length > 0) {
    return [
      failed(
        "mentions",
        `the Project ${others.join(", ")} has the same repository, so a mention on it starts nothing`,
        "Keep one Project for each repository you mention the bot on.",
      ),
    ];
  }
  if (project.identity === null) {
    return [
      failed("mentions", "the Project has no Git identity, so nobody can mention it", "Choose the bot's Git identity for the Project."),
    ];
  }
  if (project.allowlist.length === 0) {
    return [
      failed("mentions", "the Allowlist is empty, so every mention is ignored", "Add the GitHub logins that may start work."),
    ];
  }
  return [passed("mentions", `a mention by ${project.allowlist.join(", ")} can start a Session`)];
}
