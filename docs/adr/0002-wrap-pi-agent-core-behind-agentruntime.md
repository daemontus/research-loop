# Wrap pi-agent-core behind our own AgentRuntime instead of writing a loop

We keep `pi-ai` for providers and `pi-agent-core`'s `Agent` for the loop, accessed only through our own `AgentRuntime` interface.

An audit found that pi already supports, through its hooks:
- tool executors outside its own process;
- a gate before each request;
- async context transforms;
- parallel tool calls;
- handoff stops;
- state rehydration.

Waking from idle and background jobs need only about 100–200 lines of our own code. A custom loop would be about 300 lines plus re-implemented edge cases (argument validation, output cut off at the token limit, aborts).

## Considered Options

- **Write our own loop on `pi-ai`.** Rejected for now. The `AgentRuntime` seam keeps it as the fallback if waking from idle ever fights the library.
