# Agent loops run in the Factory; containers only execute tools

Every agent's LLM loop runs inside the single host-side Factory process. Containers are execution sandboxes and are driven by one `podman exec` per tool call.

We chose this over v1's model, where the loop ran inside the container and received the API key over stdin, for these reasons:
- API keys never enter a container.
- Provider concurrency limits and pause become a single in-process semaphore.
- Waiting for external events (GitHub, timers, child agents) is plain Factory logic.
- Reviewer containers become cheap to throw away.

## Consequences

The Factory is a single point of failure. That is why every conversation is persisted and rehydrated exactly after a restart; this is a hard requirement, not an optimisation.
