# pat-a-mat

A software factory: one long-running service per machine that launches, runs, tracks and cleans up autonomous agent sessions, from local research tasks to issue-to-PR work on GitHub.

## Language

### The factory

**Factory**:
The single long-running service on a machine that owns all configuration and runs every **Agent** of every **Session**.
_Avoid_: control plane, orchestrator (for the service), server

**Dashboard**:
The one web interface of a **Factory**, covering every **Session** on the machine.
_Avoid_: UI per run, viewer

**Operator**:
The person who owns a **Factory** and configures it.
_Avoid_: admin, user (when ambiguous)

**Project**:
A GitHub repository registered with the **Factory**, together with default launch settings and an **Allowlist**.
_Avoid_: repo config, workspace

### Sessions and agents

**Session**:
One unit of requested work: a **Workflow** run on one **Sandbox** from an initial prompt, tracked until it finishes and is approved, archived or deleted.
_Avoid_: run, job, task (for the whole unit)

**Agent**:
One LLM conversation with a **Role** and its own **Container**, taking part in a **Session**.
_Avoid_: bot (except the GitHub account), instance

**Agent definition**:
A reusable description of an **Agent**: its system prompt, **Role**, default skills, allowed tools and optional defaults.
_Avoid_: persona, agent type, base agent

**Role**:
The kind of part an **Agent** plays: worker, reviewer, orchestrator or planner.
_Avoid_: kind, mode

**Workflow**:
A protocol that says which **Slots** take part in a **Session**, and which **Control tools** move it from state to state.
_Avoid_: flow, pipeline, recipe

**Slot**:
A named position in a **Workflow** that requires a **Role**, filled at launch by an **Agent definition**.
_Avoid_: seat, placeholder

**Tier**:
A named, alternative set of **Slot** bindings defined at launch. An orchestrator picks a **Tier** to match effort to difficulty, never a raw model.
_Avoid_: difficulty, level

**Subagent**:
A child **Workflow** run that an orchestrator proposes inside the same **Session**.
_Avoid_: child session, sub-run

**Control tool**:
A tool call that hands control between **Agents** or ends a phase, and that the **Workflow** validates.
_Avoid_: handoff message, signal

**Plan**:
An ordered list of tasks with acceptance criteria that a worker proposes and a reviewer approves.
_Avoid_: todo list, roadmap

**Final approval**:
The **Operator**'s sign-off that ends a local **Session**. In a **Session** started from an issue, merging or closing its pull request is that sign-off.
_Avoid_: human review, gate

### Sandboxes

**Sandbox**:
The single, layered filesystem that holds a **Session**'s work.
_Avoid_: workspace, researcher sandbox, workdir

**Layer**:
One immutable level of a **Sandbox**.
_Avoid_: snapshot, commit

**Overlay**:
An **Agent**'s private, writable view on top of a **Sandbox**'s **Layers**.
_Avoid_: copy, clone, worktree

**Checkpoint**:
An **Overlay** frozen at submission, which reviewers inspect and which can be integrated.
_Avoid_: snapshot, submission copy

**Integration**:
Adding a **Checkpoint** to the top of its **Sandbox**. It is allowed only when nothing it changed has changed underneath it.
_Avoid_: merge

**Conflict**:
A **Checkpoint** that cannot be integrated because the **Sandbox** changed the same paths in the meantime.
_Avoid_: merge conflict

**Notes**:
A reviewer's small, persistent scratch area, deleted when the **Subagent** it reviews is accepted.
_Avoid_: reviewer sandbox, advisor sandbox

**Cache path**:
A location declared by an **Environment** for build output. It is never part of a **Sandbox**.
_Avoid_: build dir, temp

**Environment**:
A container image definition plus an agent-facing description and its **Cache paths**, built by the **Factory**.
_Avoid_: toolbox, toolbox variant, image (for the configured whole)

**Container**:
The isolated process space in which one **Agent**'s tool calls execute.
_Avoid_: sandbox (for the process side)

**Import root**:
A host directory that the **Operator** has marked as allowed to seed new **Sandboxes**.
_Avoid_: upload dir

### Resources

**Provider**:
A configured LLM service endpoint, with its credentials and **Provider limits**.
_Avoid_: backend, API

**Provider limits**:
The concurrency and request-budget caps the **Factory** enforces for a **Provider**.
_Avoid_: rate limits (for our caps), quotas

**Secret**:
A named credential that the **Operator** grants to a **Session**, and that its **Agents** can read.
_Avoid_: env var, key (generic)

**Git identity**:
The account and credentials **Agents** use on a code host.
_Avoid_: GitHub login, token (for the whole)

**Job**:
A background command started by an **Agent**. It always reports back when it finishes.
_Avoid_: task, process

**Wait**:
An **Agent**'s state of sleeping, without using tokens, until a subscribed event arrives.
_Avoid_: idle, sleep, block

**Question**:
What an **Agent** that is blocked asks a person. It is open, and the **Agent** waits, until somebody answers.
_Avoid_: escalation, ticket

**Watch**:
An **Agent**'s subscription to a GitHub pull request or issue.
_Avoid_: monitor, follow

**Binding**:
The link between an **Agent** and the single pull request or issue it is responsible for. An **Agent** holds one **Binding** per kind: at most one to a pull request and at most one to an issue. It is released when the **Session** ends.
_Avoid_: attachment, ownership

**Allowlist**:
The GitHub users whose comments a **Project** accepts as commands and trusted messages.
_Avoid_: whitelist, maintainers list

**Compaction strategy**:
A configurable method for shrinking an **Agent**'s history when it nears the context limit.
_Avoid_: summarization (for the general concept), pruning

**Tombstone**:
The small record of a deleted **Session** that keeps its outcome and usage.
_Avoid_: archive (archive keeps more)
