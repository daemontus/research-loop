import { useCallback, useEffect, useMemo, useState, type FormEvent, type JSX } from "react";

import {
  createProject,
  deleteProject,
  fetchAgentDefinitions,
  fetchEnvironments,
  fetchGitIdentities,
  fetchProjects,
  fetchSecrets,
  fetchSkills,
  fetchWorkflows,
  updateProject,
  type AgentDefinition,
  type Environment,
  type GitIdentity,
  type Project,
  type ProjectInput,
  type Secret,
  type Skill,
  type SlotBindingRequest,
  type WorkflowInfo,
} from "../api.ts";
import { timeLabel } from "../format.ts";

interface Props {
  token: string;
}

/** The draft state of one Project's form: everything a Project holds, as text. */
interface ProjectDraft {
  name: string;
  repoUrl: string;
  repoBranch: string;
  environment: string;
  workflow: string;
  model: string;
  identity: string;
  skills: string[];
  secrets: string[];
  recipients: string;
  allowlist: string;
  /** Answer a mention that is not a command with one polite reply (ticket 34). */
  replyToMentions: boolean;
  /** Per-Slot bindings of the chosen Workflow: definition, model and Environment ("" = none). */
  slots: Record<string, { definition: string; model: string; environment: string }>;
  maxDepth: string;
  maxActive: string;
  maxTotal: string;
  maxReview: string;
  tokenBudget: string;
}

const EMPTY_DRAFT: ProjectDraft = {
  name: "",
  repoUrl: "",
  repoBranch: "",
  environment: "",
  workflow: "",
  model: "",
  identity: "",
  skills: [],
  secrets: [],
  recipients: "",
  allowlist: "",
  replyToMentions: false,
  slots: {},
  maxDepth: "",
  maxActive: "",
  maxTotal: "",
  maxReview: "",
  tokenBudget: "",
};

function draftOf(project: Project): ProjectDraft {
  const slots: ProjectDraft["slots"] = {};
  for (const [slot, binding] of Object.entries(project.bindings)) {
    slots[slot] = {
      definition: binding.definition,
      model: binding.model ?? "",
      environment: binding.environment ?? "",
    };
  }
  const limit = (value: number | null | undefined): string =>
    value === null || value === undefined ? "" : String(value);
  return {
    name: project.name,
    repoUrl: project.repo.url,
    repoBranch: project.repo.branch ?? "",
    environment: project.environment ?? "",
    workflow: project.workflow ?? "",
    model: project.model ?? "",
    identity: project.identity ?? "",
    skills: [...project.skills],
    secrets: [...project.secrets],
    recipients: project.recipients.join("\n"),
    allowlist: project.allowlist.join("\n"),
    replyToMentions: project.replyToMentions,
    slots,
    maxDepth: limit(project.limits.maxDepth),
    maxActive: limit(project.limits.maxConcurrentActiveAgents),
    maxTotal: limit(project.limits.maxTotalSpawned),
    maxReview: limit(project.limits.maxReviewRejections),
    tokenBudget: limit(project.tokenBudget),
  };
}

/** Turn a draft into the API request; a number that is not a positive whole number is refused here. */
function requestOf(draft: ProjectDraft): ProjectInput {
  const number = (label: string, text: string): number | null | undefined => {
    if (text.trim() === "") return undefined;
    if (text.trim() === "unlimited" || text.trim() === "none") return null;
    const value = Number(text);
    if (!Number.isInteger(value) || value < 1) {
      throw new Error(`${label} must be a whole number of at least 1, or empty for the default.`);
    }
    return value;
  };
  const limits: NonNullable<ProjectInput["limits"]> = {};
  const maxDepth = number("The maximum depth", draft.maxDepth);
  if (maxDepth !== undefined) limits.maxDepth = maxDepth;
  const maxActive = number("The maximum concurrent active Agents", draft.maxActive);
  if (maxActive !== undefined) limits.maxConcurrentActiveAgents = maxActive;
  const maxTotal = number("The maximum total spawned Subagents", draft.maxTotal);
  if (maxTotal !== undefined) limits.maxTotalSpawned = maxTotal;
  const maxReview = number("The maximum review rejections", draft.maxReview);
  if (maxReview !== undefined) limits.maxReviewRejections = maxReview;
  const bindings: Record<string, SlotBindingRequest> = {};
  for (const [slot, binding] of Object.entries(draft.slots)) {
    if (binding.definition === "") continue;
    bindings[slot] = {
      definition: binding.definition,
      ...(binding.model.trim() === "" ? {} : { model: binding.model.trim() }),
      ...(binding.environment === "" ? {} : { environment: binding.environment }),
    };
  }
  const budget = number("The token budget", draft.tokenBudget);
  const lines = (text: string): string[] =>
    text
      .split(/[\n,]/)
      .map((line) => line.trim())
      .filter((line) => line !== "");
  return {
    ...(draft.name.trim() === "" ? {} : { name: draft.name.trim() }),
    repo: { url: draft.repoUrl.trim(), branch: draft.repoBranch.trim() === "" ? null : draft.repoBranch.trim() },
    environment: draft.environment === "" ? null : draft.environment,
    workflow: draft.workflow === "" ? null : (draft.workflow as ProjectInput["workflow"]),
    model: draft.model.trim() === "" ? null : draft.model.trim(),
    identity: draft.identity === "" ? null : draft.identity,
    skills: draft.skills,
    secrets: draft.secrets,
    recipients: lines(draft.recipients),
    allowlist: lines(draft.allowlist),
    replyToMentions: draft.replyToMentions,
    bindings,
    options: {},
    limits,
    ...(budget === undefined ? {} : { tokenBudget: budget }),
  };
}

/**
 * The Projects page (ticket 30): a GitHub repository registered with the
 * Factory, the defaults a launch in it starts from and its Allowlist.
 *
 * A Project's defaults are what the launch form fills in when the Operator
 * picks the Project; nothing here launches a Session itself.
 */
export function ProjectsView({ token }: Props): JSX.Element {
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [environments, setEnvironments] = useState<Environment[]>([]);
  const [workflows, setWorkflows] = useState<WorkflowInfo[]>([]);
  const [definitions, setDefinitions] = useState<AgentDefinition[]>([]);
  const [skills, setSkills] = useState<Skill[]>([]);
  const [secrets, setSecrets] = useState<Secret[]>([]);
  const [identities, setIdentities] = useState<GitIdentity[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<ProjectDraft>(EMPTY_DRAFT);
  /** The Project being edited, or null when the form creates a new one. */
  const [editing, setEditing] = useState<Project | null>(null);

  const load = useCallback(
    (signal: AbortSignal) => {
      fetchProjects(token, signal)
        .then((list) => {
          if (signal.aborted) return;
          setProjects(list);
          setError(null);
        })
        .catch((cause: unknown) => {
          if (signal.aborted) return;
          setError(cause instanceof Error ? cause.message : String(cause));
        });
    },
    [token],
  );

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal);
    return () => controller.abort();
  }, [load]);

  // The records a Project may name, once: the form offers what exists.
  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    fetchEnvironments(token, signal)
      .then((list) => {
        if (!signal.aborted) setEnvironments(list);
      })
      .catch(() => undefined);
    fetchWorkflows(token, signal)
      .then((list) => {
        if (!signal.aborted) setWorkflows(list);
      })
      .catch(() => undefined);
    fetchAgentDefinitions(token, signal)
      .then((list) => {
        if (!signal.aborted) setDefinitions(list.definitions);
      })
      .catch(() => undefined);
    fetchSkills(token, signal)
      .then((list) => {
        if (!signal.aborted) setSkills(list);
      })
      .catch(() => undefined);
    fetchSecrets(token, signal)
      .then((list) => {
        if (!signal.aborted) setSecrets(list);
      })
      .catch(() => undefined);
    fetchGitIdentities(token, signal)
      .then((list) => {
        if (!signal.aborted) setIdentities(list);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [token]);

  const selectedWorkflow = useMemo(
    () => workflows.find((entry) => entry.name === draft.workflow) ?? null,
    [draft.workflow, workflows],
  );

  const reload = useCallback(
    (message: string) => {
      setNotice(message);
      const controller = new AbortController();
      load(controller.signal);
    },
    [load],
  );

  const submit = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (draft.repoUrl.trim() === "") return;
      setBusy(true);
      setError(null);
      setNotice(null);
      let input: ProjectInput;
      try {
        input = requestOf(draft);
      } catch (cause: unknown) {
        setError(cause instanceof Error ? cause.message : String(cause));
        setBusy(false);
        return;
      }
      const request =
        editing === null ? createProject(token, input) : updateProject(token, editing.id, input);
      request
        .then((project) => {
          setProjects((current) => [...(current ?? []).filter((entry) => entry.id !== project.id), project]);
          setDraft(EMPTY_DRAFT);
          setEditing(null);
          reload(editing === null ? `Created the Project ${project.id}.` : `Saved the Project ${project.id}.`);
        })
        .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
        .finally(() => setBusy(false));
    },
    [draft, editing, reload, token],
  );

  const remove = useCallback(
    (id: string) => {
      setBusy(true);
      setError(null);
      setNotice(null);
      deleteProject(token, id)
        .then(() => {
          setProjects((current) => (current ?? []).filter((entry) => entry.id !== id));
          if (editing?.id === id) {
            setEditing(null);
            setDraft(EMPTY_DRAFT);
          }
          reload(`Deleted the Project ${id}. Sessions launched in it keep their record.`);
        })
        .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
        .finally(() => setBusy(false));
    },
    [editing, reload, token],
  );

  const toggle = (key: "skills" | "secrets", name: string, on: boolean): void => {
    setDraft((current) => ({
      ...current,
      [key]: on ? [...new Set([...current[key], name])] : current[key].filter((entry) => entry !== name),
    }));
  };

  const slotDraft = (slotId: string): { definition: string; model: string; environment: string } =>
    draft.slots[slotId] ?? { definition: "", model: "", environment: "" };

  const setSlot = (slotId: string, patch: Partial<{ definition: string; model: string; environment: string }>): void => {
    setDraft((current) => ({
      ...current,
      slots: { ...current.slots, [slotId]: { ...slotDraft(slotId), ...patch } },
    }));
  };

  return (
    <div className="stack">
      <section className="panel">
        <h2>Projects</h2>
        <p className="muted">
          A Project is a repository plus the defaults a launch in it starts from: Environment, Workflow and its
          Slot bindings, model, skills, Secrets, Git identity, recipients, tree limits and token budget, and the
          repository as a clone source. Launching in a Project pre-fills the launch form; an issue URL can be the
          prompt. The Allowlist is the GitHub users whose comments the Project accepts as commands.
        </p>
      </section>

      <section className="panel">
        <h3>{editing === null ? "Add a Project" : `Edit the Project ${editing.id}`}</h3>
        <form className="launch-form" onSubmit={submit} data-testid="project-form">
          <label htmlFor="project-name">Name</label>
          <input
            id="project-name"
            data-testid="project-name"
            name="projectName"
            autoComplete="off"
            placeholder="pat-a-mat"
            value={draft.name}
            onChange={(event) => setDraft((current) => ({ ...current, name: event.target.value }))}
          />
          <label htmlFor="project-repo-url">Repository URL or local path</label>
          <input
            id="project-repo-url"
            data-testid="project-repo-url"
            name="projectRepoUrl"
            autoComplete="off"
            spellCheck={false}
            placeholder="https://github.com/you/project.git"
            value={draft.repoUrl}
            onChange={(event) => setDraft((current) => ({ ...current, repoUrl: event.target.value }))}
          />
          <label htmlFor="project-repo-branch">Base branch (optional)</label>
          <input
            id="project-repo-branch"
            data-testid="project-repo-branch"
            name="projectRepoBranch"
            autoComplete="off"
            spellCheck={false}
            placeholder="main"
            value={draft.repoBranch}
            onChange={(event) => setDraft((current) => ({ ...current, repoBranch: event.target.value }))}
          />
          <label htmlFor="project-environment">Environment</label>
          <select
            id="project-environment"
            data-testid="project-environment"
            name="projectEnvironment"
            value={draft.environment}
            onChange={(event) => setDraft((current) => ({ ...current, environment: event.target.value }))}
          >
            <option value="">(the built-in default)</option>
            {environments.map((environment) => (
              <option key={environment.id} value={environment.id}>
                {environment.name}
              </option>
            ))}
          </select>
          <label htmlFor="project-workflow">Workflow</label>
          <select
            id="project-workflow"
            data-testid="project-workflow"
            name="projectWorkflow"
            value={draft.workflow}
            onChange={(event) => setDraft((current) => ({ ...current, workflow: event.target.value }))}
          >
            <option value="">(the one-shot Workflow)</option>
            {workflows.map((workflow) => (
              <option key={workflow.name} value={workflow.name}>
                {workflow.name}
              </option>
            ))}
          </select>
          <label htmlFor="project-model">Default model (optional)</label>
          <input
            id="project-model"
            data-testid="project-model"
            name="projectModel"
            autoComplete="off"
            spellCheck={false}
            placeholder="faux/m1"
            value={draft.model}
            onChange={(event) => setDraft((current) => ({ ...current, model: event.target.value }))}
          />
          <label htmlFor="project-identity">Git identity</label>
          <select
            id="project-identity"
            data-testid="project-identity"
            name="projectIdentity"
            value={draft.identity}
            onChange={(event) => setDraft((current) => ({ ...current, identity: event.target.value }))}
          >
            <option value="">(no identity)</option>
            {identities.map((identity) => (
              <option key={identity.id} value={identity.id}>
                {identity.id} ({identity.login})
              </option>
            ))}
          </select>

          {selectedWorkflow !== null ? (
            <fieldset className="secret-grants" data-testid="project-slot-bindings">
              <legend>Slot bindings</legend>
              {selectedWorkflow.slots.map((slot) => (
                <div key={slot.id} className="slot-binding" data-testid={`project-slot-${slot.id}`}>
                  <strong>
                    {slot.id} ({slot.role})
                  </strong>
                  <input
                    aria-label={`${slot.id} Agent definition`}
                    data-testid={`project-slot-${slot.id}-definition`}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={selectedWorkflow.defaultBindings[slot.id] ?? "agent definition id"}
                    value={slotDraft(slot.id).definition}
                    onChange={(event) => setSlot(slot.id, { definition: event.target.value })}
                  />
                  <input
                    aria-label={`${slot.id} model`}
                    data-testid={`project-slot-${slot.id}-model`}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="model (optional)"
                    value={slotDraft(slot.id).model}
                    onChange={(event) => setSlot(slot.id, { model: event.target.value })}
                  />
                  <select
                    aria-label={`${slot.id} Environment`}
                    data-testid={`project-slot-${slot.id}-environment`}
                    value={slotDraft(slot.id).environment}
                    onChange={(event) => setSlot(slot.id, { environment: event.target.value })}
                  >
                    <option value="">(the Project's Environment)</option>
                    {environments.map((environment) => (
                      <option key={environment.id} value={environment.id}>
                        {environment.name}
                      </option>
                    ))}
                  </select>
                </div>
              ))}
              <p className="muted">
                Definitions: {definitions.map((definition) => `${definition.id} (${definition.role})`).join(", ")}
              </p>
            </fieldset>
          ) : null}

          <fieldset className="secret-grants" data-testid="project-secrets">
            <legend>Secrets every Session of the Project is granted</legend>
            {secrets.length === 0 ? (
              <p className="muted">No Secrets stored yet.</p>
            ) : (
              secrets.map((secret) => (
                <label key={secret.name} className="checkbox">
                  <input
                    type="checkbox"
                    data-testid="project-secret"
                    data-secret-name={secret.name}
                    checked={draft.secrets.includes(secret.name)}
                    onChange={(event) => toggle("secrets", secret.name, event.target.checked)}
                  />{" "}
                  {secret.name}
                </label>
              ))
            )}
          </fieldset>

          <label htmlFor="project-skills">Skills (hold Ctrl or Cmd to choose several)</label>
          <select
            id="project-skills"
            data-testid="project-skills"
            name="projectSkills"
            multiple
            size={Math.min(6, Math.max(2, skills.length))}
            value={draft.skills}
            onChange={(event) =>
              setDraft((current) => ({
                ...current,
                skills: [...event.target.selectedOptions].map((option) => option.value),
              }))
            }
          >
            {skills.map((skill) => (
              <option key={skill.name} value={skill.name}>
                {skill.name}
              </option>
            ))}
          </select>

          <label htmlFor="project-recipients">Recipients (one email address per line; empty = the Operator's)</label>
          <textarea
            id="project-recipients"
            data-testid="project-recipients"
            name="projectRecipients"
            rows={2}
            value={draft.recipients}
            onChange={(event) => setDraft((current) => ({ ...current, recipients: event.target.value }))}
          />
          <label htmlFor="project-allowlist">Allowlist (one GitHub login per line)</label>
          <textarea
            id="project-allowlist"
            data-testid="project-allowlist"
            name="projectAllowlist"
            rows={2}
            value={draft.allowlist}
            onChange={(event) => setDraft((current) => ({ ...current, allowlist: event.target.value }))}
          />
          <label className="checkbox" htmlFor="project-reply-to-mentions">
            <input
              id="project-reply-to-mentions"
              data-testid="project-reply-to-mentions"
              name="projectReplyToMentions"
              type="checkbox"
              checked={draft.replyToMentions}
              onChange={(event) => setDraft((current) => ({ ...current, replyToMentions: event.target.checked }))}
            />{" "}
            Reply politely to a mention that is not a command (off = post nothing on GitHub)
          </label>
          <details className="advanced-options" data-testid="project-advanced">
            <summary>Tree limits and token budget</summary>
            <label htmlFor="project-max-depth">Maximum depth</label>
            <input
              id="project-max-depth"
              data-testid="project-max-depth"
              name="projectMaxDepth"
              inputMode="numeric"
              placeholder="unlimited"
              value={draft.maxDepth}
              onChange={(event) => setDraft((current) => ({ ...current, maxDepth: event.target.value }))}
            />
            <label htmlFor="project-max-active">Maximum concurrent active Agents</label>
            <input
              id="project-max-active"
              data-testid="project-max-active"
              name="projectMaxActive"
              inputMode="numeric"
              placeholder="16"
              value={draft.maxActive}
              onChange={(event) => setDraft((current) => ({ ...current, maxActive: event.target.value }))}
            />
            <label htmlFor="project-token-budget">Token budget</label>
            <input
              id="project-token-budget"
              data-testid="project-token-budget"
              name="projectTokenBudget"
              inputMode="numeric"
              placeholder="no budget"
              value={draft.tokenBudget}
              onChange={(event) => setDraft((current) => ({ ...current, tokenBudget: event.target.value }))}
            />
          </details>
          <div className="secret-row">
            <button type="submit" data-testid="save-project" disabled={busy || draft.repoUrl.trim() === ""}>
              {busy ? "Saving…" : editing === null ? "Create Project" : "Save Project"}
            </button>
            {editing === null ? null : (
              <button
                type="button"
                data-testid="cancel-edit-project"
                onClick={() => {
                  setEditing(null);
                  setDraft(EMPTY_DRAFT);
                }}
              >
                Cancel
              </button>
            )}
          </div>
        </form>
      </section>

      <section className="panel">
        <h3>Registered Projects</h3>
        {error !== null ? (
          <p className="error" role="alert" data-testid="projects-error">
            {error}
          </p>
        ) : null}
        {notice !== null ? (
          <p className="status" data-testid="projects-notice">
            {notice}
          </p>
        ) : null}
        {projects === null ? (
          <p className="status">Loading…</p>
        ) : projects.length === 0 ? (
          <p className="muted" data-testid="projects-empty">
            No Projects yet.
          </p>
        ) : (
          <ul className="secret-list">
            {projects.map((project) => (
              <li key={project.id} data-testid="project" data-project-id={project.id}>
                <div className="secret-head">
                  <strong data-testid="project-id">{project.id}</strong>{" "}
                  <span className="muted">
                    <span data-testid="project-name-label">{project.name}</span> ·{" "}
                    <code data-testid="project-repo-label">
                      {project.repo.url}
                      {project.repo.branch === null ? "" : `#${project.repo.branch}`}
                    </code>{" "}
                    · environment {project.environment ?? "default"} · workflow {project.workflow ?? "one-shot"} ·
                    identity {project.identity ?? "none"}
                    {project.allowlist.length === 0 ? "" : ` · Allowlist ${project.allowlist.join(", ")}`}
                    {project.replyToMentions ? " · mentions answered" : ""}
                    {project.updatedAt === "" ? "" : ` · ${timeLabel(project.updatedAt)}`}
                  </span>
                </div>
                <div className="secret-row">
                  <button
                    type="button"
                    data-testid="edit-project"
                    disabled={busy}
                    onClick={() => {
                      setEditing(project);
                      setDraft(draftOf(project));
                    }}
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    className="danger"
                    data-testid="delete-project"
                    disabled={busy}
                    onClick={() => remove(project.id)}
                  >
                    Delete
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
