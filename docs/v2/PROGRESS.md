# pat-a-mat v2: progress log

Every goal updates this file when it finishes. Newest entries go at the bottom of each section.

## Tickets

- [x] 01: Prototype overlay stacking and Checkpoints in rootless Podman  (`01-prototype-overlay-stacking-and-checkpoints-in.md`)
- [x] 02: Freeze v1 and scaffold pat-a-mat  (`02-freeze-v1-and-scaffold-pat-a-mat.md`)
- [x] 03: Tracer bullet: a one-shot Session end to end  (`03-tracer-bullet-a-one-shot-session-end-to-end.md`)
- [x] 04: Durable conversations, plus pause, resume and abort  (`04-durable-conversations-plus-pause-resume-and-abort.md`)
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

- **03 (read before 04, 05, 06, 08, 11, 12, 16, 18, 19; the API is in
  `docs/v2/api.md`, the reference implementation of every seam is in `src/`):**
  The thinnest complete path runs: `POST /api/sessions` launches a one-shot
  Session (worker + reviewer), both Agents run on the host through
  `AgentRuntime`, their tools execute in one rootless Podman Container per
  Agent, transcripts are append-only JSONL, and Final approval comes from the
  API or the `autoApproveFinal` launch flag. `npm test` = 48 tests in ~12 s
  (four seam-1 end-to-end tests, a browser-driven Dashboard test, and the unit
  suites); `cd v1 && npm test` still 229.
  - **Where things live.** `src/runtime/` (the `AgentRuntime` seam and
    `PiAgentRuntime`), `src/models/` (model strings + the faux Provider),
    `src/container/` (the `ContainerRuntime` seam + `PodmanRuntime`),
    `src/environments/default-environment.ts`, `src/tools/` (the seven generic
    tools, `paths.ts`, `grep.ts`, `json-args.ts`, `output.ts`),
    `src/transcripts/transcript.ts`, `src/sessions/` (`manager.ts` = the
    Factory's Session manager, `one-shot.ts` = the Workflow, its prompts and
    its control tools, `control-tools.ts` = the shared binder and validation),
    `src/daemon/` (server, HTTP helpers, store, token), `web/src/views/` (the
    three Dashboard pages). Store schema version is now **2** (`sessions`,
    `agents` tables added to `MIGRATIONS` in `src/daemon/store.ts`).
  - **Data layout under `PAT_A_MAT_HOME`:**
    `environments/default/Dockerfile` (written on first launch; an existing
    file is kept as the Operator left it),
    `sessions/<sessionId>/sandbox/` (the plain-directory Sandbox of this
    ticket — ticket 06 replaces it), `sessions/<sessionId>/agents/<slot>/scratch/`
    (mounted at `/scratch`), `sessions/<sessionId>/agents/<slot>/transcript.jsonl`.
    Ids: `ses_<12 hex>`, `agt_<8 hex>`. Containers are named
    `pat-a-mat-<sessionId>-<slot>` and labelled `pat-a-mat=1`,
    `pat-a-mat.session=<sessionId>`, `pat-a-mat.slot=<slot>` (use
    `podman ps -a --filter label=pat-a-mat=1` to find leftovers).
  - **The transcript format** (`TranscriptEntry` in `src/schema.ts`, paged by
    `readTranscript`): one JSON object per line, `{seq, id, at, sessionId,
    agentId, slot, role, source, purpose?, message}`. `seq` is gapless from 1
    per Agent; `id` is a UUID; `message` is the pi-ai message object verbatim.
    `source`/`role`: `system-prompt`/`system` (always entry 1, the pi initial
    system message including the tool declarations), `factory`/`user` (what the
    Factory injected, with `purpose` `task` | `review` | `changes-requested` |
    `nudge`), `agent`/`assistant` (turns with their tool calls), `tool`/
    `toolResult` (results, `isError` flags). **Correction prompts are the error
    tool result of the illegal control tool** (`toolResult` with `isError:
    true` and a text starting `Correction:`), not a user message, so a
    transcript holds every message the runtime saw and nothing else — T04 can
    hydrate by replaying `message` in `seq` order, and T26 has the whole
    conversation. `TranscriptWriter` opens in append mode and resumes `seq`
    from the last line of an existing file, so rehydration can append.
    Nothing that is *not* a message goes in (no state-change notes): Session
    status lives in SQLite, and the daemon log (`log(...)`) has the narrative
    ("session X: worker called submit_result"), which T04's tests may find
    useful.
  - **The faux script seam (test-only, reused by 04–06, 19, 20):**
    `PAT_A_MAT_FAUX_SCRIPT` names a JSON file
    `{"agents": {"<slot>": [turn, ...]}}`; a turn is a string (text only) or
    `{text?, thinking?, toolCalls?: [{name, arguments?, id?}], stopReason?,
    errorMessage?}`. Each Agent gets **its own faux provider handle** and its
    own Slot's list, consumed FIFO, one request each, across every phase of
    the Session (so worker turns 1..n span all rounds). A turn with tool calls
    stops as `toolUse`. When a Slot's list runs out the faux provider answers
    with an error turn `No more faux responses queued`, which fails the Session
    with that message (a useful assertion). The file is read **at launch**
    (`resolveModel` per Slot in `Factory.launch`), so one daemon can serve
    several Sessions with different scripts by rewriting the file in between
    (the failure test does exactly that). Two Sessions launched from the same
    file both start from the beginning of each list. For 04: the fault to
    inject is a turn whose tool calls never come — write a script that stops
    the worker mid-phase and kill the daemon. For counting requests (04 pause,
    05 limits) use the `beforeRequest` hook or the daemon log.
  - **The `AgentRuntime` seam** (`src/runtime/types.ts`): `open({slot,
    systemPrompt, model, tools, history?, onMessage, beforeRequest?,
    toolExecution?})` → `{send(text, {purpose}) → {reason: "stopped" | "error"
    | "aborted", turns, error?}, abort(), toolCallsInCurrentTurn()}`.
    `PiAgentRuntime` wraps pi-agent-core's `Agent`: `streamFn` hosts
    `beforeRequest({slot, requestIndex})` before every model request (the
    pause gate of 04 and the Provider slots of 05 go there); `finishTurn` ends
    a run after `DEFAULT_MAX_REQUESTS_PER_RUN` (50) requests so a runaway loop
    cannot spin; `message_end` events are the source of the transcript; a run
    ends when the model stops, on an error/aborted assistant message, or when a
    tool result carries `terminate: true` (which is how a legal control tool
    ends the turn with no further request). `history` replays messages (T04);
    when it is given, the leading system message is taken from the history and
    not re-recorded. Tool execution is **sequential** in this ticket (T23 turns
    on parallel).
  - **Control tools and the state machine:** `src/sessions/control-tools.ts`
    exports `ControlState {status, activeSlot, legal, handoff}`,
    `ControlToolSpec {name, label, description, roles, parameters, accepted}`
    and `bindControlTools(specs, {slot, state, toolCallsInCurrentTurn,
    onIllegal})`. A legal call records the handoff and returns
    `terminate: true`; an **illegal** one (already handed over this turn, not
    your turn, wrong Role, not in `state.legal`, or called beside other tools)
    returns `isError: true` with `Correction: … Nothing changed … Legal
    control tools for you now: …` and changes no state, so the Agent may retry
    in the same run. Both Agents of the Workflow get **all** of its control
    tools (so a wrong-Role call yields a correction rather than pi's "Tool not
    found"), validated by Role and state — that is what makes a role-illegal
    control tool testable. T18's generic engine can reuse the binder as is.
    One-shot states are the Session statuses: `worker_working` →
    `reviewer_reviewing` → `awaiting_final_approval` → `completed`, or
    `failed`. Safety caps: `MAX_NUDGES = 3` (a phase fails after 4 turns with
    no control tool), `MAX_REVIEW_ROUNDS = 25`. A turn that ends with no
    control tool gets a user message with `purpose: "nudge"`.
  - **Model strings** are `<provider>/<model>`; `resolveModel(spec, {slot,
    env})` in `src/models/model.ts` resolves `faux/<anything>` (T03) and
    refuses every other Provider with `400 unsupported_model` (message says
    ticket 05). The model is resolved per Slot at launch, so the launch
    request fails with a 400 rather than leaving a dead Session.
  - **Containers:** `ContainerRuntime {ensureEnvironment(home),
    create(spec)}` → `Container {name, mounts, view{sandbox, scratch},
    ensureStarted(), exec(argv, {stdin, cwd, timeoutMs, maxOutputBytes,
    signal}) → {exitCode, stdout, stderr, timedOut, truncated, aborted,
    spawnError}, remove()}`. `PodmanRuntime` starts **lazily** on the Agent's
    first tool call (`podman run -d --name … --workdir /sandbox -v
    sandbox:/sandbox:ro|rw -v scratch:/scratch:rw --env HOME=/scratch --env
    TERM=dumb <image> sleep infinity`) and removes the Container with `podman
    rm -f -t 0` when the Session ends — a Session reported `completed` has its
    Containers already gone (the `POST final-approval` response waits for the
    run to settle, so tests need no sleep). `Container.exec` is one
    `podman exec -i [-w cwd] <name> <argv…>` per call (~0.17 s here). Every
    podman call passes `--log-level=error` (this host has no systemd user
    session, so podman prints four cgroupfs warnings per command otherwise).
    `PAT_A_MAT_PODMAN` overrides the binary. The environment inside a Container
    is only `HOME=/scratch` and `TERM=dumb` (plus what podman itself adds: PATH,
    HOSTNAME, `container=podman`): no host variable is ever passed, and the
    end-to-end test asserts the sentinel `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`
    and `PAT_A_MAT_TOKEN` set on the daemon are absent from `env` and
    `/proc/1/environ` inside the Container and from both transcripts.
    **Gotcha:** `podman build` fails rootless on this host ("did not get
    container create message from subprocess: EOF") — `--isolation=chroot`
    works; the default Environment image is
    `localhost/pat-a-mat/env-default:<sha256(Dockerfile)[0..12]>`.
  - **Tools** (`makeGenericTools({container, log})`, all one exec per call,
    paths confined to `/sandbox` and `/scratch` by `resolveAgentPath`; relative
    paths are relative to `/sandbox`):
    `bash({command, cwd?, timeoutMs?})` runs `bash -lc` in the remembered cwd
    (starts `/sandbox`; only the `cwd` parameter moves it, a `cd` inside a
    command does not persist — stateless shell, persistent shell is Out of
    Scope); `read_file({path, offset?, limit?})` probes with `stat -c` then
    `cat`s and formats numbered lines like v1 (8 MiB cap, v1 had 50 MiB);
    `list_dir` runs `ls -1 -A -p` and sorts; `grep` parses `rg --json` from
    inside the Container when `rg` is on the Container's PATH (checked once per
    Container) and otherwise runs v1's walker in the daemon over the mount host
    directories (reads only; symlinks skipped; `glob`, `ignoreCase`,
    `fixedStrings`, `maxResults` up to 500, `path:line:text`, the "showing the
    first N" note); `write_file` runs `mkdir -p && cat > path` with the content
    on stdin; `edit_file` reads, applies v1's rules (unique unless
    `replaceAll`, v1's "closest match" explanations) and writes back; `grep`'s
    `path` display echoes what the Agent wrote. `read_image` probes size, caps
    at 5 MiB and `base64`s the file out, returning a text block and an
    `{type: "image"}` block. `src/tools/json-args.ts` is v1's malformed-JSON
    argument recovery, attached to every tool by `defineTool`; `submit_result`
    takes `artifacts: string[]` and the e2e test proves a stringified array is
    repaired end to end. `src/tools/output.ts` holds `truncateMiddle`,
    `MAX_TOOL_OUTPUT = 40000` and the line-range formatter. A tool that throws
    becomes an error tool result with its message (pi's behaviour).
  - **REST API** (`docs/v2/api.md`): `GET /api/health`; `POST /api/sessions`
    (`LaunchSessionRequest {prompt, model, workflow?, autoApproveFinal?}` →
    201 `Session`); `GET /api/sessions` → `{sessions}`; `GET
    /api/sessions/{id}`; `POST /api/sessions/{id}/final-approval` (`{note?}` →
    the completed `Session`, 409 `invalid_state` unless it was awaiting
    approval); `GET /api/sessions/{id}/agents/{slot}/transcript?after=&limit=`
    → `TranscriptPage {agentId, slot, entries, nextCursor, total}` (default
    limit 200, max 1000; `nextCursor === null` at the end). Errors are always
    the `ApiError` body with the table of codes in `api.md` (`FactoryError` in
    `src/errors.ts` carries status + code; server.ts also maps it).
  - **Dashboard** (`web/src/`): `App.tsx` keeps the token panel of ticket 02
    (the same labels and the `daemon-version` test id — the ticket 02 browser
    test still passes unchanged); routes live in the URL fragment (`#/`,
    `#/sessions/<id>`, `#/sessions/<id>/agents/<slot>`); `views/SessionsView`
    lists Sessions (2 s polling) and launches with a prompt and a model only;
    `views/SessionView` shows the status badge, Agents and the "Give Final
    approval" button while awaiting; `views/TranscriptView` streams entries by
    cursor (1.5 s polling) and renders system prompt (collapsed), Factory
    messages, Agent text, tool calls and tool results. Test ids:
    `launch-prompt`, `launch-model`, `session`, `session-status`,
    `give-final-approval`, `agent-link-<slot>`, `transcript`,
    `transcript-entry`, `daemon-version`.
  - **Tests and cleanup:** `npm test` = `pretest` (vite build) then `node
    --test --test-global-setup=test/global-setup.ts test/*.test.ts`. The
    global setup records `podman images`/`ps -a` into
    `$TMPDIR/pat-a-mat-test-podman-baseline.json` and builds the default
    Environment image **once** for the whole run; the global teardown removes
    labelled containers and any image that was not there before, and throws
    (failing the run) if anything is left. `test/helpers/podman.ts` has
    `podmanBaseline`, `containersWithLabel`, `removeContainers`, `removeImages`,
    `removeWhatTheRunCreated`; `test/helpers/daemon.ts` now also exports
    `postJson`, `sendMethod`, `waitFor`; `test/helpers/png.ts` builds a 1×1 PNG
    for `read_image`. `PAT_A_MAT_TEST_HOME_ROOT` still moves test data dirs.
    A test file run on its own (without the global setup) lets the daemon
    build the image (it takes a build lock in `$TMPDIR`), and leaves the image
    behind — use `npm test`.
  - **For 04:** the runner does not resume a Session after a restart yet:
    `Factory` keeps live state in memory (`#running`), and `close()` marks runs
    `closed`, aborts the active conversation and leaves the stored status as it
    was. To resume: read the Session + Agents from SQLite, replay each Agent's
    transcript into `history` (skip `system-prompt` duplicates; `TranscriptWriter`
    continues the `seq`), reopen Containers for the Agents that need them
    (scratch and sandbox paths are deterministic from the ids), re-bind the
    control tools with a fresh `ControlState` and continue the phase the status
    names. A tool call that was in flight when the daemon died shows up as the
    last entry being an `assistant` message whose `toolCall` ids have no
    matching `toolResult` — inject an interrupted result for each (that is what
    pi expects before `continue()`). Pause: wait in `beforeRequest` (it is
    awaited before every request and receives the abort signal); resume:
    release it; abort: `conversation.abort()` ends the run with
    `reason: "aborted"`, and a new stored status `aborted` has to be added to
    `SessionStatus` (and to the Dashboard's badge styles). Note the
    `giveFinalApproval` path already waits for the run to settle (bounded 15 s).
  - **For 05:** add Providers in `resolveModel` (it takes `{slot, env}`; the
    per-Slot resolution at launch is where a Provider's model list is
    checked), and put the semaphore/window budget in `beforeRequest` (it gets
    `{slot, requestIndex}` and the abort signal; the stream settles after it
    returns, so a "release when the stream settles" hook needs a `finally`
    around `options.model.streamSimple(...)` in `PiAgentRuntime`'s `streamFn`).
    An Agent waiting for a slot should surface as a new Agent status
    (`queued`); `AgentStatus` in `src/schema.ts`. 429 backoff and the outage
    retry policy belong around `send()` in `#phase` or inside the runtime.
  - **For 06:** `#openAgent` builds each Container's mounts from
    `sandboxDir` (`/sandbox`, `readOnly` for the reviewer) and
    `agents/<slot>/scratch` (`/scratch`). Swapping in the Sandbox store means
    giving the worker an Overlay view directory mounted rw and the reviewer a
    fresh review view mounted ro plus persistent Notes (mounted at `/scratch`
    or a third mount — add it to `ContainerSpec`/`Container`). **Constraint:**
    the daemon-side `grep` walker reads the *host* directory behind a mount,
    so the view mounted at `/sandbox` must be a directory the daemon can read
    as the same content (a fuse-overlayfs VIEW dir or a plain dir). If the
    kernel-in-Container overlay fallback of ticket 01 is used, host reads see
    the lower directory, not the view — bind-mount a static `rg` (ticket 08)
    so grep runs inside the Container before choosing that mechanism, or give
    `grep` a container-only path. `submit_result` creates the Checkpoint and
    `accept_result` integrates; the one-shot runner's phases are the places to
    hook (handoff params are already there: `submit_result`'s summary/report/
    artifacts, `request_result_changes`' feedback/required).
  - **For 08:** the default Environment Dockerfile is
    `src/environments/default-environment.ts` (`DEFAULT_ENVIRONMENT_DOCKERFILE`,
    tagged `localhost/pat-a-mat/env-default:<hash>`); writing a bind-mounted
    static `rg` into a Container activates grep's in-Container ripgrep path
    automatically (`hasRipgrep` runs `command -v rg` once per Container). The
    Environment description is a constant waiting to go into the system
    prompts. Ticket 08 should also decide whether an edited Dockerfile on disk
    or the bundled one wins (today the file on disk wins once written).
  - **For 11:** the Dashboard polls and uses fragment routes — replace both.
    Transcript paging is already `readTranscript(file, {after, limit})` with
    `nextCursor`; a page currently re-reads and parses the whole file, which is
    fine for hundreds of entries and not for 20k (ticket 11's synthetic
    Session will want an index or tail reads). The WebSocket should subscribe
    per view; `Factory` is the natural event source (`#setStatus`,
    `#phase`, `transcript.append`). `Session.status` values are the Workflow's
    state names, shown with `_` turned into spaces (`web/src/format.ts`).
  - **For 12:** `Container` has `ensureStarted()` (lazy start) but no `stop()`
    or restart; add them and have the idle driver watch Agent status plus
    `running.active`. Container names are deterministic per Session+Slot.
  - **For 13:** assistant messages in the transcript carry pi-ai `usage`
    (`input`, `output`, `cacheRead`, `cacheWrite`, `totalTokens`, `cost`) —
    nothing sums them yet.
  - **For 16:** the CLI wraps exactly the endpoints in `docs/v2/api.md`.
  - **For 18/19:** `one-shot.ts` holds the Workflow's Slots, control tool
    specs, states and prompts (`WORKER_SYSTEM_PROMPT`,
    `REVIEWER_SYSTEM_PROMPT`, `workerTaskMessage`,
    `changesRequestedMessage`, `reviewerTaskMessage`, `nudgeMessage`); the
    generic engine should take those over and one-shot become a declaration on
    it. `bindControlTools` already validates by Role and state; `#phase` is the
    nudge/request loop an engine can generalise (it takes the legal control
    tools and the message + purpose). Agent definitions replace the two system
    prompt constants.
- **04 (read before 05, 06, 11, 12, 16, 18, 20/21; the API is in
  `docs/v2/api.md` → "Durable conversations and restarts"):**
  Conversations are durable and a Session can be paused, resumed and aborted.
  `npm test` = **71 tests in ~23 s** (four crash/restart tests in
  `test/recovery.test.ts`, four pause/resume/abort tests in
  `test/session-control.test.ts`, the Dashboard button test in
  `test/dashboard-control.test.ts`, 9 pure recovery-rule tests in
  `test/recovery-logic.test.ts`, 4 new runtime tests and 1 transcript test);
  `cd v1 && npm test` still 229. No existing test was weakened or deleted.
  - **What is new in the schema and the store.** `SessionStatus` gained
    `aborted` (terminal, `error: null`); `Session` gained `paused: boolean`
    (pausing is a flag, not a status — a paused Session still names its phase);
    `TERMINAL_SESSION_STATUSES` = `completed | failed | aborted`;
    `SessionControlRequest` is the (empty) body of the three new endpoints.
    SQLite schema version is now **3** (`ALTER TABLE sessions ADD COLUMN paused
    INTEGER NOT NULL DEFAULT 0`); `FactoryStore.setSessionPaused(id, paused)`
    (`SessionRow.paused`).
  - **New REST endpoints** (`docs/v2/api.md`): `POST
    /api/sessions/{id}/pause|resume|abort`, each `200` with the `Session`.
    Pause/resume are idempotent, allowed in any non-terminal state (including
    `awaiting_final_approval`) and `409 invalid_state` once the Session is
    over. Abort ends the Session in `aborted` after the run has settled (so its
    Containers are already gone), is `200` (no-op) on an already aborted
    Session and `409` on `completed`/`failed`. `final-approval` on `aborted` is
    `409 invalid_state`. Wrong method → 405, unknown id → 404, a body with
    fields → 400 `invalid_request`.
  - **Pause gate** — `src/sessions/gate.ts`, `SessionGate` (`pause()`,
    `resume()`, `abort()`, `close()`, `pass(signal)`). One gate per Session,
    shared by every Agent: `#openAgent` passes it as the runtime's
    `beforeRequest` (`await running.gate.pass(signal)`), which is awaited
    before **every** model request and gets the request's abort signal. A
    request already in flight finishes. **For 05:** the pause gate is *first*;
    take the Provider slot *after* `gate.pass` returns and release it in a
    `finally` around `options.model.streamSimple(...)` in `PiAgentRuntime`'s
    `streamFn`, so a paused Agent holds no slot. `SessionGate.pass` also throws
    when the Session was aborted or closed, and then no request is made and
    **no response is consumed** — that is what keeps the faux script offset
    right.
  - **Durable pause**: `paused` is in SQLite; `recover()` starts a run with
    `new SessionGate(row.paused)`, so a paused Session is recovered parked at
    the gate and makes no request until `resume`. Pause is cleared when the
    Session ends (`completed`/`failed`/`aborted`).
  - **Recovery** — `Factory.recover()` is awaited in `startDaemon` *before*
    `server.listen`, so no API request can race it. It skips terminal
    Sessions, ensures the Environment image (if that fails it logs and leaves
    the Sessions as they are — it does not fail them), calls
    `containers.removeSessionContainers(sessionId)` (new
    `ContainerRuntime` method, `podman ps -a --filter label=pat-a-mat.session=…`
    then `rm -f -t 0`; a Container a crash left behind has the killed tool call
    still running inside it) and starts a run. `#startRun` refuses a Session
    that already has a live run in `#running` — that in-memory map plus
    recovering once before the port opens is the double-resume guard (no
    separate marker row in SQLite).
  - **The runner is transcript-driven.** `inspectPhase(entries, {slot, legal,
    purpose, round})` in `src/sessions/manager.ts` reads a phase out of the
    Agent's transcript: the `round`-th non-error result of a legal control
    tool is the phase's handoff (its params are recovered from the tool call
    in the assistant message before it), otherwise "has the opening message
    (by `purpose`) been delivered?" decides between `send`, `continue` (the
    tail is a Factory message or a tool result) and `nudge` (the tail is a turn
    with no control tool; how many nudges this phase already had is counted).
    `#phase` calls it before every phase, so the same loop runs a fresh phase
    and a recovered one and never repeats a handoff. **For 18:** the generic
    engine can keep this shape, but `inspectPhase` assumes one Agent per Slot
    and the one-shot purposes (`task` / `review` / `changes-requested`);
    subagents (20/21) need a transcript per Agent (today:
    `<home>/sessions/<sessionId>/agents/<slot>/transcript.jsonl`).
  - **The transcript is the only conversation state.** SQLite holds the launch
    parameters (Workflow, prompt, model, `autoApproveFinal`), `status` and
    `paused`; the transcript holds the messages. The model string is resolved
    per Slot inside `#run` (`launch` still resolves it up front to fail a bad
    launch with a 400), because a resumed Agent must skip the faux turns its
    transcript already holds: `resolveModel(spec, {slot, env, consumed})` and
    `resolveFauxModel(..., {consumed})` slice that many turns off; `consumed` =
    the number of `assistant` entries in the Agent's transcript. The script
    file must therefore still be there when a daemon restarts.
  - **Interrupted tool calls.** `openToolCalls(messages)` finds every
    `toolCall` id with no matching `toolResult` (a crash mid-batch leaves a
    turn with two calls and one result). `#openAgent` appends one
    `interruptedToolResult(call)` per open call — `isError: true`, text
    `INTERRUPTED_TOOL_RESULT` starting `Interrupted: the pat-a-mat Factory
    stopped (a crash or a restart) while this tool call was in flight…` —
    through the `TranscriptWriter`, and puts it into the `history` replayed
    into the runtime, so the next request carries it. It is idempotent: a
    second restart finds the call answered. A command that finished in its
    Container after the daemon died is never trusted.
  - **Runtime seam additions**: `AgentConversation.continue()` (pi's
    `agent.continue()`; the last message must be a Factory message or a tool
    result) and the `#refused` flag in `PiAgentRuntime`: when `beforeRequest`
    throws, the request is not made and pi's synthetic failure assistant
    message is **not** recorded (it is not a turn). Other failed requests
    (faux exhaustion, an aborted stream) are still recorded, and
    `inspectPhase`/`effectiveTail` skip trailing failed turns when reading a
    phase. `PiAgentConversation.#outcome()` maps a run's end in one place.
  - **Transcripts are torn-tolerant now**: `scanTranscript(file)` →
    `{entries, validBytes, torn}`; `readTranscript` and `lastSeq` use it, so a
    half-written last line never 500s and never counts; `TranscriptWriter`
    exposes `.existing` (the entries already in the file) and
    `.repairedTornTail`, truncates a torn tail before appending and continues
    `seq` from the last complete entry.
  - **The faux request trace (test-only)**: `PAT_A_MAT_FAUX_TRACE` names a
    JSONL file the faux adapter appends one line per model request to, from
    inside `streamSimple` — i.e. *after* the pause gate — with
    `{at, slot, model, request, messages: [{role, text?, toolCalls?,
    toolCallId?, toolName?, isError?, stopReason?}]}` (`text` cut to 200
    chars). It is the evidence for "no request reached the Provider" in
    `test/session-control.test.ts` and `test/recovery.test.ts`, and it is also
    how the interrupted-tool test shows what the model was given. A trace that
    cannot be written throws (a test must not pass on an empty file). Read it
    with `readTrace(file)` from `test/helpers/session.ts`. **For 05:** the same
    trick counts requests per Provider in the limits tests.
  - **Test helpers**: `test/helpers/daemon.ts` gained `crash()` (SIGKILL, home
    left as it was), `pid`, and `stop()` no longer deletes a `home` the test
    passed in (pass a temp `home` to restart a daemon on the same data
    directory); `test/helpers/session.ts` holds `writeScript`, `textOf`,
    `sessionOf`, `waitForStatus`, `transcriptOf` (paged, schema-checked,
    gapless), `toolResults`, `toolCallsOf`, `isErrorResult`, `readTrace`,
    `settle`. Crash tests watch a marker file in the sandbox
    (`<home>/sessions/<id>/sandbox/…`) or the trace file, and clean up in
    `t.after` (the `DaemonHandle` is reassigned after each restart so the last
    one is stopped). The suite passes on three consecutive runs.
  - **For 06:** `#openAgent` still builds the Container with
    `sandbox: {host: <home>/sessions/<id>/sandbox, readOnly: role ===
    "reviewer"}` and `scratch: <home>/sessions/<id>/agents/<slot>/scratch`;
    the recovery sweep removes **Containers** by label, not views — if the
    Sandbox store mounts fuse-overlayfs VIEWs, it must clean its own views for
    a Session it did not start, and a recovered Agent reopens its view the same
    way a fresh one does. A checkpoint/handoff hook belongs where `#phase`
    sees the handoff (`submit_result` / `accept_result`); `inspectPhase`
    already recovers the handoff params from the transcript, which is where a
    sandbox store can re-find them after a restart.
  - **For 11:** the Dashboard has `pause-session`, `resume-session`,
    `abort-session` buttons on the Session page (rendered by state:
    Pause when running, Resume when paused, Abort while not terminal, none of
    them once terminal), a `session-paused` badge, the `.status-aborted` and
    `.status-paused` badge styles and `isTerminalStatus` in
    `web/src/format.ts`. The pages still poll (2 s / 1.5 s); `web/src/api.ts`
    has `pauseSession`, `resumeSession`, `abortSession`. Keep those test ids.
  - **For 12:** `Container.remove()` still only calls podman for a Container its
    own handle started; `ContainerRuntime.removeSessionContainers(sessionId)`
    is the label-based sweep used by `recover()` and by an abort with no live
    run. Idle stop/restart goes next to those: a stopped Container must not be
    trusted after a restart (recovery sweeps every Container of a recovered
    Session). `running.active` is still the conversation whose turn is
    running; `SessionGate.abort()/close()` are the other two wake-up paths.
  - **For 16:** the CLI verbs map straight onto the three new POSTs; `paused`
    and `aborted` are in the `Session` body.
  - **For 19/20/21:** a second Worker Agent in the same Slot needs its own
    transcript path and its own `consumed` count; nothing in `FactoryStore`
    carries per-Agent state today.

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

- **03:** the tracer bullet. Decisions and simplifications worth a human look:
  - **`autoApproveFinal` defaults to `false`**: after the reviewer accepts, a
    Session waits for the Operator's Final approval unless the launch request
    sets the flag. SPEC.md says the final-approval gate is "a launch toggle, on
    by default"; this reads "on by default" as *the gate* being on, which also
    matches the ticket's "waits for Final approval, which can be auto-approved
    by a launch flag". The Dashboard launch form has a prompt and a model
    field only (no checkbox), so a Session launched there always waits — the
    browser test gives the approval with the button.
  - **Only the faux Provider resolves.** `faux/<anything>` works (turns come
    from `PAT_A_MAT_FAUX_SCRIPT`); any other `<provider>/<model>` is a `400
    unsupported_model` whose message says Providers arrive with ticket 05. The
    model string format (`provider/model`) is therefore fixed here.
  - **The faux script is a test-only seam**: a JSON file keyed by Slot name,
    read at launch, one FIFO list per Agent. It is documented in
    `docs/v2/api.md` and in the notes above so 04–06, 19 and 20 reuse it. A
    Slot may be reused by several Agents in later Workflows (two subagent
    workers), which will need instance-scoped keys — deliberately not invented
    now.
  - **grep is a hybrid.** Inside the Container it runs the ported `rg --json`
    back end when `rg` is on the Container's PATH; the default Environment has
    no ripgrep (installing one would need network at build time and would be
    replaced by ticket 08's bind-mounted static binary), so today v1's walker
    runs **in the daemon over the host directories mounted into the Container**
    — the same files, reads only, symlinks skipped, paths confined to the two
    mounts. This is the one tool whose search loop is not a `podman exec`
    today; the ripgrep path takes over as soon as an `rg` is bind-mounted into
    the Container (ticket 08). Consequence for ticket 06: a Sandbox Overlay
    mounted at `/sandbox` must be a host-readable directory view (fuse view or
    plain dir), not a mount that exists only inside the Container.
  - **`bash` remembered cwd** is driven by an optional `cwd` parameter: a call
    that passes `cwd` moves the remembered directory for later `bash` calls. A
    `cd` inside a command does not persist (a stateless login shell per call;
    a persistent shell is Out of Scope), and `pwd` defaults to the remembered
    directory, starting at `/sandbox`. File tools always resolve relative paths
    against `/sandbox`, not the remembered cwd.
  - **`read_file` caps at 8 MiB** (v1 read up to 50 MiB) so a huge file cannot
    blow the daemon's memory; it says so and points at `bash`. Binary
    detection, line numbering, per-line truncation, the output budget and the
    `[lines A-B of N; continue with offset=…]` note are v1's.
  - **`read_image`** is v1's behaviour with no simplification beyond no
    resizing: extension decides the MIME type (`.png`, `.jpg`, `.jpeg`,
    `.gif`, `.webp`), 5 MiB cap, and the result is a text block plus an
    `{type: "image", mimeType, data}` block. The faux Provider never looks at
    the image; the e2e test checks the base64 survives the Container.
  - **Control tools are offered to both Agents of the Workflow and validated
    by Role and state**, rather than filtered per Role. That is deliberate: a
    wrong-Role call then yields the correction prompt the ticket asks for
    (`accept_result belongs to the reviewer Role; you are the worker`), not
    pi's bare "Tool accept_result not found". The correction is an error tool
    result (`isError: true`), the only state that changes is none, and the
    Agent may retry in the same run. A control tool called beside another tool
    is rejected the same way ("a control tool must be the only tool call in
    its turn") — the model then retries it alone (tested both ways).
  - **Containers start lazily** on an Agent's first tool call rather than at
    Agent start, and are removed when the Session ends; a Session the API
    reports `completed` has its Containers already removed. An Agent whose
    work never calls a tool therefore needs no Container at all (which keeps
    the failure-path tests Podman-free and gives ticket 12's idle-restart work
    the `ensureStarted()` seam it needs). No idle stop yet (ticket 12).
  - **The default Environment** is `debian:stable-slim` plus a label and a
    marker file, tagged by the hash of the Dockerfile content, with the
    Dockerfile written to `<data dir>/environments/default/Dockerfile`. It is
    built with `--isolation=chroot`: a plain rootless `podman build` fails on
    this host (`did not get container create message from subprocess: EOF`,
    no systemd user session). The first launch of a daemon's life waits for
    the build (a couple of seconds); later launches reuse it.
  - **Container environment**: `HOME=/scratch` and `TERM=dumb` only (podman
    adds PATH, HOSTNAME and `container=podman`). No host variable is passed,
    ever — no Provider keys, no Factory token; no Secrets exist yet (ticket
    09). Tested with sentinel `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` and
    `PAT_A_MAT_TOKEN` set on the daemon.
  - **Safety caps:** 3 nudges per phase (a 4th turn with no control tool fails
    the phase), 25 review rounds, and 50 model requests per `send()` in the
    runtime. All are constants with names, easy for later tickets to revisit.
  - **Dashboard routes live in the URL fragment** (`#/sessions/<id>`) and the
    pages poll (2 s / 1.5 s) — ticket 11 replaces both with real routes and
    the WebSocket. The token handling of ticket 02 is unchanged and the ticket
    02 browser test passes untouched.
  - **Test-run bookkeeping:** `npm test` now passes
    `--test-global-setup=test/global-setup.ts`; the setup records what Podman already has,
    builds the Environment image once, and the teardown removes only what the
    run created (labelled Containers, images that were not there before) and
    fails the run if anything is left. The ticket 02 daemon test that used
    `/api/sessions` as its example of an unknown route now checks
    `/api/unknown-route`, because `/api/sessions` is a real route; its intent
    (every `/api/*` path needs the token, unknown ones are 404 with it) is
    unchanged and now covers three routes. `.github/workflows/ci.yml` gained a
    rootless Podman install step; **it cannot be run here**, so that step is
    unverified (YAML parses).
  - **`v1/` was not touched** in this ticket; `cd v1 && npm test` was re-run
    and still passes 229 tests.

### 03 acceptance demo

Everything the ticket asks for is verified by `npm test` (48 tests, ~12 s); the
browser-driven Dashboard test stands in for a manual check. The path by hand:

```
$ echo '{"agents":{"worker":[{"toolCalls":[{"name":"write_file","arguments":{"path":"notes.txt","content":"hello world\n"}}]},
  {"toolCalls":[{"name":"submit_result","arguments":{"summary":"wrote notes.txt","report":"..."}}]}]},
  "reviewer":[{"toolCalls":[{"name":"read_file","arguments":{"path":"notes.txt"}}]},
  {"toolCalls":[{"name":"accept_result","arguments":{"feedback":"good"}}]}]}}' > /tmp/turns.json
$ PAT_A_MAT_HOME=/tmp/demo-home PAT_A_MAT_FAUX_SCRIPT=/tmp/turns.json node bin/pat-a-mat.ts serve --port 8791
...
built the default Environment image localhost/pat-a-mat/env-default:<hash>
...
session ses_…: launched (one-shot, model faux/m1)
container pat-a-mat-ses_…-worker started (localhost/pat-a-mat/env-default:<hash>)
session ses_…: worker called submit_result
container pat-a-mat-ses_…-reviewer started (localhost/pat-a-mat/env-default:<hash>)
session ses_…: reviewer called accept_result
session ses_…: awaiting Final approval
$ curl -s -H "Authorization: Bearer $(cat $PAT_A_MAT_HOME/token)" http://127.0.0.1:8791/api/sessions
{"sessions":[{"id":"ses_…","status":"awaiting_final_approval", …}]}
$ curl -s -X POST -H "Authorization: Bearer $(cat $PAT_A_MAT_HOME/token)" -H 'Content-Type: application/json' \
    -d '{}' http://127.0.0.1:8791/api/sessions/ses_…/final-approval
{"id":"ses_…","status":"completed", …, "agents":[{"slot":"worker","status":"done", …},{"slot":"reviewer","status":"done", …}]}
$ cat /tmp/demo-home/sessions/ses_…/sandbox/notes.txt
hello world
$ head -c 400 /tmp/demo-home/sessions/ses_…/agents/worker/transcript.jsonl
{"seq":1,"id":"…","at":"…","sessionId":"ses_…","agentId":"agt_…","slot":"worker","role":"system","source":"system-prompt","message":{…}}
```

What `npm test` covers on top of that: the illegal-control-tool correction
(worker calls `accept_result`), the nudge (a reviewer turn with no control
tool), the read-only Sandbox for the reviewer plus its writable `/scratch`,
the stringified `artifacts` array repaired by the ported JSON-argument
recovery, all seven generic tools including `read_image`, the
`autoApproveFinal` flag, the nudge cap and the exhausted-script failure, every
API rejection path (invalid JSON, invalid body, unknown/unsupported model,
missing faux script, unknown ids, wrong methods, 409 on approving a Session
that is not waiting), and that the sentinel `OPENAI_API_KEY`,
`ANTHROPIC_API_KEY` and `PAT_A_MAT_TOKEN` never appear in a Container's
`env`, in `/proc/1/environ` or in either transcript. The browser test launches
a Session from the launch form, clicks "Give Final approval" and reads the
worker's transcript. After a run, `podman images` and `podman ps -a` show only
what was there before (`test/global-setup.ts` removes the Environment image and
the pulled base image if the run created them, and fails the run if anything is
left).

- **04:** durable conversations, pause, resume and abort. Decisions worth a
  human look:
  - **Pausing is a flag, not a status.** `Session.paused` is stored next to
    `status`, so a paused Session still says which phase it is paused in and
    resuming needs no extra translation. `SessionStatus` gained one terminal
    value, `aborted`. Pause and resume are allowed in any non-terminal state
    (a paused Session waiting for Final approval is odd but harmless) and are
    idempotent (`200` with the Session); abort is `200` on an already aborted
    Session and `409` on `completed` or `failed`.
  - **Pause is durable.** The flag lives in SQLite (schema version 3) and a
    recovered Session starts with a closed gate, so pausing and then killing
    the daemon makes no request before `resume` (`test/recovery.test.ts`
    asserts exactly that, and that the same Session does make requests after
    the resume).
  - **An aborted Session has `error: null`** (it did not fail) and its Agents
    are left `idle` or `done`; `AgentStatus` has no `aborted` value. Abort
    waits for the run to settle (bounded at 15 s, after which it forces the
    status), so a Session the API reports `aborted` has its Containers already
    removed.
  - **The daemon resumes automatically at startup**, before it listens on its
    port; the Operator does not start anything. Recovery must be idempotent:
    the double-resume guard is the in-memory `#running` map plus a single
    `recover()` call before the port opens — no extra "resuming" marker row was
    added to SQLite.
  - **If the Environment image cannot be prepared at startup**, the unfinished
    Sessions are left exactly as they were (logged) instead of being marked
    failed; the next start tries again.
  - **A failed or refused request is not a turn.** When the pause gate throws
    (an abort or a shutdown while paused), no model request is made and the
    empty assistant message pi appends in response is not written to the
    transcript; the transcript is "the conversation the model saw". Other
    failed requests (a faux script running out, an aborted stream) are still
    recorded, and the phase reader ignores trailing failed turns when it decides
    what to do next.
  - **The interrupted tool result** is an error tool result
    (`isError: true`) whose text is `Interrupted: the pat-a-mat Factory stopped
    (a crash or a restart) while this tool call was in flight, so its result is
    unknown. The call never reported back; check whatever state it may have
    left behind before relying on it or running it again.` It is recorded once
    per call, before the next request, and replayed like any other result.
    Output of a command that finished in a Container after the daemon died is
    never used.
  - **The faux script offset on resume** is derived from the transcript (the
    number of `assistant` entries), which is why `resolveModel` takes
    `consumed`. A real Provider ignores it; a faux script file must still exist
    when the daemon restarts, or the Session fails with
    `faux_script_missing` (recorded in the Session's `error`).
  - **`PAT_A_MAT_FAUX_TRACE`** is a new test-only environment variable: the faux
    adapter appends one JSON line per request *after* the pause gate, so
    "no request reached the Provider" is observable without a real Provider and
    cannot pass on a trace that is never written (every pause assertion is
    paired with the count growing after `resume`). It is documented in
    `docs/v2/api.md` and in the notes above; it is not part of the CLI or the
    Dashboard.
  - **A torn transcript tail** (a crash mid-append) is ignored when reading and
    cut off when the writer reopens the file, so `seq` continues without a gap
    and the API never fails on a half-written line.
  - **`TranscriptWriter` now reads the file it opens** (`existing`,
    `repairedTornTail`) so `#openAgent` can replay the log and append to it
    with the same object; the writer still only appends and never rewrites
    complete lines.

### 04 acceptance demo

The ticket's three scenarios are covered by `npm test`:

- `test/recovery.test.ts` — SIGKILL the daemon mid-Session and restart it on
  the same data directory: the Session completes with the conversation intact
  (every scripted turn once, `seq` gapless, the task message not re-sent); a
  `bash` command that was sleeping when the daemon died is reported to the
  model as `Interrupted:` (one error tool result, carried by the model's next
  request in the trace); a Session waiting for Final approval survives two
  restarts without a single model request; a hand-written half line at the end
  of a stopped Session's transcript is dropped and the Session completes.
- `test/session-control.test.ts` — pause: one request in flight, no new
  request in the trace while paused, requests again after resume, Session
  completes; abort: `aborted`, Containers and the sleeping command gone, no
  further request, `resume`/`final-approval`/`pause` rejected with
  `409 invalid_state`, a second abort a `200` no-op; abort while paused.
- `test/dashboard-control.test.ts` — the Pause, Resume and Abort buttons in a
  real Chromium against a real daemon: Pause shows the paused badge and
  replaces itself with Resume; Resume brings Pause back; Abort (while paused)
  leaves the Session `aborted` with no buttons left.
- `test/recovery-logic.test.ts` pins the transcript-reading rules down on
  hand-built transcripts (opening message, nudge counts, an illegal control
  tool, a second round, a failed request, a batch of tool calls with one result
  missing).

By hand: `PAT_A_MAT_HOME=<tmp> PAT_A_MAT_FAUX_SCRIPT=<script> node
bin/pat-a-mat.ts serve --port 8791`, `POST /api/sessions`, then
`POST /api/sessions/{id}/pause` (the daemon log says `paused by the Operator`),
`kill -9` the daemon and start it again: the log says `resuming (worker_working,
paused) after the Factory restarted`; `POST /resume` continues,
`POST /abort` ends it in `aborted`.

## Milestone summaries
