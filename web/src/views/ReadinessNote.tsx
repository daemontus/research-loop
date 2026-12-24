import type { JSX } from "react";

import { fetchProjectReadiness, type Project } from "../api.ts";
import { useResource } from "../hooks.ts";

/** What would stop a Session of this Project from working, with what to do. It warns and never blocks. */
export function ReadinessNote({ token, project }: { token: string; project: Project }): JSX.Element {
  const readiness = useResource(
    (signal) => fetchProjectReadiness(token, project.id, signal),
    [token, project.id, project.updatedAt],
  );
  if (readiness.error !== null) {
    return (
      <p className="error" role="alert">
        The readiness of the Project could not be checked: {readiness.error}
      </p>
    );
  }
  const problems = (readiness.data?.checks ?? []).filter((check) => !check.ok);
  const state = readiness.data === null ? "checking" : readiness.data.ready ? "ready" : "warnings";
  return (
    <div className="readiness" data-testid="project-readiness" data-state={state}>
      {state === "checking" ? <span className="muted">Checking whether it is ready…</span> : null}
      {state === "ready" ? <span className="muted">Ready: a launch has everything it needs.</span> : null}
      {problems.length === 0 ? null : (
        <ul className="warning">
          {problems.map((check) => (
            <li key={`${check.name}:${check.detail}`} data-testid="readiness-problem" data-check={check.name}>
              <strong>{check.detail}.</strong> {check.remediation}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
