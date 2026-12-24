import {
  fetchAgentDefinitions,
  fetchCompactionStrategies,
  fetchEnvironments,
  fetchGitIdentities,
  fetchSecrets,
  fetchSkills,
  fetchWorkflows,
  type AgentDefinition,
  type CompactionStrategyInfo,
  type Environment,
  type GitIdentity,
  type Secret,
  type Skill,
  type WorkflowInfo,
} from "../api.ts";
import { useResource } from "../hooks.ts";

/** The records a launch or a Project may name, and which of the lists could not be read. */
export interface References {
  environments: Environment[];
  workflows: WorkflowInfo[];
  definitions: AgentDefinition[];
  strategies: CompactionStrategyInfo[];
  skills: Skill[];
  secrets: Secret[];
  identities: GitIdentity[];
  problems: Array<readonly [what: string, error: string | null]>;
}

export function useReferences(token: string): References {
  const environments = useResource((signal) => fetchEnvironments(token, signal), [token]);
  const workflows = useResource((signal) => fetchWorkflows(token, signal), [token]);
  const definitions = useResource((signal) => fetchAgentDefinitions(token, signal), [token]);
  const strategies = useResource((signal) => fetchCompactionStrategies(token, signal), [token]);
  const skills = useResource((signal) => fetchSkills(token, signal), [token]);
  const secrets = useResource((signal) => fetchSecrets(token, signal), [token]);
  const identities = useResource((signal) => fetchGitIdentities(token, signal), [token]);
  return {
    environments: environments.data ?? [],
    workflows: workflows.data ?? [],
    definitions: definitions.data?.definitions ?? [],
    strategies: strategies.data?.strategies ?? [],
    skills: skills.data ?? [],
    secrets: secrets.data ?? [],
    identities: identities.data ?? [],
    problems: [
      ["The Environments", environments.error],
      ["The Workflows", workflows.error],
      ["The Agent definitions", definitions.error],
      ["The Compaction strategies", strategies.error],
      ["The skills", skills.error],
      ["The Secrets", secrets.error],
      ["The Git identities", identities.error],
    ],
  };
}
