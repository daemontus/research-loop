/**
 * `watch`: the Control tool that binds an Agent to a GitHub pull request or
 * issue (ticket 31).
 *
 * A `watch` call is a control tool — it must be the only tool call in its
 * turn, and every Role of every Workflow may call it when the Session has a Git
 * identity — but it is **not** a
 * handoff and it does **not** end the turn: the Agent gets the result back and
 * goes on, normally with `wait { "for": ["github_comment", …] }`. It changes
 * nothing of the Workflow's state: no transition runs, the Session's status
 * stays where it is, and a Workflow never sees it.
 *
 * What it does is the Factory's: it makes the **Binding** (the link between
 * this Agent and the single pull request or issue it is responsible for), reads
 * the resource through the GitHub API client, and puts the resource on the
 * `EventSource`'s watch. A refusal — no Git identity, a malformed reference, a
 * pull request that already has an Agent bound to it — is a `Correction:` tool
 * result and changes nothing.
 */
import { Type } from "typebox";

import { WATCH_TOOL_NAME } from "../github/watch.ts";
import type { ControlToolSpec } from "./control-tools.ts";

/**
 * The `watch` control tool as every Agent is given it: legal in every state of
 * every Workflow, for every Role, and never declared by a Workflow. Only a run
 * with a Git identity is offered it: without one nothing can be read.
 */
export function watchControlTool(): ControlToolSpec {
  return {
    name: WATCH_TOOL_NAME,
    label: "Watch",
    description:
      "Bind yourself to the GitHub pull request or issue you are responsible for. Give the kind (`pr` or `issue`) " +
      "and a reference: the whole URL (https://github.com/<owner>/<repo>/pull/<n> or .../issues/<n>), " +
      "`<owner>/<repo>#<n>`, or `#<n>` inside a Project. An Agent holds one Binding per kind — at most one pull " +
      "request and at most one issue at a time — and at most one Agent is bound to a pull request or issue. Once " +
      "you are bound, the Factory watches it for you: comments, " +
      "reviews, CI results and its being merged or closed reach you as wake messages when you `wait` for the " +
      "`github_*` event kinds. Never poll GitHub in a loop of `bash` calls. Watching changes nothing of the " +
      "Session's state and does not end your turn: you go on, normally with `wait`. It must be the only tool call " +
      "in its turn.",
    roles: ["worker", "reviewer", "orchestrator", "planner"],
    parameters: Type.Object({
      github: Type.Union([Type.Literal("pr"), Type.Literal("issue")], {
        description: "the kind of resource to watch: `pr` for a pull request, `issue` for an issue",
      }),
      ref: Type.String({
        description:
          "the pull request or issue to watch: its URL (https://github.com/<owner>/<repo>/pull/<n> or " +
          ".../issues/<n>), `<owner>/<repo>#<n>`, or `#<n>` inside a Project with a GitHub repository",
      }),
    }),
    accepted: "You are watching it.",
    subscribe: true,
    alwaysLegal: true,
    needs: "git-identity",
  };
}

export { WATCH_TOOL_NAME };
