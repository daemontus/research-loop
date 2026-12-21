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
 * The system-prompt section that says how to wait (ticket 25): every Agent of
 * every Workflow has the `wait` control tool, and `sleep` in a `bash` call is
 * never the way to wait for something outside the Session. The wording names
 * the tool, the four wake sources of ticket 25 and what a wait costs (nothing),
 * because an Agent that does not know a wait is free will fill the time with a
 * loop of `sleep` calls and model requests.
 */
export function waitingSection(): string {
  return [
    "## Waiting",
    "",
    "Never wait by running `sleep` in `bash`, or any other loop that keeps a tool call open: it holds a model " +
      "request and a Provider slot open and burns tokens for nothing. Use the `wait` control tool instead: " +
      '`wait { "for": ["job_completed"], timeout? }` ends your turn and puts you to wait until a background Job ' +
      "finishes (`job_completed`), the Operator sends you a message (`human_message`), a Subagent finishes " +
      "(`child_finished`), or `timeout` milliseconds pass (`timer`).",
    "While you wait you use no tokens and no Provider slot, and your Container may be stopped — your files stay " +
      "in their mounts. A message wakes you and says what happened. A wait is the only tool call in its turn, it " +
      "hands nothing over, and the Session's state does not change: when you wake you carry on in the same state.",
  ].join("\n");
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
 * section, the Waiting section (ticket 25) and — when the Session has skills —
 * the skills listing.
 */
export function systemPromptFor(
  rolePrompt: string,
  environment: Environment,
  skills: readonly SkillListing[] = [],
): string {
  const sections = [rolePrompt, environmentSection(environment), waitingSection()];
  const skillsText = skillsSection(skills);
  if (skillsText !== null) sections.push(skillsText);
  return sections.join("\n\n");
}
