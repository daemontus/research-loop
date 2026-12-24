import { useEffect, useRef, useState, type FormEvent, type JSX } from "react";

import { createProject, updateProject, type Project } from "../api.ts";
import { useAction } from "../hooks.ts";
import {
  EMPTY_PROJECT_DRAFT,
  projectChangesOf,
  projectDraftOf,
  projectRequestOf,
  type ProjectDraft,
} from "./draft.ts";
import {
  EnvironmentOptions,
  IdentityField,
  LimitsFields,
  OptionFields,
  SecretFields,
  SkillFields,
  SlotFields,
} from "./fields.tsx";
import type { References } from "./references.ts";

interface Props {
  token: string;
  references: References;
  /** The Project to edit, or null to create one. */
  editing: Project | null;
  onSaved: (project: Project) => void;
  onCancel: () => void;
}

/** Create a Project, or change one: saving sends only what the Operator changed. */
export function ProjectForm({ token, references, editing, onSaved, onCancel }: Props): JSX.Element {
  const [draft, setDraft] = useState<ProjectDraft>(EMPTY_PROJECT_DRAFT);
  const save = useAction();
  const form = useRef<HTMLFormElement | null>(null);
  const change = (patch: Partial<ProjectDraft>): void => setDraft((current) => ({ ...current, ...patch }));

  useEffect(() => {
    setDraft(editing === null ? EMPTY_PROJECT_DRAFT : projectDraftOf(editing));
    save.fail(null);
    if (editing !== null) form.current?.scrollIntoView({ block: "start" });
  }, [editing]);

  const { environments, workflows, definitions, skills, secrets, identities } = references;
  // A Project without a Workflow launches the one-shot one, so that is whose Slots it may bind.
  const workflow = workflows.find((entry) => entry.name === (draft.workflow === "" ? "one-shot" : draft.workflow)) ?? null;
  const identity = identities.find((entry) => entry.id === draft.identity) ?? null;

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (draft.repoUrl.trim() === "") return;
    void save.run(async () => {
      const project =
        editing === null
          ? await createProject(token, projectRequestOf(draft, workflow))
          : await updateProject(token, editing.id, projectChangesOf(editing, draft, workflow));
      setDraft(EMPTY_PROJECT_DRAFT);
      onSaved(project);
    });
  };

  return (
    <section className="panel">
      <h3>{editing === null ? "Add a Project" : `Edit the Project ${editing.id}`}</h3>
      <form className="launch-form" onSubmit={submit} data-testid="project-form" ref={form}>
        <label htmlFor="project-name">Name</label>
        <input
          id="project-name"
          data-testid="project-name"
          name="projectName"
          autoComplete="off"
          placeholder="pat-a-mat"
          value={draft.name}
          onChange={(event) => change({ name: event.target.value })}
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
          onChange={(event) => change({ repoUrl: event.target.value })}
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
          onChange={(event) => change({ repoBranch: event.target.value })}
        />
        <label htmlFor="project-environment">Environment</label>
        <select
          id="project-environment"
          data-testid="project-environment"
          name="projectEnvironment"
          value={draft.environment}
          onChange={(event) => change({ environment: event.target.value })}
        >
          <option value="">(the built-in default)</option>
          <EnvironmentOptions environments={environments} chosen={draft.environment} />
        </select>
        <label htmlFor="project-workflow">Workflow</label>
        <select
          id="project-workflow"
          data-testid="project-workflow"
          name="projectWorkflow"
          value={draft.workflow}
          onChange={(event) => change({ workflow: event.target.value })}
        >
          <option value="">(the one-shot Workflow)</option>
          {workflows.map((entry) => (
            <option key={entry.name} value={entry.name}>
              {entry.name} — {entry.title}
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
          onChange={(event) => change({ model: event.target.value })}
        />
        <IdentityField prefix="project" identities={identities} value={draft.identity} onChange={(id) => change({ identity: id })} />
        {workflow === null ? null : (
          <>
            <SlotFields
              prefix="project"
              workflow={workflow}
              slots={draft.slots}
              definitions={definitions}
              environments={environments}
              skills={skills}
              strategies={references.strategies}
              inheritLabel="(the Workflow's default)"
              onChange={(slotId, next) => change({ slots: { ...draft.slots, [slotId]: next } })}
            />
            <OptionFields
              prefix="project"
              workflow={workflow}
              options={draft.options}
              onChange={(options) => change({ options })}
            />
          </>
        )}
        <SecretFields
          prefix="project"
          legend="Secrets every Session of the Project is granted"
          secrets={secrets}
          granted={draft.secrets}
          identity={identity}
          onChange={(next) => change({ secrets: next })}
        />
        <SkillFields prefix="project" skills={skills} chosen={draft.skills} onChange={(next) => change({ skills: next })} />
        <label htmlFor="project-recipients">Recipients (one email address per line; empty = the Operator's)</label>
        <textarea
          id="project-recipients"
          data-testid="project-recipients"
          name="projectRecipients"
          rows={2}
          value={draft.recipients}
          onChange={(event) => change({ recipients: event.target.value })}
        />
        <label htmlFor="project-allowlist">Allowlist (one GitHub login per line)</label>
        <textarea
          id="project-allowlist"
          data-testid="project-allowlist"
          name="projectAllowlist"
          rows={2}
          value={draft.allowlist}
          onChange={(event) => change({ allowlist: event.target.value })}
        />
        <label className="checkbox" htmlFor="project-reply-to-mentions">
          <input
            id="project-reply-to-mentions"
            data-testid="project-reply-to-mentions"
            name="projectReplyToMentions"
            type="checkbox"
            checked={draft.replyToMentions}
            onChange={(event) => change({ replyToMentions: event.target.checked })}
          />{" "}
          Reply politely to a mention that is not a command (off = post nothing on GitHub)
        </label>
        <details className="advanced-options" data-testid="project-advanced">
          <summary>Tree limits and token budget</summary>
          <LimitsFields
            prefix="project"
            limits={draft.limits}
            tokenBudget={draft.tokenBudget}
            onLimits={(limits) => change({ limits })}
            onTokenBudget={(tokenBudget) => change({ tokenBudget })}
          />
        </details>
        <div className="secret-row">
          <button type="submit" data-testid="save-project" disabled={save.busy || draft.repoUrl.trim() === ""}>
            {save.busy ? "Saving…" : editing === null ? "Create Project" : "Save Project"}
          </button>
          {editing === null ? null : (
            <button type="button" data-testid="cancel-edit-project" onClick={onCancel}>
              Cancel
            </button>
          )}
        </div>
        {save.error === null ? null : (
          <p className="error" role="alert" data-testid="project-form-error">
            {save.error}
          </p>
        )}
      </form>
    </section>
  );
}
