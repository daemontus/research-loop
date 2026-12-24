/**
 * The parts the launch form and the Project form share. `prefix` starts the id
 * of every control (`launch-…`, `project-…`), so both can be on one page.
 */
import type { JSX } from "react";

import type {
  AgentDefinition,
  CompactionStrategyInfo,
  Environment,
  GitIdentity,
  Secret,
  Skill,
  WorkflowInfo,
} from "../api.ts";
import { EMPTY_SLOT, LIMIT_FIELDS, type LimitsDraft, type SlotDraft, type SlotDrafts } from "./draft.ts";

/** What could not be read, one line each: a list that failed to load must not look like an empty one. */
export function Problems({ of }: { of: ReadonlyArray<readonly [what: string, error: string | null]> }): JSX.Element | null {
  const failed = of.filter((entry): entry is readonly [string, string] => entry[1] !== null);
  if (failed.length === 0) return null;
  return (
    <ul className="error problems" role="alert" data-testid="load-problems">
      {failed.map(([what, error]) => (
        <li key={what}>
          {what} could not be read: {error}
        </li>
      ))}
    </ul>
  );
}

/** The Agent definition a Slot is bound to when its draft names none that fits its Role. */
export function definitionFor(
  slot: { id: string; role: string },
  draft: SlotDraft | undefined,
  workflow: WorkflowInfo,
  definitions: readonly AgentDefinition[],
): string {
  const fits = (id: string | undefined): boolean =>
    id !== undefined && definitions.some((entry) => entry.id === id && entry.role === slot.role);
  if (draft !== undefined && fits(draft.definition)) return draft.definition;
  const preferred = workflow.defaultBindings[slot.id];
  if (preferred !== undefined && fits(preferred)) return preferred;
  return definitions.find((entry) => entry.role === slot.role)?.id ?? "";
}

/** One binding per Slot of the Workflow. */
export function SlotFields({
  prefix,
  workflow,
  slots,
  definitions,
  environments,
  skills,
  strategies,
  inheritLabel,
  onChange,
}: {
  prefix: string;
  workflow: WorkflowInfo;
  slots: SlotDrafts;
  definitions: readonly AgentDefinition[];
  environments: readonly Environment[];
  skills: readonly Skill[];
  strategies: readonly CompactionStrategyInfo[];
  /** What a Slot with no definition of its own says; null when the form always chooses one. */
  inheritLabel: string | null;
  onChange: (slotId: string, next: SlotDraft) => void;
}): JSX.Element {
  return (
    <fieldset className="secret-grants" data-testid={`${prefix}-slot-bindings`}>
      <legend>Slot bindings</legend>
      <p className="muted">
        Each Slot requires a Role; only Agent definitions of that Role are offered. A field left empty falls back to
        the definition&apos;s default and then to the Session&apos;s.
      </p>
      {workflow.slots.map((slot) => {
        const draft = slots[slot.id] ?? EMPTY_SLOT;
        const definition = inheritLabel === null ? definitionFor(slot, draft, workflow, definitions) : draft.definition;
        const options = definitions.filter((entry) => entry.role === slot.role);
        const change = (patch: Partial<SlotDraft>): void => onChange(slot.id, { ...draft, definition, ...patch });
        const id = `${prefix}-slot-${slot.id}`;
        const strategy = strategies.find((entry) => entry.name === draft.compactionStrategy);
        const unknown = definition !== "" && !options.some((entry) => entry.id === definition);
        return (
          <div key={slot.id} className="slot-binding" data-testid={id} data-slot={slot.id} data-role={slot.role}>
            <label htmlFor={`${id}-definition`}>
              {slot.name} ({slot.role}) — Agent definition
            </label>
            <select
              id={`${id}-definition`}
              data-testid={`${id}-definition`}
              value={definition}
              onChange={(event) => change({ definition: event.target.value })}
            >
              {inheritLabel !== null ? <option value="">{inheritLabel}</option> : null}
              {inheritLabel === null && options.length === 0 ? <option value="">(no {slot.role} definition)</option> : null}
              {unknown ? <option value={definition}>{definition}</option> : null}
              {options.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.name} ({entry.id})
                </option>
              ))}
            </select>
            <label htmlFor={`${id}-model`}>Model override ({slot.name})</label>
            <input
              id={`${id}-model`}
              data-testid={`${id}-model`}
              autoComplete="off"
              spellCheck={false}
              placeholder="the definition's or the Session's model"
              value={draft.model}
              onChange={(event) => change({ model: event.target.value })}
            />
            <label htmlFor={`${id}-environment`}>Environment override ({slot.name})</label>
            <select
              id={`${id}-environment`}
              data-testid={`${id}-environment`}
              value={draft.environment}
              onChange={(event) => change({ environment: event.target.value })}
            >
              <option value="">(the definition&apos;s or the Session&apos;s Environment)</option>
              <EnvironmentOptions environments={environments} chosen={draft.environment} />
            </select>
            <label htmlFor={`${id}-skills`}>Skills override ({slot.name})</label>
            <select
              id={`${id}-skills`}
              data-testid={`${id}-skills`}
              multiple
              value={draft.skills}
              size={Math.min(4, Math.max(2, skills.length))}
              onChange={(event) => change({ skills: Array.from(event.target.selectedOptions, (option) => option.value) })}
            >
              {skills.map((skill) => (
                <option key={skill.name} value={skill.name}>
                  {skill.name}
                </option>
              ))}
            </select>
            <label htmlFor={`${id}-compaction-strategy`}>Compaction strategy ({slot.name})</label>
            <select
              id={`${id}-compaction-strategy`}
              data-testid={`${id}-compaction-strategy`}
              value={draft.compactionStrategy}
              onChange={(event) => change({ compactionStrategy: event.target.value, compactionOptions: {} })}
            >
              <option value="">(the default: truncation)</option>
              {strategies.map((entry) => (
                <option key={entry.name} value={entry.name}>
                  {entry.name}
                  {entry.requiresModel ? " (needs a compaction model)" : ""}
                </option>
              ))}
            </select>
            <label htmlFor={`${id}-compaction-model`}>Compaction model ({slot.name})</label>
            <input
              id={`${id}-compaction-model`}
              data-testid={`${id}-compaction-model`}
              autoComplete="off"
              spellCheck={false}
              placeholder="a model of any Provider, e.g. faux/m1 (truncation needs none)"
              value={draft.compactionModel}
              onChange={(event) => change({ compactionModel: event.target.value })}
            />
            {(strategy?.options ?? []).map((option) => (
              <div key={option.name} className="compaction-option">
                <label htmlFor={`${id}-compaction-option-${option.name}`}>
                  {option.name} ({slot.name})
                </label>
                <input
                  id={`${id}-compaction-option-${option.name}`}
                  data-testid={`${id}-compaction-option-${option.name}`}
                  type="number"
                  min={option.min}
                  max={option.max}
                  step={1}
                  placeholder={`${option.default} (default, ${option.min}–${option.max})`}
                  value={draft.compactionOptions[option.name] ?? ""}
                  onChange={(event) =>
                    change({ compactionOptions: { ...draft.compactionOptions, [option.name]: event.target.value } })
                  }
                />
                <span className="muted">{option.description}</span>
              </div>
            ))}
          </div>
        );
      })}
    </fieldset>
  );
}

/**
 * The options of an Environment select, saying which one has no image yet. A
 * chosen id that no longer exists stays visible, so it is not swapped silently.
 */
export function EnvironmentOptions({
  environments,
  chosen = "",
}: {
  environments: readonly Environment[];
  chosen?: string;
}): JSX.Element {
  return (
    <>
      {chosen !== "" && !environments.some((entry) => entry.id === chosen) ? (
        <option value={chosen}>{chosen}</option>
      ) : null}
      {environments.map((environment) => (
        <option key={environment.id} value={environment.id}>
          {environment.name} ({environment.id}){environment.built ? "" : " — needs build"}
        </option>
      ))}
    </>
  );
}

/** The options the chosen Workflow declares; one the Operator has not touched shows the Workflow's default. */
export function OptionFields({
  prefix,
  workflow,
  options,
  onChange,
}: {
  prefix: string;
  workflow: WorkflowInfo;
  options: Record<string, boolean>;
  onChange: (next: Record<string, boolean>) => void;
}): JSX.Element | null {
  if (workflow.options.length === 0) return null;
  return (
    <fieldset className="secret-grants" data-testid={`${prefix}-options`}>
      <legend>Workflow options</legend>
      {workflow.options.map((option) => (
        <label key={option.name} className="secret-grant">
          <input
            type="checkbox"
            data-testid={`${prefix}-option-${option.name}`}
            checked={options[option.name] ?? option.default}
            onChange={(event) => onChange({ ...options, [option.name]: event.target.checked })}
          />
          <code>{option.name}</code> <span className="muted">— {option.description}</span>
        </label>
      ))}
    </fieldset>
  );
}

/** The tree limits and the token budget. */
export function LimitsFields({
  prefix,
  limits,
  tokenBudget,
  onLimits,
  onTokenBudget,
}: {
  prefix: string;
  limits: LimitsDraft;
  tokenBudget: string;
  onLimits: (next: LimitsDraft) => void;
  onTokenBudget: (text: string) => void;
}): JSX.Element {
  return (
    <>
      <p className="muted" data-testid={`${prefix}-advanced-hint`}>
        Leave a limit empty for the daemon&apos;s default, or tick unlimited to remove it entirely.
      </p>
      {LIMIT_FIELDS.map((field) => {
        const draft = limits[field.key];
        const id = `${prefix}-${field.id}`;
        return (
          <div key={field.key} className="limit-row">
            <label htmlFor={id}>{field.label}</label>
            <input
              id={id}
              data-testid={id}
              name={field.key}
              type="number"
              min={1}
              max={field.max}
              placeholder={field.default}
              value={draft.text}
              disabled={draft.unlimited}
              onChange={(event) => onLimits({ ...limits, [field.key]: { ...draft, text: event.target.value } })}
            />
            <label className="limit-unlimited">
              <input
                type="checkbox"
                data-testid={`${id}-unlimited`}
                checked={draft.unlimited}
                onChange={(event) => onLimits({ ...limits, [field.key]: { ...draft, unlimited: event.target.checked } })}
              />
              unlimited
            </label>
          </div>
        );
      })}
      <div className="limit-row">
        <label htmlFor={`${prefix}-token-budget`}>Token budget</label>
        <input
          id={`${prefix}-token-budget`}
          data-testid={`${prefix}-token-budget`}
          name="tokenBudget"
          type="number"
          min={1}
          placeholder="no budget"
          value={tokenBudget}
          onChange={(event) => onTokenBudget(event.target.value)}
        />
        <span className="muted">tokens: the Session is paused and you are asked when it reaches this total</span>
      </div>
    </>
  );
}

/** The Secrets a Session is granted. The token of its Git identity comes with the identity, so it is locked. */
export function SecretFields({
  prefix,
  legend,
  secrets,
  granted,
  identity,
  onChange,
}: {
  prefix: string;
  legend: string;
  secrets: readonly Secret[];
  granted: readonly string[];
  identity: GitIdentity | null;
  onChange: (next: string[]) => void;
}): JSX.Element {
  // A granted name with no stored Secret stays in the list, so it can be unticked.
  const names = [...new Set([...secrets.map((secret) => secret.name), ...granted])];
  const isStored = (name: string): boolean => secrets.some((secret) => secret.name === name);
  return (
    <fieldset className="secret-grants" data-testid={`${prefix}-secrets`}>
      <legend>{legend}</legend>
      {names.length === 0 ? (
        <p className="muted" data-testid={`${prefix}-secrets-empty`}>
          No Secrets stored yet. Add one on the <a href="#/secrets">Secrets page</a> to grant it to a Session.
        </p>
      ) : (
        <>
          <p className="warning" data-testid={`${prefix}-secrets-warning`} role="note">
            <strong>Agents can read every Secret you grant.</strong> A granted Secret is an environment variable in the
            Agents&apos; tool execs: an Agent can print it, copy it into the Sandbox or send it anywhere. Its literal
            value is redacted from tool output, but the Agent can still use it. Grant only what is needed, and prefer a
            key you can rotate and cap.
          </p>
          {names.map((name) => {
            const locked = identity !== null && identity.tokenSecret === name;
            return (
              <label key={name} className="secret-grant">
                <input
                  type="checkbox"
                  data-testid={`${prefix}-secret`}
                  data-secret-name={name}
                  data-locked={locked ? "true" : "false"}
                  name="secrets"
                  value={name}
                  checked={locked || granted.includes(name)}
                  disabled={locked}
                  onChange={(event) =>
                    onChange(
                      event.target.checked
                        ? [...new Set([...granted, name])]
                        : granted.filter((entry) => entry !== name),
                    )
                  }
                />
                <code>{name}</code>
                {isStored(name) ? null : <span className="error"> — no Secret of this name is stored</span>}
                {locked ? <span className="muted"> — always granted: the token of the Git identity {identity.id}</span> : null}
              </label>
            );
          })}
        </>
      )}
    </fieldset>
  );
}

/** The skills installed into `/skills`. */
export function SkillFields({
  prefix,
  skills,
  chosen,
  onChange,
}: {
  prefix: string;
  skills: readonly Skill[];
  chosen: string[];
  onChange: (next: string[]) => void;
}): JSX.Element {
  const missing = chosen.filter((name) => !skills.some((skill) => skill.name === name));
  return (
    <>
      <label htmlFor={`${prefix}-skills`}>Skills installed into /skills (hold Ctrl or Cmd to choose several)</label>
      {skills.length === 0 && missing.length === 0 ? (
        <p className="muted" data-testid={`${prefix}-skills-empty`}>
          No skills in the library yet. Add one on the <a href="#/skills">Skills page</a> to use it here.
        </p>
      ) : (
        <select
          id={`${prefix}-skills`}
          data-testid={`${prefix}-skills`}
          name="skills"
          multiple
          value={chosen}
          size={Math.min(6, Math.max(2, skills.length))}
          onChange={(event) => onChange(Array.from(event.target.selectedOptions, (option) => option.value))}
        >
          {skills.map((skill) => (
            <option key={skill.name} value={skill.name}>
              {skill.name} — {skill.description}
            </option>
          ))}
          {missing.map((name) => (
            <option key={name} value={name}>
              {name} — not in the library
            </option>
          ))}
        </select>
      )}
    </>
  );
}

/** The Git identity a Session acts as. */
export function IdentityField({
  prefix,
  identities,
  value,
  onChange,
}: {
  prefix: string;
  identities: readonly GitIdentity[];
  value: string;
  onChange: (id: string) => void;
}): JSX.Element {
  return (
    <>
      <label htmlFor={`${prefix}-identity`}>Git identity</label>
      <select
        id={`${prefix}-identity`}
        data-testid={`${prefix}-identity`}
        name="identity"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">(no Git identity)</option>
        {identities.map((identity) => (
          <option key={identity.id} value={identity.id}>
            {identity.id} ({identity.login})
          </option>
        ))}
      </select>
    </>
  );
}
