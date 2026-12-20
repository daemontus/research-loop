import { useCallback, useEffect, useState, type FormEvent, type JSX } from "react";

import {
  addLocalSkill,
  fetchSkills,
  installSkillFromRegistry,
  pinSkill,
  removeSkill,
  type Skill,
} from "../api.ts";
import { timeLabel } from "../format.ts";

interface Props {
  token: string;
}

/**
 * The Skill library page (ticket 10): install a skill from skills.sh (the
 * daemon runs the `skills` CLI on the host) or from a local folder, pin and
 * unpin skills, and remove them from the library.
 *
 * Installing from skills.sh is the only page action that reaches the network:
 * the daemon runs `skills add` and reports what it did, or the CLI's error.
 */
export function SkillsView({ token }: Props): JSX.Element {
  const [skills, setSkills] = useState<Skill[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [ref, setRef] = useState("");
  const [refSkill, setRefSkill] = useState("");
  const [localPath, setLocalPath] = useState("");
  const [pinOnInstall, setPinOnInstall] = useState(false);

  const load = useCallback(
    (signal: AbortSignal) => {
      fetchSkills(token, signal)
        .then((list) => {
          if (signal.aborted) return;
          setSkills(list);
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

  const reload = useCallback(
    (message: string) => {
      setNotice(message);
      load(new AbortController().signal);
    },
    [load],
  );

  const failed = useCallback((cause: unknown) => {
    setError(cause instanceof Error ? cause.message : String(cause));
  }, []);

  const installFromRegistry = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const trimmed = ref.trim();
      if (trimmed === "") return;
      setBusy(true);
      setError(null);
      setNotice(null);
      installSkillFromRegistry(token, trimmed, {
        ...(refSkill.trim() === "" ? {} : { skill: refSkill.trim() }),
        ...(pinOnInstall ? { pin: true } : {}),
      })
        .then((skill) => {
          setRef("");
          setRefSkill("");
          setPinOnInstall(false);
          setSkills((current) => [...(current ?? []).filter((entry) => entry.name !== skill.name), skill].sort((a, b) => (a.name < b.name ? -1 : 1)));
          reload(`Installed ${skill.name} from skills.sh (${skill.source.ref}).`);
        })
        .catch(failed)
        .finally(() => setBusy(false));
    },
    [failed, pinOnInstall, ref, refSkill, reload, token],
  );

  const addLocal = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const trimmed = localPath.trim();
      if (trimmed === "") return;
      setBusy(true);
      setError(null);
      setNotice(null);
      addLocalSkill(token, trimmed, pinOnInstall ? { pin: true } : {})
        .then((skill) => {
          setLocalPath("");
          setPinOnInstall(false);
          setSkills((current) => [...(current ?? []).filter((entry) => entry.name !== skill.name), skill].sort((a, b) => (a.name < b.name ? -1 : 1)));
          reload(`Added ${skill.name} from ${skill.source.ref}.`);
        })
        .catch(failed)
        .finally(() => setBusy(false));
    },
    [failed, localPath, pinOnInstall, reload, token],
  );

  const togglePin = useCallback(
    (skill: Skill) => {
      setBusy(true);
      setError(null);
      setNotice(null);
      pinSkill(token, skill.name, !skill.pinned)
        .then((updated) => {
          setSkills((current) => (current ?? []).map((entry) => (entry.name === updated.name ? updated : entry)));
          reload(updated.pinned ? `Pinned ${updated.name} at version ${updated.version}.` : `Unpinned ${updated.name}.`);
        })
        .catch(failed)
        .finally(() => setBusy(false));
    },
    [failed, reload, token],
  );

  const remove = useCallback(
    (name: string) => {
      setBusy(true);
      setError(null);
      setNotice(null);
      removeSkill(token, name)
        .then(() => {
          setSkills((current) => (current ?? []).filter((entry) => entry.name !== name));
          reload(`Removed ${name} from the library. Running Sessions keep their copy.`);
        })
        .catch(failed)
        .finally(() => setBusy(false));
    },
    [failed, reload, token],
  );

  return (
    <div className="stack">
      <section className="panel">
        <h2>Skill library</h2>
        <p className="muted">
          Skills are copied into the library and pinned there: pinned skills are not replaced by an install unless
          you say so. A Session launched with a skill gets a read-only copy at <code>/skills/&lt;name&gt;</code> in
          every Agent&apos;s Container, and its Agents&apos; system prompt lists it.
        </p>
      </section>

      <section className="panel">
        <h3>Install from skills.sh</h3>
        <form className="launch-form" onSubmit={installFromRegistry}>
          <label htmlFor="skill-from-ref">skills.sh package (owner/repo, name or URL)</label>
          <input
            id="skill-from-ref"
            data-testid="skill-from-ref"
            name="ref"
            autoComplete="off"
            spellCheck={false}
            placeholder="anthropics/skills"
            value={ref}
            onChange={(event) => setRef(event.target.value)}
          />
          <label htmlFor="skill-from-skill">Skill inside the package (optional)</label>
          <input
            id="skill-from-skill"
            data-testid="skill-from-skill"
            name="skillName"
            autoComplete="off"
            spellCheck={false}
            placeholder="brand-guidelines"
            value={refSkill}
            onChange={(event) => setRefSkill(event.target.value)}
          />
          <label className="secret-grant">
            <input
              type="checkbox"
              data-testid="skill-pin-on-install"
              checked={pinOnInstall}
              onChange={(event) => setPinOnInstall(event.target.checked)}
            />
            Pin the installed skill
          </label>
          <button
            type="submit"
            data-testid="install-skill-registry"
            disabled={busy || ref.trim() === ""}
          >
            {busy ? "Working…" : "Install from skills.sh"}
          </button>
        </form>
      </section>

      <section className="panel">
        <h3>Add a local skill folder</h3>
        <form className="launch-form" onSubmit={addLocal}>
          <label htmlFor="skill-local-path">Host folder holding SKILL.md</label>
          <input
            id="skill-local-path"
            data-testid="skill-local-path"
            name="path"
            autoComplete="off"
            spellCheck={false}
            placeholder="/home/me/skills/my-skill"
            value={localPath}
            onChange={(event) => setLocalPath(event.target.value)}
          />
          <button type="submit" data-testid="add-local-skill" disabled={busy || localPath.trim() === ""}>
            {busy ? "Working…" : "Add local folder"}
          </button>
        </form>
      </section>

      <section className="panel">
        <h3>Skills</h3>
        {error !== null ? (
          <p className="error" role="alert" data-testid="skills-error">
            {error}
          </p>
        ) : null}
        {notice !== null ? (
          <p className="status" data-testid="skills-notice">
            {notice}
          </p>
        ) : null}
        {skills === null ? (
          <p className="status">Loading…</p>
        ) : skills.length === 0 ? (
          <p className="muted" data-testid="skills-empty">
            No skills installed yet.
          </p>
        ) : (
          <ul className="secret-list">
            {skills.map((skill) => (
              <li key={skill.name} data-testid="skill" data-skill-name={skill.name}>
                <div className="secret-head">
                  <strong data-testid="skill-name">{skill.name}</strong>{" "}
                  {skill.pinned ? (
                    <span className="badge status-awaiting_final_approval" data-testid="skill-pinned">
                      pinned
                    </span>
                  ) : null}
                  <span className="muted" data-testid="skill-source">
                    {skill.source.kind === "skills.sh"
                      ? `skills.sh ${skill.source.ref}${skill.source.skill === undefined ? "" : ` (skill ${skill.source.skill})`}`
                      : skill.source.kind === "local"
                        ? `local folder ${skill.source.ref}`
                        : `bundled ${skill.source.ref}`}
                  </span>
                </div>
                <p data-testid="skill-description">{skill.description}</p>
                <div className="secret-row">
                  <span className="muted" data-testid="skill-version">
                    version {skill.version} · sha256 {skill.contentHash.slice(0, 12)} · installed{" "}
                    {timeLabel(skill.installedAt)}
                  </span>
                  <button type="button" data-testid="pin-skill" disabled={busy} onClick={() => togglePin(skill)}>
                    {skill.pinned ? "Unpin" : "Pin"}
                  </button>
                  <button
                    type="button"
                    className="danger"
                    data-testid="remove-skill"
                    disabled={busy}
                    onClick={() => remove(skill.name)}
                  >
                    Remove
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
