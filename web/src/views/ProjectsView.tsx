import { useState, type JSX } from "react";

import { deleteProject, fetchProjects, type Project } from "../api.ts";
import { timeLabel } from "../format.ts";
import { Problems } from "../forms/fields.tsx";
import { ProjectForm } from "../forms/ProjectForm.tsx";
import { useReferences } from "../forms/references.ts";
import { useAction, useResource } from "../hooks.ts";
import { ReadinessNote } from "./ReadinessNote.tsx";

interface Props {
  token: string;
}

/**
 * The Projects page: a GitHub repository registered with the Factory, the
 * defaults a launch in it starts from and its Allowlist. The launch form fills
 * these in when the Operator picks the Project; nothing here launches a Session.
 */
export function ProjectsView({ token }: Props): JSX.Element {
  const list = useResource((signal) => fetchProjects(token, signal), [token]);
  const references = useReferences(token);
  const [notice, setNotice] = useState<string | null>(null);
  const [editing, setEditing] = useState<Project | null>(null);
  const removal = useAction();
  const projects = list.data;
  const busy = removal.busy;

  const saved = (project: Project): void => {
    setNotice(editing === null ? `Created the Project ${project.id}.` : `Saved the Project ${project.id}.`);
    setEditing(null);
    list.reload();
  };

  const remove = (id: string): void => {
    setNotice(null);
    void removal.run(async () => {
      await deleteProject(token, id);
      if (editing?.id === id) setEditing(null);
      setNotice(`Deleted the Project ${id}. Sessions launched in it keep their record.`);
      list.reload();
    });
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

      <ProjectForm
        token={token}
        references={references}
        editing={editing}
        onSaved={saved}
        onCancel={() => setEditing(null)}
      />

      <section className="panel">
        <h3>Registered Projects</h3>
        <Problems of={[["The Projects", list.error], ...references.problems]} />
        {removal.error !== null ? (
          <p className="error" role="alert" data-testid="projects-error">
            {removal.error}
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
                <ReadinessNote token={token} project={project} />
                <div className="secret-row">
                  <a href={`#/launch/${encodeURIComponent(project.id)}`} data-testid="launch-in-project">
                    Launch a Session in it
                  </a>
                  <button
                    type="button"
                    data-testid="edit-project"
                    disabled={busy}
                    onClick={() => {
                      setNotice(null);
                      setEditing(project);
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
