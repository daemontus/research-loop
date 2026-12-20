> Snapshot of the pat-a-mat v2 spec (published as daemontus/research-loop#1). Domain terms are defined in `GLOSSARY.md`; the major decisions have ADRs in `docs/adr/`. In this session the tickets in `docs/v2/tickets/` replace GitHub issues.

## Problem Statement

research-loop v1 works: a researcher agent and an advisor agent loop through plan, work and review, and produce real results. But running it day to day has become painful.

- **One UI per run.** Every run starts its own control plane, UI, port and pair of containers. I have to remember where the live sessions are, how many are running and what they're using. Nothing sees all of them at once.
- **Configuration happens on the command line.** There are about 40 CLI flags, a `pi_config.json`, API keys taken from environment variables, and "toolbox variants" that are Docker build arguments I have to build by hand. There is no place to manage:
  - providers;
  - per-provider limits, so I hit hourly and concurrency limits;
  - secrets for agents, such as an OpenAlex key;
  - git identities;
  - environments.
- **There is one fixed flow.** A researcher and an advisor run, and subagents run strictly one at a time. I can't choose a lighter or heavier process for a task, swap in a specialised reviewer (for example one that knows Rust), or run independent parts in parallel.
- **Disk usage explodes.** Advisors copy the researcher's workspace to reproduce results and never clean up. One run used 8.4 GB in the advisor sandbox alone. I also can't see how much disk each run uses.
- **There is no GitHub integration.** Agents can't land mergeable PRs, take part in real review rounds, or react to comments and CI. Ideally, one agent turns a plan into issues, and an orchestrator runs workers that each land one PR for me to merge.
- **Tools are basic.** Tool calls run one at a time and block. There are no background jobs, and agents have no proper way to wait for something outside the session; they fall back to `sleep`.
- **The UI gets laggy on long sessions.** It sends and renders the whole history at once.
- **Compaction is one heuristic and can't be configured.** Some providers limit output tokens per session, which rules out naive summarisation.
- **Agents can't use containers.** Docker-in-Docker is a security problem.

## Solution

Rebuild the project as **pat-a-mat**, a *software factory*.

- **One long-running daemon per machine** runs every agent loop on the host. It owns all configuration and serves **one dashboard** for everything running on the machine.
- **Agents act only through tools** that execute inside rootless Podman sandboxes. API keys never enter a container.
- **The dashboard covers everything:**
  - providers and models with concurrency and budget limits;
  - secrets;
  - git identities;
  - environments, i.e. Dockerfiles built by the factory;
  - skills;
  - projects, i.e. GitHub repos with defaults;
  - a session launcher;
  - a lazily loaded view that goes from all sessions, to one session's task tree, to one agent's transcript;
  - disk usage, cost and notifications.
- **Workflows are composable code.** Examples are one-shot, planned one-shot and multi-task. A workflow names *slots*, which are filled at launch by *agent definitions* edited in the dashboard. Multi-task orchestrators run subagents in parallel. Each subagent works in its own copy-on-write overlay and is integrated back with fast-forward-only semantics.
- **Reviewers are short-lived.** Each reviewer sees a frozen checkpoint and only keeps a small notes directory.
- **GitHub integration uses a bot account:**
  - agents push branches, open PRs, respond to reviews and fix CI;
  - they **watch** PRs and issues and **wait** for events without burning tokens;
  - allowlisted users start sessions with `@mention` commands on configured projects;
  - the end state is a pile of PRs that I merge one by one.
- **Tooling is upgraded:**
  - parallel tool calls;
  - background jobs that always report completion;
  - a `wait` control tool;
  - four compaction strategies to choose from, including an LLM-driven "triage walk".

## User Stories

### Factory and dashboard
1. As an operator, I want one daemon per machine that runs all my sessions, so that I never have to remember which terminal or port a run lives on.
2. As an operator, I want to start the daemon as a systemd user service (Linux) or a launchd agent (macOS), so that it survives logouts and reboots.
3. As an operator, I want a first-run setup that checks Podman, adds my first provider, builds my first environment and optionally adds a GitHub identity, so that I can get started without reading a manual.
4. As an operator, I want the dashboard to be protected by a token and bound to localhost by default, with an opt-in bind to LAN or Tailscale, so that nobody else on my network can drive my agents.
5. As an operator, I want a home page listing every session with its status, rough progress, active agents, cost and disk usage, so that I can see the state of the whole factory at a glance.
6. As an operator, I want to open a session and see its task tree, plans, statuses and reviews without loading any transcript, so that the page stays fast on huge sessions.
7. As an operator, I want to open a single agent and see its transcript as a windowed, paged list that streams live, so that long transcripts never make the browser lag.
8. As an operator, I want one-shot sessions to open straight to the agent transcript, so that I don't click through an empty task tree.
9. As an operator, I want to pause a session, which stops new model requests and releases its provider slots, so that I can free capacity for something more urgent.
10. As an operator, I want to resume a paused session exactly where it stopped, so that pausing costs no work.
11. As an operator, I want to abort a session, so that I can stop a run that has gone wrong.
12. As an operator, I want sessions to resume exactly where they stopped after a daemon restart or machine reboot, so that crashes and updates don't lose conversations.
13. As an operator, I want to send a message to any agent in a session's tree, so that I can steer any part of the work.
14. As an operator, I want a "needs you" inbox listing final approvals and blocked sessions, so that I know when I'm the bottleneck.
15. As an operator, I want a thin CLI (`launch`, `ls`, `pause`, `resume`, `abort`, `message`, `export`) that talks to the daemon, so that I can script the factory and use it over SSH.

### Providers and limits
16. As an operator, I want to add providers from the built-in catalog (Anthropic, OpenRouter, OpenCode, Bedrock and others) with their API keys in the dashboard, so that I don't have to manage environment variables.
17. As an operator, I want to add custom OpenAI-compatible endpoints with a base URL and key, so that I can use any compatible service.
18. As an operator, I want model metadata (context window, max output, reasoning levels) discovered automatically and editable, so that limits are right even when discovery fails.
19. As an operator, I want to set a maximum number of concurrent in-flight requests per provider, with optional overrides per model, so that I stay within concurrency limits.
20. As an operator, I want an optional budget of requests per time window for each provider, so that I don't hit hourly or five-hour limits.
21. As an operator, I want adaptive backoff on rate-limit and usage-limit errors, plus v1's long outage retry, so that sessions survive provider trouble without my help.
22. As an operator, I want agents that are waiting for a provider slot to be marked "queued" in the dashboard, so that I can tell throttling from a hang.

### Secrets, identities, notifications
23. As an operator, I want to store named secrets in the dashboard and choose which ones each session can use, so that agents get only the credentials they need.
24. As an operator, I want a clear warning when I grant a secret that the agent can read it, and that I should rotate and cap the key, so that I make an informed choice.
25. As an operator, I want secret values removed from tool output before they reach the LLM, the transcripts or the UI, so that keys don't end up in provider logs.
26. As an operator, I want to configure a GitHub bot identity (a dedicated account with a fine-grained token), so that agents act on GitHub as a recognisable bot.
27. As an operator, I want git operations inside the sandbox to authenticate through a credential helper tied to the session's identity, so that `git push` and `gh` just work.
28. As an operator, I want to configure SMTP once (with a Gmail preset and an app password), so that the factory can email me.
29. As an operator, I want to set the email recipients for each session, defaulting to my address and pre-filled from the project, so that I can run tasks for other people or for repos with several maintainers.
30. As a recipient, I want emails about final approvals, blocked sessions, PRs ready for review, and finished or failed sessions, with the result summary and PR links included, so that I can act without access to the dashboard.
31. As an operator, I want browser notifications for the same events, so that I notice them while the dashboard is open.

### Environments and skills
32. As an operator, I want to create, edit and delete Dockerfiles in the dashboard and have the factory build them, with a visible build log, so that I never build images by hand.
33. As an operator, I want builds tagged by content hash and rebuilt when the Dockerfile changes or when I ask, so that I always know which image a session ran.
34. As an operator, I want any image with bash and coreutils to work as an environment, with harness helpers (such as ripgrep) mounted in automatically, so that my Dockerfiles need nothing specific to the factory.
35. As an operator, I want to write a short description of each environment for agents (what's installed, cache paths, quirks), so that agents use the environment correctly.
36. As an operator, I want to declare cache paths for each environment (for example a Cargo target directory and registry), so that build output never pollutes the sandbox or causes merge conflicts.
37. As an operator, I want to allow nested rootless Podman for each environment, off by default, so that agents can build and run containers when a task needs it.
38. As an operator, I want a skill library where I install skills from skills.sh or add local ones and pin them, so that I can reuse skills across sessions.
39. As an operator, I want to choose skills for each session or each slot at launch, so that agents start with the right knowledge.
40. As an agent, I want to propose installing another skill at runtime, with my reviewer's approval, so that I can pick up knowledge I find I need.

### Launching sessions
41. As an operator, I want to launch a session by typing a prompt or uploading a prompt file, so that I can give long instructions.
42. As an operator, I want to start the sandbox empty, from a cloned repo (choosing the branch and identity), from a host path inside configured import roots, or from an uploaded archive, so that I can work from whatever material I have.
43. As an operator, I want host-path imports limited to configured import roots, so that a session can't be pointed at arbitrary files on my machine.
44. As an operator, I want to use a GitHub issue as the session's prompt, so that work can start from the tracker.
45. As an operator, I want to choose a workflow and bind each of its slots to an agent definition (for example swapping in a Rust reviewer), so that I can tune the process per task.
46. As an operator, I want to choose a model for each slot, and to define tiers (for example `fast` and `strong`) that map to different slot bindings, so that orchestrators can match effort to difficulty without picking raw models.
47. As an operator, I want to choose an environment for each slot, so that different roles can run in different images.
48. As an operator, I want advanced options (tree limits, token budget, compaction strategy and model, timeouts, final-approval toggle) to have sensible defaults in a collapsed panel, so that simple launches stay simple.
49. As an operator, I want to save launch configurations inside projects, so that I don't repeat the same setup.

### Agents and workflows
50. As an operator, I want agent definitions (a system prompt, role, default skills, allowed tools and optional default model and environment) that I can edit in the dashboard, so that I can make specialised agents without code changes.
51. As a developer, I want workflows defined in TypeScript with typed slots and a declared state machine, so that I can add new workflows with confidence.
52. As an operator, I want a **one-shot** workflow, in which a worker does the task and a reviewer accepts it or requests changes, so that simple tasks have a minimal process.
53. As an operator, I want a **planned one-shot** workflow, in which the worker proposes a structured plan, the reviewer approves it, and the reviewer approves each task in order, so that medium tasks stay on track.
54. As a worker, I want to submit a plan in chunks (begin, add tasks, submit), so that long plans don't fail as one huge tool call.
55. As a worker, I want to propose amendments that add, remove or change tasks not yet done, with reviewer approval, so that plans can adapt to what I learn.
56. As an operator, I want a **multi-task** workflow, in which a read-only orchestrator splits the work and proposes subagents (each one-shot, planned or multi-task, with a tier), so that large tasks can be split up and run in parallel.
57. As an orchestrator, I want to propose several subagents at once and have them run in parallel, up to the session's limits, so that independent work finishes sooner.
58. As an operator, I want an option that lets the orchestrator write to the sandbox through its own overlay, so that small integration fixes don't always need a subagent.
59. As an operator, I want every tree limit (depth, concurrent agents, total spawned) to be optional, with generous defaults (6, 16, unlimited), so that complex tasks aren't throttled for no reason.
60. As an operator, I want an optional token budget for each session that pauses the session and asks me when it is exhausted, so that a runaway can't drain my account.
61. As an agent, I want each handoff to be an explicit control tool checked against the workflow's state machine, with a correction when I make an illegal move, so that protocol errors are caught right away.
62. As an operator, I want local sessions to end with my final approval (on by default; it can be turned off), so that nothing is declared done without me.

### Sandboxes, review, integration, disk
63. As an operator, I want exactly one researcher sandbox per session, stored as a stack of immutable layers, so that the session has one source of truth.
64. As a parallel worker, I want my own copy-on-write overlay over the current layer stack, so that I can't trample other workers and they can't trample me.
65. As a reviewer, I want each review round to get a fresh overlay on the worker's frozen checkpoint, plus a notes directory that persists across rounds, so that I can verify freely without copying anything and see exactly what was submitted.
66. As an operator, I want a reviewer's notes deleted when its subagent is accepted, so that verification debris never piles up.
67. As an orchestrator, I want a finished worker's changes applied automatically when none of its paths changed since its checkpoint, so that disjoint parallel work integrates without anyone stepping in.
68. As an orchestrator, I want to receive both versions when changes overlap, and to spawn an integration worker to resolve them, so that conflicts are handled with judgement and not with merge heuristics.
69. As an operator, I want cache paths and gitignored files inside repos excluded from integration, so that build artifacts never cause conflicts.
70. As an operator, I want sandboxes that contain several git repositories, or none, to work the same way, so that tasks like "port feature X from repo A to repo B" are supported.
71. As an operator, I want to see free disk space, and usage per session and per layer, including completed sessions, so that I can manage storage.
72. As an operator, I want a disk guard that pauses all sessions when free space drops below a threshold (default 10 GB), so that the factory never fills the disk.
73. As an operator, I want to **archive** a session (deleting sandbox, caches and scratch, keeping transcripts, plans, reports and statistics), so that I can reclaim space and keep the record.
74. As an operator, I want to **delete** a session's content but keep a tombstone with its title, dates, cost, outcome and PR links, so that my usage history stays complete.
75. As an operator, I want to **purge** a session completely, so that I can remove all trace when I need to.
76. As an operator, I want a warning about unpushed commits, local-only branches, stashes and uncommitted changes in any repo inside the sandbox before I archive or delete it, so that I don't lose work.
77. As an operator, I want to export a sandbox as an archive download, so that I can take results out of the factory.

### Tools, jobs, waiting
78. As an agent, I want `bash` to run each command fresh in a remembered working directory, so that a broken shell state can't wedge me.
79. As an agent, I want to make several tool calls in one turn and have them run in parallel, so that I gather information faster.
80. As an agent, I want to start a `bash` command in the background and get a job id, then check its status, read its output or kill it, so that I can keep working during long builds.
81. As an agent, I want to always get a message when one of my background jobs finishes, so that I never forget a result.
82. As an agent, I want a `wait` control tool that ends my turn and sleeps until a job finishes, a human message arrives, a watched GitHub resource changes, a timer fires or a child agent finishes, so that I never have to run `sleep`.
83. As an operator, I want waiting agents to use no tokens and no provider slots, and their containers to stop after a grace period once they have no running jobs, so that a session waiting days for a review costs nothing.
84. As an operator, I want stopped agents to restart in their containers with their files intact when they wake, so that waiting is invisible to the agent.

### Context compaction
85. As an operator, I want to choose a compaction strategy for each slot: truncation (v1's), threshold summary, triage walk, or handoff restart, so that I can match the strategy to the model and the task.
86. As an operator, I want a separate compaction model on any provider, so that compaction works even when the agent's provider limits output tokens per session.
87. As an operator, I want the triage walk to give the compaction model the whole session as a cached prefix and ask for keep, keep-output, summarize or drop decisions on windows of interactions, so that decisions take future context into account at a reasonable cost.
88. As an operator, I want every compaction logged with its token counts before and after, so that I can compare strategies with real numbers.

### GitHub
89. As an operator, I want projects (a GitHub repo plus defaults for environment, workflow, bindings, skills, secrets, identity, recipients and allowlist), so that GitHub sessions start already configured.
90. As an agent with a GitHub identity, I want a bundled `github` skill describing how to use `gh` for branches, PRs, reviews, comments, CI logs and issue links, and the repo's rules, so that I can work on GitHub well without special tools.
91. As an agent, I want to `watch` a PR or issue and be woken by new comments, reviews, CI results and merge or close events, so that I can respond to reviews and CI without polling by hand.
92. As an operator, I want an agent that owns a PR to stay bound to it until the PR is merged or closed, so that the PR's whole life is handled by one agent.
93. As an operator, I want only one agent bound to a PR at a time, so that agents don't fight over it.
94. As an allowlisted user, I want to write `@pat-a-mat <workflow> "<instructions>"` on an issue in a configured project to start a session bound to that issue, so that I can delegate from GitHub.
95. As an allowlisted user, I want a mention on an issue or PR that already has an agent to be passed to that agent as a message, so that I can steer it from GitHub.
96. As a maintainer, I want mentions from users who aren't allowlisted, or on repos without a project, to be ignored as commands, so that strangers can't spend my budget or reach my secrets.
97. As an operator, I want comments from users who aren't allowlisted to be shown to agents marked as untrusted input that they may only reply to or report, so that prompt injection through comments fails.
98. As an operator, I want agents never to merge into protected branches, so that merging is always my decision.
99. As an operator, I want a **planner** workflow that turns a goal into GitHub issues with dependencies between them, grouped under an epic label, so that I can review the plan on GitHub.
100. As an operator, I want to launch a multi-task session on an epic, so that the orchestrator runs one subagent per issue in dependency order, and each lands one PR.
101. As an operator, I want a dependent issue's subagent to start only after its blocker's PR is merged, branching from the updated main, so that there are no stacked PRs to rebase.
102. As an operator, I want agent PR reviews to be posted as GitHub comment or request-changes reviews, so that agents give real review rounds before I formally approve.

### Cost and history
103. As an operator, I want token usage (input, output, cache read and cache write) and estimated cost for every request, rolled up per agent, session, provider and day, so that I know what everything costs.
104. As an operator, I want usage history to survive deleting a session, so that long-term statistics stay accurate.

## Implementation Decisions

### Codebase and runtime
- A **fresh codebase** in this repo. The v1 code is frozen (moved aside or kept on a branch) and stays runnable for viewing old runs. **No migration** of v1 runs. Proven v1 pieces are ported on purpose:
  - outage and retry policy;
  - the grep tool;
  - recovery of malformed JSON tool arguments;
  - the truncation compaction heuristics;
  - the reviewer doctrine;
  - end-to-end tests with the faux provider.
- The project and package are renamed to **pat-a-mat**.
- **TypeScript (strict)**, run directly by Node (type stripping, with no backend bundler). Typebox schemas are shared by the API, the tool definitions and the configuration.
- LLM access uses **`pi-ai`**. The agent loop is **`pi-agent-core`'s `Agent`**, upgraded to the latest version, behind our own **`AgentRuntime`** interface, so that the loop can be replaced without touching workflows or tools. How the pi hooks are used:
  - `streamFn` or `prepareRequest` hosts the gate for provider slots and pause;
  - `transformContext`, `prepareRequest` and `prepareNextTurn` host compaction;
  - `finishTurn` stops the turn on a handoff;
  - `steer` and `continue` inject job results, wake-up events and human messages;
  - parallel tool execution is turned on;
  - state is rehydrated from the stored messages.

### Process model
- **One daemon per machine, for one user.** It runs on the host and runs **every agent loop**. Containers are only execution sandboxes: each tool call is a `podman exec`.
- **API keys stay on the host.** Secrets enter a container only as per-exec environment variables for sessions that were granted them.
- **Each agent gets its own container** while active: its own mounts, `sleep infinity` as the main process, and one exec per tool call.
- **Idle containers are stopped.** A container stops after a grace period (default 10 minutes) once its agent is waiting and has no running jobs. It restarts with the same mounts when the agent wakes.
- **Every conversation is durable.** The daemon persists each agent's full message log. After a restart, every agent is rehydrated exactly; a tool call that was running during a crash is reported to the model as interrupted.
- **Deployment and access.**
  - The daemon is started with `pat-a-mat serve`, as a systemd user unit or a launchd agent.
  - The data directory defaults to the user's home and can be moved with an environment variable.
  - Token auth; localhost by default, with an opt-in bind address.
  - Coordinating several machines is out of scope.

### Storage
- **SQLite** holds state: sessions, agents, configuration records, usage, tombstones.
- **Plain files** hold what a person might diff or edit: Dockerfiles, agent definitions and custom workflow files.
- **Secrets** live in a separate file readable only by the owner (mode `0600`).
- **Transcripts** are append-only JSONL, one stream per agent.

### Daemon API
- A typed REST API plus **one WebSocket** per client. The client subscribes per view (factory overview, one session's tree, one agent's transcript) and receives only those events.
- Transcripts are always **paged by cursor**; the server never sends a whole history.
- The CLI uses the same API.

### Frontend
- A **React and Vite** single-page app served as static files by the daemon.
- **Windowed lists** (TanStack Virtual) for transcripts and long lists.
- Three levels: the factory overview, the session (task tree, plans, statuses, reviews, no transcripts) and the agent transcript. One-shot sessions skip the session level.

### Container runtime and sandboxes
- **Podman** is the primary runtime: rootless on Linux, and inside `podman machine` on macOS. A Docker backend can sit behind the same `ContainerRuntime` interface as a fallback.
- **Nested rootless Podman** can be switched on per environment and is off by default. Rationale: it needs user namespaces and `/dev/fuse`, but no privileged mode or host socket, which is much safer than Docker-in-Docker.
- **The sandbox store.** Each session has **one sandbox**, a stack of **immutable layers**.
  - **Worker overlays.** A worker gets an **overlay** over the current stack, with its own persistent upper directory.
  - **Submitting** a result freezes the upper directory into a **checkpoint** layer.
  - **Reviewers.** Each review round mounts a fresh overlay on the checkpoint (its writes are discarded) plus a persistent **notes** directory. The notes directory is deleted when the reviewed subagent is accepted.
  - **Integration is fast-forward-only.** A checkpoint becomes a new top layer only if none of its changed paths were changed in the stack since its base. Otherwise nothing is applied, and the orchestrator gets both versions and typically spawns an integration worker. **There is no automatic merging of content.**
  - **Derived files.** Paths declared as caches by the environment live outside the layers: there is a per-agent cache overlay over a shared cache for the session, and its writes are discarded when the agent finishes. Inside any git repo in the sandbox, files matched by `.gitignore` are excluded from conflict checks and dropped at integration.
  - **Flattening.** Stacks are flattened at safe points (no overlays mounted) and when the session completes.
  - **macOS.** Sandbox data lives on the Podman VM's disk, not on a host folder shared into the VM through virtiofs. Importing and exporting go through the daemon.
  - **Interface** (the sandbox store seam): `create(source)`, `openOverlay(base)`, `checkpoint(overlay)`, `openReviewView(checkpoint)`, `integrate(checkpoint) → applied | conflict(paths)`, `flatten()`, `usage()`, `export()`, `scanGitHazards()`, `archive()`.
  - **Sources:** empty, a clone (URL, branch, identity), a host path inside the configured **import roots**, or an uploaded archive.
- **The git hazard scan** runs before archive or delete. For every repo in the sandbox it reports porcelain status, commits not pushed to any remote, and stashes.

### Environments
- An environment is a Dockerfile plus:
  - an agent-facing description, which is injected into the system prompt;
  - the declared cache paths;
  - a nested-Podman flag.
- The only requirement is bash and coreutils. Harness helpers (a static ripgrep and similar) are bind-mounted read-only.
- Images are tagged by the hash of their content. The build log is shown in the dashboard.

### Providers and limits
- Two kinds of provider:
  - catalog providers from pi-ai, configured with an API key;
  - custom OpenAI-compatible endpoints.
- Model metadata is discovered automatically and can be edited.
- **Limits per provider**, optionally overridden per model:
  - a semaphore for **concurrent in-flight requests**;
  - an optional **budget of requests per time window**;
  - **adaptive backoff** on 429 and usage-limit errors;
  - v1's outage retry policy.
- A slot is taken right before each request and released when the stream settles. Paused and waiting agents hold no slots. Agents that are waiting for a slot show as `queued`.

### Agent definitions and workflows
- **An agent definition** is a Markdown file with frontmatter: name, **role** (`worker` | `reviewer` | `orchestrator` | `planner`), default skills, allowed tools, and optional default model and environment. Definitions are edited in the dashboard. Bundled definitions:
  - a general worker;
  - a general reviewer, carrying the ported v1 doctrine;
  - an orchestrator;
  - a planner;
  - an integration worker.
- **A workflow** is TypeScript code. It declares named **slots** with the roles they require, and a **state machine** of control tools. A generic engine validates every handoff; an illegal handoff gets a correction prompt, and a turn that ends without a control tool gets a nudge.
- **Workflows compose recursively.** `propose_subagent` carries `{workflow, brief, tier?}`.
  - Slot bindings and models come from the session's launch configuration and are inherited down the tree.
  - **Tiers** are named alternative binding sets defined at launch.
- **One reviewer per subagent.** Each subagent gets its own fresh reviewer instance. A parent's reviewer sees only the child's final report and verdict.
- **Built-in workflows:**
  - **one-shot**: a worker and a reviewer; `submit_result` leads to `accept_result` or `request_result_changes`.
  - **planned one-shot**: a structured plan, i.e. an ordered list of tasks, each with an id, title, description and acceptance criteria, rendered as Markdown.
    - The worker submits it in chunks: `begin_plan`, then `add_plan_tasks` any number of times, then `submit_plan`.
    - The reviewer approves the plan, then approves each task's completion in order.
    - `propose_plan_amendment` changes tasks that are not done yet, with the reviewer's approval.
  - **multi-task**: the orchestrator is read-only by default (writes through its own overlay are opt-in). It proposes one or more subagents, which run in parallel up to the limits, and finished checkpoints are integrated fast-forward-only.
  - **planner**: turns a goal into GitHub issues with dependency edges (native blocked-by links) and an epic label.
- **Tree limits** are all optional: depth (default 6), concurrent active agents (default 16), total spawned (default unlimited), plus v1-style limits on review rejections. Optionally, each session has a token budget that pauses the session when exhausted.
- **Gates.** Every workflow gate is decided by the reviewer only. The one exception is final approval of a local session, which is a launch toggle, on by default. GitHub-bound agents finish when their PR is merged or closed.

### Tools
- **Generic tools:** `bash`, `read_file`, `list_dir`, `grep`, `write_file`, `edit_file`, `read_image`.
  - `bash` is **stateless**: a fresh login shell in a remembered working directory.
  - **Parallel tool calls** are allowed, except that a control tool must be the only call in its turn.
- **Background jobs:**
  - `bash` takes `background: true` and returns a job id;
  - `job_status`, `job_output` (a tail or a range) and `job_kill` manage the job;
  - output goes to a log in the agent's scratch space;
  - when a job completes, a message is **always** injected at the next turn boundary. This is an implicit subscription that the agent can't opt out of.
- **`wait(for: [...], timeout?)`** is a control tool that ends the turn. It wakes the agent on any of these events: a job completed, a human message, a watched GitHub event, a timer, or a child finished. The system prompt discourages `sleep`-based waiting.
- **`watch(github: pr|issue)`** subscribes the agent to a GitHub resource.
- **`propose_skill_install`** requires the reviewer's approval.
- **Secret redaction:** the literal value of every granted secret is replaced in all tool output before it is stored or sent to the LLM.

### Compaction
- **The interface:** a strategy is a pure transform, `(messages, budget, compactionModel?) → messages`. The strategy is chosen per slot, and the compaction model can be on any provider.
- **The four strategies:**
  - **truncation** (v1's heuristics, the default);
  - **threshold summary**: at X% of the context window, the oldest N% becomes one summary note;
  - **triage walk**: the compaction model gets the whole session as a cached prefix and returns a structured keep / keep-output / summarize (with replacement text) / drop decision per interaction, for windows of about 20 interactions per call;
  - **handoff restart**: the agent writes its own handoff note and continues in a fresh context.
- Each compaction is logged with its strategy, the token counts before and after, and the cost.

### GitHub
- **Identity.** A dedicated **bot user account** with a fine-grained token, behind a `GitIdentity` abstraction (GitHub App support and other forges come later). The token is treated like a secret, plus a git credential helper.
- **Events.** An `EventSource` interface; v2 implements **polling** (notifications and events APIs; 60 s by default, adapting to rate-limit headers). Webhooks are a later implementation of the same interface.
- **Projects** are first-class records: repo; defaults for environment, workflow, bindings, skills, secrets and identity; email recipients; and the **user allowlist**.
- **Commands.**
  - `@pat-a-mat <workflow> "<instructions>"` from an allowlisted user, on an unbound issue in a configured project, starts a session bound to that issue.
  - A mention on a bound issue or PR is passed to the bound agent as a message.
  - Mentions on repos that are not projects, or from users not on the allowlist, are never commands.
- **Untrusted comments.** Comments from users not on the allowlist reach watching agents marked as untrusted. Agents may only reply to them or report them.
- **Binding.**
  - At most **one agent per PR**.
  - An agent bound to a PR finishes when the PR is merged or closed. Until then it waits without using tokens.
  - Agents **never merge**. Branch protection is set up by the user, using a setup recommended in the docs.
- **Reviews.** Agent reviews are posted as comment or request-changes reviews from the same bot account (GitHub doesn't let an account approve its own PR). The human gives the formal approval.
- **Running an epic.** The orchestrator reads the epic's issues and their dependency graph and runs one subagent per issue; each opens one PR. A dependent issue's subagent starts only after its blocker's PR is merged, and branches from the updated main.
- **The bundled `github` skill** is attached to sessions with an identity.

### Notifications
- **Events:** final approval needed, session blocked, PR ready for review, session finished or failed. The disk guard and daemon crashes notify the owner only.
- **Channels:** browser notifications, and email over SMTP (Gmail preset; the app password is stored as a secret).
- **Recipients** are set per session and pre-filled from the project. Emails include the summary and PR links inline, because recipients may not be able to reach the dashboard.

### Disk and retention
- The dashboard shows free space and usage per session and per layer.
- **The disk guard** pauses all sessions when free space drops below a threshold (default 10 GB).
- **Retention actions:**
  - **archive**: removes layers, caches and scratch;
  - **delete**: additionally removes transcripts and plans, and keeps a **tombstone** with title, project, dates, usage and cost, outcome and PR links;
  - **purge**: removes everything.
- Usage history is built from live records and tombstones.

### Milestones
1. **M1, factory core:**
   - the daemon, storage and API;
   - Podman sandboxes and the layered store (preceded by a **prototype** proving overlay stacking and checkpoints on Linux and inside the macOS Podman VM);
   - providers and limits, secrets, environments with nested Podman, skills;
   - the launcher, the three-level lazy UI, notifications, disk and retention;
   - the **one-shot** workflow;
   - the CLI.
2. **M2, workflows:** agent definitions and slots, tiers, **planned one-shot**, **multi-task** with parallel overlays and fast-forward integration, reviewer pruning, tree limits and the token budget.
3. **M3, GitHub:** identities and the credential helper, projects, the `github` skill, polling `EventSource`, `watch` and `wait`, PR binding, the planner workflow, running an epic.
4. **M4, tools and context:** parallel tools, background jobs, all four compaction strategies, compaction metrics.
5. **M5, GitHub mentions:** starting sessions from `@mentions`, routing mentions to bound agents, the allowlist and untrusted-comment handling.

## Testing Decisions

- **A good test** checks external behaviour through the highest seam available: what the API returns, what events stream out, what ends up in the sandbox, what a fake GitHub saw. Tests never assert on private state or internal call order.
- **Seam 1, the daemon API (the main seam).** End-to-end tests start a real daemon with **real rootless Podman sandboxes**, launch sessions through REST, watch them over the WebSocket, and send messages, pauses and aborts. External services are replaced:
  - **LLM:** pi-ai's **faux provider** with scripted turns;
  - **GitHub:** a fake `EventSource` on the daemon side, plus a **scripted fake `gh`** on the `PATH` inside the test environment image, which records invocations.

  This seam covers:
  - workflows and their state machines, including illegal handoffs;
  - provider limits and queuing;
  - pause and resume, and rehydration after a daemon restart;
  - secret redaction;
  - background jobs, `wait` and `watch`;
  - tree limits;
  - integration conflicts;
  - retention, and the disk guard (with a fake free-space probe);
  - notifications (with a fake mail transport).
- **Seam 2, the sandbox store.** Its interface is tested directly:
  - overlay isolation;
  - checkpoints being immutable;
  - fresh review views;
  - fast-forward integration and conflict detection;
  - excluding cache paths and gitignored files;
  - flattening, usage and the git hazard scan.

  These tests also run on macOS, inside the Podman VM.
- **Seam 3, compaction strategies.** Tested as pure transforms from messages to messages, with a faux compaction model; checked against token budgets and structural invariants (for example, tool calls and their results stay paired).
- **Prior art:** v1's in-process end-to-end test with the faux provider, and its `node --test` suites for the state machine, control tools, compaction and grep.
- **CI:** Linux runs all three seams; macOS runs seam 2 only. A **manual smoke test with a real model** is kept as a checklist and is not run in CI.

## Out of Scope

- Coordinating several machines, or several users with accounts.
- Windows.
- Migrating or resuming v1 runs.
- Subscription and OAuth provider logins (Claude or ChatGPT plans).
- A GitHub App identity, GitLab, Forgejo, and webhook event intake. The interfaces leave room for them.
- Formal approval by a second bot account.
- Agents merging PRs; stacked PRs.
- Human approval at individual workflow steps (only the final-approval toggle is included).
- Automatic content merging of parallel work.
- Hard disk quotas per session.
- A persistent interactive shell for `bash`.
- Workflows defined in the dashboard (they are code in v2; agent definitions are data).
- Restricting network access per environment.
- Workflows deferred to the backlog: best-of-N, test-first adversary, research survey, issue triage.

## Further Notes

- **v1 facts behind these decisions:**
  - The UI lag comes from sending the full history over SSE and rebuilding the whole DOM.
  - The disk blow-up comes from the advisor doctrine telling advisors to copy artifacts in order to reproduce them.
  - v1 forces tool calls to run one at a time, although pi runs them in parallel by default.
  - Resuming in v1 loses LLM conversations.
- **pi-agent-core needs only small additions** for every v2 requirement: an idle and wake driver, and tracking of background jobs (about 100–200 lines). If idle and wake ever fights the library, the `AgentRuntime` interface lets us swap in a custom loop on top of `pi-ai` (about 300 lines).
- **Highest technical risk:** overlay stacking inside the macOS Podman VM, and rootless overlay handling of permissions and ownership. The M1 prototype must settle this before the sandbox store is built on it.
- **Fast-forward integration assumes subtasks rarely touch the same files.** Watch how often conflicts happen in practice. Frequent conflicts are a signal to tell orchestrators to split the work differently, not to add merge heuristics.
