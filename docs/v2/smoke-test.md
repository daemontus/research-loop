# The smoke run: the Dashboard with the faux Provider

A manual run of everything the Factory does on a fresh data directory, with
**no real LLM, no API key, no GitHub and no SMTP** — the built-in **faux**
**Provider** answers every model request from a scripted JSON file, and the
**Factory** runs real rootless Podman **Containers** for the **Agents**' tools.
It covers Milestone 1 (the one-shot **Session**) and Milestone 2 (a **planned
one-shot** Session, and a **multi-task** Session whose parallel **Subagents**
meet an **Integration** **Conflict** that the bundled integration worker
resolves).

Part 1 (M1) goes: start the daemon → unlock the Dashboard → first-run setup
(Podman check, first Provider, default Environment, Git identity note) →
launch a one-shot **Session** → watch the transcript stream → the needs-you
inbox → pause and resume → **Final approval** → export the **Sandbox** → the
Session page and the **retention** path (archive, after the git hazard scan) →
the inbox and the notifications → the overview.

Part 2 (M2) goes: launch a **planned one-shot** Session → the **Plan** on its
Session page, with a status per task and an approved amendment → **Final
approval** → make a small git repository and allow it as an **Import root** on
the Settings page → launch a **multi-task** Session from it → two Subagents
change the same file, the second gets a **Conflict**, the orchestrator proposes
the integration worker (`tier: "integration"`) → **Final approval** → the
flattened Sandbox holds the resolved file → the overview with all three
Sessions.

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
the one-shot faux script (below) into it, runs `bin/pat-a-mat.ts serve --home …
--port 0` with `PAT_A_MAT_FAUX_SCRIPT` pointing at it, drives Chromium through
every step below with Playwright, prints each step and what it saw, and removes
everything it created: the daemon, the data directory, the git repository, the
Containers, and any Podman image it built or pulled. For Part 2 it rewrites the
same script file before each of the two later launches (the faux Provider reads
the script at every launch, so the same daemon runs all three Sessions), saves
`$SMOKE/roots` as an Import root on the Settings page, makes the git
repository there, and checks what the Dashboard and the Sandbox really hold —
the Plan's tasks and version, the three Subagent nodes with their Integrations,
the Conflict report, and the flattened `shared.txt`. `--keep` leaves the data
directory and the screenshots for you to look at; `--headful` shows the
browser. Cleanup runs on a failure too (the script exits non-zero).

The last lines it prints are a summary of the steps — the one recorded for R2
is in "The run recorded for R2" at the bottom of this file; R1's is below it.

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
   first pull of `debian:stable-slim` and installs `git` and `gh` from Debian's
   package servers (up to a minute, the only network access in the whole smoke
   run); a later build of the same Dockerfile reuses the image.
4. **Add a Git identity (optional)** — the step is **done** as soon as one
   exists, and its panel links to the **Git identities** page (`#/identities`),
   where the first one is made: a bot login, its token Secret and the token
   itself (write-only). A Factory runs Sessions fine without one, so the step
   never holds the flow back — press **Finish setup** and add it when you need
   GitHub (`docs/v2/github-setup.md`).

Press **Finish setup**. Success: the page lands on the overview (`#/`) with
the launch form and "No Sessions yet. Launch one above."

### 5. Launch a one-shot Session

In the launch form:

- **Prompt**: `Write notes.txt in the Sandbox and submit the result.`
- **Model**: `faux/m1` (the combobox takes a `<provider>/<model>` string; the
  faux Provider is listed with its model `m1`)
- **Environment**: `default`, **Source**: `empty` (the defaults)
- leave Secrets, skills, recipients and advanced options alone (the Slot
  bindings section also offers each Slot's **compaction strategy** and
  **compaction model** — ticket 26; both default to nothing, which is
  `truncation` with no compaction model)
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

### 13. A planned one-shot Session (M2)

Write the planned one-shot faux script **over** `$SMOKE/faux-script.json`, the
file the daemon already points at: the faux Provider reads the script at every
launch, so the same daemon runs the next Session from the rewritten file.

```bash
cat > "$SMOKE/faux-script.json" <<'JSON'
{
  "agents": {
    "worker": [
      {
        "toolCalls": [
          {
            "name": "begin_plan",
            "arguments": {
              "title": "Ship the notes",
              "summary": "Write notes.txt, then extend it."
            }
          }
        ]
      },
      {
        "toolCalls": [
          {
            "name": "add_plan_tasks",
            "arguments": {
              "tasks": [
                {
                  "id": "t1",
                  "title": "Write notes.txt",
                  "description": "Create /sandbox/notes.txt with a first line.",
                  "acceptanceCriteria": [
                    "notes.txt exists in /sandbox",
                    "it starts with `line one`"
                  ]
                }
              ]
            }
          }
        ],
        "delayMs": 300
      },
      {
        "toolCalls": [
          {
            "name": "add_plan_tasks",
            "arguments": {
              "tasks": [
                {
                  "id": "t2",
                  "title": "Extend notes.txt",
                  "description": "Append a second line to notes.txt.",
                  "acceptanceCriteria": [
                    "notes.txt has a second line `line two`"
                  ]
                }
              ]
            }
          }
        ]
      },
      {
        "toolCalls": [
          {
            "name": "submit_plan",
            "arguments": {
              "note": "two tasks, in order"
            }
          }
        ]
      },
      {
        "toolCalls": [
          {
            "name": "write_file",
            "arguments": {
              "path": "notes.txt",
              "content": "line one\n"
            }
          }
        ],
        "delayMs": 600
      },
      {
        "toolCalls": [
          {
            "name": "complete_task",
            "arguments": {
              "taskId": "t1",
              "summary": "Created notes.txt",
              "report": "Wrote /sandbox/notes.txt with line one and read it back.",
              "artifacts": [
                "notes.txt"
              ]
            }
          }
        ],
        "delayMs": 900
      },
      {
        "toolCalls": [
          {
            "name": "propose_plan_amendment",
            "arguments": {
              "reason": "the second task should check both lines",
              "operations": [
                {
                  "op": "modify",
                  "taskId": "t2",
                  "description": "Append a second line and check that notes.txt has both lines.",
                  "acceptanceCriteria": [
                    "notes.txt has a second line `line two`",
                    "notes.txt has both lines"
                  ]
                }
              ]
            }
          }
        ],
        "delayMs": 900
      },
      {
        "toolCalls": [
          {
            "name": "write_file",
            "arguments": {
              "path": "notes.txt",
              "content": "line one\nline two\n"
            }
          }
        ],
        "delayMs": 600
      },
      {
        "toolCalls": [
          {
            "name": "complete_task",
            "arguments": {
              "taskId": "t2",
              "summary": "Extended notes.txt",
              "report": "Appended line two and checked that notes.txt has both lines.",
              "artifacts": [
                "notes.txt"
              ]
            }
          }
        ],
        "delayMs": 900
      }
    ],
    "reviewer": [
      {
        "toolCalls": [
          {
            "name": "approve_plan",
            "arguments": {
              "feedback": "two clear tasks, in order"
            }
          }
        ],
        "delayMs": 500
      },
      {
        "toolCalls": [
          {
            "name": "read_file",
            "arguments": {
              "path": "notes.txt"
            }
          }
        ]
      },
      {
        "toolCalls": [
          {
            "name": "approve_task",
            "arguments": {
              "taskId": "t1",
              "feedback": "line one is there",
              "verification": [
                "read notes.txt"
              ]
            }
          }
        ]
      },
      {
        "toolCalls": [
          {
            "name": "approve_amendment",
            "arguments": {
              "note": "checking both lines is worth it"
            }
          }
        ],
        "delayMs": 500
      },
      {
        "toolCalls": [
          {
            "name": "read_file",
            "arguments": {
              "path": "notes.txt"
            }
          }
        ]
      },
      {
        "toolCalls": [
          {
            "name": "approve_task",
            "arguments": {
              "taskId": "t2",
              "feedback": "both lines are there",
              "verification": [
                "read notes.txt"
              ]
            }
          }
        ]
      }
    ]
  }
}
JSON
```

What it does: the worker submits a **Plan** in chunks (`begin_plan`, two
`add_plan_tasks` calls, `submit_plan`), the reviewer approves it (`approve_plan`);
the worker writes `notes.txt` and calls `complete_task` for `t1`, the reviewer
reads the file in a fresh Review view of that task's Checkpoint and calls
`approve_task`; the worker proposes an amendment to `t2`
(`propose_plan_amendment`), the reviewer approves it (`approve_amendment`), the
worker writes the second line and completes `t2`, and the reviewer approves it.
The `delayMs` values leave each stage on screen long enough to see.

On the overview (`#/`) in the launch form:

- **Workflow**: `planned-one-shot` (the form then shows its two Slots:
  `worker` → `worker` and `reviewer` → `reviewer`, the Workflow's own defaults)
- **Prompt**: `Write notes.txt, then extend it.`
- **Model**: `faux/m1`
- press **Launch**

Success: the page opens the **Session page** (`#/sessions/<id>`) — a planned
Session does not skip it the way the one-shot does — and its **Plan** section
shows, in order:

- `Ship the notes` — `approved`, `version 1`, `0 of 2 tasks done`; task `t1`
  `in progress`, `t2` `pending`;
- after `approve_task` on `t1`: `t1` `done`, `t2` `in progress`,
  `1 of 2 tasks done`;
- after `approve_amendment`: `version 2`, and `t2`'s description reads
  `Append a second line and check that notes.txt has both lines.`;
- both tasks `done`: `2 of 2 tasks done`, and the **Give Final approval**
  button appears.

Press **Give Final approval**: the Session is `completed` and the daemon logs
`flattened … Layers into L…`.

### 14. A multi-task Session with a parallel Conflict (M2)

First the Sandbox source: a small git repository with a tracked file both
Subagents will change, and a `.gitignore` (its build output would be excluded
from Integration — here it just keeps the repository honest):

```bash
mkdir -p "$SMOKE/roots/repo"
printf 'seed\n' > "$SMOKE/roots/repo/shared.txt"
printf 'target/\n' > "$SMOKE/roots/repo/.gitignore"
git -C "$SMOKE/roots/repo" init -q -b main
git -C "$SMOKE/roots/repo" add -A
git -C "$SMOKE/roots/repo" -c user.name=smoke -c user.email=smoke@example.invalid commit -qm seed
```

Allow its parent as an **Import root** in the Dashboard: `#/settings` →
**Import roots** → `$SMOKE/roots` (one absolute path per line) → **Save**.
Success: "Saved. The next launch uses these Import roots; the idle grace period
applies at once."

Write the multi-task faux script over `$SMOKE/faux-script.json` again:

```bash
cat > "$SMOKE/faux-script.json" <<'JSON'
{
  "agents": {
    "orchestrator": [
      {
        "toolCalls": [
          {
            "name": "propose_subagent",
            "arguments": {
              "subagents": [
                {
                  "workflow": "one-shot",
                  "brief": "Make shared.txt say one."
                },
                {
                  "workflow": "one-shot",
                  "brief": "Make shared.txt say two."
                }
              ]
            }
          }
        ]
      },
      {
        "toolCalls": [
          {
            "name": "propose_subagent",
            "arguments": {
              "subagents": [
                {
                  "workflow": "one-shot",
                  "brief": "Resolve the Integration Conflict on shared.txt. The Sandbox as it stands holds `one`. The Subagent's version is `two`. Write both lines into shared.txt.",
                  "tier": "integration"
                }
              ]
            }
          }
        ],
        "delayMs": 600
      },
      {
        "toolCalls": [
          {
            "name": "submit_result",
            "arguments": {
              "summary": "shared.txt resolved and integrated",
              "report": "Two Subagents wrote shared.txt; the second's Checkpoint conflicted; an integration worker resolved it.",
              "artifacts": [
                "shared.txt"
              ]
            }
          }
        ]
      }
    ],
    "sa-1.worker": [
      {
        "toolCalls": [
          {
            "name": "write_file",
            "arguments": {
              "path": "shared.txt",
              "content": "one\n"
            }
          }
        ],
        "delayMs": 1800
      },
      {
        "toolCalls": [
          {
            "name": "submit_result",
            "arguments": {
              "summary": "wrote one",
              "report": "shared.txt now says one."
            }
          }
        ]
      }
    ],
    "sa-1.reviewer": [
      {
        "toolCalls": [
          {
            "name": "read_file",
            "arguments": {
              "path": "shared.txt"
            }
          }
        ]
      },
      {
        "toolCalls": [
          {
            "name": "accept_result",
            "arguments": {
              "feedback": "sa-1 ok",
              "verification": [
                "read shared.txt"
              ]
            }
          }
        ]
      }
    ],
    "sa-2.worker": [
      {
        "toolCalls": [
          {
            "name": "write_file",
            "arguments": {
              "path": "shared.txt",
              "content": "two\n"
            }
          }
        ]
      },
      {
        "toolCalls": [
          {
            "name": "submit_result",
            "arguments": {
              "summary": "wrote two",
              "report": "shared.txt now says two."
            }
          }
        ]
      }
    ],
    "sa-2.reviewer": [
      {
        "toolCalls": [
          {
            "name": "read_file",
            "arguments": {
              "path": "shared.txt"
            }
          }
        ]
      },
      {
        "toolCalls": [
          {
            "name": "accept_result",
            "arguments": {
              "feedback": "sa-2 ok",
              "verification": [
                "read shared.txt"
              ]
            }
          }
        ]
      }
    ],
    "sa-3.worker": [
      {
        "toolCalls": [
          {
            "name": "read_file",
            "arguments": {
              "path": "shared.txt"
            }
          }
        ]
      },
      {
        "toolCalls": [
          {
            "name": "write_file",
            "arguments": {
              "path": "shared.txt",
              "content": "one\ntwo\n"
            }
          }
        ]
      },
      {
        "toolCalls": [
          {
            "name": "submit_result",
            "arguments": {
              "summary": "shared.txt holds both lines",
              "report": "Wrote one and two into shared.txt.",
              "artifacts": [
                "shared.txt"
              ]
            }
          }
        ]
      }
    ],
    "sa-3.reviewer": [
      {
        "toolCalls": [
          {
            "name": "read_file",
            "arguments": {
              "path": "shared.txt"
            }
          }
        ]
      },
      {
        "toolCalls": [
          {
            "name": "accept_result",
            "arguments": {
              "feedback": "sa-3 ok",
              "verification": [
                "read shared.txt"
              ]
            }
          }
        ]
      }
    ],
    "reviewer": [
      {
        "toolCalls": [
          {
            "name": "read_file",
            "arguments": {
              "path": "shared.txt"
            }
          }
        ]
      },
      {
        "toolCalls": [
          {
            "name": "accept_result",
            "arguments": {
              "feedback": "the resolution is right",
              "verification": [
                "read shared.txt"
              ]
            }
          }
        ]
      }
    ]
  }
}
JSON
```

What it does: the orchestrator proposes **two** `one-shot` Subagents in one
`propose_subagent` call; both write `shared.txt`. `sa-1`'s worker waits 1.8 s
so `sa-2` finishes first — and still integrates second, because Integration
order is proposal order. `sa-1`'s Checkpoint applies; `sa-2`'s gets a
**Conflict** on `shared.txt`, and the orchestrator is handed both versions in
the Conflict report. Its next turn proposes the bundled integration worker
(`propose_subagent { subagents: [{ workflow: "one-shot", tier: "integration" }] }`), which reads
both sides, writes `one` and `two` into `shared.txt`, has its own reviewer
accept, and integrates; the Session's reviewer then accepts the orchestrator's
result.

On the overview (`#/`) in the launch form:

- **Workflow**: `multi-task` (its Slots are `orchestrator` → `orchestrator`
  and `reviewer` → `reviewer`, the Workflow's own defaults)
- **Sandbox source**: `Host path (inside an Import root)` → `$SMOKE/roots/repo`
- **Prompt**: `Have two Subagents edit shared.txt, and resolve the conflict.`
- **Model**: `faux/m1`
- press **Launch**

Success: the Session page opens with its **Subagents** section, which fills in
live and ends with three nodes (`data-testid="subagent-node"`):

- `sa-1` — `one-shot`, `completed`, `· integration: applied`;
- `sa-2` — `one-shot`, `completed`, `· integration: conflict (shared.txt)`;
- `sa-3` — `one-shot`, `completed`, a `Tier integration` badge,
  `· integration: applied`.

The Conflict report is on disk where the orchestrator was handed it, with both
versions of the file:

```bash
cat "$SMOKE/home/sessions/<session id>/subagents/sa-2/conflict-L0002.md"
```

Press **Give Final approval** (the reviewer accepted the orchestrator's result,
so the Session waits for it): the Session is `completed`, and its flattened
Sandbox holds the resolved file — the Layer id depends on the run:

```bash
cat "$SMOKE/home/sessions/<session id>/sandbox/layers/L0005/tree/shared.txt"
# one
# two
```

### 15. Stop and clean up

Press `Ctrl-C` in the daemon's terminal (it stops its Session, closes the
store and removes its running marker), then:

```bash
rm -rf "$SMOKE"                                       # the data directory and the git repository
podman rmi localhost/pat-a-mat/env:46c6b5910e80      # the Environment image the run built
podman ps -a --filter label=pat-a-mat=1              # must be empty
```

`debian:stable-slim` was pulled from scratch on the first build; remove it too
(`podman rmi debian:stable-slim`) if you do not want it. If you ran the daemon
by hand and left it, `podman ps -a --filter label=pat-a-mat=1` shows its
Session's Containers.

## Optional extras (not part of the smoke run)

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
- **An epic run** — an epic needs a **Git identity** and a Project whose
  repository is a GitHub URL, and `POST /api/sessions { "project": "<id>",
  "workflow": "multi-task", "epic": "<slug>" }` reads the epic's issues and
  their `blocked_by` edges from GitHub. (`pat-a-mat launch --epic <slug>` exists
  but has no `--project` or `--identity` flag to name the Project an epic
  needs, so the API is the CLI-less path today.) It is not part of
  the scripted run because nothing in it may contact GitHub: the whole path is
  exercised against the loopback fake GitHub API and the fake `EventSource` by
  `test/epic-factory.test.ts` and `test/epic-e2e.test.ts` (see `docs/v2/api.md`
  → "Running an epic (ticket 33)"). By hand, against a real repository, it
  looks like: configure a Git identity and a Project, run a `planner` Session to
  create the epic's issues, then launch the `multi-task` Session on that epic;
  the Dashboard has no epic launch field yet (listed under "Deliberately not
  here yet"). `docs/v2/github-setup.md` is the human setup that comes before
  any of that: the bot account, the fine-grained token and its permissions,
  branch protection, the identity and the Project with its Allowlist.

## The run recorded for ticket 26

Ticket 26 (the compaction framework) changed the launch form visibly — each
Slot's binding gained a **Compaction strategy** select and a **Compaction
model** field, and the agent page gained a **Context compaction** panel — so
the scripted smoke run (`node scripts/v2/smoke-run.mjs`) was run again on the
submitted tree, unchanged:

```
$ TMPDIR=/dev/shm/tmp node scripts/v2/smoke-run.mjs        # exit 0, ~2 min at load 16
… (the same three Sessions as R2: overview, planned, multi-task)
  - planned: tasks: both tasks are done (2 of 2 tasks done); the Session waits for the Final approval
  - multi-task: tree: sa-1 completed/applied, sa-2 completed/conflict (… integration: conflict (shared.txt)), sa-3 completed/applied (Tier integration)
  - overview: all Sessions: 3 Sessions listed (one archived)
```

Nothing in the scripted run needed changing: the two new launch-form controls
sit inside the Slot binding section the run already fills in, and they default
to empty (the daemon's `truncation`, no compaction model). The compaction path
itself is covered by `test/compaction-e2e.test.ts` and
`test/dashboard-compaction.test.ts`, which pin the faux model's context window
(`PUT /api/providers/faux/models/m1 {contextWindow, maxTokens}`) to make a
Session cross its threshold deterministically — see `docs/v2/api.md` → "Context
compaction (ticket 26)".

## The run recorded for R2

*(The `setup: git identity` line in the recordings below is from before ticket 30: the step now reports the stored identities — or points at the Identities page — instead of saying "not built yet".)*

Performed on 2026-12-21 on the shared Pop!_OS host (Podman 4.9.3 rootless,
Node 26.15.1, Chromium 161 from Playwright 1.66.1, host load 1.8–2.1) with:

```bash
node scripts/v2/smoke-run.mjs          # exit 0, 31 s wall
```

Every step of all three Sessions passed; the summary it printed:

```
smoke run steps:
  - unlock: the Dashboard asked for the token and opened the first-run setup (http://127.0.0.1:32951/#/setup)
  - setup: podman: Podman 4.9.3 is ready (podman).
  - setup: provider: A Provider with an API key is configured. Add more, or edit limits and models, on the Providers page.
  - setup: environment: built the default Environment; the build log's last line: "[pat-a-mat] built localhost/pat-a-mat/env:46c6b5910e80 in 2.4 s"
  - setup: git identity: Not built yet: the Git identity — a bot account and its token, stored as a Secret — arrives with the GitHub integration and Projects (ticket 30). There is nothing to configure yet; you can skip it.
  - setup: finish: landed on the overview (http://127.0.0.1:32951/#/)
  - launch: one-shot Session ses_07ebf775e453 opened straight to its Agent's transcript (http://127.0.0.1:32951/#/sessions/ses_07ebf775e453/agents/worker)
  - watch: partial tokens of the streaming turn are on screen
  - watch: the turn finished: 6 transcript entries, and the Session is at awaiting_final_approval
  - needs-you badge: the header badge reads "1" 1 ms after the Session reached awaiting_final_approval
  - inbox: the inbox lists: "Write notes.txt in the Sandbox and submit the result. — Final approval needed"
  - pause: paused badge shows "paused" with 6 entries
  - resume: the paused badge is gone
  - approve: Final approval given; the Session is completed
  - export: pat-a-mat-ses_07ebf775e453.tar -> /dev/shm/tmp/pat-a-mat-smoke-fsyRhs/pat-a-mat-smoke-export.tar (2048 bytes)
  - session page: 1 Layers listed with their bytes
  - archive: hazard scan: No git hazards: every repository in the Sandbox is committed, pushed and stash-free.
  - archive: This Session is archived (2026-12-21T17:32:52.713Z): its Layers, caches and scratch are gone, and its record is read-only. Its transcripts, Plans, reports and statistics stay.
  - inbox: Nothing needs you
  - notifications: 2 records: session_finished/skipped, final_approval_needed/skipped
  - overview: the Session is listed with its status and an archived badge
  - planned: launch: planned one-shot Session ses_a8a12c0566ab opened its Session page with a Plan (http://127.0.0.1:32951/#/sessions/ses_a8a12c0566ab)
  - planned: plan: Ship the notes — approved, version 1, 0 of 2 tasks done
  - planned: task: task t1 is done; t2 is in progress (1 of 2 tasks done)
  - planned: amendment: the Plan is version 2; t2 now reads: "Append a second line and check that notes.txt has both lines."
  - planned: tasks: both tasks are done (2 of 2 tasks done); the Session waits for the Final approval
  - planned: approve: Final approval given; the planned Session is completed
  - settings: Import root saved: /dev/shm/tmp/pat-a-mat-smoke-fsyRhs/roots
  - multi-task: launch: multi-task Session ses_74ca9458ab35 opened its Session page (http://127.0.0.1:32951/#/sessions/ses_74ca9458ab35)
  - multi-task: tree: sa-1 completed/applied, sa-2 completed/conflict (· integration: conflict (shared.txt)), sa-3 completed/applied (Tier integration)
  - multi-task: conflict report: conflict-L0002.md: both versions of shared.txt (609 bytes)
  - multi-task: approve: Final approval given; the Session is completed and its Sandbox holds shared.txt = "one\ntwo\n"
  - overview: all Sessions: 3 Sessions listed (one archived)
```

The daemon's own lines for the two Milestone 2 Sessions (abridged; the
one-shot Session's lines were unchanged from R1's record below):

```
session ses_a8a12c0566ab: launched (planned-one-shot, model faux/m1, environment default [localhost/pat-a-mat/env:46c6b5910e80], source empty; slots worker=worker[faux/m1] reviewer=reviewer[faux/m1]; ...)
session ses_a8a12c0566ab: the worker began a Plan: Ship the notes
session ses_a8a12c0566ab: the worker added 1 task(s) to the Plan (now 1: t1)
session ses_a8a12c0566ab: the worker added 1 task(s) to the Plan (now 2: t1, t2)
session ses_a8a12c0566ab: the worker submitted the Plan (2 tasks)
session ses_a8a12c0566ab: the reviewer approved the Plan (2 tasks: t1, t2; the worker starts on t1)
sandbox …/ses_a8a12c0566ab/sandbox: froze Overlay worker into Checkpoint L0002 (1 entries, 1 changed paths); the Overlay was reset over it
session ses_a8a12c0566ab: the worker completed task t1; froze Checkpoint L0002
session ses_a8a12c0566ab: the worker proposed a Plan amendment: the second task should check both lines (modify t2: …)
session ses_a8a12c0566ab: the reviewer approved the Plan amendment (modify t2: …); the Plan is now version 2, the worker is on t2
sandbox …/ses_a8a12c0566ab/sandbox: froze Overlay worker into Checkpoint L0003 (1 entries, 1 changed paths); the Overlay was reset over it
session ses_a8a12c0566ab: the worker completed task t2; froze Checkpoint L0003
sandbox …/ses_a8a12c0566ab/sandbox: integrated Checkpoint L0002 as the new top Layer
sandbox …/ses_a8a12c0566ab/sandbox: integrated Checkpoint L0003 as the new top Layer
sandbox …/ses_a8a12c0566ab/sandbox: flattened 4 Layers into L0004 (1 entries, 18 bytes)
session ses_a8a12c0566ab: completed
session ses_74ca9458ab35: launched (multi-task, model faux/m1, environment default [localhost/pat-a-mat/env:46c6b5910e80], source host-path; slots orchestrator=orchestrator[faux/m1] reviewer=reviewer[faux/m1]; options {"orchestratorWrites":false}; ...)
session ses_74ca9458ab35: Subagent sa-1 (one-shot, depth 1) starts: Make shared.txt say one.
session ses_74ca9458ab35: Subagent sa-2 (one-shot, depth 1) starts: Make shared.txt say two.
sandbox …/ses_74ca9458ab35/sandbox: froze Overlay sa-2.worker into Checkpoint L0002 (1 entries, 1 changed paths); the Overlay was reset over it
session ses_74ca9458ab35: Subagent sa-2 completed: sa-2 ok
sandbox …/ses_74ca9458ab35/sandbox: froze Overlay sa-1.worker into Checkpoint L0003 (1 entries, 1 changed paths); the Overlay was reset over it
session ses_74ca9458ab35: Subagent sa-1 completed: sa-1 ok
sandbox …/ses_74ca9458ab35/sandbox: integrated Checkpoint L0003 as the new top Layer
session ses_74ca9458ab35: sa-2: Integration Conflict: the Checkpoint L0002 changes paths that moved in the Sandbox since its base: shared.txt
session ses_74ca9458ab35: the Subagent sa-1 (one-shot) ended completed, integration applied
session ses_74ca9458ab35: the Subagent sa-2 (one-shot) ended completed, integration conflict: shared.txt
session ses_74ca9458ab35: Subagent sa-3 (one-shot, depth 1, Tier integration) starts: Resolve the Integration Conflict on shared.txt. …
sandbox …/ses_74ca9458ab35/sandbox: froze Overlay sa-3.worker into Checkpoint L0004 (1 entries, 1 changed paths); the Overlay was reset over it
session ses_74ca9458ab35: Subagent sa-3 completed: sa-3 ok
sandbox …/ses_74ca9458ab35/sandbox: integrated Checkpoint L0004 as the new top Layer
session ses_74ca9458ab35: the Subagent sa-3 (one-shot) ended completed, integration applied
session ses_74ca9458ab35: the reviewer accepted the orchestrator's result: the resolution is right
session ses_74ca9458ab35: awaiting Final approval
session ses_74ca9458ab35: Final approval given
sandbox …/ses_74ca9458ab35/sandbox: flattened 5 Layers into L0005 (46 entries, 27127 bytes)
session ses_74ca9458ab35: completed
```

Note the order there: `sa-2` finished and froze its Checkpoint first, but the
two children are integrated in **proposal order**, so `sa-1`'s Checkpoint
became the new top Layer and `sa-2`'s was the one that conflicted. The three
Sessions' Containers ran on the real default Environment image
(`localhost/pat-a-mat/env:46c6b5910e80`); after the run `podman ps -a` and
`podman images` were empty and no `pat-a-mat-smoke-*` directory was left.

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
