/**
 * Agent definitions (ticket 18): the Markdown files with frontmatter, the
 * bundled set and the REST API.
 *
 * - The parser reads what the serializer writes, accepts flow and block lists,
 *   and reports a malformed file with its file and line.
 * - The service seeds the five bundled definitions, seeds them idempotently
 *   and never overwrites an edited file; a corrupt file is a problem in the
 *   listing (with file and line), not a crash; binding or reading it is a
 *   clear `400 invalid_agent_definition`.
 * - The bundled definitions have the Roles and content the ticket asks for:
 *   the worker, the reviewer carrying v1's advisor doctrine (with Notes and
 *   review views where v1 copied the workspace to reproduce it), the
 *   orchestrator, the planner and the integration worker.
 * - The API lists, creates, updates, resets and deletes them, refuses to
 *   delete a bundled one, refuses a taken id, and serves the Slots of the
 *   built-in Workflows at `GET /api/workflows`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Value } from "typebox/value";

import {
  AGENT_DEFINITIONS_DIR,
  AgentDefinitionService,
  agentDefinitionFile,
  parseAgentDefinitionText,
  renderAgentDefinitionText,
} from "../src/agents/definitions.ts";
import { BUNDLED_AGENT_DEFINITIONS } from "../src/agents/bundled.ts";
import { definitionFileHash } from "../src/agents/superseded.ts";
import { FactoryError } from "../src/errors.ts";
import {
  AGENT_GENERIC_TOOLS,
  AgentDefinition as AgentDefinitionSchema,
  AgentDefinitionListResponse as AgentDefinitionListSchema,
  ApiError,
  WorkflowListResponse as WorkflowListSchema,
  type AgentDefinition,
} from "../src/schema.ts";
import { getJson, postJson, putJson, sendMethod, startDaemonProcess } from "./helpers/daemon.ts";

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function codeOf(error: unknown): string {
  if (!(error instanceof FactoryError)) throw error;
  return `${error.status} ${error.code}`;
}

const SAMPLE = {
  name: "Rust Reviewer",
  role: "reviewer" as const,
  skills: ["alpha", "beta"],
  allowedTools: ["bash", "read_file"],
  model: "faux/m1",
  environment: "default",
  reasoning: "medium" as const,
  body: "You review Rust.\n\nBe strict.",
};

test("the definition parser reads what the serializer writes, flow and block lists included", () => {
  const text = renderAgentDefinitionText(SAMPLE);
  assert.match(text, /^---\nname: Rust Reviewer\nrole: reviewer\nskills:\n  - alpha\n  - beta\n/);
  assert.match(text, /allowedTools:\n  - bash\n  - read_file\nmodel: faux\/m1\nenvironment: default\nreasoning: medium\n---\n\nYou review Rust\./);
  assert.deepEqual(parseAgentDefinitionText("rust-reviewer", text), { id: "rust-reviewer", ...SAMPLE });

  // Flow lists and quoted scalars.
  const flow = [
    "---",
    'name: "Quoted Name"',
    "role: orchestrator",
    "skills: [alpha, 'beta']",
    "allowedTools: []",
    "---",
    "",
    "Prompt body.",
    "",
  ].join("\n");
  const parsed = parseAgentDefinitionText("flow", flow);
  assert.equal(parsed.name, "Quoted Name");
  assert.equal(parsed.role, "orchestrator");
  assert.deepEqual(parsed.skills, ["alpha", "beta"]);
  assert.deepEqual(parsed.allowedTools, []);
  assert.equal(parsed.model, null);
  assert.equal(parsed.environment, null);
  assert.equal(parsed.reasoning, null, "the Role's default");
  assert.equal(parsed.body, "Prompt body.");

  // Omitted allowedTools means every generic tool.
  const omitted = parseAgentDefinitionText("defaulted", "---\nname: D\nrole: worker\n---\n\nBody.\n");
  assert.deepEqual(omitted.allowedTools, [...AGENT_GENERIC_TOOLS]);
  assert.deepEqual(omitted.skills, []);
});

test("a malformed definition file reports the file and the line", () => {
  const cases: Array<[string, RegExp]> = [
    ["no frontmatter at all", /line 1: a definition file must start with YAML frontmatter/],
    ["---\nname: X\nrole: worker\n", /unterminated/],
    ["---\nname: X\nrole: wizard\n---\n\nBody.", /line 3: unknown role "wizard"/],
    ["---\nname: X\nrole: worker\ncolour: red\n---\n\nBody.", /line 4: unknown key "colour"/],
    ["---\nname: X\nrole: worker\nname: Y\n---\n\nBody.", /line 4: duplicate key "name"/],
    ["---\nrole: worker\n---\n\nBody.", /the frontmatter has no name/],
    ["---\nname: X\n---\n\nBody.", /the frontmatter has no role/],
    ["---\nname: X\nrole: worker\n---\n\n\n", /line 5: the definition has no body/],
    ["---\nname: X\nrole: worker\nskills: alpha\n---\n\nBody.", /line 4: skills takes a list/],
    ["---\nname: X\nrole: worker\nallowedTools: [bash, curl]\n---\n\nBody.", /line 4: unknown tool "curl"/],
    ["---\nname: X\nrole: worker\nskills: [Bad Name]\n---\n\nBody.", /line 4: "Bad Name" is not a safe skill name/],
    ["---\nname: X\nrole: worker\nmodel: has space\n---\n\nBody.", /line 4: .* is not a model string/],
    ["---\nname: X\nrole: worker\nenvironment: Not_An_Id\n---\n\nBody.", /line 4: .* is not an Environment id/],
    ["---\nname: X\nrole: worker\nreasoning: lots\n---\n\nBody.", /line 4: "lots" is not one of off, minimal/],
  ];
  for (const [text, pattern] of cases) {
    assert.throws(
      () => parseAgentDefinitionText("bad", text),
      (error: unknown) => {
        assert.ok(error instanceof FactoryError, `${JSON.stringify(text)}: ${String(error)}`);
        assert.equal(error.code, "invalid_agent_definition");
        assert.match(error.message, /^agent-definitions\/bad\.md: /);
        assert.match(error.message, pattern, JSON.stringify(text));
        return true;
      },
      JSON.stringify(text),
    );
  }
});

test("the service seeds the five bundled definitions, idempotently and without overwriting edits", (t) => {
  const home = tempDir(t, "pat-a-mat-agents-unit-");
  const service = new AgentDefinitionService({ home });
  const seeded = service.list();
  assert.deepEqual(seeded.problems, []);
  assert.deepEqual(
    seeded.definitions.map((definition) => [definition.id, definition.role, definition.bundled]),
    [
      ["worker", "worker", true],
      ["reviewer", "reviewer", true],
      ["orchestrator", "orchestrator", true],
      ["planner", "planner", true],
      ["integration-worker", "worker", true],
    ],
  );
  // Each is a plain file under the data directory.
  for (const definition of seeded.definitions) {
    assert.ok(fs.existsSync(path.join(home, AGENT_DEFINITIONS_DIR, `${definition.id}.md`)));
  }

  // Seeding again creates nothing and changes nothing.
  const before = fs.readFileSync(agentDefinitionFile(home, "worker"), "utf8");
  assert.deepEqual(service.seedBundled(), []);
  assert.equal(fs.readFileSync(agentDefinitionFile(home, "worker"), "utf8"), before);

  // An edited file is never overwritten by re-seeding.
  const edited = before.replace("You are the worker Agent", "You are a very custom worker Agent");
  fs.writeFileSync(agentDefinitionFile(home, "worker"), edited);
  assert.deepEqual(service.seedBundled(), []);
  assert.equal(fs.readFileSync(agentDefinitionFile(home, "worker"), "utf8"), edited);
  const fresh = new AgentDefinitionService({ home });
  assert.match(fresh.require("worker").body, /very custom worker Agent/);
  assert.equal(fresh.require("worker").bundled, true);

  // A missing bundled file is created again; a hand-added custom file shows up.
  fs.rmSync(agentDefinitionFile(home, "planner"));
  fs.writeFileSync(
    agentDefinitionFile(home, "hand-made"),
    renderAgentDefinitionText({ name: "Hand Made", role: "worker", skills: [], allowedTools: ["bash"], model: null, environment: null, body: "Hand written prompt." }),
  );
  assert.deepEqual(fresh.seedBundled(), ["planner"]);
  const listed = fresh.list();
  assert.ok(listed.definitions.some((definition) => definition.id === "planner"));
  const handMade = listed.definitions.find((definition) => definition.id === "hand-made");
  assert.equal(handMade?.bundled, false);
  assert.equal(handMade?.body, "Hand written prompt.");
});

test("the bundled definitions say what the ticket asks them to say", () => {
  const byId = new Map(BUNDLED_AGENT_DEFINITIONS.map((definition) => [definition.id, definition]));
  const worker = byId.get("worker");
  const reviewer = byId.get("reviewer");
  const orchestrator = byId.get("orchestrator");
  const planner = byId.get("planner");
  const integration = byId.get("integration-worker");
  assert.ok(worker && reviewer && orchestrator && planner && integration);
  assert.match(worker.body, /^You are the worker Agent of a Session/);
  assert.equal(worker.role, "worker");
  assert.equal(worker.model, null, "the bundled worker runs on the Session's model");
  assert.equal(worker.environment, null);

  // The reviewer carries v1's advisor doctrine, ported: independent
  // verification, adversarial where it matters, criteria as the floor; and
  // v1's "copy to reproduce" is replaced by the review view and Notes.
  assert.match(reviewer.body, /^You are the reviewer Agent of a Session/);
  assert.match(reviewer.body, /Advisor doctrine \(ported from v1/);
  assert.match(reviewer.body, /Independently verify/);
  assert.match(reviewer.body, /adversarial where it matters/);
  assert.match(reviewer.body, /floor, not the definition of done/);
  assert.match(reviewer.body, /every round already gives you a fresh view/);
  assert.match(reviewer.body, /Notes/);
  assert.equal(/copy .* to reproduce|copy the .*workspace/i.test(reviewer.body), false, "v1's copy-to-reproduce is gone");
  assert.equal(reviewer.role, "reviewer");

  assert.equal(orchestrator.role, "orchestrator");
  assert.match(orchestrator.body, /^You are the orchestrator Agent of a Session/);
  assert.equal(orchestrator.allowedTools.includes("bash"), false, "the orchestrator is read-only by default");
  assert.equal(planner.role, "planner");
  assert.match(planner.body, /issues/);
  // Ticket 32: the planner runs `gh` to create the issues the reviewer
  // approved; its Slot is read-only by construction, so nothing it runs can
  // change the Sandbox.
  assert.equal(planner.allowedTools.includes("bash"), true, "the bundled planner allows bash for gh (ticket 32)");
  assert.equal(integration.role, "worker");
  assert.match(integration.body, /Integration Conflict/);
  assert.equal(integration.allowedTools.includes("edit_file"), true);

  // Role doctrine only: what depends on the Workflow is generated by the Factory.
  for (const definition of BUNDLED_AGENT_DEFINITIONS) {
    assert.equal(/^## (Workspace|Control tools|Waiting)/m.test(definition.body), false, definition.id);
    assert.equal(/one-shot|multi-task|submit_result|accept_result/.test(definition.body), false, definition.id);
  }
});

test("an unedited copy of an earlier bundled definition is upgraded, an edited one never is", (t) => {
  const home = tempDir(t, "pat-a-mat-agents-upgrade-");
  const old = (id: string): string =>
    fs.readFileSync(path.join(import.meta.dirname, "fixtures", "agent-definitions", `${id}.md`), "utf8");
  fs.mkdirSync(path.join(home, AGENT_DEFINITIONS_DIR), { recursive: true });
  const ids = BUNDLED_AGENT_DEFINITIONS.map((definition) => definition.id);
  for (const id of ids) fs.writeFileSync(agentDefinitionFile(home, id), old(id));
  // One the Operator edited by a single word, one they only gave a model.
  const editedReviewer = old("reviewer").replace("Verify the worker's result", "Verify the worker's whole result");
  assert.notEqual(editedReviewer, old("reviewer"));
  fs.writeFileSync(agentDefinitionFile(home, "reviewer"), editedReviewer);
  const editedPlanner = old("planner").replace("\n---\n\n", "\nmodel: faux/m1\n---\n\n");
  assert.notEqual(editedPlanner, old("planner"));
  fs.writeFileSync(agentDefinitionFile(home, "planner"), editedPlanner);

  const lines: string[] = [];
  const service = new AgentDefinitionService({ home, log: (line) => lines.push(line) });
  for (const definition of BUNDLED_AGENT_DEFINITIONS) {
    const text = fs.readFileSync(agentDefinitionFile(home, definition.id), "utf8");
    if (definition.id === "reviewer") assert.equal(text, editedReviewer);
    else if (definition.id === "planner") assert.equal(text, editedPlanner);
    else assert.equal(text, renderAgentDefinitionText(definition), `${definition.id} was brought up to date`);
  }
  assert.ok(lines.some((line) => line.includes("upgraded the unedited bundled definitions worker, orchestrator, integration-worker")));
  assert.deepEqual(service.seedBundled(), [], "nothing is upgraded twice");
});

/** Today's bundled definition files. */
const CURRENT_HASHES = {
  worker: "43ce11d14354b9d17f787d66058709576219a64a3db8bf91c10c5c1f0c3d6401",
  reviewer: "f786e265d63aa8003e89098fba30b4b8236686f7307afe214d11388d345aa71d",
  orchestrator: "3757dff10d983daa2d6384352d2a7fd0e8d53ec2944b20605826a8e2b5bf6911",
  planner: "5b740437f04797a1982150a52c9621e2cf076ca63a22f5a6a5790a14598c768b",
  "integration-worker": "cc7dd09d01e7a05e59a0abb15ee8a7bb7f8f6b62986aaa9c55d7c21dcbfa0a04",
};

test("a changed bundled definition is recorded, so that unedited copies of it can still be recognised", () => {
  // When this fails because you changed a bundled definition: add the hash
  // expected here to SUPERSEDED in src/agents/superseded.ts, then put the new one here.
  assert.deepEqual(
    Object.fromEntries(
      BUNDLED_AGENT_DEFINITIONS.map((entry) => [entry.id, definitionFileHash(renderAgentDefinitionText(entry))]),
    ),
    CURRENT_HASHES,
  );
});

test("a corrupt file is a problem in the listing, not a crash, and binding it is a clear 400", (t) => {
  const home = tempDir(t, "pat-a-mat-agents-corrupt-");
  const service = new AgentDefinitionService({ home });
  fs.writeFileSync(agentDefinitionFile(home, "reviewer"), "---\nname: Broken\nrole: reviewer\ncolour: red\n---\n\nBody.\n");
  const listed = service.list();
  assert.equal(listed.problems.length, 1);
  assert.equal(listed.problems[0]?.file, "agent-definitions/reviewer.md");
  assert.match(listed.problems[0]?.message ?? "", /agent-definitions\/reviewer\.md: line 4: unknown key "colour"/);
  assert.equal(listed.definitions.some((definition) => definition.id === "reviewer"), false);
  assert.equal(listed.definitions.length, 4, "the other definitions still list");
  assert.equal(codeOf(capture(() => service.resolveForLaunch("reviewer"))), "400 invalid_agent_definition");
  assert.equal(codeOf(capture(() => service.require("reviewer"))), "400 invalid_agent_definition");
  // Re-seeding does not overwrite the Operator's (broken) file.
  assert.deepEqual(service.seedBundled(), []);
  // The broken file can be replaced or reset: resetting the bundled definition repairs it.
  const reset = service.reset("reviewer");
  assert.match(reset.body, /Advisor doctrine/);
  assert.deepEqual(service.list().problems, []);
  // A file whose name is not an id is a problem too.
  fs.writeFileSync(path.join(home, AGENT_DEFINITIONS_DIR, "Not An Id.md"), "---\nname: X\nrole: worker\n---\n\nBody.\n");
  const withBadName = service.list();
  assert.ok(withBadName.problems.some((problem) => problem.file === "agent-definitions/Not An Id.md"));
});

function capture(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to throw");
}

test("the service creates, updates, resets and deletes definitions", (t) => {
  const home = tempDir(t, "pat-a-mat-agents-crud-");
  const service = new AgentDefinitionService({ home });

  const created = service.create({ name: "Rust Reviewer", role: "reviewer", body: "Review Rust.", skills: ["alpha"] });
  assert.equal(created.id, "rust-reviewer", "an id is derived from the name");
  assert.equal(created.bundled, false);
  assert.deepEqual(created.allowedTools, [...AGENT_GENERIC_TOOLS], "allowedTools defaults to every generic tool");

  const explicit = service.create({ id: "my-worker", name: "My Worker", role: "worker", body: "Do it.", allowedTools: [] });
  assert.equal(explicit.id, "my-worker");
  assert.deepEqual(explicit.allowedTools, [], "an explicit empty list is no generic tool");

  assert.equal(codeOf(capture(() => service.create({ id: "my-worker", name: "Again", role: "worker", body: "x" }))), "409 already_exists");
  assert.equal(
    codeOf(capture(() => service.create({ name: "X", role: "wizard" as never, body: "x" }))),
    "400 invalid_request",
    "a role that is not one of the four is refused",
  );
  assert.equal(codeOf(capture(() => service.create({ id: "Bad_Id", name: "X", role: "worker", body: "x" }))), "400 invalid_request");
  assert.equal(codeOf(capture(() => service.create({ name: "X", role: "worker", body: "   " }))), "400 invalid_request");
  assert.equal(codeOf(capture(() => service.create({ name: "X", role: "worker", body: "x", allowedTools: ["curl"] }))), "400 invalid_request");
  assert.equal(codeOf(capture(() => service.create({ name: "X", role: "worker", body: "x", model: "not a model" }))), "400 invalid_request");

  const updated = service.update("my-worker", { name: "My Worker 2", role: "worker", body: "Do it better.", allowedTools: ["bash", "read_file"], model: "faux/m1", environment: "default" });
  assert.equal(updated.name, "My Worker 2");
  assert.equal(updated.model, "faux/m1");
  assert.equal(updated.environment, "default");
  assert.equal(updated.body, "Do it better.");
  assert.equal(codeOf(capture(() => service.update("nobody", { name: "X", role: "worker", body: "x" }))), "404 not_found");

  // A bundled definition can be edited, reset, and never deleted.
  const edited = service.update("worker", { name: "Our Worker", role: "worker", body: "Our own worker prompt.", skills: [], allowedTools: ["bash"] });
  assert.equal(edited.bundled, true);
  assert.match(service.require("worker").body, /Our own worker prompt/);
  const restored = service.reset("worker");
  assert.match(restored.body, /^You are the worker Agent/);
  assert.equal(codeOf(capture(() => service.delete("worker"))), "409 bundled_definition");
  assert.equal(codeOf(capture(() => service.reset("my-worker"))), "400 not_bundled");

  service.delete("my-worker");
  assert.equal(service.get("my-worker"), null);
  assert.equal(codeOf(capture(() => service.delete("my-worker"))), "404 not_found");
});

test("the API lists, edits, resets and deletes definitions, and serves the Workflows' Slots", async (t) => {
  const home = tempDir(t, "pat-a-mat-agents-api-");
  const daemon = await startDaemonProcess({ home });
  t.after(() => daemon.stop());
  const expectError = async (response: { status: number; body: unknown }, status: number, code: string) => {
    assert.equal(response.status, status, JSON.stringify(response.body));
    assert.ok(Value.Check(ApiError, response.body), "every failure uses the ApiError body");
    const body = response.body as { error: { code: string; message: string } };
    assert.equal(body.error.code, code, JSON.stringify(response.body));
    return body.error.message;
  };

  // GET /api/agent-definitions
  const listed = await getJson(`${daemon.url}/api/agent-definitions`, daemon.token);
  assert.equal(listed.status, 200);
  assert.ok(Value.Check(AgentDefinitionListSchema, listed.body), JSON.stringify(listed.body));
  const list = listed.body as { definitions: AgentDefinition[]; problems: unknown[] };
  assert.deepEqual(list.problems, []);
  assert.deepEqual(
    list.definitions.map((definition) => definition.id),
    ["worker", "reviewer", "orchestrator", "planner", "integration-worker"],
  );
  for (const definition of list.definitions) {
    assert.ok(Value.Check(AgentDefinitionSchema, definition));
    assert.equal(definition.bundled, true);
  }

  // POST creates a custom definition; PUT edits it; GET reads it.
  const created = await postJson(`${daemon.url}/api/agent-definitions`, daemon.token, {
    id: "rust-reviewer",
    name: "Rust Reviewer",
    role: "reviewer",
    skills: [],
    allowedTools: ["bash", "read_file"],
    body: "You are a Rust reviewer. RUST_REVIEWER_MARKER",
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const definition = created.body as AgentDefinition;
  assert.ok(Value.Check(AgentDefinitionSchema, definition));
  assert.equal(definition.id, "rust-reviewer");
  assert.equal(definition.bundled, false);
  assert.equal(definition.model, null);
  assert.equal(definition.environment, null);

  const fetched = await getJson(`${daemon.url}/api/agent-definitions/rust-reviewer`, daemon.token);
  assert.equal(fetched.status, 200);
  assert.match((fetched.body as AgentDefinition).body, /RUST_REVIEWER_MARKER/);

  const updated = await putJson(`${daemon.url}/api/agent-definitions/rust-reviewer`, daemon.token, {
    name: "Rust Reviewer v2",
    role: "reviewer",
    skills: [],
    allowedTools: ["read_file", "grep"],
    model: "faux/m1",
    environment: "default",
    body: "You are a Rust reviewer, second edition. RUST_REVIEWER_V2",
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  assert.match((updated.body as AgentDefinition).body, /RUST_REVIEWER_V2/);
  assert.equal((updated.body as AgentDefinition).model, "faux/m1");

  // A second create of the same id is 409; a bad body is 400 invalid_request.
  await expectError(
    await postJson(`${daemon.url}/api/agent-definitions`, daemon.token, { id: "rust-reviewer", name: "Dup", role: "reviewer", body: "x" }),
    409,
    "already_exists",
  );
  await expectError(
    await postJson(`${daemon.url}/api/agent-definitions`, daemon.token, { name: "No Role", body: "x" }),
    400,
    "invalid_request",
  );

  // A bundled definition is editable and resettable, but not deletable.
  const editBundled = await putJson(`${daemon.url}/api/agent-definitions/worker`, daemon.token, {
    name: "General Worker",
    role: "worker",
    body: "EDITED WORKER PROMPT",
  });
  assert.equal(editBundled.status, 200, JSON.stringify(editBundled.body));
  assert.match((editBundled.body as AgentDefinition).body, /EDITED WORKER PROMPT/);
  const reset = await postJson(`${daemon.url}/api/agent-definitions/worker/reset`, daemon.token, {});
  assert.equal(reset.status, 200, JSON.stringify(reset.body));
  assert.match((reset.body as AgentDefinition).body, /^You are the worker Agent/);
  assert.equal((reset.body as AgentDefinition).bundled, true);
  await expectError(await sendMethod(`${daemon.url}/api/agent-definitions/worker`, daemon.token, "DELETE"), 409, "bundled_definition");

  // A hand-edited file is visible to the API at once; a hand-broken one is a
  // problem with its file and line, and reading it is a clear 400.
  fs.writeFileSync(
    agentDefinitionFile(home, "hand-made"),
    "---\nname: Hand Made\nrole: planner\n---\n\nHAND_MADE_PROMPT\n",
  );
  const afterHandEdit = (await getJson(`${daemon.url}/api/agent-definitions`, daemon.token)).body as {
    definitions: AgentDefinition[];
    problems: unknown[];
  };
  assert.match(afterHandEdit.definitions.find((entry) => entry.id === "hand-made")?.body ?? "", /HAND_MADE_PROMPT/);
  fs.writeFileSync(agentDefinitionFile(home, "broken"), "---\nname: Broken\nrole: planner\ncolour: red\n---\n\nBody.\n");
  const withProblem = (await getJson(`${daemon.url}/api/agent-definitions`, daemon.token)).body as {
    definitions: AgentDefinition[];
    problems: Array<{ file: string; message: string }>;
  };
  assert.ok(Value.Check(AgentDefinitionListSchema, withProblem));
  assert.equal(withProblem.problems[0]?.file, "agent-definitions/broken.md");
  assert.match(withProblem.problems[0]?.message ?? "", /agent-definitions\/broken\.md: line 4: unknown key "colour"/);
  const brokenMessage = await expectError(await getJson(`${daemon.url}/api/agent-definitions/broken`, daemon.token), 400, "invalid_agent_definition");
  assert.match(brokenMessage, /agent-definitions\/broken\.md: line 4/);
  await expectError(await getJson(`${daemon.url}/api/agent-definitions/nobody`, daemon.token), 404, "not_found");

  // DELETE removes a custom definition.
  const deleted = await sendMethod(`${daemon.url}/api/agent-definitions/rust-reviewer`, daemon.token, "DELETE");
  assert.equal(deleted.status, 204);
  await expectError(await getJson(`${daemon.url}/api/agent-definitions/rust-reviewer`, daemon.token), 404, "not_found");

  // GET /api/workflows: the built-in Workflows, their Slots and their Roles.
  const workflows = await getJson(`${daemon.url}/api/workflows`, daemon.token);
  assert.equal(workflows.status, 200);
  assert.ok(Value.Check(WorkflowListSchema, workflows.body), JSON.stringify(workflows.body));
  assert.deepEqual(workflows.body, {
    workflows: [
      {
        name: "one-shot",
        title: "One-shot: a worker carries out the task, and a reviewer accepts it or asks for changes.",
        slots: [
          { id: "worker", role: "worker", name: "Worker" },
          { id: "reviewer", role: "reviewer", name: "Reviewer" },
        ],
        defaultBindings: { worker: "worker", reviewer: "reviewer" },
        // Ticket 21: the options a launch may set for this Workflow (none here).
        options: [],
      },
      {
        name: "planned-one-shot",
        title:
          "Planned one-shot: the worker submits a Plan, the reviewer approves it, and the worker completes its tasks in order.",
        slots: [
          { id: "worker", role: "worker", name: "Worker" },
          { id: "reviewer", role: "reviewer", name: "Reviewer" },
        ],
        defaultBindings: { worker: "worker", reviewer: "reviewer" },
        options: [],
      },
      {
        name: "multi-task",
        title:
          "Multi-task: an orchestrator delegates to Subagents (one at a time or several in parallel) and a reviewer " +
          "accepts its overall result; the option orchestratorWrites gives the orchestrator its own Overlay to write in.",
        slots: [
          { id: "orchestrator", role: "orchestrator", name: "Orchestrator" },
          { id: "reviewer", role: "reviewer", name: "Reviewer" },
        ],
        defaultBindings: { orchestrator: "orchestrator", reviewer: "reviewer" },
        // Ticket 21: the multi-task Workflow's option, and the Slot it changes.
        options: [
          {
            name: "orchestratorWrites",
            type: "boolean",
            default: false,
            description:
              "give the orchestrator its own Overlay over the Sandbox to write in (integrated fast-forward when its " +
              "result is accepted), instead of a read-only view of the Sandbox",
            slots: ["orchestrator"],
          },
        ],
      },
      // Ticket 32: the planner Workflow, its planner Slot (read-only) and its reviewer.
      {
        name: "planner",
        title:
          "Planner: the planner turns a goal into a set of GitHub issues (an epic label, native blocked-by edges, " +
          "tracer-bullet slices with acceptance criteria); the reviewer approves the set before anything is created.",
        slots: [
          { id: "planner", role: "planner", name: "Planner" },
          { id: "reviewer", role: "reviewer", name: "Reviewer" },
        ],
        defaultBindings: { planner: "planner", reviewer: "reviewer" },
        options: [],
      },
      // Ticket 33: the epic-issue Workflow — one issue of an epic, one pull
      // request, bound until the human merges it.
      {
        name: "epic-issue",
        title:
          "Epic issue: a worker implements one GitHub issue on a branch, its reviewer accepts the work, then the " +
          "worker opens one pull request, stays bound to it and finishes when the human merges or closes it. " +
          "Nothing merges automatically.",
        slots: [
          { id: "worker", role: "worker", name: "Issue worker" },
          { id: "reviewer", role: "reviewer", name: "Reviewer" },
        ],
        defaultBindings: { worker: "worker", reviewer: "reviewer" },
        options: [],
      },
    ],
  });
  await expectError(await postJson(`${daemon.url}/api/workflows`, daemon.token, {}), 405, "method_not_allowed");
});
