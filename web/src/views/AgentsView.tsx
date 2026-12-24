import { useCallback, useEffect, useMemo, useState, type FormEvent, type JSX } from "react";

import {
  createAgentDefinition,
  deleteAgentDefinition,
  errorText,
  fetchAgentDefinitions,
  fetchEnvironments,
  fetchSkills,
  resetAgentDefinition,
  updateAgentDefinition,
  type AgentDefinition,
  type CreateAgentDefinitionRequest,
  type AgentDefinitionProblem,
  type AgentRole,
  type Environment,
  type ReasoningLevel,
  type Skill,
} from "../api.ts";
import { timeLabel } from "../format.ts";

const ROLES: readonly AgentRole[] = ["worker", "reviewer", "orchestrator", "planner"];

const REASONING_LEVELS: readonly ReasoningLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** The generic tools an Agent definition's `allowedTools` may list (the Workflow adds its control tools). */
const GENERIC_TOOLS = ["bash", "read_file", "write_file", "edit_file", "list_dir", "grep", "read_image"] as const;

interface Props {
  token: string;
}

interface Draft {
  /** null while creating a new definition. */
  id: string | null;
  /** What a new definition's id is (only for a create). */
  newId: string;
  name: string;
  role: AgentRole;
  skills: string[];
  allowedTools: string[];
  model: string;
  environment: string;
  /** Empty for the Role's default. */
  reasoning: ReasoningLevel | "";
  body: string;
  bundled: boolean;
}

function draftOf(definition: AgentDefinition): Draft {
  return {
    id: definition.id,
    newId: "",
    name: definition.name,
    role: definition.role,
    skills: [...definition.skills],
    allowedTools: [...definition.allowedTools],
    model: definition.model ?? "",
    environment: definition.environment ?? "",
    reasoning: definition.reasoning ?? "",
    body: definition.body,
    bundled: definition.bundled,
  };
}

function emptyDraft(): Draft {
  return {
    id: null,
    newId: "",
    name: "",
    role: "worker",
    skills: [],
    allowedTools: [...GENERIC_TOOLS],
    model: "",
    environment: "",
    reasoning: "",
    body: "",
    bundled: false,
  };
}

/**
 * The Agent definitions page (ticket 18): the Markdown files with frontmatter
 * that say who an Agent is — its name, Role, default skills, allowed tools,
 * optional default model and Environment, and its system prompt (the body).
 *
 * A definition is data: creating, editing, deleting a custom one and resetting
 * a bundled one to the shipped text all write the file under
 * `<data dir>/agent-definitions`. Workflows are code and are not edited here.
 */
export function AgentsView({ token }: Props): JSX.Element {
  const [definitions, setDefinitions] = useState<AgentDefinition[] | null>(null);
  const [problems, setProblems] = useState<AgentDefinitionProblem[]>([]);
  const [skills, setSkills] = useState<Skill[]>([]);
  const [environments, setEnvironments] = useState<Environment[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    (signal: AbortSignal) => {
      fetchAgentDefinitions(token, signal)
        .then((list) => {
          if (signal.aborted) return;
          setDefinitions(list.definitions);
          setProblems(list.problems);
          setError(null);
        })
        .catch((cause: unknown) => {
          if (signal.aborted) return;
          setError(errorText(cause));
        });
    },
    [token],
  );

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal);
    return () => controller.abort();
  }, [load]);

  useEffect(() => {
    const controller = new AbortController();
    fetchSkills(token, controller.signal)
      .then((list) => {
        if (!controller.signal.aborted) setSkills(list);
      })
      .catch(() => {
        // Without the library the skills field still shows the current names.
      });
    fetchEnvironments(token, controller.signal)
      .then((list) => {
        if (!controller.signal.aborted) setEnvironments(list);
      })
      .catch(() => {
        // Without the Environments the field stays a free-text choice.
      });
    return () => controller.abort();
  }, [token]);

  /** Every skill name the editor offers: the library, plus any name the draft already has. */
  const skillOptions = useMemo(() => {
    const names = skills.map((skill) => skill.name);
    for (const name of draft?.skills ?? []) if (!names.includes(name)) names.push(name);
    return names;
  }, [draft, skills]);

  const pick = useCallback((definition: AgentDefinition) => {
    setDraft(draftOf(definition));
    setError(null);
    setNotice(null);
  }, []);

  const startNew = useCallback(() => {
    setDraft(emptyDraft());
    setError(null);
    setNotice(null);
  }, []);

  const reload = useCallback(
    (message: string | null) => {
      if (message !== null) setNotice(message);
      load(new AbortController().signal);
    },
    [load],
  );

  const save = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (draft === null) return;
      setBusy(true);
      setError(null);
      setNotice(null);
      const input: CreateAgentDefinitionRequest = {
        name: draft.name.trim(),
        role: draft.role,
        skills: draft.skills,
        allowedTools: draft.allowedTools,
        model: draft.model.trim() === "" ? null : draft.model.trim(),
        environment: draft.environment.trim() === "" ? null : draft.environment.trim(),
        reasoning: draft.reasoning === "" ? null : draft.reasoning,
        body: draft.body,
      };
      const request =
        draft.id === null
          ? createAgentDefinition(token, { ...input, ...(draft.newId.trim() === "" ? {} : { id: draft.newId.trim() }) })
          : updateAgentDefinition(token, draft.id, input);
      request
        .then((saved) => {
          setDraft(draftOf(saved));
          reload(`Saved ${saved.id}.`);
        })
        .catch((cause: unknown) => setError(errorText(cause)))
        .finally(() => setBusy(false));
    },
    [draft, reload, token],
  );

  const remove = useCallback(() => {
    if (draft === null || draft.id === null) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    deleteAgentDefinition(token, draft.id)
      .then(() => {
        const removed = draft.id;
        setDraft(null);
        reload(`Deleted ${removed}.`);
      })
      .catch((cause: unknown) => setError(errorText(cause)))
      .finally(() => setBusy(false));
  }, [draft, reload, token]);

  const reset = useCallback(() => {
    if (draft === null || draft.id === null) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    resetAgentDefinition(token, draft.id)
      .then((restored) => {
        setDraft(draftOf(restored));
        reload(`Reset ${restored.id} to the bundled text.`);
      })
      .catch((cause: unknown) => setError(errorText(cause)))
      .finally(() => setBusy(false));
  }, [draft, reload, token]);

  const toggleSkill = useCallback((name: string) => {
    setDraft((current) => {
      if (current === null) return current;
      const next = current.skills.includes(name)
        ? current.skills.filter((entry) => entry !== name)
        : [...current.skills, name];
      return { ...current, skills: next };
    });
  }, []);

  const toggleTool = useCallback((name: string) => {
    setDraft((current) => {
      if (current === null) return current;
      const next = current.allowedTools.includes(name)
        ? current.allowedTools.filter((entry) => entry !== name)
        : [...current.allowedTools, name];
      return { ...current, allowedTools: next };
    });
  }, []);

  return (
    <div className="stack">
      <section className="panel" data-testid="agents-panel">
        <h2>Agent definitions</h2>
        <p className="muted">
          An Agent definition is a Markdown file with frontmatter under{" "}
          <code>&lt;data dir&gt;/agent-definitions</code>: its name, Role, default skills, allowed tools, optional
          default model and Environment, and its system prompt (the body). A launch binds each Slot of its Workflow
          to one definition whose Role the Slot requires.
        </p>
        {problems.length === 0 ? null : (
          <ul className="warning" data-testid="agent-definition-problems">
            {problems.map((problem) => (
              <li key={problem.file} data-testid="agent-definition-problem" data-file={problem.file}>
                {problem.message}
              </li>
            ))}
          </ul>
        )}
        <button type="button" data-testid="new-agent-definition" onClick={startNew} disabled={busy}>
          New definition
        </button>
        {error === null ? null : (
          <p className="error" role="alert" data-testid="agent-error">
            {error}
          </p>
        )}
        {notice === null ? null : (
          <p className="muted" role="status" data-testid="agent-notice">
            {notice}
          </p>
        )}
        <ul className="session-list" data-testid="agent-definitions">
          {definitions === null ? (
            <li className="muted">Loading definitions…</li>
          ) : (
            definitions.map((definition) => (
              <li
                key={definition.id}
                data-testid="agent-definition"
                data-definition-id={definition.id}
                data-role={definition.role}
                data-bundled={definition.bundled}
                className={draft?.id === definition.id ? "selected" : undefined}
              >
                <button type="button" className="link" data-testid="agent-definition-open" onClick={() => pick(definition)}>
                  <span data-testid="agent-definition-name">{definition.name}</span>
                </button>{" "}
                <code data-testid="agent-definition-id">{definition.id}</code>{" "}
                <span className="badge" data-testid="agent-definition-role">
                  {definition.role}
                </span>{" "}
                {definition.bundled ? (
                  <span className="badge" data-testid="agent-definition-bundled">
                    bundled
                  </span>
                ) : null}{" "}
                <span className="muted" data-testid="agent-definition-updated">
                  {timeLabel(definition.updatedAt)}
                </span>
              </li>
            ))
          )}
        </ul>
      </section>

      {draft === null ? (
        <section className="panel" data-testid="agent-editor-empty">
          <p className="muted">Pick a definition to edit it, or create a new one.</p>
        </section>
      ) : (
        <section className="panel" data-testid="agent-editor" data-definition-id={draft.id ?? "new"}>
          <h2>{draft.id === null ? "New Agent definition" : `Edit ${draft.name || draft.id}`}</h2>
          <form className="launch-form" onSubmit={save}>
            {draft.id === null ? (
              <>
                <label htmlFor="agent-id">Id (optional; derived from the name when empty)</label>
                <input
                  id="agent-id"
                  data-testid="agent-id"
                  value={draft.newId}
                  placeholder="rust-reviewer"
                  onChange={(event) => setDraft({ ...draft, newId: event.target.value })}
                />
              </>
            ) : (
              <p className="muted">
                Id: <code data-testid="agent-editor-id">{draft.id}</code>
                {draft.bundled ? " (bundled: it can be edited and reset, not deleted)" : null}
              </p>
            )}
            <label htmlFor="agent-name">Name</label>
            <input
              id="agent-name"
              data-testid="agent-name"
              value={draft.name}
              onChange={(event) => setDraft({ ...draft, name: event.target.value })}
            />
            <label htmlFor="agent-role">Role</label>
            <select
              id="agent-role"
              data-testid="agent-role"
              value={draft.role}
              onChange={(event) => setDraft({ ...draft, role: event.target.value as AgentRole })}
            >
              {ROLES.map((role) => (
                <option key={role} value={role}>
                  {role}
                </option>
              ))}
            </select>
            <label htmlFor="agent-model">Default model (optional)</label>
            <input
              id="agent-model"
              data-testid="agent-model"
              value={draft.model}
              placeholder="the Session's model when empty"
              onChange={(event) => setDraft({ ...draft, model: event.target.value })}
            />
            <label htmlFor="agent-environment">Default Environment (optional)</label>
            <select
              id="agent-environment"
              data-testid="agent-environment"
              value={draft.environment}
              onChange={(event) => setDraft({ ...draft, environment: event.target.value })}
            >
              <option value="">(the Session&apos;s Environment)</option>
              {environments.map((environment) => (
                <option key={environment.id} value={environment.id}>
                  {environment.name} ({environment.id})
                </option>
              ))}
              {draft.environment !== "" && !environments.some((entry) => entry.id === draft.environment) ? (
                <option value={draft.environment}>{draft.environment}</option>
              ) : null}
            </select>
            <label htmlFor="agent-reasoning">Reasoning</label>
            <select
              id="agent-reasoning"
              data-testid="agent-reasoning"
              value={draft.reasoning}
              onChange={(event) => setDraft({ ...draft, reasoning: event.target.value as ReasoningLevel | "" })}
            >
              <option value="">(the Role&apos;s default: high for planners and reviewers, otherwise off)</option>
              {REASONING_LEVELS.map((level) => (
                <option key={level} value={level}>
                  {level}
                </option>
              ))}
            </select>
            <label htmlFor="agent-skills">Default skills</label>
            <p className="muted">Click a skill to toggle it: it is listed in the Slot&apos;s system prompt.</p>
            <div className="skill-toggles" data-testid="agent-skills">
              {skillOptions.length === 0 ? (
                <span className="muted" data-testid="agent-skills-empty">
                  The Skill library is empty.
                </span>
              ) : (
                skillOptions.map((name) => (
                  <button
                    key={name}
                    type="button"
                    className={draft.skills.includes(name) ? "toggle on" : "toggle"}
                    data-testid={`agent-skill-${name}`}
                    data-skill-name={name}
                    aria-pressed={draft.skills.includes(name)}
                    onClick={() => toggleSkill(name)}
                  >
                    {name}
                  </button>
                ))
              )}
            </div>
            <fieldset className="secret-grants" data-testid="agent-allowed-tools">
              <legend>Allowed generic tools (the Workflow&apos;s control tools are always added)</legend>
              {GENERIC_TOOLS.map((tool) => (
                <label key={tool} className="checkbox">
                  <input
                    type="checkbox"
                    data-testid={`agent-tool-${tool}`}
                    checked={draft.allowedTools.includes(tool)}
                    onChange={() => toggleTool(tool)}
                  />{" "}
                  {tool}
                </label>
              ))}
            </fieldset>
            <label htmlFor="agent-body">System prompt (the Markdown body)</label>
            <textarea
              id="agent-body"
              data-testid="agent-body"
              rows={16}
              value={draft.body}
              onChange={(event) => setDraft({ ...draft, body: event.target.value })}
            />
            <div className="row">
              <button type="submit" data-testid="save-agent-definition" disabled={busy}>
                Save
              </button>
              {draft.id !== null && !draft.bundled ? (
                <button type="button" data-testid="delete-agent-definition" onClick={remove} disabled={busy}>
                  Delete
                </button>
              ) : null}
              {draft.id !== null && draft.bundled ? (
                <button type="button" data-testid="reset-agent-definition" onClick={reset} disabled={busy}>
                  Reset to bundled text
                </button>
              ) : null}
              <button type="button" data-testid="agent-cancel" onClick={() => setDraft(null)} disabled={busy}>
                Close
              </button>
            </div>
          </form>
        </section>
      )}
    </div>
  );
}
