/**
 * R4: the human-facing GitHub setup guide (`docs/v2/github-setup.md`) against
 * the code.
 *
 * A setup guide drifts the moment a route is renamed, a Project field is
 * added, a test id changes or an endpoint moves. This test reads the guide and
 * checks every concrete thing it tells the human to do against the code:
 *
 * - every API route it names is served by a real daemon (and is not a 405 or an
 *   unknown route);
 * - every Dashboard fragment and test id it names exists in `web/src`;
 * - every field of a `Project` and of a `Git identity` is documented in the
 *   guide's field tables, and the guide's JSON examples validate against
 *   `CreateGitIdentityRequest`, `CreateProjectRequest` and
 *   `LaunchSessionRequest`;
 * - every error code in its table exists in the code, and the codes the flows
 *   it describes can return are in the table;
 * - every GitHub REST path and `gh` command it names is one the API client or
 *   the bundled `github` skill (or the planner's recipe) actually makes;
 * - the environment variables and skill files it names exist;
 * - the permission table names the permissions the code needs and says plainly
 *   which ones cannot be verified from the code;
 * - the guide is linked from the README and the smoke-test doc, and the
 *   glossary check scans it.
 *
 * Nothing here contacts GitHub; the one daemon it starts is a fresh, empty
 * Factory with a temporary data directory.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { LIMIT_FIELDS } from "../web/src/forms/draft.ts";
import { Value } from "typebox/value";

import { findCommand, optionsOf } from "../src/cli/spec.ts";
import {
  CreateGitIdentityRequest,
  CreateProjectRequest,
  GitIdentity,
  LaunchSessionRequest,
  Project,
} from "../src/schema.ts";
import { REPO_ROOT, getJson, postJson, putJson, sendMethod, startDaemonProcess } from "./helpers/daemon.ts";

const GUIDE_FILE = path.join("docs", "v2", "github-setup.md");
const GUIDE = fs.readFileSync(path.join(REPO_ROOT, GUIDE_FILE), "utf8");

/** Every file of `web/src` as one text, for the UI checks. */
function webSource(): string {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx|css)$/.test(entry.name)) out.push(fs.readFileSync(full, "utf8"));
    }
  };
  walk(path.join(REPO_ROOT, "web", "src"));
  const text = out.join("\n");
  // The launch form and the Project form share their parts: the start of a
  // shared control's id is the form's name.
  const slots = text.replaceAll("${id}-", "${prefix}-slot-${slot.id}-");
  const forms = ["launch", "project"].flatMap((form) => [
    slots.replaceAll("${prefix}", form),
    ...LIMIT_FIELDS.map((field) => `"${form}-${field.id}"`),
  ]);
  return [text, ...forms].join("\n");
}

/** Every file of `src` as one text. */
function sourceText(relative: string): string {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|md)$/.test(entry.name)) out.push(fs.readFileSync(full, "utf8"));
    }
  };
  walk(path.join(REPO_ROOT, relative));
  return out.join("\n");
}

interface GuideSection {
  /** The heading text without its `#` marks. */
  heading: string;
  level: number;
  /** Everything up to the next heading (of any level), fenced blocks included. */
  body: string;
}

/** The guide's Markdown sections; a `#` line inside a fenced block is not a heading. */
function guideSections(): GuideSection[] {
  const out: Array<{ heading: string; level: number; lines: string[] }> = [];
  let fence = false;
  let current: { heading: string; level: number; lines: string[] } | null = null;
  for (const line of GUIDE.split("\n")) {
    if (/^\s*```/.test(line)) fence = !fence;
    const match = fence ? null : /^(#{1,6}) (.*)$/.exec(line);
    if (match !== null) {
      current = { heading: match[2] as string, level: (match[1] as string).length, lines: [] };
      out.push(current);
    } else if (current !== null) {
      current.lines.push(line);
    }
  }
  return out.map((entry) => ({ heading: entry.heading, level: entry.level, body: entry.lines.join("\n") }));
}

/** The body of the section whose heading begins with the given text. */
function sectionOf(heading: string): string {
  const found = guideSections().find((section) => section.heading.startsWith(heading));
  assert.ok(found !== undefined, `the guide has the section ${JSON.stringify(heading)}`);
  return found.body;
}

/** The ```json blocks of one piece of Markdown, parsed. */
function jsonBlocks(text: string): unknown[] {
  const out: unknown[] = [];
  for (const match of text.matchAll(/```json\n([\s\S]*?)```/g)) {
    out.push(JSON.parse(match[1] as string) as unknown);
  }
  return out;
}

/**
 * The guide without its fenced code blocks, with every run of whitespace
 * collapsed: what the inline-code and route scans read (a backticked command
 * may wrap across a line in the Markdown).
 */
const INLINE = GUIDE.replace(/```[\s\S]*?```/g, " ").replace(/\s+/g, " ");

/** The backticked tokens of a text (fenced blocks are not inline code). */
function backticked(text: string): string[] {
  return [...text.matchAll(/`([^`]+)`/g)].map((match) => match[1] as string);
}

/** The first-column backticked identifiers of the Markdown tables of a section. */
function tableIdentifiers(heading: string): string[] {
  const table = sectionOf(heading);
  const out: string[] = [];
  for (const line of table.split("\n")) {
    if (!line.startsWith("|")) continue;
    const first = line.split("|")[1] ?? "";
    for (const token of backticked(first)) {
      for (const part of token.split(/[ ,]+/)) {
        const trimmed = part.replace(/^[`]|[`]$/g, "");
        if (/^[a-z][A-Za-z0-9]*$/.test(trimmed)) out.push(trimmed);
      }
    }
  }
  return out;
}

/** Normalise a GitHub REST path: placeholders become `*` and a leading `repos/owner/repo` is dropped. */
function restShape(raw: string): string {
  let path = raw.split("?")[0] as string;
  path = path.replace(/^\/+/, "");
  path = path.replace(/\$\{[^}]*\}/g, "*").replace(/\{[^}]*\}/g, "*").replace(/<[^>]+>/g, "*");
  path = path.replace(/\$[A-Za-z_][A-Za-z0-9_]*/g, "*");
  const parts = path.split("/");
  // `/repos/{owner}/{repo}/…` (the client) and `repos/$repo/…` (the skill's
  // one-segment `$repo`) both lose their repository prefix.
  if (parts[0] === "repos" && parts[1] === "*" && parts[2] === "*") return parts.slice(3).join("/");
  if (parts[0] === "repos" && parts[1] === "*") return parts.slice(2).join("/");
  return path;
}

test("the setup guide is linked from the README and the smoke-test doc, and the glossary check scans it", () => {
  const readme = fs.readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");
  assert.match(readme, /docs\/v2\/github-setup\.md/, "the README links the GitHub setup guide");
  const smoke = fs.readFileSync(path.join(REPO_ROOT, "docs", "v2", "smoke-test.md"), "utf8");
  assert.match(smoke, /github-setup\.md/, "the smoke-test doc points at the GitHub setup guide");
  const glossary = fs.readFileSync(path.join(REPO_ROOT, "scripts", "v2", "check-glossary.sh"), "utf8");
  assert.match(glossary, /docs\/v2\/github-setup\.md/, "the glossary check scans the guide");
});

test("every API route the guide names is served by a running daemon", async (t) => {
  const daemon = await startDaemonProcess();
  t.after(() => daemon.stop());
  const routes = new Set<string>();
  for (const match of INLINE.matchAll(/\b(GET|POST|PUT|DELETE) (\/api\/[A-Za-z0-9_\-/{}.]+)/g)) {
    routes.add(`${match[1] as string} ${match[2] as string}`);
  }
  assert.ok(routes.size >= 10, `the guide names the routes it tells the human to call (${routes.size})`);
  for (const route of [...routes].sort()) {
    const [method, rawPath] = route.split(" ") as [string, string];
    const probe = `${daemon.url}${rawPath.replace(/\{[^}]+\}/g, "probe-id")}`;
    const response =
      method === "GET"
        ? await getJson(probe, daemon.token)
        : method === "POST"
          ? await postJson(probe, daemon.token, {})
          : method === "PUT"
            ? await putJson(probe, daemon.token, {})
            : await sendMethod(probe, daemon.token, "DELETE");
    const body = response.body as { error?: { code?: string; message?: string } };
    const message = body.error?.message ?? "";
    assert.notEqual(response.status, 405, `${route} is a method the route allows: ${JSON.stringify(response.body)}`);
    assert.equal(
      /no API route/i.test(message),
      false,
      `${route} is a route the daemon serves (it answered 404 "no API route": ${message})`,
    );
  }
});

test("every Dashboard fragment and test id the guide names exists in the Dashboard", () => {
  const web = webSource();
  const fragments = new Set([...INLINE.matchAll(/#\/[a-z0-9/_-]+/g)].map((match) => match[0]));
  assert.ok(fragments.size >= 4, `the guide names the pages it sends the human to (${[...fragments].join(", ")})`);
  for (const fragment of [...fragments].sort()) {
    assert.ok(web.includes(`"${fragment}"`), `the Dashboard has the route ${fragment}`);
  }
  // A test id the guide names in a "Test id" table column must be a
  // `data-testid` of the Dashboard.
  const tableIds = new Set<string>();
  const lines = GUIDE.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const header = lines[index] ?? "";
    if (!header.startsWith("|") || !header.includes("Test id")) continue;
    for (let row = index + 2; row < lines.length; row += 1) {
      const line = lines[row] ?? "";
      if (!line.startsWith("|")) break;
      const cell = line.split("|")[2] ?? "";
      for (const token of backticked(cell)) tableIds.add(token);
    }
  }
  assert.ok(tableIds.size >= 10, `the guide has test-id tables (${[...tableIds].join(", ")})`);
  for (const id of [...tableIds].sort()) {
    assert.ok(
      web.includes(`data-testid="${id}"`) || web.includes(`data-testid={\`${id}`) || web.includes(`"${id}"`),
      `the Dashboard has the control ${id} the guide's tables name`,
    );
  }
  // Every other kebab-case token the guide names must be a Dashboard control,
  // a Workflow or status name, or some other string the code holds — never a
  // name that exists nowhere.
  const src = sourceText("src");
  const tokens = new Set(
    backticked(INLINE).filter(
      (token) => /^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/.test(token) || /^[a-z][a-z0-9-]*-<slot>-[a-z-]+$/.test(token),
    ),
  );
  assert.ok(tokens.size >= 40, `the guide names the Dashboard controls and vocabulary tokens (${tokens.size})`);
  for (const token of [...tokens].sort()) {
    const probe = token.replace("<slot>", "${slot.id}");
    assert.ok(
      web.includes(probe) || src.includes(probe) || web.includes(token) || src.includes(token),
      `the guide's token ${token} exists in the Dashboard or the code`,
    );
  }
});

test("the guide documents every field of a Project and of a Git identity, and its JSON examples match the schemas", () => {
  const projectFields = new Set(tableIdentifiers("Fields of a Project"));
  assert.deepEqual(
    [...projectFields].sort(),
    Object.keys(Project.properties).sort(),
    "the Project field table lists exactly the fields of a Project",
  );
  const identityFields = new Set(tableIdentifiers("Fields of a Git identity"));
  assert.deepEqual(
    [...identityFields].sort(),
    Object.keys(GitIdentity.properties).sort(),
    "the Git identity field table lists exactly the fields of a Git identity",
  );

  const identityExamples = jsonBlocks(sectionOf("4. Register the Git identity"));
  assert.ok(identityExamples.length >= 1, "the identity section has a JSON example");
  for (const example of identityExamples) {
    assert.ok(
      Value.Check(CreateGitIdentityRequest, example),
      `the identity example matches CreateGitIdentityRequest: ${JSON.stringify(example)}`,
    );
  }
  const projectExamples = jsonBlocks(sectionOf("6. Configure a Project"));
  assert.ok(projectExamples.length >= 1, "the Project section has a JSON example");
  for (const example of projectExamples) {
    assert.ok(
      Value.Check(CreateProjectRequest, example),
      `the Project example matches CreateProjectRequest: ${JSON.stringify(example)}`,
    );
  }
  const launchExamples = jsonBlocks(sectionOf("7. Launch on the Project"));
  assert.ok(launchExamples.length >= 1, "the launch section has a JSON example");
  for (const example of launchExamples) {
    assert.ok(
      Value.Check(LaunchSessionRequest, example),
      `the launch example matches LaunchSessionRequest: ${JSON.stringify(example)}`,
    );
    assert.ok((example as { prompt?: string }).prompt !== undefined, "the launch example names a prompt");
  }
});

test("every error code the guide lists exists in the code, and the codes its flows return are listed", () => {
  const section = sectionOf("10. Error codes you may see");
  const listed = new Set<string>();
  for (const line of section.split("\n")) {
    if (!line.startsWith("|")) continue;
    const first = line.split("|")[1] ?? "";
    for (const token of backticked(first)) listed.add(token);
  }
  assert.ok(listed.size >= 20, `the error-code table lists the codes (${listed.size})`);
  const src = sourceText("src");
  for (const code of [...listed].sort()) {
    assert.ok(src.includes(`"${code}"`), `the error code ${code} exists in src/`);
  }
  // The codes the setup flows of this guide can return, from the code paths
  // they take (the identity and Project routes, a launch in a Project, an
  // issue URL, a planner, an epic, watch and a Binding).
  const required = [
    "invalid_request",
    "invalid_secret",
    "already_exists",
    "not_found",
    "unknown_project",
    "unknown_identity",
    "identity_required",
    "identity_without_token",
    "unknown_environment",
    "unknown_skill",
    "unknown_secret",
    "unknown_agent_definition",
    "role_mismatch",
    "unknown_compaction_strategy",
    "invalid_recipient",
    "invalid_source",
    "unsupported_model",
    "epic_not_found",
    "github_api_error",
    "issue_not_found",
    "issue_identity_required",
    "invalid_reference",
    "binding_not_found",
    "already_bound",
    "agent_already_bound",
  ];
  for (const code of required) {
    assert.ok(listed.has(code), `the error-code table lists ${code}`);
  }
});

test("every GitHub REST path and gh command in the guide is one the code or the bundled skill makes", () => {
  // The API client, the bundled github skill and the planner's recipe are the
  // sources of truth for what pat-a-mat calls on GitHub.
  const bundledDir = path.join(REPO_ROOT, "src", "skills", "bundled", "github");
  const bundled = fs
    .readdirSync(bundledDir)
    .filter((name) => name.endsWith(".md"))
    .map((name) => fs.readFileSync(path.join(bundledDir, name), "utf8"))
    .join("\n");
  const workflows = fs
    .readdirSync(path.join(REPO_ROOT, "src", "workflows"))
    .filter((name) => name.endsWith(".ts"))
    .map((name) => fs.readFileSync(path.join(REPO_ROOT, "src", "workflows", name), "utf8"))
    .join("\n");
  // The client writes a repository's prefix as `repoPath(owner, repo)`.
  const api = fs
    .readFileSync(path.join(REPO_ROOT, "src", "github", "api.ts"), "utf8")
    .replaceAll("${repoPath(owner, repo)}", "/repos/{owner}/{repo}");

  // REST paths: every `/repos/...` the guide names.
  const guidesPaths = new Set<string>();
  for (const token of backticked(INLINE)) {
    const match = /\/repos\/[A-Za-z0-9_{}./-]+/.exec(token);
    if (match !== null) guidesPaths.add(match[0]);
  }
  assert.ok(guidesPaths.size >= 10, `the guide names the REST paths it derives permissions from (${guidesPaths.size})`);
  const normalised = [
    ...[...api.matchAll(/[`"](\/repos[^`"]*)[`"]/g)].map((match) => restShape(match[1] as string)),
    ...[...bundled.matchAll(/repos\/[^\s"'`)]+/g)].map((match) => restShape(match[0])),
    ...[...workflows.matchAll(/repos\/[^\s"'`)]+/g)].map((match) => restShape(match[0])),
    // The skill also names an endpoint by its tail alone (`.../dependencies/blocking`).
    ...[...bundled.matchAll(/(?:dependencies|comments\/[^\s"'`)]*|replies)[a-z_/]*/g)].map((match) => match[0]),
  ].join("\n");
  for (const raw of [...guidesPaths].sort()) {
    const shape = restShape(raw);
    // A path is proven by its whole shape, or — for an endpoint the skill
    // names by its tail after `.../` — by that tail.
    const tail = shape.replace(/^(?:issues|pulls|commits)\/\*\//, "");
    assert.ok(
      normalised.includes(shape) || normalised.includes(tail),
      `the REST path ${raw} (shape ${shape}) is one the API client, the bundled skill or the planner calls`,
    );
  }

  // gh commands: `gh <sub>` or `gh <sub> <subsub>`.
  const commands = new Set<string>();
  for (const match of INLINE.matchAll(/\bgh ([a-z]+)(?: ([a-z][a-z-]*))?/g)) {
    const first = match[1] as string;
    const second = match[2];
    commands.add(second === undefined || first === "api" ? `gh ${first}` : `gh ${first} ${second}`);
  }
  assert.ok(commands.size >= 10, `the guide names the gh commands it tells the human's Agents to run (${commands.size})`);
  for (const command of [...commands].sort()) {
    assert.ok(
      bundled.includes(command) || workflows.includes(command),
      `the gh command "${command}" is one the bundled skill or a Workflow's recipe runs`,
    );
  }
});

test("every pat-a-mat command and flag the guide prints is one the CLI declares", () => {
  // An invocation is a piece of inline code or a line of a fenced block that
  // names `pat-a-mat <command>`; the `--flags` written in that same piece or
  // line belong to it. A flag named in prose of another piece ("no `--project`
  // flag yet") is not attached to any command and cannot satisfy the check.
  const pieces: string[] = [];
  for (const block of GUIDE.matchAll(/```[a-z]*\n([\s\S]*?)```/g)) {
    for (const line of (block[1] as string).split("\n")) pieces.push(line);
  }
  for (const token of backticked(INLINE)) pieces.push(token);
  const invocations: Array<{ command: string; flags: string[] }> = [];
  for (const piece of pieces) {
    for (const match of piece.matchAll(/\bpat-a-mat ([a-z][a-z-]*)\b/g)) {
      const rest = piece.slice((match.index ?? 0) + match[0].length).split(/&&|;|\|/)[0] as string;
      const flags = [...rest.matchAll(/(?:^|\s)(--[a-z][a-z-]*)/g)].map((flag) => flag[1] as string);
      invocations.push({ command: match[1] as string, flags });
    }
  }
  assert.ok(invocations.length >= 1, "the guide prints at least one pat-a-mat command");
  for (const invocation of invocations) {
    const spec = findCommand(invocation.command);
    assert.ok(
      spec !== undefined,
      `pat-a-mat ${invocation.command} is a command the CLI has (src/cli/spec.ts)`,
    );
    const declared = new Set(optionsOf(spec).map((option) => option.flag));
    for (const flag of invocation.flags) {
      assert.ok(
        declared.has(flag),
        `pat-a-mat ${invocation.command} declares ${flag} (it declares ${[...declared].sort().join(", ")})`,
      );
    }
  }
});

test("the permission table names the permissions the code needs and says what cannot be verified from the code", () => {
  const section = sectionOf("A fine-grained token");
  for (const permission of [
    "Metadata",
    "Contents",
    "Issues",
    "Pull requests",
    "Checks",
    "Actions",
    "Commit statuses",
  ]) {
    assert.ok(section.includes(`**${permission}**`), `the permission table names ${permission}`);
  }
  const cautions = section.match(/confirm in GitHub's UI/gi) ?? [];
  assert.ok(cautions.length >= 1, "the row that cannot be verified from the code says so");
  const classic = sectionOf("A classic token");
  assert.match(classic, /`repo`/);
  assert.match(classic, /`notifications` is not needed/, "nothing the poller calls needs that scope");
  const token = sectionOf("3. Create the token");
  assert.match(token, /Unverified/, "what was not tried against real GitHub says so");
  assert.match(section, /dependencies\/blocked_by/, "the dependency rows name the endpoints they come from");
});

test("the environment variables and bundled skill files the guide names exist", () => {
  const envs = new Set([...INLINE.matchAll(/\b(?:PAT_A_MAT_[A-Z0-9_]+|GH_[A-Z0-9_]+|GIT_[A-Z0-9_]+)\b/g)].map((match) => match[0]));
  assert.ok(envs.size >= 6, `the guide names the environment variables (${[...envs].join(", ")})`);
  const sources = `${sourceText("src")}\n${sourceText("test")}\n${fs.readFileSync(path.join(REPO_ROOT, "README.md"), "utf8")}`;
  for (const name of [...envs].sort()) {
    assert.ok(sources.includes(name), `the environment variable ${name} exists in the code or the tests`);
  }
  const skillDir = path.join(REPO_ROOT, "src", "skills", "bundled", "github");
  const skillFiles = new Set(backticked(INLINE).filter((token) => /^[A-Za-z][A-Za-z0-9-]*\.md$/.test(token)));
  for (const file of [...skillFiles].sort()) {
    const inSkill = fs.existsSync(path.join(skillDir, file));
    const inDocs = fs.existsSync(path.join(REPO_ROOT, "docs", "v2", file));
    assert.ok(inSkill || inDocs, `the Markdown file ${file} the guide names exists (bundled skill or docs/v2)`);
  }
});
