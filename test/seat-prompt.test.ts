/**
 * What the Factory generates into an Agent's system prompt from the Workflow:
 * the Workspace and Control tools of its Slot, and how it may wait.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { AGENT_GENERIC_TOOLS } from "../src/schema.ts";
import { offeredControlTools } from "../src/sessions/control-tools.ts";
import { systemPromptFor, waitingSection } from "../src/sessions/environment-prompt.ts";
import { controlToolsSection, workspaceSection, type AgentSeat } from "../src/sessions/seat-prompt.ts";
import { waitControlTool } from "../src/sessions/wait.ts";
import { watchControlTool } from "../src/sessions/watch.ts";
import { WAIT_EVENT_KINDS } from "../src/sessions/bus.ts";
import { BUILTIN_WORKFLOWS } from "../src/workflows/registry.ts";
import { effectiveSlot } from "../src/workflows/index.ts";

const NOTHING = { epic: false, issue: false, "git-identity": false };
const EVERYTHING = { epic: true, issue: true, "git-identity": true };

function seatOf(workflowName: string, slotId: string, options: Partial<AgentSeat> & { has?: typeof NOTHING } = {}): AgentSeat {
  const workflow = BUILTIN_WORKFLOWS.find((entry) => entry.name === workflowName);
  const slot = workflow?.slots.find((entry) => entry.id === slotId);
  assert.ok(workflow !== undefined && slot !== undefined);
  return {
    workflow: workflow.name,
    slot: options.slot ?? slot,
    controlTools: offeredControlTools(workflow.controlTools, { role: slot.role, has: options.has ?? NOTHING }),
    allowedTools: options.allowedTools ?? AGENT_GENERIC_TOOLS,
  };
}

test("every built-in Slot is told exactly the control tools its Agent is offered", () => {
  for (const workflow of BUILTIN_WORKFLOWS) {
    for (const slot of workflow.slots) {
      const seat = seatOf(workflow.name, slot.id, { has: EVERYTHING });
      const section = controlToolsSection(seat);
      const listed = [...section.matchAll(/^- ([a-z_]+): /gm)].map((match) => match[1]);
      assert.deepEqual(
        listed,
        workflow.controlTools.filter((tool) => tool.roles.includes(slot.role)).map((tool) => tool.name),
        `${workflow.name}/${slot.id}`,
      );
      assert.ok(section.includes(`the ${slot.name} Slot of a \`${workflow.name}\` Workflow run`));
      // Every tool legal in one of the Slot's states is among them.
      for (const state of Object.values(workflow.states)) {
        if (state.kind !== "agent" || state.slot !== slot.id) continue;
        for (const name of state.legal) assert.ok(listed.includes(name), `${workflow.name}/${slot.id} has ${name}`);
      }
    }
  }
});

test("start_issues is only offered in an epic run, and watch only with a Git identity", () => {
  assert.equal(controlToolsSection(seatOf("multi-task", "orchestrator")).includes("start_issues"), false);
  assert.ok(controlToolsSection(seatOf("multi-task", "orchestrator", { has: EVERYTHING })).includes("- start_issues: "));
  assert.deepEqual(offeredControlTools([watchControlTool()], { role: "worker", has: NOTHING }), []);
  assert.equal(offeredControlTools([watchControlTool()], { role: "worker", has: EVERYTHING }).length, 1);
});

test("the Workspace follows the Slot's overlay, its Notes and the tools its definition allows", () => {
  const worker = workspaceSection(seatOf("one-shot", "worker"));
  assert.match(worker, /\/sandbox is your own Overlay/);
  assert.equal(worker.includes("/notes"), false, "the worker has no Notes and hears of none");
  assert.match(worker, /background: true/);
  assert.match(worker, /handing work over for review ends the Container/);

  const reviewer = workspaceSection(seatOf("one-shot", "reviewer"));
  assert.match(reviewer, /\/sandbox is a fresh view for each round/);
  assert.match(reviewer, /\/notes is your Notes/);

  const readOnly = ["list_dir", "read_file", "grep", "read_image"];
  const orchestrator = workspaceSection(seatOf("multi-task", "orchestrator", { allowedTools: readOnly }));
  assert.match(orchestrator, /read-only view of the Sandbox/);
  assert.equal(/bash|edit_file|write_file/.test(orchestrator), false, "tools it does not have are not named");

  const workflow = BUILTIN_WORKFLOWS.find((entry) => entry.name === "multi-task");
  const slot = workflow?.slots.find((entry) => entry.id === "orchestrator");
  assert.ok(slot !== undefined);
  const writes = workspaceSection(
    seatOf("multi-task", "orchestrator", { slot: effectiveSlot(slot, { orchestratorWrites: true }) }),
  );
  assert.match(writes, /\/sandbox is your own Overlay/);
});

test("the Waiting section names only what the Agent can wait for, and says that any message wakes it", () => {
  const plain = waitingSection({ watch: false, subagents: false });
  assert.equal(/github|child_finished|`watch/.test(plain), false);
  assert.match(plain, /it is not a filter\. Any message for you ends the wait/);
  const full = waitingSection();
  assert.match(full, /one pull request and one issue at the same time/);
  assert.match(full, /child_finished/);

  const environment = {
    id: "default",
    name: "Default",
    description: "",
    cachePaths: [],
    nestedPodman: false,
    limits: { memoryMb: 1536, cpus: 1, pids: null },
  } as unknown as Parameters<typeof systemPromptFor>[1];
  const prompt = systemPromptFor("ROLE", environment, [], { seat: seatOf("one-shot", "worker"), watch: false });
  const order = ["ROLE", "## Workspace", "## Control tools", "## Environment", "## Waiting"].map((part) => prompt.indexOf(part));
  assert.ok(order.every((at, index) => at >= 0 && (index === 0 || at > (order[index - 1] as number))), order.join());
  assert.match(prompt, /at most 1\.5 GB of memory and 1 CPU, .*exit code 137/s);
  assert.equal(prompt.includes("child_finished"), false, "a worker starts no Subagents");
});

test("wait.for is an enum of the event kinds in the tool's schema", () => {
  const schema = JSON.parse(JSON.stringify(waitControlTool().parameters)) as {
    properties: { for: { items: { enum: string[] } } };
  };
  assert.deepEqual(schema.properties.for.items.enum, [...WAIT_EVENT_KINDS]);
});
