/**
 * What a form holds while the Operator types, and how it becomes a request.
 *
 * The launch form and the Project form edit the same things — Slot bindings,
 * tree limits, a token budget, lists of addresses — so both convert them here.
 * Nothing in this file touches the browser: it is tested on its own.
 */
import type {
  CreateProjectRequest,
  Project,
  SessionLimitsRequest,
  SlotBinding,
  UpdateProjectRequest,
  WorkflowInfo,
  WorkflowName,
} from "../../../src/schema.ts";

/** One tree limit as typed: empty text is "the daemon's default". */
export interface LimitDraft {
  text: string;
  unlimited: boolean;
}

export type LimitKey = keyof SessionLimitsRequest;
export type LimitsDraft = Record<LimitKey, LimitDraft>;

/** The tree limits, in the order the forms list them. `id` is the suffix of the control's id. */
export const LIMIT_FIELDS: ReadonlyArray<{ key: LimitKey; id: string; label: string; max: number; default: string }> = [
  { key: "maxDepth", id: "max-depth", label: "Max Subagent depth", max: 32, default: "6" },
  { key: "maxConcurrentActiveAgents", id: "max-active", label: "Max concurrent active Agents", max: 1000, default: "16" },
  { key: "maxTotalSpawned", id: "max-total", label: "Max Subagents spawned in total", max: 100_000, default: "unlimited" },
  { key: "maxReviewRejections", id: "max-review", label: "Max review rejections per run", max: 1000, default: "unlimited" },
];

export function limitsDraftOf(limits: SessionLimitsRequest): LimitsDraft {
  const one = (key: LimitKey): LimitDraft => {
    const value = limits[key];
    return { text: value === null || value === undefined ? "" : String(value), unlimited: value === null };
  };
  return {
    maxDepth: one("maxDepth"),
    maxConcurrentActiveAgents: one("maxConcurrentActiveAgents"),
    maxTotalSpawned: one("maxTotalSpawned"),
    maxReviewRejections: one("maxReviewRejections"),
  };
}

/** The limits to send: a field left empty is left out, "unlimited" is `null`. Throws on a bad number. */
export function limitsOf(draft: LimitsDraft): SessionLimitsRequest {
  const limits: SessionLimitsRequest = {};
  for (const field of LIMIT_FIELDS) {
    const { text, unlimited } = draft[field.key];
    if (unlimited) {
      limits[field.key] = null;
      continue;
    }
    if (text.trim() === "") continue;
    const value = Number(text);
    if (!Number.isInteger(value) || value < 1) {
      throw new Error(`The ${lowerFirst(field.label)} must be a whole number of at least 1, or unlimited.`);
    }
    limits[field.key] = value;
  }
  return limits;
}

/** The token budget to send: `null` — no budget — when the field is empty. Throws on a bad number. */
export function tokenBudgetOf(text: string): number | null {
  if (text.trim() === "") return null;
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error("The token budget must be a whole number of at least 1 token, or empty for none.");
  }
  return value;
}

/** One entry per line (or comma), trimmed, without the empty ones. */
export function linesOf(text: string): string[] {
  return text
    .split(/[\n,]/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/** One Slot's binding as the forms edit it; an empty field leaves the choice to the defaults. */
export interface SlotDraft {
  definition: string;
  model: string;
  environment: string;
  skills: string[];
  compactionStrategy: string;
  compactionModel: string;
  /** The strategy's option values as typed, by option name. */
  compactionOptions: Record<string, string>;
}

export type SlotDrafts = Record<string, SlotDraft>;

export const EMPTY_SLOT: SlotDraft = {
  definition: "",
  model: "",
  environment: "",
  skills: [],
  compactionStrategy: "",
  compactionModel: "",
  compactionOptions: {},
};

export function slotDraftOf(binding: SlotBinding): SlotDraft {
  return {
    definition: binding.definition,
    model: binding.model ?? "",
    environment: binding.environment ?? "",
    skills: [...(binding.skills ?? [])],
    compactionStrategy: binding.compaction?.strategy ?? "",
    compactionModel: binding.compaction?.model ?? "",
    compactionOptions: Object.fromEntries(
      Object.entries(binding.compaction?.options ?? {}).map(([name, value]) => [name, String(value)]),
    ),
  };
}

export function slotDraftsOf(bindings: Record<string, SlotBinding>): SlotDrafts {
  return Object.fromEntries(Object.entries(bindings).map(([slot, binding]) => [slot, slotDraftOf(binding)]));
}

/**
 * The binding a Slot's draft stands for, or null when it names no Agent
 * definition. `stored` is the binding the draft was made from: a draft nobody
 * changed gives back exactly that, so an empty skills override (which is not
 * the same as none) survives.
 */
export function slotBindingOf(draft: SlotDraft, stored?: SlotBinding): SlotBinding | null {
  if (draft.definition === "") return null;
  if (stored !== undefined && same(draft, slotDraftOf(stored))) return stored;
  const options: Record<string, number> = {};
  for (const [name, text] of Object.entries(draft.compactionOptions)) {
    if (text.trim() === "") continue;
    const value = Number(text);
    if (!Number.isInteger(value)) {
      throw new Error(`The ${name} compaction option must be a whole number, or empty for the default.`);
    }
    options[name] = value;
  }
  const compaction = {
    ...(draft.compactionStrategy.trim() === "" ? {} : { strategy: draft.compactionStrategy.trim() }),
    ...(draft.compactionModel.trim() === "" ? {} : { model: draft.compactionModel.trim() }),
    ...(Object.keys(options).length === 0 ? {} : { options }),
  };
  const keepsEmptySkills = stored?.skills !== undefined && stored.skills.length === 0 && draft.skills.length === 0;
  return {
    definition: draft.definition,
    ...(draft.model.trim() === "" ? {} : { model: draft.model.trim() }),
    ...(draft.environment === "" ? {} : { environment: draft.environment }),
    ...(draft.skills.length === 0 && !keepsEmptySkills ? {} : { skills: draft.skills }),
    ...(Object.keys(compaction).length === 0 ? {} : { compaction }),
  } as SlotBinding;
}

/** The bindings of `workflow`'s Slots (every drafted Slot when the Workflow is not known). */
export function bindingsOf(
  drafts: SlotDrafts,
  workflow: WorkflowInfo | null,
  stored: Record<string, SlotBinding> = {},
): Record<string, SlotBinding> {
  const slots = workflow === null ? Object.keys(drafts) : workflow.slots.map((slot) => slot.id);
  const bindings: Record<string, SlotBinding> = {};
  for (const slot of slots) {
    const draft = drafts[slot];
    if (draft === undefined) continue;
    const binding = slotBindingOf(draft, stored[slot]);
    if (binding !== null) bindings[slot] = binding;
    else if (!same(draft, EMPTY_SLOT)) {
      throw new Error(`Choose an Agent definition for the ${slot} Slot, or clear everything else set for it.`);
    }
  }
  return bindings;
}

/** The options `workflow` declares, out of those set in the form. */
export function optionsOf(options: Record<string, boolean>, workflow: WorkflowInfo | null): Record<string, boolean> {
  if (workflow === null) return { ...options };
  const declared = new Set(workflow.options.map((option) => option.name));
  return Object.fromEntries(Object.entries(options).filter(([name]) => declared.has(name)));
}

/** Everything a Project holds, as its form edits it. */
export interface ProjectDraft {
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
  replyToMentions: boolean;
  slots: SlotDrafts;
  options: Record<string, boolean>;
  limits: LimitsDraft;
  tokenBudget: string;
}

export const EMPTY_PROJECT_DRAFT: ProjectDraft = {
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
  options: {},
  limits: limitsDraftOf({}),
  tokenBudget: "",
};

export function projectDraftOf(project: Project): ProjectDraft {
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
    slots: slotDraftsOf(project.bindings),
    options: { ...project.options },
    limits: limitsDraftOf(project.limits),
    tokenBudget: project.tokenBudget === null ? "" : String(project.tokenBudget),
  };
}

/** The whole Project a draft stands for; a cleared field is an explicit `null` (or an empty list). */
export function projectRequestOf(
  draft: ProjectDraft,
  workflow: WorkflowInfo | null,
  stored?: Project,
): CreateProjectRequest {
  const orNull = (text: string): string | null => (text.trim() === "" ? null : text.trim());
  return {
    ...(draft.name.trim() === "" ? {} : { name: draft.name.trim() }),
    repo: { url: draft.repoUrl.trim(), branch: orNull(draft.repoBranch) },
    environment: orNull(draft.environment),
    workflow: orNull(draft.workflow) as WorkflowName | null,
    model: orNull(draft.model),
    identity: orNull(draft.identity),
    skills: draft.skills,
    secrets: draft.secrets,
    recipients: linesOf(draft.recipients),
    allowlist: linesOf(draft.allowlist),
    replyToMentions: draft.replyToMentions,
    bindings: bindingsOf(draft.slots, workflow, stored?.bindings),
    options: optionsOf(draft.options, workflow),
    limits: limitsOf(draft.limits),
    tokenBudget: tokenBudgetOf(draft.tokenBudget),
  };
}

/**
 * What saving an edited Project sends: only the fields whose value differs from
 * the stored Project's, so whatever the form does not show cannot be lost.
 */
export function projectChangesOf(
  project: Project,
  draft: ProjectDraft,
  workflow: WorkflowInfo | null,
): UpdateProjectRequest {
  const wanted = projectRequestOf(draft, workflow, project);
  const changes: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(wanted)) {
    if (!same(value, project[key as keyof Project])) changes[key] = value;
  }
  return changes as UpdateProjectRequest;
}

/** Whether two JSON values are equal; the order of an object's keys does not matter. */
export function same(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null) return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => key in b && same(a[key], b[key]));
}

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}
