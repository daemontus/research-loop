/**
 * What an Agent is told about its **seat**: the Slot it fills in this Workflow
 * run, what is mounted where, and the control tools it was given.
 *
 * An Agent definition holds a Role's doctrine only, because the same
 * definition is bound into different Workflows (the general worker runs
 * one-shot tasks, planned tasks and epic issues). Everything that depends on
 * the Workflow is generated here from the `WorkflowDefinition`, so a prompt can
 * never name a tool the Agent does not have or a mount that is not there.
 */
import type { SlotSpec } from "../workflows/types.ts";
import type { ControlToolSpec } from "./control-tools.ts";

/** The seat one Agent fills, as its system prompt describes it. */
export interface AgentSeat {
  /** The Workflow's name (`one-shot`). */
  workflow: string;
  /** The Slot, with the overlay this Session really gives it. */
  slot: SlotSpec;
  /** The Workflow's control tools this Agent is offered (`wait` and `watch` have a section of their own). */
  controlTools: readonly ControlToolSpec[];
  /** The generic tools the Agent definition allows. */
  allowedTools: readonly string[];
}

/** What /sandbox is for a Slot, by its overlay. */
function sandboxLine(slot: SlotSpec): string {
  switch (slot.overlay) {
    case "persistent":
      return (
        "- /sandbox is your own Overlay of the Sandbox: the files your work lives in. What you write there stays " +
        "yours for the whole run; when you hand work over it is frozen into a Checkpoint, and you carry on from there."
      );
    case "scratch":
      return (
        "- /sandbox is a fresh view for each round: the Checkpoint under review, or the Sandbox as integrated so " +
        "far when there is none. Whatever you change there is discarded when the round ends and never touches the " +
        "Checkpoint, the work under review or what is integrated. Some rounds mount it read-only."
      );
    case "read-only":
      return (
        "- /sandbox is a read-only view of the Sandbox as integrated so far, refreshed for every turn of yours: " +
        "nothing you do can change it."
      );
  }
}

/** The `## Workspace` section: the mounts this Slot has and the tools that work on them. */
export function workspaceSection(seat: AgentSeat): string {
  const allowed = new Set(seat.allowedTools);
  const lines = ["## Workspace", "", sandboxLine(seat.slot)];
  if (seat.slot.notes !== undefined) {
    lines.push(
      "- /notes is your Notes: a small persistent area that survives the rounds and is deleted when the work is " +
        "accepted. Keep there what the next round needs to know.",
    );
  }
  lines.push(
    "- /scratch is your own scratch space. Nobody else sees it and it is not part of any result.",
    "- /skills is a read-only view of the skills installed for this Session: read a skill's " +
      "/skills/<name>/SKILL.md before doing work it covers.",
    "- Relative paths in your tools are relative to /sandbox.",
  );
  const files = [
    allowed.has("grep") ? "grep to find code or text" : null,
    allowed.has("read_file") ? "read_file with offset/limit to read just the lines you need" : null,
    allowed.has("edit_file") && seat.slot.overlay !== "read-only" ? "edit_file for targeted changes" : null,
    allowed.has("write_file") && seat.slot.overlay !== "read-only" ? "write_file for new files" : null,
  ].filter((entry) => entry !== null);
  if (files.length > 0) {
    lines.push(
      `- For files prefer the dedicated tools: ${files.join(", ")}.` +
        (allowed.has("bash") ? " Keep bash for running programs, builds, tests and git." : ""),
    );
  }
  if (allowed.has("bash")) {
    lines.push(
      "- bash is a fresh login shell each time, in the working directory you last set with `cwd`.",
      "- bash with `background: true` starts a Job and returns at once with its id: the command runs on in your " +
        "Container, writes to /scratch/jobs/<id>.log, and a message reaches you at your next turn boundary when it " +
        "ends. job_status lists your Jobs, job_output reads a Job's log and job_kill stops one. Use it for long " +
        "builds and test runs so you can keep working. A Job dies with your Container" +
        (seat.slot.overlay === "persistent" ? ", and handing work over for review ends the Container" : "") +
        ".",
    );
  }
  return lines.join("\n");
}

/** The first sentence of a tool's description: the whole of it is in the tool declaration already. */
function firstSentence(text: string): string {
  const end = text.search(/\.\s/);
  return end === -1 ? text : text.slice(0, end + 1);
}

/** The `## Control tools` section: the Slot's place in the Workflow and the tools that hand over. */
export function controlToolsSection(seat: AgentSeat): string {
  return [
    "## Control tools",
    "",
    `You fill the ${seat.slot.name} Slot of a \`${seat.workflow}\` Workflow run. A turn ends with exactly one control ` +
      "tool call, and it must be the only tool call in its turn: nothing moves on until you make it. The message " +
      "that opens your turn says what is expected; a call that does not fit the moment comes back as a correction " +
      "and changes nothing.",
    ...seat.controlTools.map((tool) => `- ${tool.name}: ${firstSentence(tool.description)}`),
  ].join("\n");
}
