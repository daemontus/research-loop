# pat-a-mat

A **software factory**: one long-running **Factory** daemon per machine that launches,
runs, tracks and cleans up autonomous **Agent** **Sessions** — from local research work
to issue-to-PR work on GitHub.

- **One Factory daemon per machine** runs every **Agent** loop and owns all configuration.
  It is started with `pat-a-mat serve` and is reachable only from localhost by default.
- **One Dashboard** covers everything running on the machine: **Sessions**, **Providers**,
  **Secrets**, **Git identities**, **Environments**, skills and **Projects**.
- **Layered Sandboxes.** Each **Session** has one **Sandbox**, a stack of immutable
  **Layers**. An **Agent** works in its own **Overlay**; a submitted result becomes a
  **Checkpoint** that reviewers inspect and that is integrated fast-forward-only.
- **Composable Workflows** in TypeScript, with **Slots** filled by **Agent definitions**
  edited in the **Dashboard**.
- **GitHub integration** through a bot identity: agents push branches, open pull requests,
  watch them and react to review comments and CI.

The domain vocabulary is [`GLOSSARY.md`](GLOSSARY.md); the binding decisions are in
[`docs/adr/`](docs/adr/); the specification is [`docs/v2/SPEC.md`](docs/v2/SPEC.md); the
work log is [`docs/v2/PROGRESS.md`](docs/v2/PROGRESS.md).

## Previous implementation

The previous, single-session implementation (researcher + advisor loop) is frozen in
[`v1/`](v1/README.md). It is kept runnable so old runs can still be resumed and viewed,
and it is no longer developed. Everything in this document is about the new code at the
repository root.

## Requirements

- **Node.js 22.18 or newer** (developed and tested on Node 26). The daemon is strict
  TypeScript that Node runs directly by stripping types — there is no build step and no
  bundler for it.
- **rootless Podman** for the **Container** each **Agent**'s tools run in (the end-to-end tests
  build one small Debian **Environment** image and start real Containers).

## Install

```bash
npm install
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
progress, active Agents, and placeholders for cost and disk), the **Session page** (task
tree, Plans, statuses and reviews — no transcripts), and each Agent's **transcript page**
(a windowed list loaded in pages by cursor, streaming live). A one-shot Session opens
straight to its Agent's transcript. Updates arrive over the page's one WebSocket, with a
subscription per view. It also launches a Session with a prompt (typed, or loaded from a
prompt file) and a model, takes the **Final approval**, exports the **Sandbox** as a tar
download, and has **Providers**, **Secrets**, **Environments**, **Skills** and
**Settings** pages.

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
image) is built on the first launch that needs it and reused after that. See
[`docs/v2/api.md`](docs/v2/api.md).

## Test

One command per suite:

```bash
npm test                 # pat-a-mat (v2): builds the Dashboard, then node --test over test/*.test.ts
cd v1 && npm install && npm test    # frozen v1: 229 tests
```

`npm test` at the root runs Node's own test runner over the TypeScript tests. The
end-to-end tests start a real `pat-a-mat serve` on a free port with a temporary data
directory, run real rootless Podman **Containers**, and use pi-ai's faux provider — no
real LLM, no API keys. The run's global setup (`test/global-setup.ts`) builds the two
images a run needs — the default **Environment** image and the nested-Podman base image
(Debian with Podman, plus the saved `hello-world` image the nested test loads offline) —
and its teardown removes what the test run created, so Podman is left as it was found.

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
bin/pat-a-mat.ts         the pat-a-mat command (serve)
src/cli.ts               argument parsing, help, serve
src/schema.ts            shared typebox schemas (health, API errors, Sessions, Agents, transcripts)
src/version.ts           package name and version
src/daemon/              the Factory daemon: HTTP API, WebSocket events, token auth, SQLite store, static Dashboard
src/sessions/            the Session manager, the one-shot Workflow and its control tools
src/runtime/             the AgentRuntime seam and its pi-agent-core implementation
src/models/              model strings, the faux Provider and its scripted turns
src/providers/           Provider catalog, records, model discovery and Provider limits
src/secrets/             the owner-only secrets file (mode 0600)
src/sandbox/             the layered Sandbox store, its sources and the deterministic tar
src/settings.ts          the Operator's settings (the Import roots)
src/uploads.ts           uploaded archives waiting for the launch that consumes them
src/container/           the ContainerRuntime seam and its rootless Podman implementation
src/environments/        Environments: records, image builds, harness helpers, the default Environment
src/tools/               the generic tools (bash, read_file, list_dir, grep, write_file, edit_file, read_image)
src/transcripts/         append-only JSONL transcripts per Agent
src/util/                small shared helpers (child processes)
web/                     the Dashboard (React + Vite), built to dist/web
test/                    node --test suites over TypeScript
scripts/v2/              v2 tooling (the ticket 01 Overlay prototype)
docs/                    specification, ADRs, the API reference, protocol, tickets, progress log
v1/                      frozen previous implementation
```

## Continuous integration

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs both suites on Linux: install
the root project, build the Dashboard, run the pat-a-mat tests, then run the frozen v1
tests from `v1/`.
