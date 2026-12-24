/**
 * Whether a Project is ready: the checks of `src/projects/readiness.ts` over
 * stub services, which image an Environment's tools are read from, and the
 * upgrade of a default Environment nobody edited.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { ContainerRuntime } from "../src/container/types.ts";
import { FactoryStore } from "../src/daemon/store.ts";
import {
  DEFAULT_ENVIRONMENT_DOCKERFILE,
  environmentDockerfilePath,
  environmentHash,
  environmentTag,
  FORMER_DEFAULT_DESCRIPTION,
} from "../src/environments/default-environment.ts";
import { EnvironmentService } from "../src/environments/service.ts";
import { projectReadiness, type ReadinessServices } from "../src/projects/readiness.ts";
import type { Environment, GitIdentity, Project, Provider, Skill } from "../src/schema.ts";

const PROJECT: Project = {
  id: "widget",
  name: "Widgets",
  repo: { url: "https://github.com/example/widgets", branch: null },
  environment: "rust",
  workflow: null,
  model: "anthropic/opus",
  bindings: {},
  skills: [],
  secrets: ["PROJECT_KEY"],
  identity: "bot",
  recipients: [],
  allowlist: ["octocat"],
  replyToMentions: false,
  options: {},
  limits: {},
  tokenBudget: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function services(changes: Partial<ReadinessServices> = {}): ReadinessServices {
  return {
    projects: { forRepository: () => ({ project: PROJECT, ambiguous: [] }) },
    environments: {
      find: (id) => ({ id, built: true, builtIn: false }) as Environment,
      imageTools: async () => ({ git: true, gh: true }),
    },
    providers: { list: () => [{ id: "anthropic", hasKey: true, builtIn: false } as Provider] },
    secrets: { has: () => true },
    skills: { find: (name) => ({ name }) as Skill },
    gitIdentities: { find: (id) => ({ id, hasToken: true }) as GitIdentity },
    ...changes,
  };
}

async function problems(project: Project, changes: Partial<ReadinessServices> = {}): Promise<string[]> {
  const report = await projectReadiness(project, services(changes));
  const failing = report.checks.filter((check) => !check.ok);
  assert.equal(report.ready, failing.length === 0);
  assert.ok(failing.every((check) => check.remediation !== ""), "every problem says what to do");
  return failing.map((check) => check.name);
}

test("a complete Project is ready, and each thing that is missing is one problem", async () => {
  assert.deepEqual(await problems(PROJECT), []);
  assert.deepEqual(
    await problems(PROJECT, {
      environments: { find: (id) => ({ id, built: true, builtIn: false }) as Environment, imageTools: async () => ({ git: true, gh: false }) },
    }),
    ["environment-tools"],
  );
  assert.deepEqual(
    await problems(PROJECT, {
      environments: { find: (id) => ({ id, built: false, builtIn: false }) as Environment, imageTools: async () => null },
    }),
    ["environment"],
  );
  assert.deepEqual(await problems({ ...PROJECT, model: null }), ["model"]);
  assert.deepEqual(await problems({ ...PROJECT, model: "openai/x" }), ["provider"]);
  assert.deepEqual(await problems(PROJECT, { secrets: { has: () => false } }), ["secrets"]);
  assert.deepEqual(await problems({ ...PROJECT, skills: ["gone"] }, { skills: { find: () => null } }), ["skills"]);
  assert.deepEqual(
    await problems(PROJECT, { gitIdentities: { find: (id) => ({ id, hasToken: false }) as GitIdentity } }),
    ["identity"],
  );
  assert.deepEqual(await problems({ ...PROJECT, allowlist: [] }), ["mentions"]);
  assert.deepEqual(await problems({ ...PROJECT, identity: null }), ["mentions"]);
  assert.deepEqual(
    await problems(PROJECT, { projects: { forRepository: () => ({ project: null, ambiguous: ["widget", "other"] }) } }),
    ["mentions"],
  );
});

test("a Project on a local repository needs neither GitHub tools nor an Allowlist", async () => {
  const local = { ...PROJECT, repo: { url: "/srv/repo.git", branch: null }, identity: null, allowlist: [] };
  const environments = {
    find: (id: string) => ({ id, built: true, builtIn: false }) as Environment,
    imageTools: async () => assert.fail("no image is started"),
  };
  assert.deepEqual(await problems(local, { environments }), []);
});

test("an image is started once for its tools, and again only after a start that failed", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-readiness-"));
  const store = new FactoryStore(path.join(home, "factory.db"));
  t.after(() => {
    store.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const answers = ["", "/usr/bin/git\nprobed\n"];
  let starts = 0;
  const containers = {
    runOnce: async () => ({ code: 0, stdout: answers[Math.min(starts++, 1)] ?? "" }),
  } as unknown as ContainerRuntime;
  const environments = new EnvironmentService({ home, store, containers });
  environments.ensureBuiltin();
  assert.equal(await environments.imageTools("default"), null, "no image yet");
  const hash = environmentHash(DEFAULT_ENVIRONMENT_DOCKERFILE);
  store.setEnvironmentBuild("default", {
    image: environmentTag(hash),
    imageId: "sha256:one",
    builtHash: hash,
    builtAt: "2026-01-01T00:00:00.000Z",
    buildLog: "",
    buildError: null,
  });
  assert.equal(await environments.imageTools("default"), null, "the image could not be started");
  assert.deepEqual(await environments.imageTools("default"), { git: true, gh: false });
  assert.deepEqual(await environments.imageTools("default"), { git: true, gh: false });
  assert.equal(starts, 2);
});

test("a default Environment nobody edited gains git and gh at start; an edited one is left alone", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-default-env-"));
  const store = new FactoryStore(path.join(home, "factory.db"));
  t.after(() => {
    store.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const environments = new EnvironmentService({ home, store, containers: {} as ContainerRuntime });
  assert.match(environments.ensureBuiltin().dockerfile, /install .*git gh/);

  const former = `# pat-a-mat default Environment.
# bash and coreutils are all an Environment has to provide.
FROM debian:stable-slim
LABEL pat-a-mat.environment="default"
RUN echo "pat-a-mat default Environment" > /etc/pat-a-mat-environment
`;
  fs.writeFileSync(environmentDockerfilePath(home), former);
  store.updateEnvironment("default", { description: FORMER_DEFAULT_DESCRIPTION });
  const upgraded = environments.ensureBuiltin();
  assert.equal(upgraded.dockerfile, DEFAULT_ENVIRONMENT_DOCKERFILE);
  assert.match(upgraded.description, /git and gh/);

  fs.writeFileSync(environmentDockerfilePath(home), `${former}ENV MINE=1\n`);
  assert.match(environments.ensureBuiltin().dockerfile, /MINE=1/);
});
