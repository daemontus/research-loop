# M1 smoke test: the Dashboard with the faux Provider

A manual run of everything Milestone 1 does, on a fresh data directory, with
**no real LLM, no API key, no GitHub and no SMTP** — the built-in **faux**
**Provider** answers every model request from a scripted JSON file, and the
**Factory** runs real rootless Podman **Containers** for the **Agents**' tools.

It goes: start the daemon → unlock the Dashboard → first-run setup (Podman
check, first Provider, default Environment, Git identity note) → launch a
one-shot **Session** → watch the transcript stream → the needs-you inbox →
pause and resume → **Final approval** → export the **Sandbox** → the Session
page and the **retention** path (archive, after the git hazard scan) → the
inbox and the notifications → the overview.

Two ways to do it: the scripted run (one command, one of the two ways the run
recorded below was made) or step by step by hand in a browser.

## What you need

- **Node.js 22.18 or newer** (this run: Node 26.15.1) and `npm install` in the
  repository root, plus a built Dashboard: `npm run build`.
- **rootless Podman** (this run: 4.9.3). The first-run setup's Podman check
  tells you what is missing if something is.
- **Chromium** for Playwright (`npx playwright install chromium` — the run
  below used the build for Playwright 1.66.1). Any Chromium works for the
  by-hand steps.
- **Free space**: the daemon's **disk guard** refuses new **Sessions**
  (`409 disk_guard_active`) while the data directory's filesystem has less than
  its threshold free — **10 GiB** by default. If your `/tmp` is smaller than
  that, either put the data directory on a roomier filesystem
  (`--home /somewhere/with/space/pat-a-mat-smoke`) or lower the threshold in
  the Dashboard's **Settings** page (`Disk guard: free-space threshold`) before
  launching. This is the only host requirement that has bitten a shared
  machine, and it is what the paragraph above is for.

## Option A: the scripted run

```bash
node scripts/v2/smoke-run.mjs                 # ~2 minutes; cleans up after itself
node scripts/v2/smoke-run.mjs --keep --screenshots /tmp/pat-a-mat-smoke-shots
```

It creates a temporary data directory (`--home <dir>` to choose one), writes
the faux script (below) into it, runs `bin/pat-a-mat.ts serve --home … --port
0` with `PAT_A_MAT_FAUX_SCRIPT` pointing at it, drives Chromium through every
step below with Playwright, prints each step and what it saw, and removes
everything it created: the daemon, the data directory, the Containers, and any
Podman image it built or pulled. `--keep` leaves the data directory and the
screenshots for you to look at; `--headful` shows the browser.

The last 25 lines it prints are a summary of the steps — the one recorded for
R1 is in "The run recorded for R1" at the bottom of this file.

## Option B: by hand, step by step

### 1. A fresh data directory and the faux script

```bash
SMOKE=$(mktemp -d /tmp/pat-a-mat-smoke-XXXXXX)
mkdir -p "$SMOKE/home"
cat > "$SMOKE/faux-script.json" <<'JSON'
{
  "tokensPerSecond": 18,
  "agents": {
    "worker": [
      {
        "text": "I will write notes.txt in the Sandbox and then submit the result.",
        "toolCalls": [
          { "name": "write_file",
            "arguments": { "path": "notes.txt",
              "content": "Smoke run: a file written by the fake worker.\n" } }
        ]
      },
      {
        "text": "The file is written. Submitting the result now.",
        "toolCalls": [
          { "name": "submit_result",
            "arguments": { "summary": "Wrote notes.txt",
              "report": "Wrote notes.txt in the Sandbox with one line of text. Nothing else was needed.",
              "artifacts": ["notes.txt"] } }
        ]
      }
    ],
    "reviewer": [
      { "text": "Reading what the worker wrote.",
        "toolCalls": [{ "name": "read_file", "arguments": { "path": "notes.txt" } }] },
      { "text": "The file says what the worker reported. Accepting.",
        "toolCalls": [{ "name": "accept_result",
          "arguments": { "feedback": "notes.txt is right",
            "verification": ["read notes.txt"] } }] }
    ]
  }
}
JSON
```

What the script does: the **worker** writes a file (so a **Container** really
starts and a tool runs in it) and then submits the result; the **reviewer**
reads the file and accepts. `tokensPerSecond: 18` paces the answer so partial
tokens are visible in the transcript and there is time to press **Pause**.
`write_file`, `submit_result`, `read_file` and `accept_result` are **Control
tools** and generic tools the worker and reviewer are given; nothing in the
script ever reaches a network.

### 2. Start the daemon

```bash
PAT_A_MAT_FAUX_SCRIPT="$SMOKE/faux-script.json" \
  node bin/pat-a-mat.ts serve --home "$SMOKE/home" --port 8791
```

Success looks like:

```
environments: seeded the built-in default Environment (Dockerfile 46c6b5910e80)
provider faux: created the built-in scripted Provider
pat-a-mat 0.1.0
data dir:  /tmp/pat-a-mat-smoke-XXXXXX/home
database:  /tmp/pat-a-mat-smoke-XXXXXX/home/factory.db
API token: /tmp/pat-a-mat-smoke-XXXXXX/home/token (send it as `Authorization: Bearer <token>`)
dashboard: http://127.0.0.1:8791/
listening on http://127.0.0.1:8791
```

The daemon prints the **path** of the token, never its value. In a second
terminal:

```bash
cat "$SMOKE/home/token"        # the API token you will type into the Dashboard
```

### 3. Unlock the Dashboard

Open `http://127.0.0.1:8791/` in Chromium, paste the token into **API token**
and press **Unlock**.

Success: the page does **not** show the overview — a fresh data directory has
nothing configured, so it opens the **first-run setup** (`#/setup`). That is
ticket 17's rule. A data directory that already has a Provider with a key and
a built Environment skips it.

### 4. First-run setup

The page lists four steps, and the ones you can do here are done in order:

1. **Podman** — the check runs by itself. Success looks like the summary
   "Podman 4.9.3 is ready (podman)." with its lines:
   `podman 4.9.3`, `the Factory runs as uid 1005, not root`, `/etc/subuid and
   /etc/subgid give worker a subordinate id range`, `/dev/fuse is present and
   fuse-overlayfs is at /usr/bin/fuse-overlayfs`, `Podman's rootless storage at
   ~/.local/share/containers/storage is writable`. A failure is listed with
   what to do about it and blocks nothing: **Check Podman again** runs it again.
2. **Add the first Provider** — choose a catalog Provider (the run used
   `anthropic`), type any dummy string as the key (e.g.
   `sk-smoke-dummy-not-a-real-key`; it is **never** used by anything in this
   smoke run, because the Session runs on the faux Provider) and press **Add
   Provider**. Success: "A Provider with an API key is configured." Nothing is
   sent to that Provider: adding a catalog Provider makes no request.
   (You can also skip this step and press **Skip for now** — the faux Provider
   is built in and needs no key at all.)
3. **Build the first Environment** — press **Build default**. The build log
   streams into the page and ends with
   `[pat-a-mat] built localhost/pat-a-mat/env:46c6b5910e80 in 0.4 s`.
   Success: "An Environment is built: Sessions can run in it." This is the
   first pull of `debian:stable-slim` (a few seconds, the only network access
   in the whole smoke run).
4. **Add a Git identity (optional)** — there is nothing to fill in yet: the
   step says the Git identity arrives with the GitHub integration and Projects
   (ticket 30).

Press **Finish setup**. Success: the page lands on the overview (`#/`) with
the launch form and "No Sessions yet. Launch one above."

### 5. Launch a one-shot Session

In the launch form:

- **Prompt**: `Write notes.txt in the Sandbox and submit the result.`
- **Model**: `faux/m1` (the combobox takes a `<provider>/<model>` string; the
  faux Provider is listed with its model `m1`)
- **Environment**: `default`, **Source**: `empty` (the defaults)
- leave Secrets, skills, recipients and advanced options alone
- press **Launch**

Success: the page does **not** show a Session page — a one-shot Session skips
it (ticket 11) and opens its Agent's transcript:
`#/sessions/<id>/agents/worker`. The header shows the Connection status
`live` and the footer's `Needs you` badge.

### 6. Watch the transcript stream

- Within a second the first lines appear: the system prompt entry (`system
  prompt · #1`), the task (`Factory · task · #2`), then the worker's answer
  arriving **token by token** as an "Agent · streaming…" row.
- Then the entries come in: the `write_file` tool call and its result, the
  worker's `submit_result`, the reviewer's `read_file` and `accept_result` —
  six entries in all for this script.
- The daemon's log line `container pat-a-mat-<id>-worker started
  (localhost/pat-a-mat/env:46c6b5910e80)` proves a real Container ran the tool.
- Success: the status badge reads **awaiting final approval** and the **Give
  Final approval** button appears. Each Agent tab (`worker`, `reviewer`) shows
  its status and `container stopped` once the idle Container has been removed.

### 7. The needs-you inbox

While the Session waits for Final approval, the header's **Needs you** badge
reads **1**. Click it (or the footer's **Needs you**): the inbox lists one
item, `Write notes.txt in the Sandbox and submit the result. — Final approval
needed`. An item is derived from the Session's state, never stored: it clears
itself when the Session is approved or resumed.

If SMTP is not configured (it is not, in this smoke run) nothing is emailed:
`GET /api/notifications` shows each notification with `delivery.status:
"skipped"` and the reason "the Session has no recipients". That is the wiring,
not a failure — see "Optional extras" for a real email.

### 8. Pause and resume

On the transcript page press **Pause**. Success:

- the status line gains a **paused** badge (`paused`), the buttons become
  **Resume** and **Abort**;
- no new transcript entry and no new model request arrives while it is paused
  (watch the daemon log: nothing new is logged).

Press **Resume**: the paused badge goes and the Agent carries on exactly where
it stopped (the Session is at `awaiting final approval` and has nothing left to
do in this script — pause/resume of a *working* Agent is covered by
`test/session-control.test.ts` and `test/container-lifecycle.test.ts`).

### 9. Final approval

Press **Give Final approval**. Success: the status badge reads **completed**,
the daemon logs `Final approval given` and then `flattened 3 Layers into L0003`
(the Sandbox is flattened when the Session completes), and a
`session_finished` notification is recorded (`skipped` — no recipients).

### 10. Export the Sandbox

Press **Export Sandbox** on the transcript page (or on the Session page).
Success: the browser downloads `pat-a-mat-<session id>.tar` (about 2 kB for
this Session: one file, `notes.txt`). `tar tf` on it lists `notes.txt`. The
dashboard fetches the archive with the bearer token and hands it to the
browser as a blob; the token is never put in a URL.

### 11. The Session page and the retention path

The one-shot Session skipped its Session page; open it by its deep link:

```
http://127.0.0.1:8791/#/sessions/<session id>
```

Success: the page shows **Usage and cost** (tokens and `unpriced` for the faux
Provider), **Disk** (the Sandbox's Layers with their size — after completion
one `flattened` Layer, `L0003`, with `notes.txt`), the **task tree** with both
Agents `done`, the **Plans** empty state, the **Reviews** summary, and the
**Retention** buttons **Archive**, **Delete** and **Purge**.

Press **Archive**. Success:

- a confirmation appears and, inside it, the **git hazard scan** runs — here
  it says "No git hazards: every repository in the Sandbox is committed, pushed
  and stash-free." (the Sandbox holds no git repository);
- press **Archive it**. The Session's badge gains `(archived)`, a note reads
  "This Session is archived (…): its Layers, caches and scratch are gone, and
  its record is read-only. Its transcripts, Plans, reports and statistics
  stay.";
- `GET /api/storage` now counts the Session's Layers as gone while its
  transcripts remain.

To see the **hazard warning** with real hazards, launch a second Session with
`source: clone` pointing at any local git repository with an uncommitted file
or an unpushed commit, and press Archive on it: the confirmation lists
"Uncommitted changes: …" / "Commits no remote has: …" and does **not** block
the action.

### 12. The inbox, the notifications and the overview

- `#/inbox`: **Nothing needs you** — the item cleared itself when the Session
  was approved.
- `GET /api/notifications` with the token: two records
  (`final_approval_needed`, `session_finished`), both `skipped`, because no
  recipient was configured (see "Optional extras").
- `#/`: the overview lists the Session with `completed`, an `(archived)`
  badge, its progress, active Agents (`none`), cost (`—`, unpriced) and disk
  use, plus the free space against the disk guard's threshold at the top.

### 13. Stop and clean up

Press `Ctrl-C` in the daemon's terminal (it stops its Session, closes the
store and removes its running marker), then:

```bash
rm -rf "$SMOKE"
podman rmi localhost/pat-a-mat/env:46c6b5910e80      # the Environment image the run built
podman ps -a --filter label=pat-a-mat=1              # must be empty
```

`debian:stable-slim` was pulled from scratch on the first build; remove it too
(`podman rmi debian:stable-slim`) if you do not want it. If you ran the daemon
by hand and left it, `podman ps -a --filter label=pat-a-mat=1` shows its
Session's Containers.

## Optional extras (not part of the M1 smoke run)

- **A real Provider** — configure one on the Providers page with a real key and
  launch with `--model anthropic/claude-…`: this is the only step that costs
  money and sends data to a provider. Not run here, by design.
- **A real email** — set the SMTP settings on the Settings page (the **Gmail
  preset** plus an app password stored as the Secret `SMTP_PASSWORD`), set the
  Operator's email address, and launch with a recipient. `GET
  /api/notifications` then shows `sent` or `failed` with the transport's error.
  Never run in this repository's tests; `PAT_A_MAT_MAIL_TRANSPORT=jsonl:<path>`
  is the fake the tests use.
- **A browser notification** — press **Enable browser notifications** in the
  Settings page (or the inbox) and allow the browser's prompt; the next
  notification shows a desktop notification. Needs a real browser permission,
  so it is not part of the scripted run.
- **Delete and purge** — on a Session that is over: **Delete** removes the
  transcripts too and leaves a **Tombstone** (see `#/usage` and
  `GET /api/tombstones`); **Purge** removes everything, usage records included.
- **Nested rootless Podman** — an Environment with the nested-Podman flag set,
  exercised by `test/nested-podman.test.ts` (it needs the nested base image).

## The run recorded for R1

Performed on 2026-12-21 on the shared Pop!_OS host (Podman 4.9.3 rootless,
Node 26.15.1, Chromium 161 from Playwright 1.66.1, host load 2–6) with:

```bash
node scripts/v2/smoke-run.mjs --keep --screenshots /tmp/r1/smoke-shots
```

Every step passed; the summary it printed:

```
  - unlock: the Dashboard asked for the token and opened the first-run setup (http://127.0.0.1:33183/#/setup)
  - setup: podman: Podman 4.9.3 is ready (podman).
  - setup: provider: A Provider with an API key is configured. Add more, or edit limits and models, on the Providers page.
  - setup: environment: built the default Environment; the build log's last line: "[pat-a-mat] built localhost/pat-a-mat/env:46c6b5910e80 in 0.4 s"
  - setup: git identity: Not built yet: the Git identity — a bot account and its token, stored as a Secret — arrives with the GitHub integration and Projects (ticket 30). There is nothing to configure yet; you can skip it.
  - setup: finish: landed on the overview (http://127.0.0.1:33183/#/)
  - launch: one-shot Session ses_3c739de3bf43 opened straight to its Agent's transcript (http://127.0.0.1:33183/#/sessions/ses_3c739de3bf43/agents/worker)
  - watch: partial tokens of the streaming turn are on screen
  - watch: the turn finished: 6 transcript entries, and the Session is at awaiting_final_approval
  - needs-you badge: the header badge reads "1" 1 ms after the Session reached awaiting_final_approval
  - inbox: the inbox lists: "Write notes.txt in the Sandbox and submit the result. — Final approval needed"
  - pause: paused badge shows "paused" with 6 entries
  - resume: the paused badge is gone
  - approve: Final approval given; the Session is completed
  - export: pat-a-mat-ses_3c739de3bf43.tar -> /tmp/pat-a-mat-smoke-2ngv1n/pat-a-mat-smoke-export.tar (2048 bytes)
  - session page: 1 Layers listed with their bytes
  - archive: hazard scan: No git hazards: every repository in the Sandbox is committed, pushed and stash-free.
  - archive: This Session is archived (2026-12-21T07:49:58.934Z): its Layers, caches and scratch are gone, and its record is read-only. Its transcripts, Plans, reports and statistics stay.
  - inbox: Nothing needs you
  - notifications: 2 records: session_finished/skipped, final_approval_needed/skipped
  - overview: the Session is listed with its status and an archived badge
```

The daemon's own lines for the same run (abridged):

```
session ses_3c739de3bf43: launched (one-shot, model faux/m1, environment default [localhost/pat-a-mat/env:46c6b5910e80], source empty)
container pat-a-mat-ses_3c739de3bf43-worker started (localhost/pat-a-mat/env:46c6b5910e80)
session ses_3c739de3bf43: worker called submit_result
sandbox …/ses_3c739de3bf43/sandbox: froze Overlay worker into Checkpoint L0002 (1 entries, 1 changed paths); the Overlay was reset over it
container pat-a-mat-ses_3c739de3bf43-reviewer started (localhost/pat-a-mat/env:46c6b5910e80)
session ses_3c739de3bf43: reviewer called accept_result
sandbox …/ses_3c739de3bf43/sandbox: integrated Checkpoint L0002 as the new top Layer
session ses_3c739de3bf43: awaiting Final approval
notification ntc_…: final_approval_needed for session ses_3c739de3bf43 (skipped: the Session has no recipients…)
session ses_3c739de3bf43: paused by the Operator
session ses_3c739de3bf43: resumed by the Operator
session ses_3c739de3bf43: Final approval given
sandbox …/ses_3c739de3bf43/sandbox: flattened 3 Layers into L0003 (1 entries, 46 bytes)
session ses_3c739de3bf43: completed
```

The 12 screenshots the run took (`01-setup-podman.png` … `12-overview.png`)
were kept in `/tmp` for inspection during R1 and are not committed: they show
the same text quoted above, and the Dashboard's layout changes with later
tickets.
