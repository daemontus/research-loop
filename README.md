# pat-a-mat

A **software factory**: one long-running **Factory** daemon per machine that launches,
runs, tracks and cleans up autonomous **Agent** **Sessions** — from local research work
to issue-to-PR work on GitHub.

- **One Factory daemon per machine** runs every **Agent** loop and owns all configuration.
  It is started with `pat-a-mat serve` and is reachable only from localhost by default.
- **One Dashboard** covers everything running on the machine: the **Sessions** and their
  transcripts, a needs-you inbox, usage and cost, **Providers**, **Secrets**,
  **Environments**, skills, **Git identities**, **Projects**, disk and retention, and the
  **Factory**'s settings.
- **Layered Sandboxes.** Each **Session** has one **Sandbox**, a stack of immutable
  **Layers**. An **Agent** works in its own **Overlay**; a submitted result becomes a
  **Checkpoint** that reviewers inspect and that is integrated fast-forward-only.
- **Composable Workflows** in TypeScript, with **Slots** filled by **Agent definitions**
  edited in the **Dashboard**.
- **GitHub integration** through a bot identity: agents push branches, open pull requests,
  watch them and react to review comments and CI.
- **`@mention` commands**: an allowlisted user writes `@<bot> <workflow> "<instructions>"`
  on an issue of a **Project** and a Session starts, bound to that issue; a mention on an
  issue or pull request that already has a bound Agent reaches that Agent as a message.

The domain vocabulary is [`GLOSSARY.md`](GLOSSARY.md); the binding decisions are in
[`docs/adr/`](docs/adr/); the specification is [`docs/v2/SPEC.md`](docs/v2/SPEC.md); the
work log is [`docs/v2/PROGRESS.md`](docs/v2/PROGRESS.md).

## Previous implementation

The previous, single-session implementation (researcher + advisor loop) is frozen in
[`v1/`](v1/README.md). It is kept runnable so old runs can still be resumed and viewed,
and it is no longer developed. Everything in this document is about the new code at the
repository root.

## Requirements

- **Linux** (x86-64 or arm64). The Factory mounts every Agent's view of its Sandbox itself, so
  the daemon has to run on the Linux host its Containers run on. On macOS the Dashboard, the
  CLI and the unit tests work, but a Session cannot run: use a Linux machine or a Linux virtual
  machine. [`docs/v2/server.md`](docs/v2/server.md) sets up a server step by step.
- **Node.js 22.18 or newer** (developed and tested on Node 26). The daemon is strict
  TypeScript that Node runs directly by stripping types — there is no build step and no
  bundler for it.
- **rootless Podman** for the **Container** each **Agent**'s tools run in. It needs
  `fuse-overlayfs` and `/dev/fuse`, a subordinate uid/gid range in `/etc/subuid` and
  `/etc/subgid`, and a writable runtime directory (`$XDG_RUNTIME_DIR` or one passed
  explicitly). The Dashboard's first-run setup checks each of these and says how to fix
  what is missing; `.github/workflows/ci.yml` has the exact Ubuntu commands
  (`apt-get install -y podman fuse-overlayfs`, `usermod --add-subuids … --add-subgids …`,
  a runtime directory). The end-to-end tests build small Debian images on the first run
  (one pull of `debian:stable-slim` and `hello-world`, then no network) and start real
  **Containers**.

## Install

```bash
npm install              # or `npm ci`, which installs the lockfile exactly as CI does
npm run build            # builds the Dashboard into dist/web (npm test does this too)

# optional: put `pat-a-mat` on your PATH
npm link
```

## Run

```bash
pat-a-mat serve                       # or: node bin/pat-a-mat.ts serve
```

`serve` options (also available as environment variables):

| Flag | Environment | Default | Meaning |
|---|---|---|---|
| `--home <dir>` | `PAT_A_MAT_HOME` | `~/.local/share/pat-a-mat` (`$XDG_DATA_HOME/pat-a-mat`) | data directory: the SQLite store `factory.db` and the API token file |
| `--port <n>` | `PAT_A_MAT_PORT` | `8787` | TCP port; `0` picks a free port |
| `--host <addr>` | `PAT_A_MAT_BIND` | `127.0.0.1` | bind address; loopback by default, opt in to LAN or Tailscale |

Startup prints the data directory, the token file path and the Dashboard URL. The daemon
never prints the token value.

### The data directory: `PAT_A_MAT_HOME`

One rule resolves the data directory everywhere — the daemon, the CLI's token lookup, the
setup state and the service file `install-service` writes:

1. `--home <dir>`;
2. `PAT_A_MAT_HOME`;
3. `$XDG_DATA_HOME/pat-a-mat`;
4. `~/.local/share/pat-a-mat`.

The daemon writes only inside it: `factory.db` (and its `-wal`/`-shm` files), `token` and
`secrets.json` (both mode `0600`), `daemon.running` (the running marker that lets the next
start notice a crash), `agent-definitions/`, `environments/`, `helpers/`, `sessions/`,
`skills/`, `uploads/`, `exports/`, `logs/` and `tmp/`. The only things that live elsewhere
are Podman's own storage and one short-lived build lock file in the system temp folder.

### Install the service

`pat-a-mat install-service` writes the service file that runs `pat-a-mat serve`, in a
per-user location — no root is needed, and the command never runs as root.

| Platform | File | Then |
|---|---|---|
| Linux | `$XDG_CONFIG_HOME/systemd/user/pat-a-mat.service` (default `~/.config/systemd/user/pat-a-mat.service`) | `systemctl --user daemon-reload` and `systemctl --user enable --now pat-a-mat.service` |
| macOS | `~/Library/LaunchAgents/dev.pat-a-mat.daemon.plist` | `launchctl bootstrap gui/<uid> ~/Library/LaunchAgents/dev.pat-a-mat.daemon.plist` |

```bash
pat-a-mat install-service                 # write the file and enable + start the service
pat-a-mat install-service --no-enable     # write it, enable nothing
pat-a-mat install-service --print         # print the unit or plist, write nothing
pat-a-mat install-service --target-dir /tmp/x   # write it somewhere else; never enables
pat-a-mat install-service --platform darwin     # generate the launchd agent anywhere
```

- The **systemd user unit** runs `ExecStart=<node> <bin/pat-a-mat.ts> serve` with
  `Environment=PAT_A_MAT_HOME=<data dir>`, `Restart=on-failure`, `RestartSec=5` and
  `WantedBy=default.target`. The **launchd agent** runs the same arguments with
  `PAT_A_MAT_HOME` in `EnvironmentVariables`, `RunAtLoad`, `KeepAlive` with
  `SuccessfulExit: false` (restart on failure, not after a clean shutdown) and its output
  in `<data dir>/logs/daemon.log`.
- The data directory is resolved with the rule above and written into the file as an
  absolute path, so the service serves the data directory the command was given
  (`--home` or `PAT_A_MAT_HOME`).
- Neither file holds a credential: the API token stays in `<data dir>/token` and every
  **Secret** in `<data dir>/secrets.json`. The unit names paths only.
- If the service manager cannot be reached (a container without a systemd user session,
  for example) the file stays written and the exact commands to enable it are printed;
  the command still exits 0. `--target-dir`, `--print` and `--no-enable` never enable
  anything.
- A systemd **user** service ends when its user logs out, and does not start with the
  machine, until you run `loginctl enable-linger` once. The command tells you when that is
  the case.
- After the file is in place, open the Dashboard and follow the **first-run setup** (below).

### First-run setup

A fresh data directory has nothing configured, so the Dashboard opens the **setup flow**
(`#/setup`) instead of the overview. It walks through the four things a **Factory** needs:

1. **Podman** — the Factory checks the host and lists every failure with what to do about
   it (a host that is not Linux, installing Podman per distro, subordinate id ranges,
   `/dev/fuse` and `fuse-overlayfs`, the rootless storage directory). A failure does not block anything: retry the check, or finish setup and fix it before the first
   Session.
2. **The first Provider** — a catalog Provider and its API key. The key is write-only: it
   goes to the owner-only secrets file and the page only ever shows it masked.
3. **The first Environment** — the built-in `default` Environment is built here, with its
   build log streamed into the page.
4. **A Git identity** (optional) — a GitHub bot account and its token (a **Secret**; [`docs/v2/github-setup.md`](docs/v2/github-setup.md) says which kind). The step is **done** as soon as one exists; the panel links to the **Git
   identities** page (`#/identities`), where the first one is made. A Factory runs
   Sessions fine without one, so the step never holds the flow back.

**Finish setup** records the completion (`POST /api/setup/complete`) and opens the overview.
A data directory that already has a Provider with a key and a built Environment skips the
flow without needing that record, and a reload or a restarted daemon goes straight to the
overview. The Settings page has a button to open the flow again.

### The API token

The first run creates a random token in `<data dir>/token`, readable only by its owner
(mode `0600`). `PAT_A_MAT_TOKEN` overrides it, which is how a service unit supplies it.

Every API request — the health check included — needs the token:

```bash
$ curl -i http://127.0.0.1:8787/api/health
HTTP/1.1 401 Unauthorized
WWW-Authenticate: Bearer realm="pat-a-mat"
Content-Type: application/json; charset=utf-8

{"error":{"code":"unauthorized","message":"a valid API token is required: send `Authorization: Bearer <token>`"}}

$ curl -s -H "Authorization: Bearer $(cat ~/.local/share/pat-a-mat/token)" \
    http://127.0.0.1:8787/api/health
{"status":"ok","name":"pat-a-mat","version":"0.1.0","startedAt":"...","uptimeSeconds":3.2}
```

The **Dashboard** at `http://127.0.0.1:8787/` asks for the token once and keeps it in the
page's `localStorage`; it is sent as an `Authorization: Bearer` header and never appears
in a URL (the one WebSocket authenticates with the token in its first frame). The
Dashboard has three levels: the **factory overview** of every Session (status, rough
progress, active Agents, cost and disk use, and free space against the disk guard's
threshold), the **Session page** (task tree, Plans, statuses, reviews, its own disk use
per **Layer**, and the retention actions — no transcripts), and each Agent's **transcript
page** (a windowed list loaded in pages by cursor, streaming live). A one-shot Session
opens straight to its Agent's transcript. Updates arrive over the page's one WebSocket,
with a subscription per view. The shell also subscribes to the `inbox` view, so the
needs-you badge, the owner-notice banner and browser notifications reach every page. It
launches a Session with a prompt (typed, or loaded from a prompt file), a model, a
**Workflow** with per-**Slot** **Agent definition**s, an **Environment**, **Skills**,
**Secret** grants, recipients, tree limits, a token budget, a **Sandbox** source and a
**Project**; it takes the **Final approval**, exports the **Sandbox** as a tar download,
and has **Inbox**, **Usage**, **Agent definitions**, **Providers**, **Secrets**,
**Environments**, **Skills**, **Projects**, **Git identities** and **Settings** pages
(plus the first-run setup flow).

A Session is not deleted for being old: the overview and the Session page offer the three
retention actions — **archive** (free its Layers, keep the record), **delete** (drop the
transcripts too, keep a **Tombstone**) and **purge** — and each first asks the daemon for a
git hazard scan (unpushed commits, local-only branches, stashes, uncommitted changes) so
nothing unpushed is thrown away unseen.

The REST API and its schemas are described in [`docs/v2/api.md`](docs/v2/api.md).

### Launching a Session

```bash
TOKEN=$(cat ~/.local/share/pat-a-mat/token)

# A Session needs a model. The built-in faux Provider needs no key: its turns are
# scripted in a JSON file, so no API key is read and no real LLM is called.
# (Real Providers are added in the Dashboard or with POST /api/providers: a catalog
# Provider with an API key, or a custom OpenAI-compatible endpoint.)
echo '{"agents":{"worker":["Done."],"reviewer":[]}}' > /tmp/turns.json   # see docs/v2/api.md
PAT_A_MAT_FAUX_SCRIPT=/tmp/turns.json pat-a-mat serve &

curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"prompt":"Write notes.txt","model":"faux/m1","autoApproveFinal":true}' \
  http://127.0.0.1:8787/api/sessions
```

A new **Sandbox** can start from one of four **sources** (`source` in the launch body):
`empty`, a `clone` (URL plus an optional branch), a `host-path` inside the **Import
roots** configured in the Dashboard's Settings page, or an uploaded `archive`
(`POST /api/uploads` first). `GET /api/sessions/{id}/export` downloads a Session's
**Sandbox** as a tar archive — the same archive an `archive` source accepts. See
[`docs/v2/api.md`](docs/v2/api.md).

**Environments** are created, edited and built in the Dashboard's Environments page
(`#/environments`) or through `/api/environments`. An **Environment** is a Dockerfile
(kept as a plain file in `<data dir>/environments/<id>/Dockerfile`), an agent-facing
description that is injected into the Agent's system prompt, its **Cache paths** and a
nested-rootless-Podman flag. Images are tagged by the Dockerfile's content hash
(`localhost/pat-a-mat/env:<hash12>`), so an edit makes a new image and an unchanged
Dockerfile reuses its own; `POST /api/environments/{id}/build` streams the build log.
Harness helpers (a static `rg`) are mounted read-only into every Container, so an image
needs only bash and coreutils. The built-in `default` **Environment** (a small Debian
image with `git` and `gh`) is built on the first launch that needs it and reused after that. See
[`docs/v2/api.md`](docs/v2/api.md).

### Git identities, Projects and the `github` skill

Agents that work on GitHub act as a **Git identity**: a GitHub bot user plus a
fine-grained token. The token is a **named Secret** (`GH_TOKEN` unless the
identity names another) — it is never returned by the API and never stored in
SQLite.

```bash
# Register the bot: the token is write-only.
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"login":"pat-a-mat-bot","token":"github_pat_…"}' \
  http://127.0.0.1:8787/api/git-identities

# A Project: a repository plus the defaults a launch in it starts from.
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"id":"widget","name":"Widget","repo":{"url":"https://github.com/you/widget.git","branch":"main"},
       "model":"faux/m1","identity":"pat-a-mat-bot","allowlist":["your-github-login"]}' \
  http://127.0.0.1:8787/api/projects

# Launch in the Project: its defaults fill what the launch leaves out, the
# Sandbox is cloned from the Project's repository with the identity, and an
# issue URL can be the prompt.
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"project":"widget","prompt":"https://github.com/you/widget/issues/42"}' \
  http://127.0.0.1:8787/api/sessions
```

Inside the Container a Session with an identity has `git` and `gh`
authenticated: the token Secret is granted to the Session (its value is on every
tool exec and redacted from all output), `GH_TOKEN` is set, a **git credential
helper** answers `get` for the identity's host, and the commit author is the
bot. The Environment image only has to ship `git` (and `gh` if the Agent should
use it) — for example `RUN apt-get install -y git gh`. The bundled **`github`
skill** (`src/skills/bundled/github/`) is attached to every Session with an
identity: `gh` recipes for branches, pull requests and draft PRs, reviews and
inline comments, replying to threads, CI logs and issue links, and the rules
**never push to protected branches** and **never merge**.

Two pages in the Dashboard do the same: **Git identities** (`#/identities`) and
**Projects** (`#/projects`); choosing a Project in the launch form pre-fills it.

`docs/v2/github-setup.md` is the step-by-step guide for a real repository:
creating the bot account and its fine-grained token (with the permissions the
code actually needs, derived from the REST calls and `gh` commands), the
recommended branch protection, registering the identity, and configuring a
Project and its Allowlist — plus what is not built yet and how the path is
verified without contacting GitHub.

**The GitHub API's base URL** is `PAT_A_MAT_GITHUB_API_URL` when set and the
real `https://api.github.com` otherwise. Nothing in the test suite ever contacts
GitHub: the tests point that variable at a loopback fake server and run a
scripted fake `gh` inside a test Environment.

## The command line

`pat-a-mat` is both the daemon and its client. `serve` starts the **Factory**; every
other command is a thin client of that same **REST API** (`docs/v2/api.md`) — it never
calls a model, Podman or the store itself.

```bash
pat-a-mat --help                  # every command, the options and the exit codes
pat-a-mat <command> --help        # one command's arguments and options
pat-a-mat help <command>          # the same
```

| Command | What it does |
|---|---|
| `serve [options]` | Run the Factory daemon (the default when no command is given) |
| `launch` | Launch a Session: prompt or prompt file, model, Workflow, Environment, Sandbox source |
| `ls` | List Sessions: id, status, paused, model, cost, tokens, prompt |
| `show <session>` | Show one Session: its state, why it failed or paused, its Agents, Plan and pull requests |
| `pause <session>` | Pause a Session: no Agent of it starts a new model request |
| `resume <session>` | Resume a paused Session; its Agents carry on where they stopped |
| `abort <session>` | Abort a Session for good |
| `message <session> <agent> <text>` | Send the Operator's message to one Agent of a Session |
| `export <session> [--out <file>]` | Download a Session's Sandbox as a tar archive |
| `install-service [options]` | Write (and enable) the systemd user unit on Linux or the launchd agent on macOS |
| `help [command]` | The same as `--help`: every command, or one command's usage |

### Connecting to the Factory

Every client command takes three **connection options**:

| Flag | Environment | Default | Meaning |
|---|---|---|---|
| `--url <url>` | `PAT_A_MAT_URL` | `http://127.0.0.1:$PAT_A_MAT_PORT`, else `http://127.0.0.1:8787` | where the Factory is listening |
| `--home <dir>` | `PAT_A_MAT_HOME` | `~/.local/share/pat-a-mat` | the data directory, to find the API token |
| `--json` | — | off | print one JSON document on stdout instead of the human lines |

The **API token** comes from `PAT_A_MAT_TOKEN`, or from `<data dir>/token` (the
owner-only file the daemon writes on its first run). There is deliberately **no
`--token` option**: an argument is readable by every process of the machine (`ps`), so
the token is never passed on a command line, never put in a URL, and never printed. The
client sends it as `Authorization: Bearer` and keeps it out of its output — even the
CLI's own error lines name the path, never a value.

### Using the CLI

```bash
# a faux Session needs no key: its turns come from a JSON script (docs/v2/api.md)
echo '{"agents":{"worker":["Done."],"reviewer":[]}}' > /tmp/turns.json
PAT_A_MAT_FAUX_SCRIPT=/tmp/turns.json pat-a-mat serve &
pat-a-mat ls
```

```bash
# launch: a prompt, or a prompt file, and a model (a configured Provider is required)
pat-a-mat launch --prompt "Write notes.txt" --model faux/m1
pat-a-mat launch --prompt-file task.md --model faux/m1 --auto-approve
launched ses_512c3c1f4410: status=worker_working paused=no

# the Sandbox sources, an Environment, skills, Secret grants and recipients
pat-a-mat launch --prompt "Fix the tests" --model anthropic/claude-sonnet-4-6 \
    --source clone --clone-url https://github.com/you/project.git --clone-branch main
pat-a-mat launch --prompt "Work on it" --model faux/m1 --source host-path --host-path ~/projects/thing
pat-a-mat launch --prompt "Continue" --model faux/m1 --source archive --archive export.tar
pat-a-mat launch --prompt "Read the paper" --model faux/m1 --environment research \
    --skill pdf-reading --secret OPENALEX_KEY --recipient me@example.com

# a Project fills in what the command line leaves out: model, repository, identity, …
pat-a-mat launch --prompt "Fix issue 12" --project widget
pat-a-mat launch --prompt "Run the epic" --project widget --epic m3-github

# look at what is running, and at one Session
pat-a-mat show ses_512c
pat-a-mat ls
ID                STATUS             PAUSED  MODEL    COST  TOKENS  PROMPT
ses_512c3c1f4410  worker_working     no      faux/m1  -     7795    Write notes.txt
pat-a-mat ls --json          # {"sessions":[Session, ...]} — the body of GET /api/sessions

# pause, resume, abort
pat-a-mat pause ses_512c              # `ses_512c` is a prefix of ses_512c3c1f4410
paused ses_512c3c1f4410: status=worker_working paused=yes
pat-a-mat resume ses_512c
resumed ses_512c3c1f4410: status=worker_working paused=no
pat-a-mat abort ses_512c
aborted ses_512c3c1f4410: status=aborted paused=no

# a message from the Operator to one Agent: the Slot names the Agent
pat-a-mat message ses_512c worker "Please also check the tests"
sent hmsg_3f9a1c02b7d4 to ses_512c3c1f4410/worker: delivered=no

# download the Sandbox
pat-a-mat export ses_512c --out sandbox.tar
exported /home/me/sandbox.tar: 20480 bytes, sha256 9f2c...
```

- **`launch`** stores the Session and returns at once: it prints the new Session's id and
  status and exits. `--prompt <text>` or `--prompt-file <file>` (exactly one), `--model
  <provider/model>` (required unless the Project has one), `--project <id>` (launch in a
  Project: it fills in what the command line leaves out, and its skills and Secrets are
  added to the ones given), `--identity <id>` or `--no-identity`, `--workflow <name>`
  (default the Project's, else `multi-task` with `--epic`, else `one-shot`; the built-ins are
  `one-shot`, `planned-one-shot` — the worker submits a Plan for the reviewer to approve and
  then carries its tasks out in order — `multi-task`, `planner` and `epic-issue`),
  `--environment <id>` (default the Project's, else the built-in `default`), `--source
  empty|clone|host-path|archive` (default a clone of the Project's repository, else `empty`) with `--clone-url`/`--clone-branch`, `--host-path` or
  `--archive`, repeatable `--skill`, `--secret` and `--recipient`, `--epic <slug>` (run the
  open issues of the GitHub label `epic/<slug>`: the `multi-task` Workflow reads the issues
  and their `blocked_by` graph from GitHub, runs one Subagent per issue, one pull request
  each, and never merges one itself — an epic needs `--project` with a GitHub repository
  and a Git identity) and `--auto-approve`.
  The archive of an `--archive` launch is uploaded through `POST /api/uploads` first, and
  the CLI reports the upload id on stderr.
- **`ls`** prints a table; a cost reads `-` for no requests, `unpriced` when the model has
  no price, and `$0.000123 (+2 unpriced)` when some requests were priced and some were
  not. An archived Session shows `(archived)` beside its status. With no Sessions it
  prints `no Sessions`.
- **`show <session>`** prints one `<name>: <value>` line per fact, then the Session's
  Agents, Subagents, Plan tasks, pull requests and issues, and last why it failed or why
  the Factory paused it.
- **`<session>`** is an exact Session id or a prefix of one that matches exactly one
  Session. A prefix that matches several is a usage error (exit 2) that lists the
  candidates; something that matches nothing is answered by the daemon's `404 not_found`.
- **`message <session> <agent> <text>`** — the Slot comes before the text (`worker`,
  `reviewer`); every argument after the Slot is joined with spaces, so quoting is
  optional. The message is stored first and delivered when the Agent can take it: an
  Agent waiting at `awaiting_final_approval` wakes at once, one in a phase gets it at its
  next turn boundary, and a paused Session delivers nothing until it is resumed.
  `delivered=no` in the answer means the message is still pending.
- **`export`** streams the archive's bytes straight to the file (never decoded as text),
  checks their SHA-256 against the daemon's `X-Export-Sha256` header, and writes
  `pat-a-mat-<session id>.tar` in the current directory unless `--out` names a file.

### `--json`

With `--json`, **stdout is exactly one JSON document** and diagnostics stay on stderr:

| Command | The document |
|---|---|
| `launch`, `pause`, `resume`, `abort` | the `Session` record the API answered with |
| `ls` | `{"sessions": [Session, ...]}` |
| `show` | `{"session": Session, "bindings": [Binding, ...]}` |
| `message` | the `HumanMessage` record |
| `export` | `{"sessionId", "file", "bytes", "sha256"}` |

When the daemon answers a request with an `ApiError`, the error document itself is the
one JSON document on stdout (`{"error":{"code","message"}}`), the human line goes to
stderr, and the exit code is 1.

### Exit codes

| Code | Meaning |
|---|---|
| `0` | success |
| `1` | an API or other error: the daemon's error code and message on stderr (e.g. `pat-a-mat: not_found: … (HTTP 404)`, `unauthorized`, `invalid_state`), an unreachable Factory, a missing API token, a prompt file or archive that cannot be read, an export that cannot be written |
| `2` | a wrong command line: an unknown command or option, a missing or conflicting argument, a Workflow this build does not have, or an ambiguous Session id prefix — the message and the usage line go to stderr |

## Test

One command per suite:

```bash
npm run test:unit        # the fast loop: no Podman, no daemon, no browser (needs fuse-overlayfs)
npm run test:e2e         # the rest: builds the Dashboard, then real daemons, Containers and Chromium
npm test                 # both of the above in one run
cd v1 && npm install && npm test    # frozen v1: 229 tests
```

The scripts run Node's own test runner over the TypeScript tests (`scripts/v2/run-tests.ts`;
add `--list` to see a group's files). A test file belongs to `test:e2e` when it starts a
daemon, names Podman or drives a browser, and to `test:unit` otherwise; CI runs the two as
separate jobs. The
end-to-end tests start a real `pat-a-mat serve` on a free port with a temporary data
directory, run real rootless Podman **Containers**, and use pi-ai's faux provider — no
real LLM, no API keys. The run's global setup (`test/global-setup.ts`) builds the three
images a run needs — the default **Environment** image, the nested-Podman base image
(`localhost/pat-a-mat/nested-base:1`: Debian with Podman, plus the saved `hello-world`
image the nested test loads offline) and the GitHub tests' base image
(`localhost/pat-a-mat/git-base:1`: Debian with `git`; the tests add their scripted fake
`gh` on top) — and its teardown removes what the test run created, so Podman is left as
it was found. The first run pulls `debian:stable-slim` and `hello-world` from the network
once; after that the suite needs no network. The teardown also fails the run if the
machine's real service directories
(`~/.config/systemd/user`, `~/Library/LaunchAgents`) changed: no test installs or enables
a real service unit (`pat-a-mat install-service` is always pointed at a temporary
directory).

The temporary data directories go under the system temp folder (`os.tmpdir()`, which
honours `TMPDIR`; pointing `TMPDIR` at a tmpfs makes the suite several times faster on
a slow disk — 292 s at `/dev/shm` against 19m28s on the disk on this host, both green).
The free space of that filesystem is the host's business, not the
suite's: a test daemon is started with the test-only
`PAT_A_MAT_TEST_DISK_GUARD_FREE_BYTES` cap (1 MiB, set by `test/helpers/daemon.ts`), so
its **disk guard** cannot pause everything and refuse launches just because the temp
filesystem has less than the default 10 GiB free. The cap only ever lowers the threshold
the guard compares against; the Setting, `GET /api/settings`, `GET /api/storage` and a
production daemon are untouched, and the disk-guard tests use a **fake free-space probe**
instead. See `docs/v2/api.md` → "The disk guard".

`scripts/v2/check-glossary.sh` checks the code, the comments, the UI text and the docs
for the words `GLOSSARY.md` says to avoid; it exits non-zero and names the file, line and
term when it finds one. `npm test` runs it (`test/glossary-check.test.ts`).

`docs/v2/smoke-test.md` is a manual smoke run of the whole Dashboard with the faux
Provider — first-run setup, a Session, pause and resume, Final approval, export, archive
— with no API key, no GitHub and no SMTP. `node scripts/v2/smoke-run.mjs` performs it
against a real daemon and Chromium in about two minutes and cleans up after itself.

### Comparing compaction strategies

The comparison harness replays a recorded Agent transcript through all four registered
Compaction strategies — `truncation`, `threshold-summary`, `triage-walk` and
`handoff-restart` — against the same context budget, and prints one row per strategy:

```bash
node scripts/v2/compare-compaction.ts
```

```
strategy           messages  tokens         reduction  over budget?  model calls
-----------------  --------  -------------  ---------  ------------  -----------
truncation         87 → 87   54721 → 7979   85.4%      no            0
threshold-summary  87 → 46   54721 → 27350  50.0%      no            1
triage-walk        87 → 53   54721 → 26848  50.9%      no            2
handoff-restart    87 → 5    54721 → 563    99.0%      no            1
```

It is fully **offline and deterministic**: no daemon, no Provider, no network, no keys
and no Podman. The compaction model is a scripted offline model, the transcript is the
checked-in `scripts/v2/fixtures/long-transcript.jsonl` (a long synthetic one-shot
Session transcript in the daemon's own format, regenerated with
`node scripts/v2/make-transcript-fixture.mjs`), and the numbers come from the real
strategies in `src/compaction/` and the daemon's own counting rule.

For real data, pass your own recorded transcript and its model's budget:

```bash
node scripts/v2/compare-compaction.ts \
  "$PAT_A_MAT_HOME/sessions/<id>/agents/<slot>/transcript.jsonl" \
  --context-window 128000 --max-tokens 16384
```

`--threshold-percent`, `--oldest-percent` and `--window-size` set the strategies'
options; `--json` prints the same rows as JSON; `--help` lists every option. The
header names the transcript, the budget and the resolved options, and each row's note is
the strategy's own. See `docs/v2/compaction.md` → "Comparing the strategies" for what
the columns mean and how the fixture was made.

The Dashboard browser test needs Playwright's Chromium once:

```bash
npx playwright install chromium
```

Other scripts:

```bash
npm run typecheck        # tsc --noEmit for the daemon and the Dashboard
npm run build            # vite build -> dist/web
npm run dev:web          # Vite dev server for the Dashboard, proxying /api to port 8787
```

## Layout

```
bin/pat-a-mat.ts         the pat-a-mat command (serve and the client commands)
src/cli.ts               the command dispatch, help and serve
src/cli/                 the command table (spec.ts), the parser and help (parse.ts), the API client
                         (client.ts), the client commands (commands.ts), install-service (service.ts)
                         and the CLI's errors (errors.ts)
src/schema.ts            shared typebox schemas (health, API errors, Sessions, Agents, transcripts, events)
src/version.ts           package name and version
src/errors.ts            FactoryError and the error codes every layer shares
src/daemon/              the Factory daemon: HTTP API, WebSocket events, token auth, SQLite store
                         (store.ts, migrations in order), static Dashboard, the running marker
src/sessions/            the Session manager (manager.ts) and its parts: launch-plan.ts, agent-opener.ts,
                         phase-runner.ts, agent-waits.ts, agent-jobs.ts, subagents.ts and retention.ts;
                         the control-tool binder, the pause gate, the event bus, the Cache path views,
                         the handoff replay and the tree limits
src/workflows/           the Workflows: the generic engine, the authoring API (index.ts), the registry,
                         one-shot, planned one-shot with the Plan model (plan.ts), multi-task with
                         Subagents (multi-task.ts), planner with the issue-set model (issue-set.ts),
                         epic-issue (one issue of an epic), the shared delivery of an issue as a pull
                         request (deliver.ts) and the shared review loop (review-loop.ts)
src/agents/              Agent definitions: the Markdown files, their parser and the bundled ones
src/runtime/             the AgentRuntime seam and its pi-agent-core implementation
src/models/              model strings, the faux Provider and its scripted turns
src/providers/           Provider catalog, records, model discovery and Provider limits
src/secrets/             the owner-only secrets file (mode 0600), redaction and per-exec env injection
src/sandbox/             the layered Sandbox store, its sources, the deterministic tar, the .gitignore
                         matcher, the git hazard scan and crash cleanup
src/settings.ts          the Operator's settings (the Import roots, the idle grace, the disk guard, SMTP)
src/storage/             disk measurement (GET /api/storage) and the disk guard
src/service/             the service file: the systemd user unit, the launchd agent and install-service's step
src/setup/               the first-run setup: the Podman check and what a fresh data directory still needs
src/uploads.ts           uploaded archives waiting for the launch that consumes them
src/container/           the ContainerRuntime seam and its rootless Podman implementation
src/environments/        Environments: records, image builds, harness helpers, the default Environment
src/skills/              the Skill library, the skills.sh CLI seam and the bundled `github` skill
src/compaction/          the Compaction framework and its four strategies (truncation, threshold-summary,
                         triage-walk, handoff-restart)
src/github/              the GitHub API client, the credential helper, the poller (snapshot, diff, cursors),
                         Bindings, `watch`'s texts, `@mention` parsing and handling
src/projects/            Projects, their defaults and the readiness checks
src/notifications/       notification records and text, recipients, the SMTP/JSONL mail transports
src/usage/               token counts, the estimated cost and the usage rollups
src/jobs/                Background Jobs: the runner script, the log caps and the watcher
src/epic/                an epic's issue graph: the label, the blocked_by edges and the startable waves
src/tools/               the generic tools (bash, read_file, list_dir, grep, write_file, edit_file,
                         read_image) and the Job tools (job_status, job_output, job_kill)
src/transcripts/         append-only JSONL transcripts per Agent and the page index
src/util/                small shared helpers (child processes)
web/                     the Dashboard (React + Vite), built to dist/web
test/                    node --test suites over TypeScript, its helpers and the global setup/teardown
scripts/v2/              v2 tooling: the ticket 01 Overlay prototype, the glossary check, the smoke run,
                         the compaction comparison harness (compare-compaction.ts) and its fixture
docs/                    specification, ADRs, the API reference, protocol, tickets, progress log
v1/                      frozen previous implementation
.github/workflows/ci.yml Linux CI: install, build, typecheck, both test suites
```

## Continuous integration

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs both suites on Linux: install
the root project, build the Dashboard, run the pat-a-mat tests, then run the frozen v1
tests from `v1/`.
