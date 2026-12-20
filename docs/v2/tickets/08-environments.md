# 08: Environments

**Milestone:** M1. **Blocked by:** 06.

**What to build:**
- Dashboard and API to create, edit and delete Environments. Each one has:
  - a Dockerfile;
  - an agent-facing description that is injected into system prompts;
  - Cache paths;
  - a nested-Podman flag.
- The Factory builds images, streams the build log, and tags images by content hash. It rebuilds on edit or on request.
- Harness helpers (at least a static ripgrep) are bind-mounted read-only, so any image with bash and coreutils works.
- Cache paths are per-Agent cache Overlays over a shared cache for the Session; their writes are discarded when the Agent finishes, and they are never part of the Sandbox.
- With the nested-Podman flag on, `podman run hello-world` works inside the Container, rootless, without privileged mode.
- The Environment is chosen at launch.

**Acceptance criteria**
- [x] End-to-end test: create an Environment from a minimal Dockerfile, build it, run a Session in it, and the agent-facing description appears in the system prompt.
- [x] Test: writes to a Cache path do not appear in the Sandbox or its Checkpoints.
- [x] Test: nested Podman works when enabled and is absent when disabled.
- [x] Editing a Dockerfile changes the image tag, and an unchanged Dockerfile reuses the image.

