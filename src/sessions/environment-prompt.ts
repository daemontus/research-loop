/**
 * What an Agent is told about its Environment and its Session's skills.
 *
 * An Environment's agent-facing description (ticket 08) is injected into the
 * system prompt of every Agent of a Session that runs in it, together with the
 * Environment's Cache paths and whether nested Podman is available — an Agent
 * that does not know a path is a Cache path will not use it for build output,
 * and one that does not know nested Podman is on will not try it.
 *
 * The Session's skills (ticket 10) are listed the same way: one line per skill
 * — `- <name>: <description> — /skills/<name>/SKILL.md` — under a `## Skills`
 * heading, only when the Session has any. Every Skill listing in pat-a-mat
 * (agent definitions' default skills, ticket 18) uses this format.
 */
import type { Environment } from "../schema.ts";
import type { SkillListing } from "../skills/skill-files.ts";

/** The system-prompt section that describes the Environment an Agent runs in. */
export function environmentSection(environment: Environment): string {
  const lines: string[] = ["## Environment", ""];
  const description = environment.description.trim();
  lines.push(description === "" ? `You are running in the ${environment.name} Environment.` : description);
  if (environment.cachePaths.length > 0) {
    lines.push(
      "",
      "Cache paths: put build output there, not elsewhere in the Sandbox. A Cache path lives outside the " +
        "Sandbox: what you write there is yours while you run, and is discarded when you finish — it is never " +
        "part of the Sandbox, a Checkpoint or the result.",
      ...environment.cachePaths.map((path) => `- ${path}`),
    );
  }
  if (environment.nestedPodman) {
    lines.push(
      "",
      "Nested Podman: available in this Container. `podman run ...` works here (rootless, with no host socket), " +
        "so you can build and run containers yourself.",
    );
  }
  return lines.join("\n");
}

/**
 * The system-prompt section that lists the Session's skills. Null when the
 * Session has none: a prompt without skills says nothing about them.
 */
export function skillsSection(skills: readonly SkillListing[]): string | null {
  if (skills.length === 0) return null;
  return [
    "## Skills",
    "",
    "These skills are installed for this Session, read-only, at /skills. Read a skill's SKILL.md before doing " +
      "work it covers:",
    ...skills.map((skill) => `- ${skill.name}: ${skill.description} — /skills/${skill.name}/SKILL.md`),
  ].join("\n");
}

/**
 * The whole system prompt of an Agent: its Role's prompt, its Environment's
 * section and — when the Session has skills — the skills listing.
 */
export function systemPromptFor(
  rolePrompt: string,
  environment: Environment,
  skills: readonly SkillListing[] = [],
): string {
  const sections = [rolePrompt, environmentSection(environment)];
  const skillsText = skillsSection(skills);
  if (skillsText !== null) sections.push(skillsText);
  return sections.join("\n\n");
}
