# pat-a-mat v2: progress log

Every goal updates this file when it finishes. Newest entries go at the bottom of each section.

## Tickets

- [x] 01: Prototype overlay stacking and Checkpoints in rootless Podman  (`01-prototype-overlay-stacking-and-checkpoints-in.md`)
- [x] 02: Freeze v1 and scaffold pat-a-mat  (`02-freeze-v1-and-scaffold-pat-a-mat.md`)
- [ ] 03: Tracer bullet: a one-shot Session end to end  (`03-tracer-bullet-a-one-shot-session-end-to-end.md`)
- [ ] 04: Durable conversations, plus pause, resume and abort  (`04-durable-conversations-plus-pause-resume-and-abort.md`)
- [ ] 05: Providers and Provider limits  (`05-providers-and-provider-limits.md`)
- [ ] 06: Layered Sandbox store  (`06-layered-sandbox-store.md`)
- [ ] 07: Sandbox sources and export  (`07-sandbox-sources-and-export.md`)
- [ ] 08: Environments  (`08-environments.md`)
- [ ] 09: Secrets  (`09-secrets.md`)
- [ ] 10: Skill library  (`10-skill-library.md`)
- [ ] 11: Three-level lazy dashboard  (`11-three-level-lazy-dashboard.md`)
- [ ] 12: Container lifecycle  (`12-container-lifecycle.md`)
- [ ] 13: Usage and cost  (`13-usage-and-cost.md`)
- [ ] 14: Disk and retention  (`14-disk-and-retention.md`)
- [ ] 15: Notifications  (`15-notifications.md`)
- [ ] 16: CLI  (`16-cli.md`)
- [ ] 17: Service install and first-run setup  (`17-service-install-and-first-run-setup.md`)
- [ ] 18: Agent definitions, Slots and the generic workflow engine  (`18-agent-definitions-slots-and-the-generic-workflow.md`)
- [ ] 19: Planned one-shot  (`19-planned-one-shot.md`)
- [ ] 20: Multi-task, one Subagent at a time  (`20-multi-task-one-subagent-at-a-time.md`)
- [ ] 21: Parallel Subagents with fast-forward Integration  (`21-parallel-subagents-with-fast-forward-integration.md`)
- [ ] 22: Tree limits and token budget  (`22-tree-limits-and-token-budget.md`)
- [ ] 23: Parallel tool calls  (`23-parallel-tool-calls.md`)
- [ ] 24: Background Jobs  (`24-background-jobs.md`)
- [ ] 25: `wait` and the event bus  (`25-wait-and-the-event-bus.md`)
- [ ] 26: Compaction framework  (`26-compaction-framework.md`)
- [ ] 27: Threshold-summary strategy  (`27-threshold-summary-strategy.md`)
- [ ] 28: Triage-walk strategy  (`28-triage-walk-strategy.md`)
- [ ] 29: Handoff-restart strategy  (`29-handoff-restart-strategy.md`)
- [ ] 30: Git identity and Projects  (`30-git-identity-and-projects.md`)
- [ ] 31: Watching GitHub and Binding  (`31-watching-github-and-binding.md`)
- [ ] 32: Planner Workflow  (`32-planner-workflow.md`)
- [ ] 33: Running an epic  (`33-running-an-epic.md`)
- [ ] 34: `@mention` commands  (`34-mention-commands.md`)
- [ ] R1: Milestone 1 review and hardening  (`R1-milestone-1-review-and-hardening.md`)
- [ ] R2: Milestone 2 review and hardening  (`R2-milestone-2-review-and-hardening.md`)
- [ ] R3: Milestone 4 review and hardening  (`R3-milestone-4-review-and-hardening.md`)
- [ ] R4: Milestone 3 review and hardening  (`R4-milestone-3-review-and-hardening.md`)
- [ ] R5: Final review  (`R5-final-review.md`)

## Notes for later tickets

- **01 (for 06, 08, 12, 21; read `docs/v2/prototypes/01-overlay.md` in full):**
  Verdict **viable with changes**; ADR-0003 semantics hold, no new ADR added
  (none of ADR-0003's decisions are contradicted; mechanism constraints are in
  the findings doc and below).
  - Re-run with `bash scripts/v2/prototype-overlay.sh` (~16 s, exits non-zero
    on any failed assertion, cleans up all Containers, temporary Podman storage
    and temp dirs). `scripts/v2/check-macos-overlay.sh` is written and
    documented but NOT run on macOS in this session; the human must run it
    inside a `podman machine`.
  - Host: Pop!_OS 24.04 (ID `pop`, ID_LIKE ubuntu/debian), kernel
    `7.1.5-76070105-generic`, Podman 4.9.3 rootless, runc 1.5.3, conmon 2.1.10,
    storage driver `overlay` on ext4, cgroup manager falls back to `cgroupfs`
    (no systemd user session), `fuse-overlayfs` 1.13-dev, `/dev/fuse` present,
    `/etc/fuse.conf` does NOT have `user_allow_other`.
  - Podman `--volume ...:O` is NOT enough for stacking: it has one lowerdir and
    an ephemeral upper tied to the Container. Ticket 06 must create its own
    Overlay views: primary mechanism = host `fuse-overlayfs -o
    lowerdir=Ltop:...:Lbottom,upperdir=…,workdir=… VIEW` then bind `VIEW` into
    the Container; tested fallback = kernel overlayfs mounted inside the
    Container (`--cap-add SYS_ADMIN`, root entrypoint, `mount -t overlay -o
    userxattr,lowerdir=…,upperdir=/state/upper,workdir=/state/work /sandbox`,
    upper+work under ONE bind mount; `podman unshare` mounts are invisible to
    Containers).
  - Container user: host FUSE mounts work when tool calls run as uid 0 in the
    Container (default rootless mapping of host uid 1005). Non-root Container
    users are denied by FUSE unless the operator enables `user_allow_other` in
    `/etc/fuse.conf`; `--userns=keep-id` fails container init on a FUSE bind
    mount. Kernel-in-Container fallback works for non-root `podman exec` reads
    but its main process must be root and it grants `CAP_SYS_ADMIN` to execs.
    Ticket 08/12 must decide the Container user policy.
  - Metadata format: kernel overlayfs uses `user.overlay.opaque=y` and char
    0/0 whiteouts; `fuse-overlayfs` uses `user.fuseoverlayfs.opaque=y` plus
    hidden `.wh..opq` (char 0/0) and `.wh..wh..opq` files, and marks new
    directories opaque. `fuse-overlayfs` reads kernel-format Layers fine;
    kernel overlayfs MISREADS fuse-format opaque dirs (leaks lower files and
    shows `.wh..wh..opq`). Either keep all mounts FUSE or canonicalise
    Checkpoints to kernel format on freeze (`prototype_overlay.py
    normalize-fuse` does the conversion for the prototype). Do not mix formats
    silently (e.g. a review view through Podman `:O` over a FUSE-format
    Checkpoint).
  - Checkpoint = delta Layer (changed files + whiteouts + opaque markers), not a
    whole Sandbox duplication. Layers stay normal modes (0644/0755), immutable by
    store discipline + manifests; do NOT `chmod a-w` Layer files. Unprivileged
    `mknod` char 0/0 works on this host; `cp -a`/helper preserves whiteouts and
    xattrs.
  - Changed-path detection: scan the delta Layer/upper (not `diff -rq` of whole
    trees); report whiteouts as deletions even when the path exists only in an
    upper Layer (e.g. L1) not the base Layer; report opaque dirs; filter
    synthetic copy-up parent dirs (same mode/uid/gid as lower); ignore FUSE
    `.wh..` internals. On a 20,000-file Layer: 17 ms for 511 changes vs 81 ms
    for `diff -rq` (script run); detection scales with delta size, not Sandbox
    size.
  - Integration = append Checkpoint directory as new top Layer if its changed
    paths do not overlap paths changed by Layers added above its base; no
    content combining. Prototype checks exact path overlap only; ticket 06 must
    define directory/opaque/type-change/cache-path/gitignore Conflict rules.
    Review views are fresh upper dirs discarded at end; Notes not prototyped.
    Flatten only with no Overlay/Review view mounted: duplicate combined view
    into a clean Layer (strip overlay xattrs, no whiteout nodes/.wh names),
    replace stack (650 ms for 20,000 files).
  - Layer limits: kernel OVL_MAX_STACK = 500 lower Layers (500 OK, 501 failed
    rc 32); legacy mount(2) option string is one 4 KiB page, so absolute
    lowerdir paths hit the limit around 150–200 Layers with 22-char paths
    (150 OK, 200 failed); use short relative lowerdir names for kernel mounts.
    fuse-overlayfs handled 1,100 (script) and 2,000 (manual). Flatten before
    approaching 500.
  - Podman gotchas: keep the runroot (`XDG_RUNTIME_DIR`) path SHORT (long path
    made every `podman run` take ~20 s due to conmon Unix socket path);
    `podman rm -f`/`stop` on a running `sleep infinity` Container takes ~10 s
    here — use `podman rm -f -t 0` or `kill` then `rm` (~0.2 s). Rootless
    storage contains subuid-owned directories: run `podman system reset
    --force` (on the throwaway graphRoot) before `rm -rf`; `chmod -R u+rwX`
    before deleting kernel overlayfs state dirs (`work/work` is mode 000).
  - macOS script uses the kernel-in-Container mechanism and checks VM-disk
    filesystem vs virtiofs; macOS viability is unproven until run.

- **02 (read before touching the root project or `v1/`):**
  - **`v1/` is frozen from here on.** It holds the whole previous implementation
    (agent, control-plane, orchestrator, config, scripts, tests,
    `Dockerfile.agent`, `docker-entrypoint.sh`, `pi_config.json`, README,
    package.json, package-lock.json, `.dockerignore`). Touch it only to keep it
    runnable. One command: `cd v1 && npm install && npm test` (229 tests pass,
    re-verified from a clean clone). v1's own pinned dependencies are unchanged
    (its lockfile still resolves pi-ai / pi-agent-core 1.10.0, typebox 1.3.7).
  - **What stayed at the repository root:** `docs/` (including
    `docs/PROTOCOL.md`, which is shared with v2), `AGENTS.md`, `GLOSSARY.md`,
    `.gitignore` and `scripts/v2/` (the ticket 01 prototype — not part of v1).
    v1's `test/engine.test.mjs` and `v1/scripts/protocol-doc.mjs` now read
    `../../docs/PROTOCOL.md`. `bash scripts/v2/prototype-overlay.sh` was re-run
    after the restructure: exits 0 in ~13 s, all assertions pass.
  - **Node and TypeScript.** Host runs Node **26.15.1** (npm 12.2.3). Node strips
    types by itself: no flag, no build step, no bundler for the daemon. Tests and
    the CLI are plain `.ts` files (`node --test test/*.test.ts`,
    `node bin/pat-a-mat.ts serve`). `engines.node` is `>=22.18.0` (from 22.18 type
    stripping is on by default; older 22.x would need
    `--experimental-strip-types`). Rules that follow from type stripping and are
    enforced by `tsconfig.json` (`strict`, `erasableSyntaxOnly`,
    `verbatimModuleSyntax`, `allowImportingTsExtensions`, `noEmit`, module
    `nodenext`): relative imports carry the `.ts` extension, and no enums,
    namespaces or parameter properties. `npm run typecheck` runs
    `tsc --noEmit` for the daemon and for `web/`. The compiler is **TypeScript
    7.1.2** (the native one); everything in the config works with it.
  - **SQLite: `node:sqlite`** (`DatabaseSync`), not better-sqlite3 — it ships with
    Node, needs no native build and no dependency, and works without a flag on
    Node 26. Store: `<data dir>/factory.db`, WAL, with `meta` and `settings`
    tables; `src/daemon/store.ts` migrates itself (`SCHEMA_VERSION = 1`) and
    validates every configuration record against the typebox `ConfigRecord`.
    Later tickets add their tables as new entries in `MIGRATIONS`.
  - **Data directory:** `--home`, then `PAT_A_MAT_HOME`, then
    `$XDG_DATA_HOME/pat-a-mat`, else `~/.local/share/pat-a-mat`. The daemon
    creates it (mode 0700) on first run.
  - **Token:** created on first run in `<data dir>/token`, mode `0600`, value
    `pat_<32 random bytes base64url>`. `PAT_A_MAT_TOKEN` overrides it (and then no
    file is written). The daemon prints the token *path*, never the value. Every
    `/api/*` request — `GET /api/health` included — needs
    `Authorization: Bearer <token>`; anything else gets 401 with
    `WWW-Authenticate: Bearer realm="pat-a-mat"` and an `ApiError` body. Static
    Dashboard files are served without a token because they carry no data.
  - **How the browser gets the token (ticket 11 must keep this or replace it
    deliberately):** the page shows a token form; the Operator pastes the token,
    the page keeps it in `localStorage` (`pat-a-mat.token`) and sends it as an
    `Authorization: Bearer` header on `fetch`. It is never put in a URL (no query
    string, no fragment) and never handed to an unauthenticated request — the
    Dashboard HTML is the same static file for everyone and holds no token.
  - **Endpoint, port, bind:** `GET /api/health` →
    `{status:"ok", name:"pat-a-mat", version, startedAt, uptimeSeconds}`, version
    read from `package.json` at runtime (`src/version.ts`). Default port **8787**
    (`--port`, `PAT_A_MAT_PORT`; `0` picks a free port, which tests use). Bind
    `127.0.0.1` by default (`--host`, `PAT_A_MAT_BIND` opt in); a non-loopback
    bind prints a warning.
  - **`pat-a-mat` command:** `bin/pat-a-mat.ts` (mode 100755, shebang), declared
    in `bin`. Subcommands: `serve` (default), `--help`, `--version`. Tests spawn
    it as `process.execPath bin/pat-a-mat.ts serve` (helper:
    `test/helpers/daemon.ts`) so they never depend on `npm link`. `npm link` was
    tried once and the bare `pat-a-mat serve` works; the link was removed
    (`npm unlink -g pat-a-mat`, global bin dir clean). Ticket 16 adds the client
    commands to the same `src/cli.ts`.
  - **Dependencies (exact resolved versions):** `@earendil-works/pi-ai`
    **1.10.0**, `@earendil-works/pi-agent-core` **1.10.0** (both upgraded from
    ^1.8.0), `typebox` **1.4.10**, `playwright` **1.66.1**, `typescript` 7.1.2,
    `vite` 8.4.4, `react` 19.3.1. **No breaking API change** for ticket 03:
    pi-ai still exports `fauxProvider`, `fauxAssistantMessage`, `fauxText`,
    `fauxToolCall`, `createFauxCore`, and pi-agent-core still exports `Agent`
    (plus `agentLoop`); v1's 229 tests exercise them against 1.10.0 and pass.
    `typebox` 1.4.x still exposes `Type` from `typebox` and `Value` from
    `typebox/value` (v1 pinned 1.3.7; the root project uses 1.4.10).
    `package.json` carries `allowScripts` for `protobufjs@7.6.6`, because npm 12
    blocks unlisted postinstall scripts (same as v1).
  - **Dashboard build:** `web/` (React + Vite, `web/vite.config.ts`, root
    `web/`, output `dist/web`). `npm run build` / `npm run build:web` build it,
    `npm run dev:web` runs the Vite dev server on port 5173 and proxies `/api` to
    `127.0.0.1:8787`. `dist/` is gitignored. `npm test` has a `pretest` that runs
    `vite build`, so a single `npm test` passes from a clean checkout; the daemon
    serves `dist/web` with an SPA fallback (`/assets/*` and paths with a dot are
    404 instead of the shell) and answers 503 with a hint when `dist/web` is
    missing.
  - **Playwright:** this environment has **no** `PLAYWRIGHT_VERSION` /
    `PLAYWRIGHT_BROWSERS_PATH` and no preinstalled browser, so Chromium for
    playwright 1.66.1 was installed into the default cache
    `~/.cache/ms-playwright` (`npx playwright install chromium`, ~250 MB, outside
    the sandbox). The browser test (`test/dashboard.test.ts`) drives the library
    API (`chromium.launch()`) inside `node --test`, not a second test runner; if
    the browser is missing it fails with a message telling you to run
    `npx playwright install chromium`. CI does that with `--with-deps`.
  - **Tests:** `npm test` at the root = `node --test test/*.test.ts` (21 tests:
    CLI, token auth, health, store, schemas, static serving and two browser
    tests). Test data directories are `mkdtemp` dirs under the system temp folder
    (override with `PAT_A_MAT_TEST_HOME_ROOT`), removed by the helper's `stop()`;
    nothing ever writes to the real default data directory. `test/helpers/` is not
    matched by the test glob.
  - **CI:** `.github/workflows/ci.yml` (ubuntu-latest, Node 26): `npm ci`,
    `npx playwright install --with-deps chromium`, `npm run build`,
    `npm run typecheck`, `npm test`, then `cd v1 && npm ci && npm test`. It cannot
    run here; its YAML parses.

## Decisions for human review

- **01:** Verdict **viable with changes** (see `docs/v2/prototypes/01-overlay.md`).
  No ADR-0003 decision contradicted, so no new ADR was added; the mechanism
  constraints (host fuse-overlayfs primary, kernel-in-Container fallback,
  kernel-format Checkpoint normalisation, Container-root FUSE constraint,
  `CAP_SYS_ADMIN` for fallback, kernel 500-Layer limit) are recorded in the
  findings doc and Notes for ticket 06 to follow. If the human wants the mount
  mechanism binding as an ADR, promote the findings section.
  The prototype deliberately keeps Layer file modes normal (does not `chmod
  a-w`); immutability is verified by manifests instead.
  The `:O` Podman overlay volume was tested and rejected for stacking (single
  lowerdir, ephemeral upper).
  `scripts/v2/check-macos-overlay.sh` was syntax-checked only and not run.

- **02:** the freeze point and the scaffold. Decisions that disambiguate the spec:
  - `v1/` holds everything of the old implementation, `.dockerignore` included:
    the Docker build context is `v1/` (`cd v1 && docker build -f Dockerfile.agent
    -t <image> .`), which is what `v1/README.md` now says.
  - `docs/PROTOCOL.md` stays at the repository root, shared with v2, rather than
    moving into `v1/docs/`; v1's two path references were updated instead.
  - `scripts/v2/` (ticket 01 prototype) stays at the root and is not v1.
  - Data directory default `~/.local/share/pat-a-mat` (`$XDG_DATA_HOME/pat-a-mat`
    when set), `PAT_A_MAT_HOME`/`--home` override; the daemon creates it.
  - Token file `<data dir>/token`, mode 0600, created on first run;
    `PAT_A_MAT_TOKEN` overrides it and then no file is written.
  - Health endpoint path `GET /api/health` (the spec does not name one); it
    requires the token like every `/api/*` route, so "answers the health check
    with the token" is literally true. Static Dashboard files need no token.
  - Default port **8787**, default bind **127.0.0.1** (opt-in `--host` /
    `PAT_A_MAT_BIND`), `--port 0` for a free port.
  - **SQLite via `node:sqlite`** (`DatabaseSync`) instead of `better-sqlite3`:
    built into Node 26, no native build, no dependency.
  - The browser's token mechanism for now: the page asks for the token and keeps
    it in `localStorage`, sent as `Authorization: Bearer` (never in a URL).
    Ticket 11 owns the real Dashboard and may replace it.
  - Playwright 1.66.1 with Chromium in `~/.cache/ms-playwright` (this host has no
    preinstalled browser and no `PLAYWRIGHT_BROWSERS_PATH`); the browser test
    fails with an install hint when the browser is absent.
  - TypeScript is 7.1.2 (the native compiler); if the human prefers the 5.x line,
    pinning `typescript@^5.9` needs no code change.
  - The acceptance demo (`pat-a-mat serve`, 401 without the token, 200 with it)
    is in the root `README.md`, in `test/daemon.test.ts`, and below.

### 02 acceptance demo

Run by hand with `PAT_A_MAT_HOME` pointing at a temporary directory inside the
sandbox (deleted afterwards):

```
$ PAT_A_MAT_HOME=$PWD/.tmp-demo-home node bin/pat-a-mat.ts serve --port 8791
pat-a-mat 0.1.0
data dir:  .../.tmp-demo-home
database:  .../.tmp-demo-home/factory.db
API token: .../.tmp-demo-home/token (send it as `Authorization: Bearer <token>`)
dashboard: http://127.0.0.1:8791/
listening on http://127.0.0.1:8791

$ curl -si http://127.0.0.1:8791/api/health
HTTP/1.1 401 Unauthorized
Content-Type: application/json; charset=utf-8
WWW-Authenticate: Bearer realm="pat-a-mat"

{"error":{"code":"unauthorized","message":"a valid API token is required: send `Authorization: Bearer <token>`"}}

$ curl -s -H "Authorization: Bearer $(cat $PAT_A_MAT_HOME/token)" http://127.0.0.1:8791/api/health
{"status":"ok","name":"pat-a-mat","version":"0.1.0","startedAt":"2026-12-20T10:15:34.391Z","uptimeSeconds":1}

$ ls -l $PAT_A_MAT_HOME/token
-rw------- 1 worker worker 48 Dec 20 11:15 .../.tmp-demo-home/token

$ curl -s http://127.0.0.1:8791/ | head -3
<!doctype html>
<html lang="en">
  <head>
```

The same three checks (401 without the token, 200 with it and the version from
package.json, Dashboard shell with "Factory" and the version in Chromium) are
asserted by `npm test`: 21 tests pass.

## Milestone summaries
