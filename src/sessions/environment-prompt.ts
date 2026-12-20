/**
 * What an Agent is told about its Environment.
 *
 * An Environment's agent-facing description (ticket 08) is injected into the
 * system prompt of every Agent of a Session that runs in it, together with the
 * Environment's Cache paths and whether nested Podman is available — an Agent
 * that does not know a path is a Cache path will not use it for build output,
 * and one that does not know nested Podman is on will not try it.
 */
import type { Environment } from "../schema.ts";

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

/** The whole system prompt of an Agent: its Role's prompt plus its Environment's section. */
export function systemPromptFor(rolePrompt: string, environment: Environment): string {
  return `${rolePrompt}\n\n${environmentSection(environment)}`;
}
