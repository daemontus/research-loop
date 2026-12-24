# Waits wake on a Factory event bus

Ticket 25 adds the `wait` control tool and the event bus. SPEC story 82 asks for
a control tool that "ends the turn and sleeps until a job finishes, a human
message arrives, a watched GitHub resource changes, a timer fires or a child
agent finishes, so that I never have to run `sleep`", and story 83 for waiting
that costs no tokens and no Provider slots and whose Container stops after a
grace period. The Implementation Decisions say the pi `Agent` is driven through
`steer` and `continue`, which inject "job results, wake-up events and human
messages"; this ADR fixes what a **wait** is, where an event comes from, and how
a wait survives a restart.

## Decision

- **A wait is an Agent's subscription, not a loop.** `wait { for: [...],
  timeout? }` is a control tool that ends the turn and registers the Agent on a
  Factory-level **event bus** (`EventBus` in `src/sessions/bus.ts`) for the
  event kinds it names. A wake is a message the Factory puts into the Agent's
  conversation (`AgentConversation.send`, the same seam a human message and a
  Job's completion message already use), not a `steer` into a live turn: a
  waiting Agent has no turn running and holds no Provider slot.
- **The event kinds are the bus's vocabulary**: `job_completed`,
  `human_message`, `timer` and `child_finished` today; ticket 31's GitHub events
  are further kinds published by its `EventSource` poller, with `watch` as the
  subscription the way `wait` is here.
- **What a wait hands over is a wake message, and exactly one of them.** A
  wake is a durable row (`wait_wakes`) created *before* the Agent is released,
  and the transcript entry that delivers it carries `waitWakeId`; a phase reads
  a `wait` result at the end of its transcript as **waiting** (`inspectPhase` →
  `next: "wait"`), never as a turn that ended without a control tool. A Job's
  completion message *is* the wake message of a `job_completed` wake — one
  message, not a wake plus ticket 24's notice — and a human message is its own
  record. Wakes are idempotent per Agent, kind and record.
- **A wait does not touch the Workflow.** `wait` is legal in every state of every
  Workflow and for every Role, it is never declared by a Workflow, and it never
  hands anything over: no transition runs, `data` and the Session's status stay
  as they are. Workflows stay unaware of waiting. `propose_subagent { ...,
  wait: false }` is the one Workflow-level addition, and it exists so that a
  Subagent's outcome can become a `child_finished` event rather than the
  synchronous `subagent-result` opening.
- **The wait itself is durable, with an absolute deadline.** `agent_waits` holds
  one row per waiting Agent: its kinds, its timeout and the **absolute** deadline
  that timeout comes to. A restarted Factory re-arms the bus's timer from that
  deadline, so a wait whose deadline passed while the daemon was down wakes at
  once, and a wait with days left is not restarted from zero. Timers are
  `unref`'d and cancelled on a Factory shutdown: a pending wait never keeps the
  daemon alive.
- **Waiting counts as idle.** A waiting Agent is idle for the Container's sake
  (stopped after the idle grace period unless it has a live Job, and started
  again from the same spec and mounts when its next tool call comes), holds no
  Provider slot (its requests are what take one, and it makes none), and is not
  one of the active Agents the tree limits count. `AgentStatus` gained `waiting`
  so the Dashboard can say so.

## Consequences

- The Factory, not the runtime, owns when a conversation gets its next message.
  A wait, a human message, a Job's completion message and a Subagent's outcome
  all arrive through one turn-boundary ordering — wake, Job notice, human
  message, nudge — which is what keeps a live phase and a recovered one
  identical.
- A Workflow that wants to know about events has to ask for them through a
  Workflow effect (`host.startSubagents`, `host.subagentOutcomes`), because a
  wait is invisible to the state machine.
- Tickets 26–29 (compaction) do not run while an Agent waits: no request is
  made, so no history is read and no usage is recorded.
- Ticket 31 adds event kinds and a publisher; it does not need a new mechanism
  on either side of the bus.
- A Session that is over keeps no waiter and no wake; the rows cascade with the
  Session, and a graceful shutdown keeps them for the resume.

## Amendment: any event ends a wait

A wait used to end only on an event kind it named. An Agent waiting for a review was
then deaf to the human message or mention that said to stop waiting, and an Agent
waiting for something that could no longer happen waited for ever.

- **Any event for the Agent ends its wait**, whatever kinds it named. The kinds say
  what the Agent expects, for the Dashboard and for the check below. A timer ends
  only the wait that set it.
- **A wait that nothing can end is refused** with a correction: no background Job
  runs, no Subagent runs in the background, or no open Binding is watched, for each
  kind named. A wait with a `timeout`, or for `human_message`, is always allowed.
