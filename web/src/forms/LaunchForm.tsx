import { useEffect, useRef, useState, type FormEvent, type JSX } from "react";

import {
  errorText,
  fetchProjects,
  fetchProviders,
  fetchSettings,
  launchSession,
  uploadArchive,
  type Project,
  type SandboxSourceSpec,
  type Session,
  type WorkflowName,
} from "../api.ts";
import { useAction, useResource } from "../hooks.ts";
import {
  bindingsOf,
  EMPTY_SLOT,
  limitsDraftOf,
  limitsOf,
  linesOf,
  optionsOf,
  slotDraftsOf,
  tokenBudgetOf,
  type LimitsDraft,
  type SlotDrafts,
} from "./draft.ts";
import {
  definitionFor,
  EnvironmentOptions,
  IdentityField,
  LimitsFields,
  OptionFields,
  Problems,
  SecretFields,
  SkillFields,
  SlotFields,
} from "./fields.tsx";
import { useReferences } from "./references.ts";
import { ReadinessNote } from "../views/ReadinessNote.tsx";
import { EMPTY_SOURCE, SourceFields, sourceReady, type SourceDraft } from "./SourceFields.tsx";

interface Props {
  token: string;
  /** The Project to fill the form in from at first; empty for none. */
  projectId: string;
  /** The Session was launched: show it. */
  onLaunched: (session: Session) => void;
}

/** What the Operator is about to launch, as typed. */
interface LaunchDraft {
  project: string;
  identity: string;
  prompt: string;
  model: string;
  /** The Provider chosen in the select; empty follows the first one. */
  provider: string;
  environment: string;
  workflow: string;
  /** The epic to run: only the multi-task Workflow runs one. */
  epic: string;
  autoApproveFinal: boolean;
  source: SourceDraft;
  slots: SlotDrafts;
  options: Record<string, boolean>;
  secrets: string[];
  skills: string[];
  recipients: string;
  limits: LimitsDraft;
  tokenBudget: string;
}

const EMPTY: LaunchDraft = {
  project: "",
  identity: "",
  prompt: "",
  model: "",
  provider: "",
  environment: "default",
  workflow: "",
  epic: "",
  autoApproveFinal: false,
  source: EMPTY_SOURCE,
  slots: {},
  options: {},
  secrets: [],
  skills: [],
  recipients: "",
  limits: limitsDraftOf({}),
  tokenBudget: "",
};

/** The launch form with a Project's defaults filled in. The prompt stays, and so does the model if the Project has none. */
function inProject(draft: LaunchDraft, project: Project): LaunchDraft {
  return {
    ...draft,
    project: project.id,
    identity: project.identity ?? "",
    model: project.model ?? draft.model,
    provider: project.model === null ? draft.provider : "",
    environment: project.environment ?? "default",
    workflow: project.workflow ?? "one-shot",
    source: { ...EMPTY_SOURCE, kind: "clone", cloneUrl: project.repo.url, cloneBranch: project.repo.branch ?? "" },
    slots: slotDraftsOf(project.bindings),
    options: { ...project.options },
    secrets: [...project.secrets],
    skills: [...project.skills],
    recipients: project.recipients.join("\n"),
    limits: limitsDraftOf(project.limits),
    tokenBudget: project.tokenBudget === null ? "" : String(project.tokenBudget),
  };
}

/**
 * Launch a Session. A chosen Project fills the form in, and the form is then
 * the whole truth: it launches with `exact`, so whatever is unticked or cleared
 * here is not added back from the Project.
 */
export function LaunchForm({ token, projectId, onLaunched }: Props): JSX.Element {
  const [draft, setDraft] = useState<LaunchDraft>(EMPTY);
  const [promptFile, setPromptFile] = useState<string | null>(null);
  const references = useReferences(token);
  const providers = useResource((signal) => fetchProviders(token, signal), [token]);
  const projects = useResource((signal) => fetchProjects(token, signal), [token]);
  const settings = useResource((signal) => fetchSettings(token, signal), [token]);
  const launch = useAction();
  const change = (patch: Partial<LaunchDraft>): void => setDraft((current) => ({ ...current, ...patch }));

  const { environments, workflows, definitions, skills, secrets, identities } = references;
  const workflow = workflows.find((entry) => entry.name === draft.workflow) ?? workflows[0] ?? null;
  const identity = identities.find((entry) => entry.id === draft.identity) ?? null;
  const chosen = projects.data?.find((entry) => entry.id === draft.project) ?? null;
  const operatorEmail = settings.data?.smtp.operatorEmail ?? "";

  // The Provider select follows the model string: a model names its Provider.
  const known = providers.data ?? [];
  const named = known.find((entry) => draft.model.startsWith(`${entry.id}/`));
  const provider = named ?? known.find((entry) => entry.id === draft.provider) ?? known[0] ?? null;
  const chooseProvider = (id: string): void => {
    const first = known.find((entry) => entry.id === id)?.models[0]?.id;
    change({ provider: id, model: first === undefined ? "" : `${id}/${first}` });
  };

  const chooseProject = (id: string): void => {
    const project = projects.data?.find((entry) => entry.id === id);
    setDraft((current) => (project === undefined ? { ...EMPTY, prompt: current.prompt } : inProject(current, project)));
    launch.fail(null);
  };

  // The Project of the page's address is filled in once the list is there.
  const linked = projects.data?.find((entry) => entry.id === projectId);
  const applied = useRef(false);
  useEffect(() => {
    if (linked === undefined || applied.current) return;
    applied.current = true;
    setDraft((current) => inProject(current, linked));
  }, [linked]);

  const choosePromptFile = (file: File | null): void => {
    if (file === null) return;
    file.text().then(
      (text) => {
        change({ prompt: text });
        setPromptFile(file.name);
        launch.fail(null);
      },
      (cause: unknown) => launch.fail(errorText(cause)),
    );
  };

  const epic = workflow?.name === "multi-task" ? draft.epic.trim() : "";
  const slots: SlotDrafts = {};
  for (const slot of workflow?.slots ?? []) {
    const current = draft.slots[slot.id];
    slots[slot.id] = {
      ...(current ?? EMPTY_SLOT),
      definition: workflow === null ? "" : definitionFor(slot, current, workflow, definitions),
    };
  }
  const slotsReady = Object.values(slots).every((slot) => slot.definition !== "");
  const ready = draft.prompt.trim() !== "" && draft.model.trim() !== "" && sourceReady(draft.source) && slotsReady;

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (!ready) return;
    void launch.run(async () => {
      const recipients = linesOf(draft.recipients);
      const request = {
        prompt: draft.prompt.trim(),
        model: draft.model.trim(),
        ...(draft.project === "" ? {} : { project: draft.project, exact: true }),
        identity: draft.identity === "" ? null : draft.identity,
        ...(workflow === null ? {} : { workflow: workflow.name as WorkflowName }),
        ...(epic === "" ? {} : { epic }),
        ...(draft.autoApproveFinal ? { autoApproveFinal: true } : {}),
        bindings: bindingsOf(slots, workflow),
        options: optionsOf(draft.options, workflow),
        environment: draft.environment,
        secrets: draft.secrets,
        skills: draft.skills,
        ...(recipients.length === 0 ? {} : { recipients }),
        limits: limitsOf(draft.limits),
        tokenBudget: tokenBudgetOf(draft.tokenBudget),
      };
      onLaunched(await launchSession(token, { ...request, source: await sourceOf(token, draft.source) }));
    });
  };

  return (
    <>
      <Problems
        of={[
          ["The Providers", providers.error],
          ["The Projects", projects.error],
          ["The settings", settings.error],
          [
            "The Project of this address",
            projectId !== "" && projects.data !== null && linked === undefined ? `there is no Project ${projectId}` : null,
          ],
          ...references.problems,
        ]}
      />
      <form className="launch-form" onSubmit={submit}>
        <label htmlFor="launch-project">Project</label>
        <select
          id="launch-project"
          data-testid="launch-project"
          name="project"
          value={draft.project}
          onChange={(event) => chooseProject(event.target.value)}
        >
          <option value="">(no Project — set everything by hand)</option>
          {(projects.data ?? []).map((project) => (
            <option key={project.id} value={project.id}>
              {project.name} ({project.id})
            </option>
          ))}
        </select>
        {draft.project === "" ? null : (
          <p className="muted" data-testid="launch-project-note">
            The Project&apos;s defaults are filled in below, and the Session starts with exactly what you see: what you
            untick or clear is withheld, not taken from the Project again.
          </p>
        )}
        {chosen === null ? null : <ReadinessNote token={token} project={chosen} />}
        <IdentityField prefix="launch" identities={identities} value={draft.identity} onChange={(id) => change({ identity: id })} />
        <label htmlFor="launch-prompt">Prompt</label>
        <textarea
          id="launch-prompt"
          data-testid="launch-prompt"
          name="prompt"
          rows={4}
          placeholder="What should the Session do?"
          value={draft.prompt}
          onChange={(event) => {
            change({ prompt: event.target.value });
            setPromptFile(null);
          }}
        />
        <label htmlFor="launch-prompt-file">…or load a prompt file</label>
        <input
          id="launch-prompt-file"
          data-testid="launch-prompt-file"
          name="promptFile"
          type="file"
          accept=".txt,.md,text/plain,text/markdown"
          onChange={(event) => choosePromptFile(event.target.files?.[0] ?? null)}
        />
        {promptFile !== null ? (
          <p className="muted" data-testid="launch-prompt-file-name">
            Loaded the prompt from {promptFile}
          </p>
        ) : null}
        <SourceFields source={draft.source} onChange={(source) => change({ source })} />
        <label htmlFor="launch-workflow">Workflow</label>
        <select
          id="launch-workflow"
          data-testid="launch-workflow"
          name="workflow"
          value={workflow?.name ?? ""}
          onChange={(event) => change({ workflow: event.target.value })}
        >
          {workflows.length === 0 ? <option value="">(one-shot)</option> : null}
          {workflows.map((entry) => (
            <option key={entry.name} value={entry.name}>
              {entry.name} — {entry.title}
            </option>
          ))}
        </select>
        {workflow?.name !== "multi-task" ? null : (
          <>
            <label htmlFor="launch-epic">Epic (optional)</label>
            <input
              id="launch-epic"
              data-testid="launch-epic"
              name="epic"
              autoComplete="off"
              spellCheck={false}
              placeholder="m3-github"
              value={draft.epic}
              onChange={(event) => change({ epic: event.target.value })}
            />
            <p className="muted">
              Runs the open issues of the GitHub label <code>epic/…</code>: one Subagent and one pull request each. It
              needs a Project with a GitHub repository, and a Git identity.
            </p>
          </>
        )}
        <label htmlFor="launch-environment">Environment</label>
        <select
          id="launch-environment"
          data-testid="launch-environment"
          name="environment"
          value={draft.environment}
          onChange={(event) => change({ environment: event.target.value })}
        >
          <EnvironmentOptions environments={environments} chosen={draft.environment} />
        </select>
        <label htmlFor="launch-provider">Provider</label>
        <select
          id="launch-provider"
          data-testid="launch-provider"
          name="provider"
          value={provider?.id ?? ""}
          onChange={(event) => chooseProvider(event.target.value)}
        >
          {known.length === 0 ? <option value="">(no Provider configured)</option> : null}
          {known.map((entry) => (
            <option key={entry.id} value={entry.id}>
              {entry.name} ({entry.id}){entry.hasKey ? "" : " — no key"}
            </option>
          ))}
        </select>
        <label htmlFor="launch-model">Model</label>
        <input
          id="launch-model"
          data-testid="launch-model"
          name="model"
          autoComplete="off"
          spellCheck={false}
          list="launch-model-options"
          placeholder="faux/m1"
          value={draft.model}
          onChange={(event) => change({ model: event.target.value })}
        />
        <datalist id="launch-model-options" data-testid="launch-model-options">
          {(provider?.models ?? []).map((entry) => (
            <option key={entry.id} value={`${provider?.id ?? ""}/${entry.id}`} />
          ))}
        </datalist>
        {workflow === null ? null : (
          <SlotFields
            prefix="launch"
            workflow={workflow}
            slots={slots}
            definitions={definitions}
            environments={environments}
            skills={skills}
            strategies={references.strategies}
            inheritLabel={null}
            onChange={(slotId, next) => change({ slots: { ...draft.slots, [slotId]: next } })}
          />
        )}
        {workflow === null ? null : (
          <OptionFields
            prefix="launch"
            workflow={workflow}
            options={draft.options}
            onChange={(options) => change({ options })}
          />
        )}
        <SecretFields
          prefix="launch"
          legend="Secrets to grant"
          secrets={secrets}
          granted={draft.secrets}
          identity={identity}
          onChange={(next) => change({ secrets: next })}
        />
        <SkillFields prefix="launch" skills={skills} chosen={draft.skills} onChange={(next) => change({ skills: next })} />
        <label htmlFor="launch-recipients">Email recipients (optional)</label>
        <p className="muted">
          One address per line. Final approval, blocked and finished or failed emails for this Session go to exactly
          these addresses; leave it empty for{" "}
          <span data-testid="launch-recipients-default">
            {operatorEmail === "" ? "the Operator's address (not configured yet)" : operatorEmail}
          </span>
          .
        </p>
        <textarea
          id="launch-recipients"
          data-testid="launch-recipients"
          name="recipients"
          rows={2}
          spellCheck={false}
          placeholder={operatorEmail === "" ? "the Operator's address" : operatorEmail}
          value={draft.recipients}
          onChange={(event) => change({ recipients: event.target.value })}
        />
        <label className="secret-grant">
          <input
            type="checkbox"
            data-testid="launch-auto-approve"
            checked={draft.autoApproveFinal}
            onChange={(event) => change({ autoApproveFinal: event.target.checked })}
          />{" "}
          Skip the Final approval: the Session completes when its reviewer accepts the result
        </label>
        <details className="advanced-options" data-testid="launch-advanced">
          <summary>Advanced options</summary>
          <LimitsFields
            prefix="launch"
            limits={draft.limits}
            tokenBudget={draft.tokenBudget}
            onLimits={(limits) => change({ limits })}
            onTokenBudget={(tokenBudget) => change({ tokenBudget })}
          />
        </details>
        <button type="submit" disabled={launch.busy || !ready}>
          {launch.busy ? "Launching…" : "Launch"}
        </button>
      </form>
      {launch.error !== null ? (
        <p className="error" role="alert">
          {launch.error}
        </p>
      ) : null}
    </>
  );
}

/** The Sandbox source to send; an archive is uploaded first. */
async function sourceOf(token: string, source: SourceDraft): Promise<SandboxSourceSpec> {
  if (source.kind === "clone") {
    const branch = source.cloneBranch.trim();
    return { kind: "clone", url: source.cloneUrl.trim(), ...(branch === "" ? {} : { branch }) };
  }
  if (source.kind === "host-path") return { kind: "host-path", path: source.hostPath.trim() };
  if (source.kind === "archive") {
    if (source.archive === null) throw new Error("choose an archive file first");
    return { kind: "archive", upload: (await uploadArchive(token, source.archive)).id };
  }
  return { kind: "empty" };
}
