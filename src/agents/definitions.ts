/**
 * Agent definitions (ticket 18): a Markdown file per definition under
 * `<data dir>/agent-definitions/<id>.md`, editable by the Operator (through
 * the API and the Dashboard, or by hand — the files are plain text).
 *
 * **File format.** YAML frontmatter between `---` lines, then the Agent's
 * system prompt as the Markdown body:
 *
 * ```markdown
 * ---
 * name: Rust Reviewer
 * role: reviewer
 * skills:
 *   - rust-guidelines
 * allowedTools:
 *   - bash
 *   - read_file
 * model: faux/m1
 * environment: rust
 * ---
 *
 * You are the reviewer Agent ...
 * ```
 *
 * `name` and `role` are required; `skills`, `allowedTools`, `model` and
 * `environment` are optional (`allowedTools` omitted means every generic
 * tool; an explicit empty list means no generic tool — the Workflow's control
 * tools are always added by the engine). The parser is a small strict
 * frontmatter reader: scalars, flow lists (`[a, b]`) and block lists
 * (`- item`), no nested structures or anchors. A malformed file is **not**
 * fatal: `list()` reports it as a problem (with the file and line) and every
 * other definition keeps working, and binding or reading it is a clear
 * `400 invalid_agent_definition`.
 *
 * **Seeding.** The bundled definitions are written when their file is
 * missing, on every start. An existing file is replaced only when it still is
 * what an earlier version seeded, byte for byte (`superseded.ts`): a file the
 * Operator edited is never overwritten. A bundled definition can be edited in place and reset
 * to the bundled text (`POST /api/agent-definitions/{id}/reset`); it cannot be
 * deleted (`409 bundled_definition`), while a custom definition can.
 *
 * **Ids.** A definition's id is its file name: one safe path segment
 * (`[a-z0-9][a-z0-9-]{0,63}`, no `..`). Custom definitions get the id they ask
 * for, or one derived from their name.
 */
import fs from "node:fs";
import path from "node:path";

import { FactoryError, notFound } from "../errors.ts";
import {
  AGENT_GENERIC_TOOLS,
  type AgentDefinition,
  type AgentDefinitionListResponse,
  type AgentDefinitionProblem,
  type AgentRole,
  type CreateAgentDefinitionRequest,
  type UpdateAgentDefinitionRequest,
  REASONING_LEVELS,
  type ReasoningLevel,
} from "../schema.ts";
import { isValidSkillName } from "../skills/skill-files.ts";
import { BUNDLED_AGENT_DEFINITIONS, type BundledAgentDefinition } from "./bundled.ts";
import { isSupersededBundledText } from "./superseded.ts";

/** The directory, under the data directory, that holds the definition files. */
export const AGENT_DEFINITIONS_DIR = "agent-definitions";
/** Longest accepted definition name. */
export const MAX_AGENT_DEFINITION_NAME_LENGTH = 120;
/** Longest accepted definition body (the Markdown system prompt). */
export const MAX_AGENT_DEFINITION_BODY_LENGTH = 200_000;
/** A definition id: one safe path segment, the file's name without `.md`. */
export const AGENT_DEFINITION_ID_PATTERN = /^(?!.*\.\.)[a-z0-9][a-z0-9-]{0,63}$/;
const ENVIRONMENT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;

/** Every Role a definition may declare. */
export const AGENT_ROLE_NAMES: readonly AgentRole[] = ["worker", "reviewer", "orchestrator", "planner"];

/** Where one definition's file lives: `<home>/agent-definitions/<id>.md`. */
export function agentDefinitionFile(home: string, id: string): string {
  return path.join(path.resolve(home), AGENT_DEFINITIONS_DIR, `${id}.md`);
}

/** The directory that holds the definition files. */
export function agentDefinitionsRoot(home: string): string {
  return path.join(path.resolve(home), AGENT_DEFINITIONS_DIR);
}

/** True when `id` is a usable Agent definition id. */
export function isValidAgentDefinitionId(id: unknown): id is string {
  return typeof id === "string" && AGENT_DEFINITION_ID_PATTERN.test(id);
}

/** The error prefix every definition problem carries: the file relative to the data directory. */
function fileLabel(id: string): string {
  return `${AGENT_DEFINITIONS_DIR}/${id}.md`;
}

/** A definition file that cannot be read or parsed, with where. */
function invalidDefinition(id: string, detail: string): FactoryError {
  return new FactoryError(400, "invalid_agent_definition", `${fileLabel(id)}: ${detail}`);
}

/**
 * How much the model of each Role reasons unless its definition or binding says
 * otherwise. Planning and reviewing are short and decide what everything else
 * costs; a worker makes hundreds of requests that mostly run tools.
 */
export const DEFAULT_REASONING: Readonly<Record<AgentRole, ReasoningLevel>> = {
  planner: "high",
  reviewer: "high",
  orchestrator: "off",
  worker: "off",
};

/** What a parsed definition file holds, before the service adds timestamps and the bundled flag. */
export interface ParsedAgentDefinition {
  id: string;
  name: string;
  role: AgentRole;
  skills: string[];
  allowedTools: string[];
  model: string | null;
  environment: string | null;
  /** How much its model reasons; null for the Role's default. */
  reasoning: ReasoningLevel | null;
  body: string;
}

const KNOWN_KEYS = ["name", "role", "skills", "allowedTools", "model", "environment", "reasoning"] as const;
type FrontmatterKey = (typeof KNOWN_KEYS)[number];

/** One frontmatter value as the strict parser reads it. */
type FrontmatterValue = string | string[];

/** Strip matching single or double quotes from a scalar. */
function unquote(raw: string): string {
  const text = raw.trim();
  if (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
    return text.slice(1, -1);
  }
  return text;
}

/** Parse a flow list `[a, b]`; returns null when the text is not one. */
function parseFlowList(raw: string): string[] | null {
  const text = raw.trim();
  if (!text.startsWith("[") || !text.endsWith("]")) return null;
  const inner = text.slice(1, -1).trim();
  if (inner === "") return [];
  const items: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (const char of inner) {
    if (quote !== null) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === ",") {
      items.push(unquote(current));
      current = "";
      continue;
    }
    current += char;
  }
  if (quote !== null) return null;
  items.push(unquote(current));
  if (items.some((item) => item === "")) return null;
  return items;
}

/**
 * Parse one Agent definition file. Throws an `AgentDefinitionError`-like
 * `{ line, message }` through the callback on a malformed file: the parser
 * reports the line so the API and Dashboard can say where.
 */
export function parseAgentDefinitionText(
  id: string,
  text: string,
  where: (detail: string) => Error = (detail) => invalidDefinition(id, detail),
): ParsedAgentDefinition {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if ((lines[0] ?? "").trim() !== "---") {
    throw where(`line 1: a definition file must start with YAML frontmatter (a --- line)`);
  }
  let end = -1;
  for (let index = 1; index < lines.length; index += 1) {
    const trimmed = (lines[index] ?? "").trim();
    if (trimmed === "---" || trimmed === "...") {
      end = index;
      break;
    }
  }
  if (end < 0) {
    throw where(`line 1: the frontmatter is unterminated (no closing --- line)`);
  }
  const fields = new Map<FrontmatterKey, { value: FrontmatterValue; line: number }>();
  let index = 1;
  while (index < end) {
    const lineNumber = index + 1;
    const raw = lines[index] ?? "";
    index += 1;
    if (raw.trim() === "" || raw.trimStart().startsWith("#")) continue;
    if (/^\s/.test(raw)) {
      throw where(`line ${lineNumber}: unexpected indented line (not under a key that takes a list)`);
    }
    const match = /^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(raw);
    if (match === null) {
      throw where(`line ${lineNumber}: expected \`key: value\` (got ${JSON.stringify(raw.trim())})`);
    }
    const key = match[1] as string;
    if (!(KNOWN_KEYS as readonly string[]).includes(key)) {
      throw where(`line ${lineNumber}: unknown key ${JSON.stringify(key)} (known keys: ${KNOWN_KEYS.join(", ")})`);
    }
    if (fields.has(key as FrontmatterKey)) {
      throw where(`line ${lineNumber}: duplicate key ${JSON.stringify(key)}`);
    }
    const rest = (match[2] ?? "").trim();
    if (rest === "") {
      // A block list follows: `- item` lines indented under the key.
      const items: string[] = [];
      let sawItem = false;
      while (index < end) {
        const nextRaw = lines[index] ?? "";
        if (nextRaw.trim() === "") break;
        if (!/^\s+-\s+/.test(nextRaw)) break;
        sawItem = true;
        items.push(unquote(nextRaw.replace(/^\s+-\s+/, "")));
        index += 1;
      }
      if (!sawItem) {
        throw where(`line ${lineNumber}: ${key} has no value (write a list item on the next line, or \`${key}: []\`)`);
      }
      if (items.some((item) => item === "")) {
        throw where(`line ${lineNumber}: ${key} has an empty list item`);
      }
      fields.set(key as FrontmatterKey, { value: items, line: lineNumber });
      continue;
    }
    const flow = parseFlowList(rest);
    if (flow !== null) {
      fields.set(key as FrontmatterKey, { value: flow, line: lineNumber });
      continue;
    }
    fields.set(key as FrontmatterKey, { value: unquote(rest), line: lineNumber });
  }
  const body = lines
    .slice(end + 1)
    .join("\n")
    .replace(/^\n/, "")
    .trimEnd();
  if (body.trim() === "") {
    throw where(`line ${end + 2}: the definition has no body: the Markdown after the frontmatter is the Agent's system prompt`);
  }
  if (body.length > MAX_AGENT_DEFINITION_BODY_LENGTH) {
    throw where(`line ${end + 2}: the definition body is ${body.length} characters; the cap is ${MAX_AGENT_DEFINITION_BODY_LENGTH}`);
  }

  const scalar = (key: FrontmatterKey): { value: string; line: number } | null => {
    const entry = fields.get(key);
    if (entry === undefined) return null;
    if (Array.isArray(entry.value)) {
      throw where(`line ${entry.line}: ${key} takes one value, not a list`);
    }
    return { value: entry.value, line: entry.line };
  };
  const list = (key: FrontmatterKey): { value: string[]; line: number } | null => {
    const entry = fields.get(key);
    if (entry === undefined) return null;
    if (!Array.isArray(entry.value)) {
      throw where(`line ${entry.line}: ${key} takes a list (for example [a, b] or \`- item\` lines)`);
    }
    return { value: entry.value, line: entry.line };
  };

  const nameEntry = scalar("name");
  if (nameEntry === null) throw where(`line 1: the frontmatter has no name`);
  const name = nameEntry.value.trim();
  if (name === "") throw where(`line ${nameEntry.line}: name is empty`);
  if (name.length > MAX_AGENT_DEFINITION_NAME_LENGTH) {
    throw where(`line ${nameEntry.line}: name is ${name.length} characters; the cap is ${MAX_AGENT_DEFINITION_NAME_LENGTH}`);
  }

  const roleEntry = scalar("role");
  if (roleEntry === null) throw where(`line 1: the frontmatter has no role`);
  const role = roleEntry.value.trim();
  if (!(AGENT_ROLE_NAMES as readonly string[]).includes(role)) {
    throw where(
      `line ${roleEntry.line}: unknown role ${JSON.stringify(role)} (a Role is one of ${AGENT_ROLE_NAMES.join(", ")})`,
    );
  }

  const skillsEntry = list("skills");
  const skills: string[] = [];
  for (const item of skillsEntry?.value ?? []) {
    if (!isValidSkillName(item)) {
      throw where(`line ${skillsEntry?.line ?? 1}: ${JSON.stringify(item)} is not a safe skill name`);
    }
    if (!skills.includes(item)) skills.push(item);
  }

  const toolsEntry = list("allowedTools");
  let allowedTools: string[];
  if (toolsEntry === null) {
    allowedTools = [...AGENT_GENERIC_TOOLS];
  } else {
    allowedTools = [];
    for (const item of toolsEntry.value) {
      if (!(AGENT_GENERIC_TOOLS as readonly string[]).includes(item)) {
        throw where(
          `line ${toolsEntry.line}: unknown tool ${JSON.stringify(item)} (allowedTools lists generic tools: ${AGENT_GENERIC_TOOLS.join(", ")})`,
        );
      }
      if (!allowedTools.includes(item)) allowedTools.push(item);
    }
  }

  const modelEntry = scalar("model");
  let model: string | null = null;
  if (modelEntry !== null) {
    const value = modelEntry.value.trim();
    if (value !== "") {
      if (!MODEL_PATTERN.test(value)) {
        throw where(`line ${modelEntry.line}: ${JSON.stringify(value)} is not a model string (expected \`<provider>/<model>\`)`);
      }
      model = value;
    }
  }

  const environmentEntry = scalar("environment");
  let environment: string | null = null;
  if (environmentEntry !== null) {
    const value = environmentEntry.value.trim();
    if (value !== "") {
      if (!ENVIRONMENT_ID_PATTERN.test(value)) {
        throw where(`line ${environmentEntry.line}: ${JSON.stringify(value)} is not an Environment id`);
      }
      environment = value;
    }
  }

  const reasoningEntry = scalar("reasoning");
  let reasoning: ReasoningLevel | null = null;
  if (reasoningEntry !== null && reasoningEntry.value.trim() !== "") {
    const value = reasoningEntry.value.trim();
    if (!(REASONING_LEVELS as readonly string[]).includes(value)) {
      throw where(`line ${reasoningEntry.line}: ${JSON.stringify(value)} is not one of ${REASONING_LEVELS.join(", ")}`);
    }
    reasoning = value as ReasoningLevel;
  }

  return { id, name, role: role as AgentRole, skills, allowedTools, model, environment, reasoning, body };
}

/** Render a definition file: canonical frontmatter, a blank line, the body. */
export function renderAgentDefinitionText(definition: {
  name: string;
  role: AgentRole;
  skills: readonly string[];
  allowedTools: readonly string[];
  model: string | null;
  environment: string | null;
  reasoning?: ReasoningLevel | null;
  body: string;
}): string {
  const lines: string[] = ["---", `name: ${definition.name}`, `role: ${definition.role}`];
  if (definition.skills.length === 0) {
    lines.push("skills: []");
  } else {
    lines.push("skills:");
    for (const skill of definition.skills) lines.push(`  - ${skill}`);
  }
  if (definition.allowedTools.length === 0) {
    lines.push("allowedTools: []");
  } else {
    lines.push("allowedTools:");
    for (const tool of definition.allowedTools) lines.push(`  - ${tool}`);
  }
  if (definition.model !== null) lines.push(`model: ${definition.model}`);
  if (definition.environment !== null) lines.push(`environment: ${definition.environment}`);
  if (definition.reasoning !== undefined && definition.reasoning !== null) {
    lines.push(`reasoning: ${definition.reasoning}`);
  }
  lines.push("---", "", definition.body.trim(), "");
  return lines.join("\n");
}

/** A file's text, or empty when it cannot be read: the listing reports that problem. */
function readTextOrEmpty(file: string): string {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

/** Options for `AgentDefinitionService`. */
export interface AgentDefinitionServiceOptions {
  /** Data directory. */
  home: string;
  log?: (line: string) => void;
  /** The bundled definitions; the shipped five by default. */
  bundled?: readonly BundledAgentDefinition[];
}

/** What a `PUT` or `POST` to a definition carries, validated by the service too. */
export type AgentDefinitionFields = Omit<CreateAgentDefinitionRequest, "id"> | UpdateAgentDefinitionRequest;

/**
 * The Agent definitions of one data directory: seeded from the bundled set,
 * read and written as files, listed with their problems.
 */
export class AgentDefinitionService {
  readonly root: string;
  #log: (line: string) => void;
  #bundled: readonly BundledAgentDefinition[];
  #bundledById: Map<string, BundledAgentDefinition>;

  constructor(options: AgentDefinitionServiceOptions) {
    this.root = agentDefinitionsRoot(options.home);
    this.#log = options.log ?? (() => {});
    this.#bundled = options.bundled ?? BUNDLED_AGENT_DEFINITIONS;
    this.#bundledById = new Map(this.#bundled.map((entry) => [entry.id, entry]));
    this.seedBundled();
  }

  /**
   * Write every bundled definition whose file is missing, and bring a file
   * that still is an earlier version's bundled text, byte for byte, to today's.
   * Any other existing file is left exactly as it is (edited by the Operator,
   * or malformed — a problem the listing reports). Idempotent. Returns the ids
   * seeded or upgraded this time.
   */
  seedBundled(): string[] {
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const seeded: string[] = [];
    const upgraded: string[] = [];
    for (const entry of this.#bundled) {
      const file = agentDefinitionFile(path.dirname(this.root), entry.id);
      if (!fs.existsSync(file)) {
        fs.writeFileSync(file, renderAgentDefinitionText(entry), { mode: 0o600 });
        seeded.push(entry.id);
      } else if (isSupersededBundledText(entry.id, readTextOrEmpty(file))) {
        this.#writeFile(file, renderAgentDefinitionText(entry));
        upgraded.push(entry.id);
      }
    }
    if (seeded.length > 0) this.#log(`agent definitions: seeded the bundled definitions ${seeded.join(", ")}`);
    if (upgraded.length > 0) {
      this.#log(`agent definitions: upgraded the unedited bundled definitions ${upgraded.join(", ")}`);
    }
    return [...seeded, ...upgraded];
  }

  /** True when `id` names a bundled definition. */
  isBundled(id: string): boolean {
    return this.#bundledById.has(id);
  }

  /** Every definition, bundled ones first (in bundled order) then custom by id, with any unreadable files. */
  list(): AgentDefinitionListResponse {
    const definitions: AgentDefinition[] = [];
    const problems: AgentDefinitionProblem[] = [];
    let names: string[];
    try {
      names = fs.readdirSync(this.root);
    } catch {
      names = [];
    }
    const seen = new Set<string>();
    const read = (id: string): void => {
      if (seen.has(id)) return;
      seen.add(id);
      try {
        definitions.push(this.#read(id));
      } catch (error) {
        if (error instanceof FactoryError) problems.push({ file: fileLabel(id), message: error.message });
        else throw error;
      }
    };
    for (const entry of this.#bundled) {
      if (fs.existsSync(agentDefinitionFile(path.dirname(this.root), entry.id))) read(entry.id);
    }
    const custom = names
      .filter((name) => name.endsWith(".md"))
      .map((name) => name.slice(0, -3))
      .filter((id) => !this.#bundledById.has(id))
      .sort();
    for (const id of custom) {
      if (!isValidAgentDefinitionId(id)) {
        problems.push({
          file: `${AGENT_DEFINITIONS_DIR}/${id}.md`,
          message: `${AGENT_DEFINITIONS_DIR}/${id}.md: the file name is not a valid definition id (a id is [a-z0-9][a-z0-9-], at most 64 characters)`,
        });
        continue;
      }
      read(id);
    }
    return { definitions, problems };
  }

  /** One definition, or null when there is no such file. A malformed file is `400 invalid_agent_definition`. */
  get(id: string): AgentDefinition | null {
    if (!isValidAgentDefinitionId(id)) return null;
    if (!fs.existsSync(agentDefinitionFile(path.dirname(this.root), id))) return null;
    return this.#read(id);
  }

  /** One definition; a missing one is `404 not_found`. */
  require(id: string): AgentDefinition {
    const definition = this.get(id);
    if (definition === null) throw notFound(`no Agent definition ${JSON.stringify(id)}`);
    return definition;
  }

  /**
   * The definition a launch binds: a missing one is `400 unknown_agent_definition`,
   * a malformed file is `400 invalid_agent_definition` (with the file and line).
   */
  resolveForLaunch(id: string): AgentDefinition {
    if (!isValidAgentDefinitionId(id)) {
      throw new FactoryError(
        400,
        "unknown_agent_definition",
        `there is no Agent definition ${JSON.stringify(id)}: an id is [a-z0-9][a-z0-9-], at most 64 characters`,
      );
    }
    const file = agentDefinitionFile(path.dirname(this.root), id);
    if (!fs.existsSync(file)) {
      throw new FactoryError(
        400,
        "unknown_agent_definition",
        `there is no Agent definition ${JSON.stringify(id)}; GET /api/agent-definitions lists them`,
      );
    }
    return this.#read(id);
  }

  /** Create a custom definition. A taken id is `409 already_exists`. */
  create(input: CreateAgentDefinitionRequest): AgentDefinition {
    const fields = this.#validateFields(input);
    let id: string;
    if (input.id !== undefined) {
      if (!isValidAgentDefinitionId(input.id)) {
        throw new FactoryError(400, "invalid_request", `invalid Agent definition id ${JSON.stringify(input.id)}`);
      }
      id = input.id;
      if (fs.existsSync(agentDefinitionFile(path.dirname(this.root), id))) {
        throw new FactoryError(409, "already_exists", `an Agent definition ${JSON.stringify(id)} already exists`);
      }
    } else {
      id = this.#freeId(input.name);
    }
    this.#write(id, fields, "created");
    return this.require(id);
  }

  /**
   * Replace a definition's fields (a bundled one included). A missing id is
   * `404 not_found`; a malformed file can be replaced (that is how the
   * Dashboard repairs one).
   */
  update(id: string, input: UpdateAgentDefinitionRequest): AgentDefinition {
    this.#requireFile(id);
    const fields = this.#validateFields(input);
    this.#write(id, fields, "updated");
    return this.require(id);
  }

  /** Delete a custom definition. A bundled one is `409 bundled_definition`; a missing one `404 not_found`. */
  delete(id: string): void {
    this.#requireFile(id);
    if (this.isBundled(id)) {
      throw new FactoryError(
        409,
        "bundled_definition",
        `the Agent definition ${JSON.stringify(id)} is bundled, so it cannot be deleted; edit it, or reset it to the bundled text`,
      );
    }
    fs.rmSync(agentDefinitionFile(path.dirname(this.root), id), { force: true });
    this.#log(`agent definitions: deleted ${id}`);
  }

  /** Restore a bundled definition's file to the bundled text. A custom one is `400 not_bundled`. */
  reset(id: string): AgentDefinition {
    this.#requireFile(id);
    const bundled = this.#bundledById.get(id);
    if (bundled === undefined) {
      throw new FactoryError(400, "not_bundled", `the Agent definition ${JSON.stringify(id)} is not a bundled definition`);
    }
    fs.writeFileSync(agentDefinitionFile(path.dirname(this.root), id), renderAgentDefinitionText(bundled), {
      mode: 0o600,
    });
    this.#log(`agent definitions: reset the bundled definition ${id}`);
    return this.require(id);
  }

  /** The file of one definition must exist: a missing id is `404 not_found`. */
  #requireFile(id: string): void {
    if (!isValidAgentDefinitionId(id) || !fs.existsSync(agentDefinitionFile(path.dirname(this.root), id))) {
      throw notFound(`no Agent definition ${JSON.stringify(id)}`);
    }
  }

  /** Validate the editable fields of a create or update request. */
  #validateFields(input: AgentDefinitionFields): ParsedAgentDefinition {
    const name = input.name.trim();
    if (name === "") throw new FactoryError(400, "invalid_request", "an Agent definition needs a name");
    if (name.length > MAX_AGENT_DEFINITION_NAME_LENGTH) {
      throw new FactoryError(400, "invalid_request", `the definition name is too long (at most ${MAX_AGENT_DEFINITION_NAME_LENGTH} characters)`);
    }
    if (!(AGENT_ROLE_NAMES as readonly string[]).includes(input.role)) {
      throw new FactoryError(400, "invalid_request", `unknown Role ${JSON.stringify(input.role)}`);
    }
    const skills: string[] = [];
    for (const skill of input.skills ?? []) {
      if (!isValidSkillName(skill)) {
        throw new FactoryError(400, "invalid_request", `invalid skill name ${JSON.stringify(skill)}`);
      }
      if (!skills.includes(skill)) skills.push(skill);
    }
    let allowedTools: string[];
    if (input.allowedTools === undefined) {
      allowedTools = [...AGENT_GENERIC_TOOLS];
    } else {
      allowedTools = [];
      for (const tool of input.allowedTools) {
        if (!(AGENT_GENERIC_TOOLS as readonly string[]).includes(tool)) {
          throw new FactoryError(400, "invalid_request", `unknown tool ${JSON.stringify(tool)}: allowedTools lists generic tools (${AGENT_GENERIC_TOOLS.join(", ")})`);
        }
        if (!allowedTools.includes(tool)) allowedTools.push(tool);
      }
    }
    const modelRaw = input.model ?? null;
    let model: string | null = null;
    if (modelRaw !== null && modelRaw.trim() !== "") {
      if (!MODEL_PATTERN.test(modelRaw.trim())) {
        throw new FactoryError(400, "invalid_request", `${JSON.stringify(modelRaw)} is not a model string (expected \`<provider>/<model>\`)`);
      }
      model = modelRaw.trim();
    }
    const envRaw = input.environment ?? null;
    let environment: string | null = null;
    if (envRaw !== null && envRaw.trim() !== "") {
      if (!ENVIRONMENT_ID_PATTERN.test(envRaw.trim())) {
        throw new FactoryError(400, "invalid_request", `${JSON.stringify(envRaw)} is not an Environment id`);
      }
      environment = envRaw.trim();
    }
    const body = input.body.replace(/\r\n?/g, "\n").trim();
    if (body === "") throw new FactoryError(400, "invalid_request", "an Agent definition needs a body (its system prompt)");
    if (body.length > MAX_AGENT_DEFINITION_BODY_LENGTH) {
      throw new FactoryError(400, "invalid_request", `the definition body is too long (at most ${MAX_AGENT_DEFINITION_BODY_LENGTH} characters)`);
    }
    const reasoning = input.reasoning ?? null;
    if (reasoning !== null && !REASONING_LEVELS.includes(reasoning)) {
      throw new FactoryError(400, "invalid_request", `reasoning must be one of ${REASONING_LEVELS.join(", ")}`);
    }
    return { id: "", name, role: input.role, skills, allowedTools, model, environment, reasoning, body };
  }

  #write(id: string, fields: ParsedAgentDefinition, verb: string): void {
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    this.#writeFile(agentDefinitionFile(path.dirname(this.root), id), renderAgentDefinitionText(fields));
    this.#log(`agent definitions: ${verb} ${id}`);
  }

  #writeFile(file: string, text: string): void {
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  #freeId(name: string): string {
    const base =
      name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 48) || "agent";
    let id = base;
    let suffix = 1;
    while (fs.existsSync(agentDefinitionFile(path.dirname(this.root), id))) {
      suffix += 1;
      id = `${base}-${suffix}`;
    }
    return id;
  }

  /** Read and parse one definition file, adding the fields the API reports. */
  #read(id: string): AgentDefinition {
    const file = agentDefinitionFile(path.dirname(this.root), id);
    let text: string;
    let stats: fs.Stats;
    try {
      text = fs.readFileSync(file, "utf8");
      stats = fs.statSync(file);
    } catch (error) {
      throw invalidDefinition(id, `the file could not be read: ${error instanceof Error ? error.message : String(error)}`);
    }
    const parsed = parseAgentDefinitionText(id, text);
    const stamp = stats.mtime.toISOString();
    const created = stats.birthtimeMs > 0 ? stats.birthtime.toISOString() : stamp;
    return {
      id,
      name: parsed.name,
      role: parsed.role,
      skills: parsed.skills,
      allowedTools: parsed.allowedTools,
      model: parsed.model,
      environment: parsed.environment,
      reasoning: parsed.reasoning,
      body: parsed.body,
      bundled: this.isBundled(id),
      createdAt: created,
      updatedAt: stamp,
    };
  }
}
